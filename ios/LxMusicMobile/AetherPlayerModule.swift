// AetherPlayerModule.swift — DRAFT, NOT COMPILED, NOT VERIFIED IN CI
//
// AetherEngine-backed native player module for LX-Y Music (iOS), mirroring the
// method surface of the mpv MpvPlayerModule that lives in AppDelegate.mm
// (lines 7378-7811 at mpv-engine-ios-adapt @ 5619ca24), so the JS side only
// needs a mechanical rename (mpv -> aether) plus the new `seekLanded` event.
//
// Place in: ios/LxMusicMobile/AetherPlayerModule.swift
// Needs:    ios/LxMusicMobile/LxMusicMobile-Bridging-Header.h (this module's
//           file is Swift; the bridging header is for Swift -> Obj-C imports,
//           and AetherPlayerModuleBridge.m exposes the module to React Native)
//           + SPM package AetherEngine 7.79.1 (see SPM-AE.md)
//
// API grounding — every AetherEngine call below comes from the official docs
// read 2026-12-08 (main branch; README then showed 7.79.1, pin is 7.79.1 per user decision 2026-12-08):
//   docs/guide.md  "Loading" / "Transport" / "Reading the session state" /
//                  "Seeking" / "Time" / "Now Playing"
//   docs/api.md    "How a load ends", "Seek events", "Now Playing and the
//                  audio session", LoadOptions table (autoplay, volume)
// Anything marked UNVERIFIED below was NOT in those docs and must be settled
// by the first xcode-27 CI build, not by guessing.
//
// Design decisions (mirroring mpv behaviour where the app depends on it):
// - One engine per app: `try AetherEngine()` once, kept for the app lifetime
//   (guide: "One engine per app. Create it once and reuse it for every title").
// - Audio-only load: `LoadOptions(audioOnly: true, httpHeaders: ..., autoplay: ...)`.
// - Position: `clock.sourceTime` first (subtitle-grade PTS — the lyric clock
//   reads this), `clock.currentTime` (~10 Hz) as fallback. This replaces mpv's
//   audio-pts-first / time-pos-fallback pair.
// - Buffered bar: `clock.bufferedPosition / duration` (guide: Time section).
// - State mapping: AE `.seeking` emits NO state event (a seek in flight
//   is not buffering; the pre-seek state stays reported, and the landing
//   is signaled by seekEvents .landed - see handleState). AE `.ended` is TERMINAL: seek rejected, play() cannot
//   revive it — the module emits the mpv-shaped `ended` event and JS must
//   re-`load()` (i.e. startAetherPlayback) for the next track, exactly like
//   mpv's MPV_EVENT_END_FILE / EOF path.
// - Selector contract: promise methods take the resolver as an UNLABELLED
//   first parameter (`func pause(_ resolve: ..., rejecter: ...)`), so the
//   Obj-C selector is `pause:rejecter:` — exactly what
//   AetherPlayerModuleBridge.m declares. A labelled first `resolver:` would
//   expose `pauseWithResolver:rejecter:` instead and the bridge would not link.

//   `seekEvents` when the outcome is `.landed(renderedTime:)`. The lyric
//   clock re-anchors directly on it instead of waiting for the 200 ms retry
//   chain (see LYRIC-WIRING.md). No mpv equivalent existed.
// - `load()` throws CancellationError when a newer load supersedes it: that is
//   NOT a failure (api.md "How a load ends") — the wrapper swallows it and
//   resolves, the newer load owns the session.
// - Volume: `engine.volume` (Float), 0.0-1.0, a write before a session exists is
//   remembered and applied at load (api.md). Same 0-1 scale as mpv.
// - Rate: `engine.setRate(_:)` (Float), clamped to maxSupportedRate (3x audio-only).
// - NO equalizer: AetherEngine has none (verified: full API search). The mpv
//   af-filter equalizer code is dropped, not ported. User does not use EQ.
// - Now Playing: the module does NOT set `ownsAudioNowPlaying` and does NOT
//   call `setNowPlayingInfo` by default. LX-Y already owns Now Playing
//   (its own nowPlaying.ts / remoteCommand.ts write MPNowPlayingInfoCenter and
//   register remote commands); a second owner would fight over the same
//   shared center. api.md: on the FFmpeg audio host, without the flag "the
//   host drives Now Playing through the shared centers" — which is what LX-Y
//   already does. There is a `setOwnsAudioNowPlaying` escape hatch below,
//   default OFF, for the later decision (see PORT-PLAN.md open question Q4).
// - JS polls position (getPosition), same as mpv: the module does NOT push a
//   10 Hz position event; the 4 Hz fast path / 100 ms slow calibration in
//   playProgress.ts keep polling.

