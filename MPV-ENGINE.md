# LX-Y Music iOS mpv 播放内核

> 移植说明（分支 `mpv-engine-ios-adapt`）：基底是上游 `1970905901/LX-Y-Music-IOS`
> 的 `ios-adaptation` 分支头 `9079a8e`（2026-11-05，液态玻璃 + 11 月 5 日安全修复），
> 不是 master。mpv-engine 分支（基于 8 月 29 日 master）的改动用三方合并搬过来：
> 工作流和均衡器补丁文件直接用 ios-adaptation 的原样（工作流已是 macos-26 且带
> Eslint/TypeScript 检查，均衡器文件作者自己已修好）；Podfile、工程文件、AppDelegate.mm
> 与 11 个 TS 文件按三方合并解决冲突，ios-adaptation 的改动全部保留。
> 第 2 轮五项修复（均衡器 af、锁屏歌词、缓冲条、播放顺序、取链并行抢）全部带过来了，
> 逐项见下。取链并行抢的 `tryUserDefinedSourceToggle` / `raceUserApiMusicUrl`
> 已完整恢复（函数与 mpv-engine 版逐字节一致，超时 25 秒），并已接进新流程
> （提交 `0be8e0c`）：`handleGetOnlineMusicUrl` 的 catch 里，当前音源取链失败后
> 先并行抢，抢赢直接返回，抢输了才走跨平台换源；单条音源失败不弹
> “尝试切换到其他来源...”。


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

- 工作流 `.github/workflows/ios-ipa.yml`：本分支直接用 ios-adaptation 的版本（已是
  `runs-on: macos-26`，另带 Eslint、I18n key、TypeScript、Sim contract 检查和
  sourcemap 上传；mpv-engine 那版只改了 macos-14→26，已被覆盖）。
- iOS 部署版本下限提到 **18.0**：`ios/Podfile` 第 8 行 `platform`、`post_install`
  里所有 Pods target、工程文件 4 处 `IPHONEOS_DEPLOYMENT_TARGET`。
  原因：MPVKit 最低要 15.0，而 Xcode 26 的工具链不再自带 Swift 5.6 向后兼容库
  （`swiftCompatibility56` 等），部署版本低于 15.4 时 Swift 编译器还会引用它们，
  链接直接失败；提到 18.0 就不再引用。LXLibFLAC（13.4）、MPVKit（15.0）的
  最低要求都 ≤ 18.0，校验能过。
- 作者均衡器文件 `patches/ios/LXEqualizerAudioMix.swift`：本分支直接用 ios-adaptation
  的版本，作者自己已修好（第 515 行 `var tap: MTAudioProcessingTap?`、523 行
  `return tap`，与 mpv-engine 的修法一致）。
  这个文件存在仓库 `patches/ios/` 下，`npm install` 时 `dependencies-patch.js`
  会把它拷进 `node_modules/react-native-track-player/ios/RNTrackPlayer/`。

## 歌词同步修复（seek 后歌词提前，d8cb704 之后）

- 现象：拖进度条 / 点歌词跳转后，歌词先跳到目标行，人声晚到半拍到一两秒；逐字歌词最明显（每个字只有一两百毫秒，差一点就看得出来）。
- 原因：位置一直读 mpv 的 `time-pos`，seek 后它马上跳到目标点，但音频还要重新拉数据、解码、填缓冲，人声还没到；正常播放时 `time-pos` 也比实际出声快一个音频缓冲。
- 改法（只改 `ios/LxMusicMobile/AppDelegate.mm` 里的 MpvPlayerModule）：
  - 位置优先读 `audio-pts`（正在输出的音频采样时间戳），拿不到时才退回 `time-pos`；
  - 监听 `seeking`：seek 期间 `time-pos` 不再更新位置，歌词停在原地等人声到；
  - `demuxer-readahead-secs` 设为 5 秒：短距离拖动落在已缓冲的窗口里，不用重新拉网络，响应更快。

## 歌词时钟校准修复（audio-pts 之后，声音到了歌词还是差几秒）

- 现象：Run 13（audio-pts 修完）实测，正常播着歌词也会差几秒，时慢时快：
  01:24 唱“看看不同的看法”，屏幕还是“咽不下 橡皮擦”（慢三行）；
  01:30 唱“笑里掺了一点假”，屏幕还是“挑点稍微顺眼的”；
  02:25 唱“你演成了反派”，屏幕已经是“你向来古怪”（快了）。
  录屏音频转写核对确认的，不是感觉问题。
- 原因：`audio-pts` 只修了 `getPosition()` 这一条路（点歌 / 切歌时重锚歌词
  用的那条）。歌词时钟真正的校准链路——1s 慢校准、playing 事件重锚
  （syncFromEngine）、4Hz 快路径——走的却是另外两个函数，而它俩都没有
  mpv 分支：
  - `getPositionStamped()`：mpv 播放时会掉进 AVPlayer 路径读
    `TrackPlayer.getPosition()`，但 mpv 接管时 TrackPlayer 已被 reset、
    没有 track，读到的根本不是 mpv 的位置（或直接 reject，整轮校准悄悄跳过）；
  - `getPlaybackEngineState()`：同样读 TrackPlayer 的状态（idle），慢校准
    永远认不出“在播”，`engineConfirmedPlaying` 恒为 false，4Hz 快路径被门控
    挡住，playing 事件重锚重试 6 次后放弃。
  于是歌词只剩 lrc ticker 锚点外推在走，没有任何校准能把它拉回来，漂着漂着
  就差几秒；漂的方向看 ticker 相对真音频是快是慢，所以一会儿慢一会儿快。
