// FSPlayer-backed native player module (prototype-fsplayer branch).
// JS interface shape is unchanged from the former AE module so取链/逐字/整行
// code paths are untouched; only the position source and engine change.
// Now Playing has a single publisher: AppDelegate. This module never
// publishes card info and never registers remote commands.

import AVFoundation
import Foundation
import FSPlayer

// MARK: - Equalizer renderer (Moumusic-style PCM injection)

private struct BiquadState {
  var x1: Double = 0
  var x2: Double = 0
  var y1: Double = 0
  var y2: Double = 0
}

private final class EQContext {
  var originalCallback: FSAudioCallback?
  var originalUserdata: UnsafeMutableRawPointer?
  var channels: Int = 2
  var sampleRate: Double = 44100
  // 配置快照：主线程算好不可变快照整体替换，音频线程只读快照。
  // 原先主线程直接改 gainsDb 并 rebuild 清空 coeffs 再逐个填充，
  // 音频线程同时读 coeffs[band]，中间态长度不足 10 即下标越界崩溃，
  // 这正是播放中点自定义预设偶发闪退、第二次复现不出的形态。
  private struct Config {
    var eqEnabled = false
    var gainsDb: [Double] = Array(repeating: 0, count: 10)
    var coeffs: [[Double]] = []
    var reverbEnabled = false
    var dryGain: Double = 1
    var wetGain: Double = 0
    var roomScale: Double = 1
    var decay: Double = 0.7
    var damp: Double = 0.3
  }
  private let configLock = NSLock()
  private var config = Config()
  private var states: [[BiquadState]] = []
  // Schroeder 混响状态（音频线程独占）：4 并联梳状 + 2 串联全通，预分配上限。
  private var combBuffers: [[[Double]]] = []
  private var combIndex: [[Int]] = []
  private var combLowpass: [[Double]] = []
  private var allpassBuffers: [[[Double]]] = []
  private var allpassIndex: [[Int]] = []
  // 动态真值时钟：PCM 回调实际流过的样本帧计数（音频线程写、主线程读，锁保护）。
  private let clockLock = NSLock()
  private var renderedFrames: Int64 = 0
  func noteRendered(bytes: Int) {
    let frameBytes = max(1, channels * 2)
    clockLock.lock()
    renderedFrames += Int64(bytes / frameBytes)
    clockLock.unlock()
  }
  func sampleClock() -> (frames: Int64, rate: Double) {
    clockLock.lock()
    defer { clockLock.unlock() }
    return (renderedFrames, sampleRate)
  }
  func resetSampleClock() {
    clockLock.lock()
    renderedFrames = 0
    clockLock.unlock()
  }