import AetherEngine
import Combine
import Foundation
import MediaPlayer
import UIKit

@objc(AetherPlayerModule)
final class AetherPlayerModule: RCTEventEmitter {

  // MARK: - State (mirrors MpvPlayerModule's cached fields)

  private var engine: AetherEngine?
  private var cancellables = Set<AnyCancellable>()
  private var subscriptionsInstalled = false

  private var currentState = "idle"
  private var currentURL: String?
  private var hasListeners = false
  private var fileLoaded = false
  private var lastKnownPosition: Double = 0
  private var lastKnownDuration: Double = 0
  private var currentVolume: Float = 1.0
  private var currentRate: Float = 1.0
  private var lastEmittedState: String?
  private var loadGeneration = 0
  // 播放意图：openStream(autoplay)/resume 置 true，JS pause/stop/reset、
  // 遥控 pause、ended/error 清除。切歌（手动/自然下一首）load 后 AE 状态
  // 偶发落 .paused 且不再自恢复（真机自检 engine=paused/playing=N，用户
  // 没按暂停、卡片/灵动岛被系统撤下）：意图仍在播而状态 paused 时拉回 play。
  private var desiredPlaying = false
  private var pausedRecoveryGeneration = -1
  private var remoteIntentObserver: NSObjectProtocol?
  private var watchdogRecoverObserver: NSObjectProtocol?
  private var nowPlayingGeneration = 0
  private var nowPlayingArtworkURL: String?
  private var nowPlayingArtwork: MPMediaItemArtwork?
  private var nowPlayingArtworkLoadingURL: String?
  private var nowPlayingTitle = ""
  private var nowPlayingArtist = ""
  // 供 AppDelegate 的「媒体卡片自检」读取 AE 侧状态（无 Mac 抓日志时的唯一诊断入口）
  private static weak var shared: AetherPlayerModule?

  override init() {
    super.init()
    AetherPlayerModule.shared = self
    // 遥控 play/pause 由 AE 会话直接执行、不经 JS：AppDelegate 转发意图，
    // 否则自愈会把用户遥控暂停又拉回播放。
    remoteIntentObserver = NotificationCenter.default.addObserver(
      forName: Notification.Name("LXAetherRemoteIntent"), object: nil, queue: .main
    ) { [weak self] note in
      guard let self, let playing = note.userInfo?["playing"] as? Bool else { return }
      MainActor.assumeIsolated { self.desiredPlaying = playing }
    }
    // 统一卡片看门狗（AppDelegate）发现「意图在播但引擎持续 paused ≥2s」
    // 时发此通知：load 后那次一次性拉回（recoverPausedAfterLoad）覆盖不了
    // 播几首后中途落 paused 的形态，这里不限代数、由看门狗节流（5s）。
    // 用户真暂停已清 desiredPlaying，不会误拉。
    watchdogRecoverObserver = NotificationCenter.default.addObserver(
      forName: Notification.Name("LXAetherWatchdogRecover"), object: nil, queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      MainActor.assumeIsolated {
        guard self.desiredPlaying, let engine = self.engine,
              case .paused = engine.state else { return }
        engine.play()
        engine.claimNowPlaying()
        self.restageNowPlayingIdentity()
      }
    }
  }

  // AE 侧卡片状态快照：卡片（灵动岛/控制中心/锁屏）在 AE 期间由本模块的会话提供，
  // AppDelegate 的自检数据看不到这一侧。放几首后卡片变空（无歌名/封面/进度）时，
  // 用它区分是「身份没暂存」「会话没认领」还是「引擎状态异常」。
  @objc static func diagnosticSnapshot() -> [String: Any] {
    MainActor.assumeIsolated {
      guard let module = AetherPlayerModule.shared else {
        return ["engineCreated": false]
      }
      var out: [String: Any] = ["engineCreated": true]
      if let engine = module.engine {
        out["engineState"] = module.mapState(engine.state)
        out["ownsNowPlaying"] = engine.ownsAudioNowPlaying
        out["ownsSoftwareNowPlaying"] = engine.ownsSoftwareNowPlaying
      }
      // 播放意图出口：统一卡片看门狗据此区分「用户暂停」与「意图在播
      // 却落 paused」，后者要拉回播放并重发卡片。
      out["desiredPlaying"] = module.desiredPlaying
      out["titleStaged"] = !module.nowPlayingTitle.isEmpty
      out["artworkStaged"] = module.nowPlayingArtwork != nil
      out["artworkLoading"] = module.nowPlayingArtworkLoadingURL != nil
      return out
    }
  }

