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

## 第二轮修复（mpv 缺口 + 原版 bug）

- 缓冲条：`src/plugins/player/hook.ts` 的 `useBufferProgress` 改为 iOS + mpv 激活时
  读 `getMpvPlaybackBufferedPosition / getMpvPlaybackDuration`（1 秒轮询，mpv
  `buffering/playing` 事件驱动），TrackPlayer 路径原样不动。
- 锁屏歌词逐行刷新：`src/plugins/player/controller.ts` 在 `initUnifiedPlayerController`
  里订阅歌词时钟的 `addPlayHook`，行变了就把当行歌词写进锁屏副标题
  （`updateMetaData(..., text, true)`，iOS 上进 NowPlaying 的 singer 字段）；
  只在 iOS + mpv 激活 + 开了「显示蓝牙歌词」设置时做，文本没变不重复写。
  顺带补上了从未被赋值的 `playerState.lastLyric`。
- 均衡器接 mpv：`AppDelegate.mm` 的 `MpvPlayerModule` 订阅
  `LXSoundEffectConfigDidChangeNotification`，把现有 10 段均衡器设置转成 mpv
  的 `af` 滤镜（FFmpeg `lavfi-equalizer`，频点 31/62/125/250/500/1k/2k/4k/8k/16k Hz，
  增益夹到 ±12 dB；mpv 自身没有 equalizer 滤镜）。开播时按当前设置设 `af`，
  设置变了热改 `af`、正在播的歌立即生效；未开启或增益全 0 时不设 `af`。
  混响（convolution）、声场（panner）、变调（pitch shifter）是另外三套音效，
  只在原生 flac 路径生效过，**没接 mpv**——不是均衡器，照实说明。
- 播放顺序切换：`src/core/player/player.ts` 里缓存的随机下一首（`randomNextMusicInfo`）
  原来不看当前模式，切到顺序播放后下一首仍按缓存的随机来，得再切一次才生效。
  三处读缓存的地方都加了模式检查：不是随机模式就丢弃缓存、按新模式重算，
  点一次切换，下一首立刻按新模式来。
- 取链并行抢：`src/core/music/utils.ts` 的 `tryUserDefinedSourceToggle` 原来顺序试音源、
  每个插件最多等 8 秒，万象取链 6-15 秒经常超时被判失败，才老显示
  「尝试切换到其他来源...」。现在全部已导入音源一起抢：`src/utils/nativeModules/userApiFallback.ts`
  新增 `raceUserApiMusicUrl`，给每个音源各起一个应用自带的纯 JS 沙箱实例
  （`UserApiFallbackRuntime`，各实例请求队列/回调表互不干扰），同时跑各脚本的
  `musicUrl`，谁先返回可用链接就用谁；超时放宽到 25 秒；单条音源失败不弹提示，
  等这一轮全部出结果再说。原生单脚本沙箱一次只能跑一个脚本（换脚本会销毁旧上下文），
  所以并行抢走 JS 沙箱，不动原生沙箱、不改当前已加载脚本、不碰 `common.apiSource`，
  抢完实例即销毁。积分花费不计——按陈陈说的，快就是真理。
- mpv 起播更快：`openStream` 加 `network-timeout 15`（死链 60 秒才报错会一直转圈，
  15 秒没动静就失败、让上层拿新链接重试）和 `cache-pause no`（有一点数据就出声，
  不等缓冲填满；文件走平台 CDN 下载远快于播放，缓冲不会跑空）。
- 「缓冲中」卡住：根上是取链慢（万象 6-15 秒）+ 死链（缓存的链接过期约 20 分钟，
  mpv 默认 60 秒才报网络超时）。并行抢让链接来得快了；`network-timeout 15` 让死链
  15 秒就失败、控制器 25 秒加载超时重试新链接。链接本身慢（万象服务端）代码改不了，
  第一次点播仍要等几秒。

## 已知缺口

- （已修完，见上一节）均衡器、锁屏歌词逐行刷新、缓冲条、播放顺序切换、取链并行抢。
- 混响 / 声场 / 变调三套音效没接 mpv（只在原生 flac 路径生效过）。
- 缓存的播放链接没有过期时间：万象链接约 20 分钟过期，过期后重播会拿到死链，
  靠 mpv 15 秒超时失败 + 控制器重试新链接兜底，没动缓存结构本身。

## 构建修复（Xcode 26 / macos-26）

- 工作流 `.github/workflows/ios-ipa.yml` 原来写 `runs-on: macos-14`，GitHub 已于
  2026-11-02 退役 macos-14 镜像，任务直接取消、代码一行没编译；改成 `macos-26`。
- iOS 部署版本下限提到 **18.0**：`ios/Podfile` 第 8 行 `platform`、第 216 行
  `post_install`（所有 Pods target）、工程文件 4 处 `IPHONEOS_DEPLOYMENT_TARGET`。
  原因：MPVKit 最低要 15.0，而 Xcode 26 的工具链不再自带 Swift 5.6 向后兼容库
  （`swiftCompatibility56` 等），部署版本低于 15.4 时 Swift 编译器还会引用它们，
  链接直接失败；提到 18.0 就不再引用。LXLibFLAC（13.4）、MPVKit（15.0）的
  最低要求都 ≤ 18.0，校验能过。
- 作者均衡器文件 `patches/ios/LXEqualizerAudioMix.swift` 第 515/523 行：iOS 26 SDK
  里 `MTAudioProcessingTapCreate` 的 tap 出参改成了直接的 `MTAudioProcessingTap?`，
  原代码的 `Unmanaged<MTAudioProcessingTap>?` 编不过；改成直接传 tap。
  这个文件存在仓库 `patches/ios/` 下，`npm install` 时 `dependencies-patch.js`
  会把它拷进 `node_modules/react-native-track-player/ios/RNTrackPlayer/`。