  // 主线程调用：由原始参数算好完整快照后原子替换，音频线程永不见中间态。
  func updateConfig(eqEnabled: Bool, gainsDb rawGains: [Double],
                    reverbFileName: String, mainGain: Double, sendGain: Double) {
    var next = Config()
    next.eqEnabled = eqEnabled
    next.gainsDb = (0..<10).map { index in
      let gain = index < rawGains.count ? rawGains[index] : 0
      return gain.isFinite ? max(-24, min(24, gain)) : 0
    }
    let freqs: [Double] = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
    next.coeffs = freqs.enumerated().map { index, freq in
      let gain = next.gainsDb[index]
      let a = pow(10.0, gain / 40.0)
      let w0 = 2.0 * Double.pi * min(freq, sampleRate * 0.45) / sampleRate
      let alpha = sin(w0) / 2.0
      let cosW = cos(w0)
      let b0 = 1.0 + alpha * a
      let b1 = -2.0 * cosW
      let b2 = 1.0 - alpha * a
      let a0 = 1.0 + alpha / a
      let a1 = -2.0 * cosW
      let a2 = 1.0 - alpha / a
      return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0]
    }
    // 环境混响：FS 渲染器此前只读 equalizer、从不读 convolution，
    // 环境选项与强度滑杆因此全无效。现按 fileName 映射房间大小/衰减，
    // dry/wet 沿旧语义量级（mainGain 10 ≈ 原声 1.0，sendGain 50 ≈ 湿声 1.0）。
    next.reverbEnabled = !reverbFileName.isEmpty
    if next.reverbEnabled {
      let room = Self.roomParams(for: reverbFileName)
      next.roomScale = room.scale
      next.decay = room.decay
      next.damp = room.damp
      next.dryGain = mainGain.isFinite ? max(0, min(1.5, mainGain / 10.0)) : 1
      next.wetGain = sendGain.isFinite ? max(0, min(1.0, sendGain / 50.0)) : 0
    }
    configLock.lock()
    config = next
    configLock.unlock()
  }

  private static func roomParams(for fileName: String) -> (scale: Double, decay: Double, damp: Double) {
    switch fileName {
    case "s2_r4_bd.wav": return (1.6, 0.86, 0.22) // 教堂
    case "bright-hall.wav": return (1.4, 0.82, 0.25) // 大厅
    case "cinema-diningroom.wav": return (1.25, 0.78, 0.3) // 电影院
    case "dining-living-true-stereo.wav": return (1.0, 0.72, 0.35) // 餐厅
    case "living-bedroom-leveled.wav": return (0.7, 0.62, 0.4) // 浴室/卧室
    case "spreader50-65ms.wav": return (0.9, 0.7, 0.3) // 室内
    case "filter-telephone.wav": return (0.5, 0.5, 0.6) // 电话
    case "feedback-spring.wav": return (0.85, 0.8, 0.18) // 弹簧
    default: return (1.1, 0.76, 0.3)
    }
  }

  private func ensureStateBuffers() {
    let ch = max(1, channels)
    if states.count != ch {
      states = Array(repeating: Array(repeating: BiquadState(), count: 10), count: ch)
    }
    if combBuffers.count != ch {
      combBuffers = Array(repeating: Array(repeating: Array(repeating: 0, count: 4096), count: 4), count: ch)
      combIndex = Array(repeating: Array(repeating: 0, count: 4), count: ch)
      combLowpass = Array(repeating: Array(repeating: 0, count: 4), count: ch)
      allpassBuffers = Array(repeating: Array(repeating: Array(repeating: 0, count: 1024), count: 2), count: ch)
      allpassIndex = Array(repeating: Array(repeating: 0, count: 2), count: ch)
    }
  }

  private func reverbSample(_ input: Double, channel: Int, cfg: Config) -> Double {
    let rateScale = sampleRate / 44100.0
    let combBase = [1116.0, 1188.0, 1277.0, 1356.0]
    var wet = 0.0
    for comb in 0..<4 {
      let delay = max(1, min(4095, Int(combBase[comb] * cfg.roomScale * rateScale)))
      let idx = combIndex[channel][comb] % delay
      let buffered = combBuffers[channel][comb][idx]
      let filtered = buffered * (1 - cfg.damp) + combLowpass[channel][comb] * cfg.damp
      combLowpass[channel][comb] = filtered
      combBuffers[channel][comb][idx] = input + filtered * cfg.decay
      combIndex[channel][comb] = idx + 1
      wet += buffered
    }
    wet *= 0.25
    let allpassBase = [556.0, 441.0]
    for ap in 0..<2 {
      let delay = max(1, min(1023, Int(allpassBase[ap] * cfg.roomScale * rateScale)))
      let idx = allpassIndex[channel][ap] % delay
      let buffered = allpassBuffers[channel][ap][idx]
      let out = -wet + buffered
      allpassBuffers[channel][ap][idx] = wet + buffered * 0.5
      allpassIndex[channel][ap] = idx + 1
      wet = out
    }
    return wet
  }

  func process(_ stream: UnsafeMutablePointer<UInt8>, length: Int) {
    guard channels > 0 else { return }
    configLock.lock()
    let cfg = config
    configLock.unlock()
    guard cfg.eqEnabled || cfg.reverbEnabled else { return }
    let frameBytes = channels * 2
    guard frameBytes > 0, cfg.coeffs.count == 10 else { return }
    let frames = length / frameBytes
    ensureStateBuffers()
    stream.withMemoryRebound(to: Int16.self, capacity: frames * channels) { samples in
      for frame in 0..<frames {
        for channel in 0..<channels {
          var value = Double(samples[frame * channels + channel]) / 32768.0
          if cfg.eqEnabled {
            for band in 0..<10 {
              if cfg.gainsDb[band] == 0 { continue }
              let c = cfg.coeffs[band]
              var s = states[channel][band]
              let out = c[0] * value + c[1] * s.x1 + c[2] * s.x2 - c[3] * s.y1 - c[4] * s.y2
              s.x2 = s.x1
              s.x1 = value
              s.y2 = s.y1
              s.y1 = out
              states[channel][band] = s
              value = out
            }
          }
          if cfg.reverbEnabled {
            let wet = reverbSample(value, channel: channel, cfg: cfg)
            value = value * cfg.dryGain + wet * cfg.wetGain
          }
          // NaN/inf 兜底：Int16(NaN) 是运行时陷阱，脏预设/极端增益不得崩。
          if !value.isFinite { value = 0 }
          let clamped = max(-1.0, min(1.0, value))
          samples[frame * channels + channel] = Int16(clamped * 32767.0)
        }
      }
    }
  }
}