  // MARK: - RCTEventEmitter

  override static func requiresMainQueueSetup() -> Bool { true }

  override func supportedEvents() -> [String]! {
    ["aether-player-event"]
  }

  override func startObserving() { hasListeners = true }
  override func stopObserving() { hasListeners = false }

  private func sendAetherEvent(_ body: [String: Any]) {
    guard hasListeners else { return }
    sendEvent(withName: "aether-player-event", body: body)
  }

  // MARK: - Engine lifecycle

  /// Creates the single app-lifetime engine on first use. Throws if the
  /// engine cannot be created (first `AetherEngine()` logs the FFmpeg line
  /// `[FFmpeg] libavcodec 62.28.102, ...` — expected, see aether-verification.md).
  @MainActor private func ensureEngine() throws -> AetherEngine {
    if let engine { return engine }
    let created = try AetherEngine()
    // AE 7.79.1: `AetherEngine()` init is main-actor-isolated (confirmed by
    // CI 2026-12-08). This function is @MainActor; both call sites already
    // hop to @MainActor (openStream, setOwnsAudioNowPlaying).
    created.logTag = "lx-y-aether" // AE 7.79.1: `logTag` exists (CI 2026-12-08 only complained about actor isolation, not the property).
    // 遥控/卡片归 AE 会话：不开 ownsAudioNowPlaying 时 AE 的 AVPlayer
    // Now Playing 会话照样占卡片，但 remote commands 没绑到该会话，
    // 锁屏/控制中心按钮灰、状态错（2026-12-13 真机）。必须 load 前设置，
    // 引擎创建即开。AppDelegate 只写歌词行信息，不再抢遥控。
    created.ownsAudioNowPlaying = true
    // 裸 FLAC 走 AE 软件解码宿主（无 AVPlayer 会话），卡片归
    // ownsSoftwareNowPlaying 管：只开 ownsAudioNowPlaying 时身份暂存了
    // 却没人发布，控制中心/锁屏一直「未在播放」（真机实证）。
    // 两条 audioOnly 路径（AVPlayer 宿主 / 软件宿主）都开，load 时
    // AE 按实际路由选发布者。
    created.ownsSoftwareNowPlaying = true
    // 必须注册上下首：不注册 AE 默认显示快退/快进 10 秒（remoteSkipInterval），
    // 注册后 AE 自动禁用 skip pair、卡片显示上下首。命令经 LXRemoteCommand
    // 通知投递 JS 队列（next/previous 分支），与 AppDelegate 旧入口同链。
    created.setNowPlayingTrackCommands(next: {
      NotificationCenter.default.post(name: Notification.Name("LXRemoteCommand"), object: nil, userInfo: ["command": "next"])
    }, previous: {
      NotificationCenter.default.post(name: Notification.Name("LXRemoteCommand"), object: nil, userInfo: ["command": "previous"])
    })
    engine = created
    installSubscriptions(created)
    return created
  }

