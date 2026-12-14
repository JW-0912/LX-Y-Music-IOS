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
  var enabled = false
  var gainsDb: [Double] = Array(repeating: 0, count: 10)
  var states: [[BiquadState]] = []
  var coeffs: [[Double]] = []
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

  func rebuild() {
    let freqs: [Double] = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
    coeffs = []
    for (index, freq) in freqs.enumerated() {
      let gain = index < gainsDb.count ? gainsDb[index] : 0
      let a = pow(10.0, gain / 40.0)
      let w0 = 2.0 * Double.pi * min(freq, sampleRate * 0.45) / sampleRate
      let alpha = sin(w0) / (2.0 * 1.0)
      let cosW = cos(w0)
      let b0 = 1.0 + alpha * a
      let b1 = -2.0 * cosW
      let b2 = 1.0 - alpha * a
      let a0 = 1.0 + alpha / a
      let a1 = -2.0 * cosW
      let a2 = 1.0 - alpha / a
      coeffs.append([b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0])
    }
    states = Array(
      repeating: Array(repeating: BiquadState(), count: 10),
      count: max(1, channels)
    )
  }

  func process(_ stream: UnsafeMutablePointer<UInt8>, length: Int) {
    guard enabled, channels > 0 else { return }
    let frameBytes = channels * 2
    guard frameBytes > 0 else { return }
    let frames = length / frameBytes
    if states.count != channels { rebuild() }
    stream.withMemoryRebound(to: Int16.self, capacity: frames * channels) { samples in
      for frame in 0..<frames {
        for channel in 0..<channels {
          var value = Double(samples[frame * channels + channel]) / 32768.0
          for band in 0..<10 {
            if gainsDb[band] == 0 { continue }
            let c = coeffs[band]
            var s = states[channel][band]
            let out = c[0] * value + c[1] * s.x1 + c[2] * s.x2 - c[3] * s.y1 - c[4] * s.y2
            s.x2 = s.x1
            s.x1 = value
            s.y2 = s.y1
            s.y1 = out
            states[channel][band] = s
            value = out
          }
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
    context.rebuild()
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
    context.enabled = (eq?["enabled"] as? NSNumber)?.boolValue ?? false
    if let gains = eq?["gains"] as? [NSNumber] {
      context.gainsDb = gains.map { $0.doubleValue }
      while context.gainsDb.count < 10 { context.gainsDb.append(0) }
    }
    context.rebuild()
  }

  func isSupport(_ aSpec: FSAudioSpec!) throws {
    context.channels = max(1, Int(aSpec.channels))
    context.sampleRate = Double(aSpec.freq)
    context.originalCallback = aSpec.callback
    context.originalUserdata = aSpec.userdata
    context.rebuild()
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
  private var accurateRefineDone = true
  private var pendingSeekIsRefine = false
  private var lastCorrectionWall: Double = 0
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
      // 动态纠偏：样本真值与外推差多少，锚点每拍最多挪 30ms 向真值靠，
      // 只前进不后退，逐字整行同一真值，人声开口整行跳转逐字扫亮。
      if let truth = samplePosition(), truth.isFinite,
         abs(truth - extrapolated) <= 0.35 {
        // 纠偏按时间限速不按调用次数：调用越频挪得越快是抖动源。
        // 死区 4ms 内不动，增益 0.35，速率上限 40ms/秒、单拍上限 15ms。
        let now = CACurrentMediaTime()
        let dt = lastCorrectionWall > 0 ? now - lastCorrectionWall : 0.25
        if dt >= 0.05, abs(truth - extrapolated) > 0.004 {
          lastCorrectionWall = now
          let cap = min(0.015, max(0.002, dt * 0.04))
          let correction = max(-cap, min(cap, (truth - extrapolated) * 0.35))
          mediaAnchor += correction
          sampleAnchorPosition += correction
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
      if player.isPlaying() {
        // seek 在途的 playing 是旧流状态，不许拿旧位置重锚闪回旧行。
        if self.pendingSeekTarget == nil {
          self.anchor(position: self.audiblePosition(max(0, player.currentPlaybackTime)))
        }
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
      } else if self.currentState == "buffering" {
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
    let isRefine = pendingSeekIsRefine
    pendingSeekTarget = nil
    pendingSeekIsRefine = false
    let landed = player?.currentPlaybackTime ?? target
    let rawPosition = landed.isFinite && landed >= 0 ? landed : target
    // seek 落地重锚同样扣输出延迟，歌词从可听位置走不提前。
    let position = audiblePosition(rawPosition)
    anchor(position: position)
    if !isRefine {
      NotificationCenter.default.post(
        name: Notification.Name("LXCardWatchdogPoke"),
        object: nil,
        userInfo: ["reason": "seek-landed"]
      )
      sendEvent([
        "type": "seekLanded",
        "position": position,
        "duration": readDuration(),
      ])
      pendingSeekResolve?(NSNumber(value: position))
      pendingSeekResolve = nil
    }
    // 精准微调延后 settle：先出声听稳 0.9 秒再判偏差，偏差超 350ms
    // 且落点已缓冲够才微调一次；没缓冲够不微调，避免二次缓冲闪歌词。
    // 微调落地不发 seekLanded，歌词不重复重锚闪行。
    guard !accurateRefineDone, !isRefine else {
      accurateRefineDone = true
      player?.enableAccurateSeek(true)
      return
    }
    accurateRefineDone = true
    let seekGen = seekGeneration
    let generation = loadGeneration
    let landedWall = CACurrentMediaTime()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) { [weak self] in
      guard let self, generation == self.loadGeneration,
            seekGen == self.seekGeneration,
            self.pendingSeekTarget == nil,
            self.currentState == "playing",
            let player = self.player else { return }
      let expected = target + (CACurrentMediaTime() - landedWall) * Double(self.currentRate)
      guard abs(self.readPosition() - expected) > 0.35 else {
        player.enableAccurateSeek(true)
        return
      }
      let playable = player.playableDuration
      if playable.isFinite, playable > 0, playable < target + 1.0 {
        player.enableAccurateSeek(true)
        return
      }
      self.seekGeneration += 1
      let refineGen = self.seekGeneration
      self.pendingSeekTarget = target
      self.pendingSeekIsRefine = true
      self.renderer?.resetSampleClock()
      self.sampleAnchorFrames = -1
      player.enableAccurateSeek(true)
      player.currentPlaybackTime = target
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
        guard let self, generation == self.loadGeneration,
              refineGen == self.seekGeneration,
              self.pendingSeekTarget != nil else { return }
        self.finishSeek()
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
      let seekGen = self.seekGeneration
      self.pendingSeekTarget = position.doubleValue
      self.pendingSeekResolve = resolve
      self.accurateRefineDone = false
      self.pendingSeekIsRefine = false
      self.renderer?.resetSampleClock()
      self.sampleAnchorFrames = -1
      // 先出声后精准：首跳关精准快速落点出声，落定后偏差大再精准微调一次。
      player.enableAccurateSeek(false)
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