private func eqAudioCallback(
  userdata: UnsafeMutableRawPointer?,
  stream: UnsafeMutablePointer<UInt8>?,
  length: Int32
) {
  guard let userdata, let stream else { return }
  let context = Unmanaged<EQContext>.fromOpaque(userdata).takeUnretainedValue()
  context.originalCallback?(context.originalUserdata, stream, length)
  context.noteRendered(bytes: Int(length))
  context.process(stream, length: Int(length))
}

final class FSEqualizedAudioRenderer: NSObject, FSAudioRenderingProtocol {
  private let inner: FSAudioRenderingProtocol
  private let context = EQContext()
  private var retainedContext: Unmanaged<EQContext>?

  override init() {
    inner = FSAudioRendering.createAudioQueue()
    super.init()
    inner.automaticallySetupAudioSession = false
    context.updateConfig(eqEnabled: false, gainsDb: [], reverbFileName: "", mainGain: 10, sendGain: 0)
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(soundEffectChanged(_:)),
      name: Notification.Name("LXSoundEffectConfigDidChangeNotification"),
      object: nil
    )
  }

  @objc private func soundEffectChanged(_ note: Notification) {
    guard let info = note.userInfo else { return }
    let eq = info["equalizer"] as? [String: Any]
    let conv = info["convolution"] as? [String: Any]
    let gains = (eq?["gains"] as? [NSNumber])?.map { $0.doubleValue } ?? []
    context.updateConfig(
      eqEnabled: (eq?["enabled"] as? NSNumber)?.boolValue ?? false,
      gainsDb: gains,
      reverbFileName: (conv?["fileName"] as? String) ?? "",
      mainGain: (conv?["mainGain"] as? NSNumber)?.doubleValue ?? 10,
      sendGain: (conv?["sendGain"] as? NSNumber)?.doubleValue ?? 0
    )
  }

  func isSupport(_ aSpec: FSAudioSpec!) throws {
    context.channels = max(1, Int(aSpec.channels))
    context.sampleRate = Double(aSpec.freq)
    context.originalCallback = aSpec.callback
    context.originalUserdata = aSpec.userdata
    let retained = Unmanaged.passRetained(context)
    retainedContext = retained
    aSpec.callback = eqAudioCallback
    aSpec.userdata = retained.toOpaque()
    try inner.isSupport(aSpec)
  }

  func sampleClock() -> (frames: Int64, rate: Double) { context.sampleClock() }
  func resetSampleClock() { context.resetSampleClock() }
  func play() { inner.play() }
  func pause() { inner.pause() }
  func flush() { context.resetSampleClock(); inner.flush() }
  func stop() { inner.stop() }
  func close() { inner.close() }
  func setPlaybackRate(_ playbackRate: Float) { inner.setPlaybackRate(playbackRate) }
  func setPlaybackVolume(_ playbackVolume: Float) { inner.setPlaybackVolume(playbackVolume) }
  func get_latency_seconds() -> Double { inner.get_latency_seconds() }
  var spec: FSAudioSpec! { inner.spec }
  var automaticallySetupAudioSession: Bool {
    get { false }
    set { _ = newValue }
  }
}

// MARK: - Player module