  @MainActor private func installSubscriptions(_ engine: AetherEngine) {
    guard !subscriptionsInstalled else { return }
    subscriptionsInstalled = true

    // State -> mpv-shaped state/ended/error events.
    engine.$state
      .receive(on: DispatchQueue.main)
      .sink { [weak self] state in self?.handleState(state) }
      .store(in: &cancellables)

    // Buffering: $playbackPhase .rebuffering surfaces as "buffering" even
    // while $state stays .playing (mpv did this via paused-for-cache).
    engine.$playbackPhase
      .receive(on: DispatchQueue.main)
      .sink { [weak self] phase in
        guard let self else { return }
        if case .rebuffering = phase {
          self.emitStateIfChanged("buffering")
        } else if self.currentState == "buffering" {
          // Rebuffering ended: re-derive from $state on next state event;
          // also refresh immediately from the cached state value.
          // Delivered on the main queue via receive(on: .main), so the
          // main actor is already held when this sink runs.
          let liveState = MainActor.assumeIsolated { engine.state }
          self.emitStateIfChanged(self.mapState(liveState))
        }
      }
      .store(in: &cancellables)

    // Seek landing: the lyric clock's direct re-anchor signal.
    // SeekEvent is a struct: id, origin, target, departure, outcome
    // (SeekEvent.Outcome: .began / .landed(renderedTime:) / .stalled /
    // .superseded / .rejected(SeekEvent.Rejection)), isTerminal.
    // (api.md "Seek events", read 2026-12-08.)
    engine.seekEvents
      .receive(on: DispatchQueue.main)
      .sink { [weak self] event in
        guard let self else { return }
        if case .landed(let renderedTime) = event.outcome {
          self.lastKnownPosition = renderedTime
          // seek 不产生 state 生命周期事件：单独通知卡片看门狗立即复核
          // 已播基线/速率/命令，不等 3s 节拍。
          NotificationCenter.default.post(
            name: Notification.Name("LXCardWatchdogPoke"), object: nil,
            userInfo: ["reason": "seek-landed"]
          )
          self.sendAetherEvent([
            "type": "seekLanded",
            "position": renderedTime,
            "duration": self.lastKnownDuration,
          ])
        }
        // .stalled / .superseded / .rejected: no event. The JS-side seek
        // window (2 s) + 200 ms retry chain in playProgress.ts keeps the
        // progress bar frozen and re-anchors when the seek finally lands
        // or the window expires — same as the mpv path.
      }
      .store(in: &cancellables)
  }

  // MARK: - State mapping

  /// AE state -> mpv-shaped state string (the JS union is
  /// 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'stopped').
  /// AE 7.79.1: the state enum is the module-level `PlaybackState`
  /// (PlayerState.swift — NOT nested in the AetherEngine class; CI
  /// 2026-12-10: 'PlaybackState' is not a member type of class
  /// 'AetherEngine.AetherEngine'). Case names
  /// (.idle/.loading/...) are per the AE docs.
  private func mapState(_ state: PlaybackState) -> String {
    switch state {
    case .idle: return "idle"
    case .loading: return "loading"
    case .playing: return "playing"
    case .paused: return "paused"
    case .seeking: return "buffering" // unreachable via handleState (seeking emits no event); defensive fallback only
    case .ended: return "stopped"    // terminal: JS must load() again for the next track
    case .error: return "paused"     // mirrors mpv: error emits state "paused" + an error event
    }
  }

  // AE 播放时 TrackPlayer 已 reset，不再产生 LXTrackPlayerLifecycle 事件，
  // AppDelegate 的 LXNowPlayingEnginePlaying 恒为 NO：看门狗每 3s 用这个假
  // 真值把卡片纠正成暂停，JS 探针再纠回播放，灵动岛/控制中心状态来回翻。
  // AE 状态变化时发同一通知喂真值（不带 position/rate，避免用陈旧位置重锚
  // 歌词时钟；AppDelegate 对无 position 的 state 只更新真值与时钟冻结标志）。
  private func postLifecycleState(_ state: String) {
    NotificationCenter.default.post(
      name: Notification.Name("LXTrackPlayerLifecycle"),
      object: nil,
      userInfo: ["event": "state", "state": state, "source": "aether"]
    )
  }

  private func emitStateIfChanged(_ state: String) {
    guard state != lastEmittedState else { return }
    lastEmittedState = state
    currentState = state
    postLifecycleState(state)
    sendAetherEvent([
      "type": "state",
      "state": state,
      "position": lastKnownPosition,
      "duration": lastKnownDuration,
    ])
  }

