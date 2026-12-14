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

  func play() { inner.play() }
  func pause() { inner.pause() }
  func flush() { inner.flush() }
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
    let raw = audiblePosition(player.currentPlaybackTime)
    if currentState == "playing", wallAnchor > 0 {
      let extrapolated = mediaAnchor + (CACurrentMediaTime() - wallAnchor) * Double(currentRate)
      if raw.isFinite, raw >= 0, abs(raw - extrapolated) > 0.35 {
        anchor(position: raw)
        return raw
      }
      // 只前进不后退：外推与锚点抖动不许歌词回跳。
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
        self.anchor(position: self.audiblePosition(max(0, player.currentPlaybackTime)))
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
      self?.finishSeek()
    }
    observe("FSPlayerDidSeekCompleteNotification") { [weak self] _ in
      self?.finishSeek()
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

  private func finishSeek() {
    guard let target = pendingSeekTarget else { return }
    pendingSeekTarget = nil
    let landed = player?.currentPlaybackTime ?? target
    let rawPosition = landed.isFinite && landed >= 0 ? landed : target
    // seek 落地重锚同样扣输出延迟，歌词从可听位置走不提前。
    let position = audiblePosition(rawPosition)
    anchor(position: position)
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
      options.setPlayerOptionIntValue(1500, forKey: "accurate-seek-timeout")
      // 纯音频低门槛起播：FS 默认是视频向参数（packet-buffering 开、
      // min-frames 50000、探针走 FFmpeg 大默认值），同样的 FLAC 在
      // AVPlayer 边下边播不用等，FS 却要攒够才出声。逐项压低：
      // packet-buffering 关，卡顿后有包即出声不等攒满；
      // min-frames 5（FLAC 一帧约 93ms，约半秒预读即停）；
      // 高水位 next/last 从 1000/5000ms 压到 300/1000ms 早唤醒读线程；
      // vn/sn/nodisp 关视频字幕轨，不探不用不解。
      options.setPlayerOptionIntValue(0, forKey: "packet-buffering")
      options.setPlayerOptionIntValue(5, forKey: "min-frames")
      options.setPlayerOptionIntValue(300, forKey: "next-high-water-mark-ms")
      options.setPlayerOptionIntValue(1000, forKey: "last-high-water-mark-ms")
      options.setPlayerOptionIntValue(1, forKey: "vn")
      options.setPlayerOptionIntValue(1, forKey: "sn")
      options.setPlayerOptionIntValue(1, forKey: "nodisp")
      // 建项不做精确时长解析（LX-FMusic 同手）：探针压到 256KB、
      // 分析时长压到 0.5 秒，FLAC 头部信息足够定流，不等探满。
      options.setFormatOptionIntValue(262144, forKey: "probesize")
      options.setFormatOptionIntValue(500000, forKey: "analyzeduration")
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
      // 无起始偏移时让 FS prepared 即自起播，不等通知回主队列再 play；
      // 有偏移要先 seek 落位，保持手动 play 防从头闪播一瞬。
      player.shouldAutoplay = autoplay.boolValue && startPosition.doubleValue <= 0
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
      self.pendingSeekTarget = position.doubleValue
      self.pendingSeekResolve = resolve
      player.enableAccurateSeek(true)
      player.currentPlaybackTime = position.doubleValue
      let generation = self.loadGeneration
      DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
        guard let self, generation == self.loadGeneration,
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