@objc(AetherPlayerModule)
final class AetherPlayerModule: RCTEventEmitter {
  private var player: FSPlayer?
  private var renderer: FSEqualizedAudioRenderer?
  private var observers: [NSObjectProtocol] = []
  private var hasListeners = false
  private var currentState = "idle"
  private var lastEmittedState: String?
  private var lastKnownPosition: Double = 0
  private var lastKnownDuration: Double = 0
  private var currentVolume: Float = 1.0
  private var currentRate: Float = 1.0
  private var loadGeneration = 0
  private var desiredPlaying = false
  private var mediaAnchor: Double = 0
  private var wallAnchor: Double = 0
  private var pendingSeekTarget: Double?
  private var pendingSeekResolve: RCTPromiseResolveBlock?
  private var pendingLoadResolve: RCTPromiseResolveBlock?
  private var pendingLoadReject: RCTPromiseRejectBlock?
  private var pendingStartPosition: Double = 0
  private var sampleAnchorFrames: Int64 = -1
  private var sampleAnchorPosition: Double = 0
  private var seekGeneration = 0
  private var lastCorrectionWall: Double = 0
  private var fastCorrectionUntil: Double = 0
  private var hardReanchorPending = false
  private var lastHardReanchorWall: Double = 0
  private static weak var shared: AetherPlayerModule?

  override init() {
    super.init()
    AetherPlayerModule.shared = self
  }

  @objc static func diagnosticSnapshot() -> [String: Any] {
    guard let module = AetherPlayerModule.shared else {
      return ["engineCreated": false]
    }
    return [
      "engineCreated": module.player != nil,
      "engineState": module.currentState,
      "ownsNowPlaying": false,
      "ownsSoftwareNowPlaying": false,
      "desiredPlaying": module.desiredPlaying,
      "titleStaged": true,
      "artworkStaged": true,
      "artworkLoading": false,
    ]
  }

  override static func requiresMainQueueSetup() -> Bool { true }
  override func supportedEvents() -> [String]! { ["aether-player-event"] }
  override func startObserving() { hasListeners = true }
  override func stopObserving() { hasListeners = false }

  private func sendEvent(_ body: [String: Any]) {
    guard hasListeners else { return }
    sendEvent(withName: "aether-player-event", body: body)
  }

  private func postLifecycleState(_ state: String) {
    NotificationCenter.default.post(
      name: Notification.Name("LXTrackPlayerLifecycle"),
      object: nil,
      userInfo: ["event": "state", "state": state, "source": "aether"]
    )
  }

  private func emitState(_ state: String, force: Bool = false) {
    if !force, state == lastEmittedState { return }
    lastEmittedState = state
    currentState = state
    postLifecycleState(state)
    sendEvent([
      "type": "state",
      "state": state,
      "position": lastKnownPosition,
      "duration": lastKnownDuration,
    ])
  }

  private func anchor(position: Double) {
    mediaAnchor = position
    wallAnchor = CACurrentMediaTime()
    lastKnownPosition = position
    if let renderer {
      sampleAnchorFrames = renderer.sampleClock().frames
      sampleAnchorPosition = position
    }
  }

  // 起播/seek 落地后头 2 秒快纠偏窗口：锚点刚落、帧流未稳时偏差最大，
  // 快窗内增益/限速加大并允许一次硬重锚，2 秒后切回慢纠偏稳态参数。
  private func beginFastCorrection() {
    fastCorrectionUntil = CACurrentMediaTime() + 2.0
    hardReanchorPending = true
    lastCorrectionWall = 0
  }

  private func cancelFastCorrection() {
    fastCorrectionUntil = 0
    hardReanchorPending = false
  }

  // 样本真值位置：锚点媒体位置 + 锚点后实际流过样本时长 - 输出延迟。
  // 每首歌 FS 估算误差不同，样本计数不随歌变，动态纠偏消每首误差。
  private func samplePosition() -> Double? {
    guard let renderer, sampleAnchorFrames >= 0 else { return nil }
    let clock = renderer.sampleClock()
    guard clock.rate > 0, clock.frames >= sampleAnchorFrames else { return nil }
    let elapsed = Double(clock.frames - sampleAnchorFrames) / clock.rate
    // 锚点位置已是扣过输出延迟的可听位置，样本增量在稳态与可听推进同速，
    // 再扣一遍延迟会把真值系统性拉后、纠偏与只前进打架抖动。不再重复扣。
    return max(0, sampleAnchorPosition + elapsed)
  }