  // 切歌 load 后状态落 paused 的自愈：每代 load 只拉回一次，延迟复核
  // 避开 load 内部的瞬时 paused；用户暂停（JS/遥控）已清意图，不会误拉。
  private func recoverPausedAfterLoad() {
    let generation = loadGeneration
    guard desiredPlaying, pausedRecoveryGeneration != generation else { return }
    pausedRecoveryGeneration = generation
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
      guard let self, self.desiredPlaying, self.loadGeneration == generation else { return }
      MainActor.assumeIsolated {
        guard let engine = self.engine, case .paused = engine.state else { return }
        engine.play()
        engine.claimNowPlaying()
        self.restageNowPlayingIdentity()
      }
    }
  }

  private func handleState(_ state: PlaybackState) {
    switch state {
    case .loading:
      fileLoaded = false
      lastEmittedState = nil
      currentState = "loading"
      postLifecycleState("loading")
      sendAetherEvent([
        "type": "state", "state": "loading",
        "position": lastKnownPosition, "duration": lastKnownDuration,
      ])
    case .playing, .paused:
      fileLoaded = true
      emitStateIfChanged(mapState(state))
      // 暂停时 AE 的 AVPlayer Now Playing 会话会被系统撤下（灵动岛直接消失、
      // 控制中心变「未在播放」），而 AppDelegate 手写中心与它抢同一张卡。
      // 每次播放/暂停都把已暂存身份重喂 AE 会话，暂停态也保留卡片。
      MainActor.assumeIsolated { self.engine?.claimNowPlaying(); self.restageNowPlayingIdentity() }
      if case .paused = state { self.recoverPausedAfterLoad() }
  case .seeking:
      // A seek in flight is NOT buffering. Mapping .seeking to "buffering"
      // made every seek run the full network-buffering cascade on the JS
      // side (lyric ticker freeze via waiting->pause, buffer watchdog,
      
    // pull-back second seek, progress snap-back). Emit nothing: the
      // pre-seek state (playing/paused) stays reported, the landing is
      // signaled by seekEvents .landed, and real rebuffering still
      // surfaces via $playbackPhase .rebuffering -> "buffering".
      fileLoaded = true
      case .ended:
      desiredPlaying = false
      fileLoaded = false
      lastEmittedState = nil
      currentState = "stopped"
      postLifecycleState("stopped")
      // Position at the end is the duration; mpv reported lastKnownPosition.
      lastKnownPosition = lastKnownDuration > 0 ? lastKnownDuration : lastKnownPosition
      sendAetherEvent([
        "type": "ended", "state": "stopped",
        "position": lastKnownPosition, "duration": lastKnownDuration,
        "success": true,
      ])
    case .error(let message):
      desiredPlaying = false
      fileLoaded = false
      lastEmittedState = nil
      currentState = "paused"
      postLifecycleState("paused")
      sendAetherEvent([
        "type": "error", "message": message, "state": "paused",
        "position": lastKnownPosition, "duration": lastKnownDuration,
      ])
    case .idle:
      fileLoaded = false
      emitStateIfChanged("idle")
    }
  }

  // MARK: - Position (lyric clock reads this)

  /// Current audible position: sourceTime first (subtitle-grade PTS),
  /// currentTime (~10 Hz) as fallback. Mirrors mpv's audio-pts-first /
  /// time-pos-fallback pair. Returns lastKnownPosition when nothing is
  /// loaded yet — never a stale jump, never NaN.
  @MainActor private func readPosition() -> Double {
    guard let engine else { return lastKnownPosition }
    let source = engine.clock.sourceTime
    if source.isFinite && source >= 0 {
      lastKnownPosition = source
      return source
    }
    let current = engine.clock.currentTime
    if current.isFinite && current >= 0 {
      lastKnownPosition = current
      return current
    }
    return lastKnownPosition
  }

  @MainActor private func readDuration() -> Double {
    guard let engine else { return lastKnownDuration }
    let duration = engine.duration
    if duration.isFinite && duration > 0 {
      lastKnownDuration = duration
      return duration
    }
    return lastKnownDuration
  }

  // MARK: - Bridge methods (names mirror MpvPlayerModule 1:1)

  /// openStream(url, headers, volume, rate, autoplay)
  /// mpv parity: destroys any previous session first, resets position /
  /// duration to 0, resolves when the load is accepted (NOT when playback
  /// starts — load() returns once the session is ready).
  /// Resume position: passed as load(startPosition:) — no post-load seek
  /// needed (unlike mpv, which opened then seeked).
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
    Task { @MainActor in
      let generation = self.loadGeneration + 1
      self.loadGeneration = generation
      self.lastKnownPosition = 0
      self.lastKnownDuration = 0
      self.lastEmittedState = nil
      self.currentState = "loading"
      self.currentVolume = volume.floatValue
      self.currentRate = rate.floatValue
      self.desiredPlaying = autoplay.boolValue

      let engine: AetherEngine
      do {
        engine = try self.ensureEngine()
      } catch {
        self.currentState = "idle"
        reject("aether_create_failed", "Failed to create AetherEngine: \(error)", error)
        return
      }

      // 不显式 stop()：stop 拆 NowPlaying 会话，切歌时灵动岛缩回再
      // 弹出。load() 本就替换旧会话（在途旧 load 被取消，见下方
      // CancellationError 处理）。
      self.currentURL = urlString
      engine.volume = volume.floatValue

      guard let url = URL(string: urlString) else {
        self.currentState = "idle"
        reject("aether_invalid_url", "Invalid URL: \(urlString)", nil)
        return
      }

      // UNVERIFIED (combined call): each piece is documented — load(url:),
      // load(url:startPosition:), load(url:options: .init(audioOnly:,
      // httpHeaders:, autoplay:)) — but the three-argument combined form
      // load(url:startPosition:options:) was not seen verbatim in the docs.
            // CI 2026-12-10: the combined load(url:startPosition:options:) form
      // is accepted; LoadOptions' memberwise init wants httpHeaders
      // before audioOnly (declaration order in AE's PlayerState.swift).
      let resumeAt: Double? = startPosition.doubleValue > 0 ? startPosition.doubleValue : nil
      // 注意：forwardBufferSegments / retainsSessionCacheAfterStop 对
      // audioOnly 裸音频路径不生效（该路径无 segment producer，#55
      // 实测 seek 窗口外仍要新开 Range + FLAC 二分探针、静默数秒），
      // 不要再在这里加。整首缓存由 JS 侧实现：aetherPlayer.ts 后台
      // 下载整首到本地缓存文件，下载完成后 seek 切本地 file:// 源，
      // 本地文件 seek 即时（对齐原作者 AVPlayer 全曲缓存的拖动体验）。
      let options = LoadOptions(
        httpHeaders: headers,
        audioOnly: true,
        autoplay: autoplay.boolValue
      )
      do {
        try await engine.load(
          url: url,
          startPosition: resumeAt,
          options: options
        )
        if generation != self.loadGeneration { return } // superseded by a newer openStream
        self.fileLoaded = true
        self.currentRate = rate.floatValue
        engine.setRate(rate.floatValue)
        if autoplay.boolValue, case .paused = engine.state { engine.play() }
        resolve(nil)
      } catch is CancellationError {
        // Superseded by a newer load() or stop(): not a failure, the
        // successor owns the session. Resolve silently (api.md).
        if generation == self.loadGeneration { resolve(nil) }
      } catch {
        if generation != self.loadGeneration { return }
        self.fileLoaded = false
        self.currentState = "idle"
        // The failure is ALSO published as $state .error; JS counts the
        // promise rejection once and lets the state event follow (api.md:
        // "count a failure once"). resourceLoader falls back to TrackPlayer.
        reject("aether_load_failed", "\(error)", error)
      }
    }
  }

  @objc func pause(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    Task { @MainActor in
      self.desiredPlaying = false
      self.engine?.pause()
      resolve(nil)
    }
  }

  @objc func resume(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    Task { @MainActor in
      // .ended is terminal: play() cannot revive it (api.md). If the engine
      // is ended, resume is a no-op here — JS must startAetherPlayback
      // (load again) for the next track; the ended event already fired.
      if let engine = self.engine, case .ended = engine.state {
        resolve(nil)
        return
      }
      self.desiredPlaying = true
      self.engine?.play()
      resolve(nil)
    }
  }

  @objc func stop(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    Task { @MainActor in
      // stop() tears the session down to .idle and clears the Now Playing
      // card (api.md). mpv's stop kept the handle; AE has no equivalent —
      // both stop and reset end at stop() here, JS-side state differs.
      self.desiredPlaying = false
      self.engine?.stop()
      resolve(nil)
    }
  }

  @objc func reset(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    Task { @MainActor in
      self.desiredPlaying = false
      self.engine?.stop()
      self.loadGeneration += 1 // invalidate any in-flight load()
      self.fileLoaded = false
      self.lastEmittedState = nil
      self.currentState = "idle"
      self.currentURL = nil
      resolve(nil)
    }
  }

  @objc func seekTo(
    _ position: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    Task { @MainActor in
      guard let engine = self.engine else {
        resolve(position)
        return
      }
      if case .ended = engine.state {
        // Terminal: seek is rejected by the engine. Resolve with the last
        // known position so JS's seek guard does not treat this as a new
        // target; the ended event already told JS to load the next track.
        resolve(NSNumber(value: self.lastKnownPosition))
        return
      }
      do {
        // await seek(to:) returns when the seek lands; a seek during
        // .loading is stashed and replayed by the engine (api.md #178).
        try await engine.seek(to: position.doubleValue)
        resolve(position)
      } catch is CancellationError {
        // Superseded by a newer seek/load: not a failure.
        resolve(position)
      } catch {
        reject("aether_seek_failed", "\(error)", error)
      }
    }
  }

  @objc func setVolume(
    _ volume: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    // volume 0.0-1.0, not clamped; a write before a session exists is
    // remembered and applied at load (api.md) — so this works even when
    // nothing is loaded yet, same as mpv remembering currentVolume.
    currentVolume = volume.floatValue
    if let engine {
      // volume is @MainActor-isolated in AE 7.79.1 (CI 2026-12-10).
      Task { @MainActor in
        engine.volume = volume.floatValue
      }
    }
    resolve(nil)
  }

  @objc func setRate(
    _ rate: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    // setRate clamps to maxSupportedRate (3x audio-only). While paused, a
    // non-zero rate does not resume; it becomes the rate the next play()
    // starts at (api.md #730) — same as mpv's speed property.
    currentRate = rate.floatValue
    if let engine {
      // setRate is @MainActor-isolated in AE 7.79.1 (CI 2026-12-10).
      Task { @MainActor in
        engine.setRate(rate.floatValue)
      }
    }
    resolve(nil)
  }

  @objc func getPosition(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    // CI 2026-12-10: clock.sourceTime / currentTime (and clock itself)
    // ARE main-actor isolated in AE 7.79.1 — the @MainActor Task hop
    // here and the @MainActor on readPosition()/readDuration() are
    // required, not just safe.
    Task { @MainActor in
      resolve(NSNumber(value: self.readPosition()))
    }
  }

  @objc func getBufferedPosition(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    Task { @MainActor in
      guard let engine = self.engine else {
        resolve(NSNumber(value: self.lastKnownPosition))
        return
      }
      // Buffer bar = bufferedPosition / duration (guide: Time section).
      // Clamp to duration, mirroring the mpv controller's Math.min.
      let buffered = engine.clock.bufferedPosition
      let duration = self.readDuration()
      if buffered.isFinite && buffered > 0 {
        resolve(NSNumber(value: duration > 0 ? min(buffered, duration) : buffered))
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
    Task { @MainActor in
      resolve(NSNumber(value: self.readDuration()))
    }
  }

  @objc func getState(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    Task { @MainActor in
      // Prefer the live engine state over the cached string; fall back to
      // the cache when no engine exists yet.
      if let engine = self.engine {
        resolve(self.mapState(engine.state))
      } else {
        resolve(self.currentState)
      }
    }
  }

  // MARK: - Now Playing opt-in (OFF by default — see header comment)

  /// Turns AE's own Now Playing ownership on/off. Default OFF: LX-Y's own
  /// nowPlaying.ts / remoteCommand.ts already own the shared center.
  /// Only call after the "who owns Now Playing" decision (PORT-PLAN Q4).
  /// Must be set before load() to take effect (guide: Now Playing).
  @objc func setOwnsAudioNowPlaying(
    _ enabled: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    Task { @MainActor in
      guard let engine = try? self.ensureEngine() else {
        reject("aether_create_failed", "Failed to create AetherEngine", nil)
        return
      }
      engine.ownsAudioNowPlaying = enabled.boolValue
      resolve(nil)
    }
  }

  @MainActor private func restageNowPlayingIdentity() {
    guard let engine, !nowPlayingTitle.isEmpty else { return }
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: nowPlayingTitle,
      MPMediaItemPropertyArtist: nowPlayingArtist,
    ]
    if let nowPlayingArtwork {
      info[MPMediaItemPropertyArtwork] = nowPlayingArtwork
    }
    engine.setNowPlayingInfo(info)
  }

  // Stage the same identity JS writes to MPNowPlayingInfoCenter into AE, so
  // AE's own AVPlayer Now Playing session (Dynamic Island / lock screen)
  // shows title/artist/artwork instead of a blank card. Text is staged
  // first; artwork is downloaded and staged again when it arrives.
  @objc func setNowPlayingIdentity(
    _ title: String,
    artist: String,
    artwork: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    Task { @MainActor in
      let sameTitle = title == self.nowPlayingTitle
      // 新曲目没有封面时，不能沿用上一首的 artwork，也必须使上一首
      // 尚未完成的异步下载失效；否则旧封面可能在新曲目期间覆盖回来。
      if artwork.isEmpty && !sameTitle {
        self.nowPlayingGeneration += 1
        self.nowPlayingArtworkURL = nil
        self.nowPlayingArtwork = nil
        self.nowPlayingArtworkLoadingURL = nil
      }
      // 逐行歌词更新每行都带同一 artwork URL：只有 URL 真正变化才
      // 递增世代；同 URL 已缓存或下载中直接复用。
      let artworkChanged = !artwork.isEmpty
        && artwork != self.nowPlayingArtworkURL
        && artwork != self.nowPlayingArtworkLoadingURL
      if artworkChanged { self.nowPlayingGeneration += 1 }
      let generation = self.nowPlayingGeneration
      self.nowPlayingTitle = title
      self.nowPlayingArtist = artist
      let engine: AetherEngine
      do {
        engine = try self.ensureEngine()
      } catch {
        reject("AETHER_NOW_PLAYING_FAILED", "setNowPlayingIdentity failed", error)
        return
      }
      var info: [String: Any] = [
        MPMediaItemPropertyTitle: title,
        MPMediaItemPropertyArtist: artist,
      ]
      if ((artwork.isEmpty && sameTitle) || artwork == self.nowPlayingArtworkURL),
         let cachedArtwork = self.nowPlayingArtwork {
        info[MPMediaItemPropertyArtwork] = cachedArtwork
        engine.setNowPlayingInfo(info)
        resolve(nil)
        return
      }
      // 新封面未下好前用上一首封面顶着，不发无封面版（否则灵动岛
      // 先闪系统音频图标、封面到了再换）。下载完成下方自然替换；
      // 下载失败清在途标记，下一行元数据发布重试，占位多留一会儿。
      if let placeholder = self.nowPlayingArtwork {
        info[MPMediaItemPropertyArtwork] = placeholder
      }
      engine.setNowPlayingInfo(info)
      resolve(nil)
      // 同 URL 下载已在途：等它完成暂存，不要重复下载/取消
      guard artworkChanged, let artworkURL = URL(string: artwork) else { return }
      self.nowPlayingArtworkLoadingURL = artwork
      var request = URLRequest(url: artworkURL)
      request.setValue(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        forHTTPHeaderField: "User-Agent"
      )
      let downloaded = try? await URLSession.shared.data(for: request)
      // 下载失败/图片无效：清掉在途标记，下一行歌词更新会重试（旧逻辑失败
      // 后无任何重试入口，封面整首缺失）
      guard generation == self.nowPlayingGeneration else { return }
      self.nowPlayingArtworkLoadingURL = nil
      guard let (data, _) = downloaded, let image = UIImage(data: data) else { return }
      let artworkItem = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
      self.nowPlayingArtworkURL = artwork
      self.nowPlayingArtwork = artworkItem
      // 用最新暂存的标题/歌手（下载期间歌词已换行，info 里的是旧行）
      var updatedInfo: [String: Any] = [
        MPMediaItemPropertyTitle: self.nowPlayingTitle,
        MPMediaItemPropertyArtist: self.nowPlayingArtist,
        MPMediaItemPropertyArtwork: artworkItem,
      ]
      engine.setNowPlayingInfo(updatedInfo)
    }
  }

  /// Stages title/artist/album (+artwork) identity for whichever route
  /// load() picks. Elapsed, rate and duration come from the engine — do
  /// NOT stage them (api.md). Pass an empty dictionary to clear.
  /// NOT called by the JS draft: only wired up if Q4 decides AE owns Now
  /// Playing. Signature of the dictionary per guide/api.md example:
  /// `[MPMediaItemPropertyTitle: title, ...]` — the exact Swift parameter
  /// type (`[String: Any]`) is UNVERIFIED and must be confirmed in CI.
  @objc func setNowPlayingInfo(
    _ info: [String: Any],
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    Task { @MainActor in
      guard let engine = self.engine else {
        resolve(nil)
        return
      }
      // UNVERIFIED: exact setNowPlayingInfo parameter type. The docs show
      // a dictionary literal with MPMediaItemProperty* keys; if CI says the
      // parameter is [MPMediaItemProperty: Any] (or similar), convert here.
      engine.setNowPlayingInfo(info)
      resolve(nil)
    }
  }
}