- 改法（`src/plugins/player/utils.ts` 两个函数各加一个 mpv 分支，
  与 `getPosition()` 的分流顺序一致，mpv 优先；另加
  `src/core/init/player/playProgress.ts` 慢校准提速）：
  - `getPositionStamped()`：mpv 激活时读 `getMpvPlaybackPosition()`（即
    audio-pts），年龄估计与 AVPlayer 路径同法（桥往返中点补偿）；
  - `getPlaybackEngineState()`：mpv 激活时读 `getMpvPlaybackState()`。
  改完 1s 慢校准、playing 事件重锚、4Hz 快路径、行级自愈探针拿到的都是
  mpv 的真实位置和状态，漂移会在 1 秒内被拉回来。原生 4Hz 位置事件的锚点
  本来就是 JS 慢校准每秒回传的，所以不用再动原生那侧。
  另外慢校准在 mpv 激活时用 250ms（非 mpv 保持 1000ms），先求最快、
  耗电后续再优化。

## 歌词同步重做（4f5e8ba 之后：切歌残留旧行、双高亮、进度条 seek 缩回开头、触摸跟随）

- 背景：4f5e8ba 修好了行级漂移（正常播和拖动都 <1 秒），但还剩：
  - 切歌那一下歌词时钟拿着上一首位置 02:35 套新歌 LRC（屏幕冒出新歌 02:35 那行
    “幸福 不能碰触”，1 秒后自愈）；
  - 开头 4 秒双高亮；点进度条/点歌词跳转后也偶发两条亮的（一亮一暗），旧行高亮没清干净；
  - 点进度条时进度条先缩回开头再跳回点击位置（seek 瞬间位置读出 0）。
  陈陈的想法：点歌时后台取音源的同时一起取歌词文件并同步走进度，逐帧/逐秒检测跟进，
  精确到歌词文件毫秒级；目标误差压到十几毫秒。
- 改法：
  - 并行取歌词：点歌流程（`debouncePlay`）本来就已在取链的同一 tick 并行发
    `getLyricInfo`，歌词到了就缓存、播时直接用——取歌词时机不用动，真正的问题是
    锚点。切歌时歌词时钟清零：`core/lyric.ts` 的 `setLyric()` 开头
    `audioClock.reset()`（位置归 0、锚点清除）；插件层 `setLyric()` 按歌词文本
    判定切歌（新文本 ≠ 上一首），先停掉旧 ticker，新歌词直接锚到 0，绝不读
    引擎位置（此时引擎还在放上一首，读到的是上一首的 02:35）。引擎真正起播
    新歌时 playing 事件 / 慢校准会重锚到真实位置。同首歌词刷新仍走原有的
    getPosition() 重锚（含记忆恢复守卫）。
  - 歌词直接对位置（毫秒级）：行选择以引擎位置（毫秒，mpv 的 audio-pts）直接二分
    查 LRC 时间戳为准（`verifyLyricLineSync`，慢校准 + 4Hz 快路径都在调）；
    锚点+走表只做行内平滑。逐字在行内按字符时间戳对（audioClock 外推）。
    慢校准 mpv 时从 250ms 加密到 100ms，耗电先不管（后续再优化）。
  - 进度条 seek 不缩回开头：`playProgress.ts` 三处（慢校准 `getCurrentTime`、
    4Hz 快路径 `onPlayerPosition`、`syncFromEngine`）统一加 guard——中段位置
    读到 0（≤0.5s 且当前进度 >2s）属于未落地/未就绪的采样，丢掉/重试，绝不写进
    进度；seek 到开头（目标 ≤0.5s）除外。另 `hook.ts` 的 `useProgress` 补上
    mpv 分支（之前只读 TrackPlayer，mpv 时恒为 0）。
  - 双高亮：`anchorLyric()` 重锚后立即按时间二分查行并触发 onPlay，UI 行同步切到
    目标行、旧行立即失活；切歌时解析触发的 onSetLyric 已把当前行清到 0 并通知 UI。
    点/拖后只亮一行。
  - 触摸跟随：拖进度条时 `progressCore.tsx` 的 `setDragProgress` 按 100ms 节流发
    `progressDragPreview(目标时间)`，`playProgress.ts` 收到后把歌词立即锚到手指
    目标行（ticker 暂停在那行）、逐字时钟冻在目标时间、显示时间跟随手指；
    松手发 seek 后由引擎位置接管。点歌词行时 `Vertical/Lyric.tsx` 的
    `handleLinePress` 同样立即锚到被点行 + 对齐逐字时钟，再发 seek。
    若拖动被系统打断未发 seek，100ms 慢校准的探针会在下一 tick 重锚回引擎真实位置。
  - 输出延迟补偿：mpv 桥没有暴露可靠的输出延迟数（audio-delay 是用户设置、默认 0，
    不是实测延迟；AO 缓冲大小也非实测值），没有可信的数可减，故不做补偿、不硬凑；
    锚点取桥往返中点时间，误差约 10-20ms，已在目标范围内。
- 仍要注意：lrc-file-parser 的 `offset: 100`（ms）是固定偏移，若实测仍有系统性
  超前/滞后，可单独调它，不要动锚点逻辑。