  // FS 报的位置是解码侧估算的可听位置，固定延迟估算不随路由变，
  // 真机歌词比人声快就是没扣够。锚点入口统一扣系统输出延迟真值
  // （outputLatency + IOBufferDuration，Mou/LX-F 同读这两项校准），
  // 逐字逻辑不动，只修位置源。
  private func audiblePosition(_ raw: Double) -> Double {
    let session = AVAudioSession.sharedInstance()
    let latency = max(0, session.outputLatency) + max(0, session.ioBufferDuration)
    return max(0, raw - latency)
  }

  private func readPosition() -> Double {
    guard let player else { return lastKnownPosition }
    // seek 在途只报目标：报旧位置会让歌词闪回旧行（拖进度概率闪歌词）。
    if let pendingSeekTarget { return pendingSeekTarget }
    let raw = audiblePosition(player.currentPlaybackTime)
    if currentState == "playing", wallAnchor > 0 {
      let extrapolated = mediaAnchor + (CACurrentMediaTime() - wallAnchor) * Double(currentRate)
      // 动态纠偏：样本真值与外推差多少，锚点每拍向真值靠，只前进不后退，
      // 逐字整行同一真值。慢纠偏增益 0.35、限速 40ms/秒、单拍上限 15ms；
      // 起播/seek 后头 2 秒快窗增益 0.5、限速 150ms/秒、单拍上限 25ms，
      // 偏差超 100ms 且帧已实际流过锚点 30ms 以上时硬重锚一次。
      if let truth = samplePosition(), truth.isFinite,
         abs(truth - extrapolated) <= 0.35 {
        let now = CACurrentMediaTime()
        let inFastWindow = desiredPlaying && now < fastCorrectionUntil
          && abs(Double(currentRate) - 1) < 0.01
        var error = truth - extrapolated
        // 硬重锚只挪外推锚 mediaAnchor，绝不调 anchor(truth)：那会重置
        // 样本锚并把 lastKnownPosition 拉回去。真值锚不可变，纠偏只挪
        // 外推锚，偏差才真实收敛（旧实现同挪样本锚，偏差永不收敛）。
        if inFastWindow, hardReanchorPending, abs(error) > 0.10,
           now - lastHardReanchorWall >= 2.0,
           let renderer {
          let clock = renderer.sampleClock()
          if clock.rate > 0,
             Double(clock.frames - sampleAnchorFrames) / clock.rate >= 0.03 {
            mediaAnchor += error
            hardReanchorPending = false
            lastHardReanchorWall = now
            lastCorrectionWall = now
            error = 0
          }
        }
        if now >= fastCorrectionUntil { hardReanchorPending = false }
        // 纠偏按时间限速不按调用次数：调用越频挪得越快是抖动源。死区 4ms。
        let dt = lastCorrectionWall > 0 ? now - lastCorrectionWall : 0.25
        if dt >= 0.05, abs(error) > 0.004 {
          lastCorrectionWall = now
          let gain = inFastWindow ? 0.5 : 0.35
          let cap = inFastWindow
            ? min(0.025, dt * 0.15)
            : min(0.015, max(0.002, dt * 0.04))
          mediaAnchor += max(-cap, min(cap, error * gain))
        }
        let corrected = mediaAnchor + (CACurrentMediaTime() - wallAnchor) * Double(currentRate)
        lastKnownPosition = max(lastKnownPosition, corrected)
        return lastKnownPosition
      }
      if raw.isFinite, raw >= 0, abs(raw - extrapolated) > 0.35 {
        anchor(position: raw)
        return raw
      }
      lastKnownPosition = max(lastKnownPosition, extrapolated)
      return lastKnownPosition
    }
    if raw.isFinite, raw >= 0 {
      anchor(position: raw)
      return raw
    }
    return lastKnownPosition
  }

  private func readDuration() -> Double {
    guard let player else { return lastKnownDuration }
    let duration = player.duration
    if duration.isFinite, duration > 0 {
      lastKnownDuration = duration
    }
    return lastKnownDuration
  }

  private func teardownPlayer() {
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers = []
    player?.shutdown()
    player = nil
    renderer = nil
  }

