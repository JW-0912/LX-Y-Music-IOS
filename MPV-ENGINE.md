# LX-Y Music iOS mpv 播放内核

把 iOS 的播放从 AVPlayer（react-native-track-player）换成 libmpv，
解决 flac 及以上音质拖动进度条、点歌词跳转后实际播放位置和歌词对不上的问题。
mpv 用 `seek <秒> absolute+exact` + `hr-seek=yes` 精确 seek。

## 改了什么

- `ios/Vendor/MPVKit/MPVKit.podspec`（新增）：MPVKit 1.0.0（mpv v0.41.0，
  LGPL 非 GPL 构建）的 28 个预编译 XCFramework，pod install 时由 Podfile
  下载（带 sha256 校验），不进仓库。
- `ios/Podfile`：加 `lx_fetch_mpvkit_xcframeworks`（下载并校验 28 个 XCFramework）
  与 `pod 'MPVKit', :path => './Vendor/MPVKit'`。
- `ios/LxMusicMobile/AppDelegate.mm`：追加 `MpvPlayerModule`（RCTEventEmitter），
  用 libmpv C API 实现 openStream / pause / resume / stop / reset / seekTo /
  setVolume / setRate / getPosition / getBufferedPosition / getDuration / getState，
  事件 `mpv-player-event`（state / ended / error）。`#if LX_HAS_LIBMPV` 保护，
  没装 MPVKit 时不编译。
- `src/utils/nativeModules/mpvPlayer.ts`（新增）：JS 桥接，照 streamingFlac.ts 的结构。
- `src/plugins/player/mpvPlayer.ts`（新增）：播放控制器，照 nativeFlac.ts 的接口形状。
- `src/plugins/player/engine/drivers/mpvDriver.ts`（新增）：把 mpv 事件转到统一事件总线。
- `src/plugins/player/engine/types.ts`：UnifiedDriverName 加 `'mpv'`。
- `src/plugins/player/engine/index.ts`：初始化 mpv driver；iOS 下 mpv 激活时统一状态取 mpv。
- `src/plugins/player/engine/resourceLoader.ts`：iOS 下先走 mpv（远程非加密直链），
  失败回退 TrackPlayer。
- `src/plugins/player/utils.ts`：播放/暂停/seek/音量/倍速/位置/时长等统一接口，
  iOS 下 mpv 激活时走 mpv。
- `src/plugins/player/controller.ts`：mpv 的 playing / 暂停 / 切歌事件处理。
- `src/plugins/player/index.ts`：reloadConfig 时 mpv 快照恢复。
- `src/plugins/player/playList.ts`：元数据 elapsedTime 取 mpv 位置。
- `src/plugins/player/trackPlayerCore.ts`：getTrackDuration 取 mpv 时长。

## 没动的东西

- react-native-track-player 的库、AV 相关代码、设置里的引擎开关、原生 flac
  那套，全部原样留着，一个字没删。mpv 接不上（模块缺失、加密格式、本地文件）
  时自动回退到原来的 TrackPlayer 路径。
- 名字、图标、Bundle ID（com.LX-YMusic.shuhao）、版本号逻辑、音源、界面都没动。

## 已知缺口

- 均衡器/音效：原来挂在 AVAudioEngine 那套只对原生 flac 路径生效，
  TrackPlayer 路径本来也不走它；mpv 音频直接输出，暂未接 mpv 的 `af` 滤镜。
- 锁屏歌词逐行更新：mpv 播放时元数据在开播时写一次，歌词行变化时
  不经过 TrackPlayer 队列，锁屏副标题不跟随逐行刷新（和原来原生 flac 路径一样）。
- 进度条缓冲条（useBufferProgress）：仍读 TrackPlayer，mpv 播放时缓冲条不更新；
  播放进度与歌词时钟走统一 getPosition，不受影响。