  private func installObservers(for player: FSPlayer, generation: Int) {
    let center = NotificationCenter.default
    func observe(_ name: String, _ handler: @escaping (Notification) -> Void) {
      observers.append(center.addObserver(
        forName: Notification.Name(name),
        object: player,
        queue: .main
      ) { [weak self] note in
        guard let self, generation == self.loadGeneration else { return }
        handler(note)
      })
    }
    observe("FSPlayerIsPreparedToPlayNotification") { [weak self] _ in
      guard let self else { return }
      _ = self.readDuration()
      self.player?.playbackVolume = self.currentVolume
      self.player?.playbackRate = self.currentRate
      if self.pendingStartPosition > 0 {
        self.player?.currentPlaybackTime = self.pendingStartPosition
        self.anchor(position: self.pendingStartPosition)
        self.pendingStartPosition = 0
      }
      if self.desiredPlaying {
        self.player?.play()
        self.emitState("playing")
      } else {
        self.emitState("paused")
      }
      self.pendingLoadResolve?(nil)
      self.pendingLoadResolve = nil
      self.pendingLoadReject = nil
    }
    observe("FSPlayerPlaybackStateDidChangeNotification") { [weak self] _ in
      guard let self, let player = self.player else { return }
      // seek 在途状态闩锁：旧流 playing/paused 都不发布，缓冲只显示一次，
      // 落地由 finishSeek 按真实状态统一发布，避免缓冲翻两次。
      guard self.pendingSeekTarget == nil else { return }
      if player.isPlaying() {
        let wasPlaying = self.currentState == "playing"
        self.anchor(position: self.audiblePosition(max(0, player.currentPlaybackTime)))
        if !wasPlaying { self.beginFastCorrection() }
        self.emitState("playing")
      } else if self.currentState == "playing" {
        _ = self.readPosition()
        self.emitState("paused")
      }
    }
    observe("FSPlayerLoadStateDidChangeNotification") { [weak self] _ in
      guard let self, let player = self.player else { return }
      if player.loadState.contains(.stalled) {
        self.emitState("buffering")
      } else if self.currentState == "buffering", self.pendingSeekTarget == nil {
        // seek 在途不提前翻 playing：翻了又 stalled 就是第二次缓冲显示。
        // 缓冲恢复不重锚（保留偏差给快纠偏处理），只布防快窗。
        if player.isPlaying() { self.beginFastCorrection() }
        self.emitState(player.isPlaying() ? "playing" : "paused", force: true)
      }
    }
    observe("FSPlayerAccurateSeekCompleteNotification") { [weak self] _ in
      self?.finishSeekSoon()
    }
    observe("FSPlayerDidSeekCompleteNotification") { [weak self] _ in
      self?.finishSeekSoon()
    }
    observe("FSPlayerDidFinishNotification") { [weak self] note in
      guard let self else { return }
      let reason = (note.userInfo?["FSPlayerDidFinishReasonUserInfoKey"] as? NSNumber)?.intValue ?? 0
      self.desiredPlaying = false
      if reason == 1 {
        let message = (note.userInfo?["msg"] as? String) ?? "FSPlayer playback error"
        if let reject = self.pendingLoadReject {
          reject("aether_load_failed", message, nil)
          self.pendingLoadResolve = nil
          self.pendingLoadReject = nil
        }
        self.currentState = "paused"
        self.lastEmittedState = nil
        self.postLifecycleState("paused")
        self.sendEvent([
          "type": "error", "message": message, "state": "paused",
          "position": self.lastKnownPosition, "duration": self.lastKnownDuration,
        ])
      } else if reason == 0 {
        self.currentState = "stopped"
        self.lastEmittedState = nil
        self.lastKnownPosition = self.lastKnownDuration
        self.postLifecycleState("stopped")
        self.sendEvent([
          "type": "ended", "state": "stopped",
          "position": self.lastKnownPosition, "duration": self.lastKnownDuration,
          "success": true,
        ])
      }
    }
  }

  // seek 完成通知不带代际：连拖时旧通知会误结新 seek、歌词闪旧行。
  // 延迟 80ms 结算，期间有新 seek 代际变化即作废旧结算。
  private func finishSeekSoon() {
    let seekGen = seekGeneration
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
      guard let self, seekGen == self.seekGeneration else { return }
      self.finishSeek()
    }
  }

  private func finishSeek() {
    guard let target = pendingSeekTarget else { return }
    pendingSeekTarget = nil
    let landed = player?.currentPlaybackTime ?? target
    let rawPosition = landed.isFinite && landed >= 0 ? landed : target
    // seek 落地重锚同样扣输出延迟，歌词从可听位置走不提前。
    let position = audiblePosition(rawPosition)
    anchor(position: position)
    if desiredPlaying { beginFastCorrection() }
    sendEvent([
      "type": "seekLanded",
      "position": position,
      "duration": readDuration(),
    ])
    pendingSeekResolve?(NSNumber(value: position))
    pendingSeekResolve = nil
    // 一次 seek 只缓冲一次：不再出声后二次精准微调 seek。
    // 真机录屏四次跳转全是出声约 0.6 秒后微调触发第二次缓冲
    // （缓冲显示 0.77-0.87 秒、静音约 1.1-1.2 秒），缓冲够的守卫
    // 挡不住精准 seek 本身的解码器 flush 停顿。首跳直接精准到位，
    // 落点偏差由动态样本真值时钟对齐歌词，不靠第二次 seek 修正。
    // 落地按真实状态发布：还在 stalled 就保持 buffering 等 loadState
    // 清除时翻 playing，不先翻 playing 再翻回 buffering 显示两次。
    if !desiredPlaying {
      emitState("paused")
    } else if let player, player.isPlaying(), !player.loadState.contains(.stalled) {
      emitState("playing")
    } else {
      emitState("buffering")
      // 落地瞬间还没出声先保持缓冲；播放/加载通知若已在 seek 在途
      // 被闩锁吞掉，半秒后复核一次防缓冲显示卡死不翻回。
      let seekGen = seekGeneration
      let generation = loadGeneration
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
        guard let self, generation == self.loadGeneration,
              seekGen == self.seekGeneration,
              self.pendingSeekTarget == nil,
              self.currentState == "buffering",
              self.desiredPlaying,
              let player = self.player,
              player.isPlaying(),
              !player.loadState.contains(.stalled) else { return }
        self.anchor(position: self.audiblePosition(max(0, player.currentPlaybackTime)))
        self.beginFastCorrection()
        self.emitState("playing", force: true)
      }
    }
  }

  @objc func openStream(
    _ urlString: String,
    headers: [String: String],
    volume: NSNumber,
    rate: NSNumber,
    autoplay: NSNumber,
    startPosition: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.loadGeneration += 1
      let generation = self.loadGeneration
      self.teardownPlayer()
      self.cancelFastCorrection()
      self.sampleAnchorFrames = -1
      self.lastCorrectionWall = 0
      self.lastKnownPosition = 0
      self.lastKnownDuration = 0
      self.lastEmittedState = nil
      self.currentVolume = volume.floatValue
      self.currentRate = rate.floatValue
      self.desiredPlaying = autoplay.boolValue
      self.pendingStartPosition = startPosition.doubleValue
      self.emitState("loading", force: true)

      let options = FSOptions.byDefault()
      options.automaticallySetupAudioSession = false
      options.setPlayerOptionIntValue(1, forKey: "enable-accurate-seek")
      options.setPlayerOptionIntValue(600, forKey: "accurate-seek-timeout")
      // 逐项单加修缓冲，只加 probesize 一项：探针压到 256KB，
      // 建项不等 FFmpeg 大默认值探满。FLAC 头部足够定流；
      // 不碰 min-frames/packet-buffering/高水位，预读唤醒保持默认，
      // 避开整组压低时一声后静音的回归。真机验过再加下一项。
      options.setFormatOptionIntValue(262144, forKey: "probesize")
      var headerLines: [String] = []
      for (key, value) in headers {
        if key.lowercased() == "user-agent" {
          options.setFormatOptionValue(value, forKey: "user_agent")
        } else {
          headerLines.append("\(key): \(value)")
        }
      }
      if !headerLines.isEmpty {
        options.setFormatOptionValue(headerLines.joined(separator: "\r\n") + "\r\n", forKey: "headers")
      }
      let audioRenderer = FSEqualizedAudioRenderer()
      self.renderer = audioRenderer
      let content = urlString.hasPrefix("file://")
        ? (URL(string: urlString)?.path ?? urlString)
        : urlString
      let player = FSPlayer(
        content: content,
        options: options,
        videoRendering: nil,
        audioRendering: audioRenderer
      )
      player.shouldAutoplay = false
      player.enableAccurateSeek(true)
      self.player = player
      self.pendingLoadResolve = resolve
      self.pendingLoadReject = reject
      self.installObservers(for: player, generation: generation)
      player.prepareToPlay()
      DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak self] in
        guard let self, generation == self.loadGeneration,
              let reject = self.pendingLoadReject else { return }
        self.pendingLoadResolve = nil
        self.pendingLoadReject = nil
        reject("aether_load_failed", "FSPlayer prepare timeout", nil)
      }
    }
  }

  @objc func pause(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { resolve(nil); return }
      self.desiredPlaying = false
      self.cancelFastCorrection()
      _ = self.readPosition()
      self.player?.pause()
      self.emitState("paused")
      resolve(nil)
    }
  }

  @objc func resume(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { resolve(nil); return }
      if self.currentState == "stopped" {
        resolve(nil)
        return
      }
      self.desiredPlaying = true
      self.player?.play()
      self.anchor(position: self.lastKnownPosition)
      self.emitState("playing")
      resolve(nil)
    }
  }

  @objc func stop(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { resolve(nil); return }
      self.desiredPlaying = false
      self.player?.stop()
      self.emitState("idle")
      resolve(nil)
    }
  }

  @objc func reset(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { resolve(nil); return }
      self.desiredPlaying = false
      self.loadGeneration += 1
      self.teardownPlayer()
      self.lastEmittedState = nil
      self.emitState("idle", force: true)
      resolve(nil)
    }
  }

  @objc func seekTo(
    _ position: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async { [weak self] in
      guard let self, let player = self.player else {
        resolve(position)
        return
      }
      if self.currentState == "stopped" {
        resolve(NSNumber(value: self.lastKnownPosition))
        return
      }
      self.seekGeneration += 1
      self.cancelFastCorrection()
      let seekGen = self.seekGeneration
      self.pendingSeekTarget = position.doubleValue
      self.pendingSeekResolve = resolve
      self.lastKnownPosition = position.doubleValue
      self.renderer?.resetSampleClock()
      self.sampleAnchorFrames = -1
      // 一次精准 seek 到位，只缓冲一次。不再先快速出声再二次微调：
      // 微调 seek 本身 flush 解码器，真机每次跳转都二次缓冲。
      // 精准超时 600ms 已在建项时设定，超时也只出声不重试。
      player.enableAccurateSeek(true)
      player.currentPlaybackTime = position.doubleValue
      let generation = self.loadGeneration
      DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
        guard let self, generation == self.loadGeneration,
              seekGen == self.seekGeneration,
              self.pendingSeekTarget != nil else { return }
        self.finishSeek()
      }
    }
  }

  @objc func setVolume(
    _ volume: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    currentVolume = volume.floatValue
    DispatchQueue.main.async { [weak self] in
      self?.player?.playbackVolume = volume.floatValue
    }
    resolve(nil)
  }

  @objc func setRate(
    _ rate: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    currentRate = rate.floatValue
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      _ = self.readPosition()
      self.player?.playbackRate = rate.floatValue
      self.anchor(position: self.lastKnownPosition)
    }
    resolve(nil)
  }

  @objc func getPosition(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async { [weak self] in
      resolve(NSNumber(value: self?.readPosition() ?? 0))
    }
  }

  @objc func getBufferedPosition(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async { [weak self] in
      guard let self, let player = self.player else {
        resolve(NSNumber(value: self?.lastKnownPosition ?? 0))
        return
      }
      let playable = player.playableDuration
      let duration = self.readDuration()
      if playable.isFinite, playable > 0 {
        resolve(NSNumber(value: duration > 0 ? min(playable, duration) : playable))
      } else if duration > 0 {
        resolve(NSNumber(value: duration))
      } else {
        resolve(NSNumber(value: self.lastKnownPosition))
      }
    }
  }

  @objc func getDuration(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async { [weak self] in
      resolve(NSNumber(value: self?.readDuration() ?? 0))
    }
  }

  @objc func getState(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve(currentState)
  }

  // Single publisher: AppDelegate owns the card. These stay as no-ops so
  // the JS double-write becomes a single write without touching JS.
  @objc func setOwnsAudioNowPlaying(
    _ enabled: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve(nil)
  }

  @objc func setNowPlayingIdentity(
    _ title: String,
    artist: String,
    artwork: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve(nil)
  }

  @objc func setNowPlayingInfo(
    _ info: [String: Any],
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve(nil)
  }
}
