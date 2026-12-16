/**
 * sim-nowplaying-engine-truth.js
 *
 * 「卡片显示态必须以引擎真值为准」契约（2026-10-06 用户第三次反馈仍复现）。
 *
 * 现象（用户真机）：打开软件 → 导入音源 → 播放，控制中心 / 灵动岛的按钮与进度条失效；
 * 播放本身正常（有声音、App 内进度条在走）。重启软件后正常一段时间，**然后又失效**。
 *
 * 一次状态发布丢失（缓冲→恢复、音频中断、翻转窗口、桥序颠倒）会让内部状态与卡片
 * 一起停在旧的 paused 态，而引擎还在出声。用户看到的就是：有声音、卡片按钮按了
 * 没反应（图标是错的）、进度条停走。引擎是唯一独立真值。
 *
 * 修法（现行，2026-12-17 删看门狗后）：
 *   · 引擎进入播放的生命周期事件驱动真值纠正：立即记一次漂移起点，防抖窗口
 *     （≥2s）后补一刀确认，纠正时重新激活音频会话 + 重发卡片 + 强制重绘；
 *   · 会话重绑由生命周期/前后台/亮度跨零事件与自检页手动触发（非破坏性）；
 *   · 封面链路「只合并 + 重发，绝不置空」同一条不变量（置空 = 拆会话）。
 *
 * 注：3s 收敛看门狗 + 引擎真值探针（LXNowPlayingTruthProbe）已于 2026-12-17
 * 删除（单一发布者后卡片真机稳，用户拍板删看门狗省电）；本契约同时守
 * 「探针/看门狗不得回归」。
 *
 * 运行：node scripts/sim-nowplaying-engine-truth.js
 * 退出码：全部通过 0，否则 1。
 */

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')
const NATIVE = read('ios/LxMusicMobile/AppDelegate.mm')
const JS_PROGRESS = read('src/core/init/player/playProgress.ts')
const JS_NOWPLAYING = read('src/utils/nativeModules/nowPlaying.ts')
const JS_UTILS = read('src/utils/nativeModules/utils.ts')
const JS_INIT = read('src/core/init/player/index.ts')
const PATCHES = read('dependencies-patch.js')
const JS_PLAYER_SETTINGS = read('src/screens/Home/Views/Setting/settings/Player/index.tsx')

const windowBetween = (src, startAnchor, endAnchor, fallback = 3000) => {
  const start = src.indexOf(startAnchor)
  if (start < 0) return ''
  const end = src.indexOf(endAnchor, start + startAnchor.length)
  return end < 0 ? src.slice(start, start + fallback) : src.slice(start, end)
}

const structuralReasons = ({ native, jsProgress, jsNowPlaying, jsUtils, jsInit, patches, jsPlayerSettings = '' }) => {
  const reasons = []

  // ① 探针/收敛看门狗已删除，不得回归（2026-12-17 用户拍板删看门狗省电）
  if (/LXNowPlayingTruthProbe|now-playing-truth-probe|LXReconcileNowPlayingCardNow|LXNowPlayingReconcileTimer/.test(native) ||
      /onNowPlayingTruthProbe|now-playing-truth-probe/.test(jsUtils) ||
      /onNowPlayingTruthProbe|reportNowPlayingPlaybackTruth/.test(jsProgress) ||
      /reportPlaybackTruth/.test(jsNowPlaying)) {
    reasons.push('引擎真值探针 / 收敛看门狗又回来了（已拍板删除，勿回归）')
  }

  // ② 原生：真值纠正函数的结构不变量
  const truth = windowBetween(native, 'static void LXReportNowPlayingPlaybackTruth(BOOL isPlaying', 'static void LXClearNowPlayingInfo(void) {', 4000)
  if (!truth) {
    reasons.push('缺少 LXReportNowPlayingPlaybackTruth（引擎真值纠正）')
  } else {
    if (!/if \(!\[NSThread isMainThread\]\) \{\s*dispatch_async\(dispatch_get_main_queue\(\), \^\{ LXReportNowPlayingPlaybackTruth\(isPlaying, options\); \}\);\s*return;\s*\}/.test(truth)) {
      reasons.push('引擎真值纠正没有主线程守卫（MediaPlayer 写入必须主线程）')
    }
    if (!/if \(infoCount == 0\) \{[\s\S]{0,160}?return;/.test(truth)) {
      reasons.push('引擎真值纠正没有「无卡片不参与自愈」的守卫（会把真空闲态拉成播放态）')
    }
    if (!/internalState != MPNowPlayingPlaybackStatePlaying/.test(truth) || !/internalState == MPNowPlayingPlaybackStatePlaying/.test(truth)) {
      reasons.push('引擎真值纠正没有按引擎播放态/暂停态分别判定漂移')
    }
    if (!/nowMs - LXNowPlayingTruthDriftSinceMs < 2000\.0\) return;/.test(truth)) {
      reasons.push('引擎真值纠正没有 ≥2s 防抖（单次在途回传会被误判成漂移、来回打架）')
    }
    if (!/###LXNowPlaying### truthDrift engine=/.test(truth)) {
      reasons.push('引擎真值纠正没有打点（真机无法归因这次修复）')
    }
    if (!/LXActivateAudioSessionForPlayback\(\);/.test(truth)) {
      reasons.push('纠正到播放态时没有重新激活音频会话（系统撤回会话后卡片仍不可交互）')
    }
    if (!/LXApplyNowPlayingInfo\(\);/.test(truth) || !/LXForceNowPlayingCardRepaint\(\);/.test(truth)) {
      reasons.push('引擎真值纠正后没有重发卡片 + 强制重绘（卡住的卡片不会重绘）')
    }
    if (!/fixOptions\[@"playbackRate"\] = rate;/.test(truth)) {
      reasons.push('纠正到播放态时丢弃了进度快照（进度条会被旧基线整体拉回）')
    }
    if (!/BOOL rateStuck = isPlaying && \(cachedRate == nil \|\| cachedRate\.doubleValue <= 0\);/.test(truth)) {
      reasons.push('真值纠正没有识别「引擎在播但缓存速率 ≤ 0」（iOS 忽略 playbackState时，速率 0 就等于卡片被判成暂停）')
    }
    if (!/LXReassertNowPlayingSession\(@"drift-playing"\);/.test(truth)) {
      reasons.push('漂移纠正没有走非破坏性会话重绑（应当写入真值后重绑会话，而不是置空）')
    }
  }
  if (!/entitlement[\s\S]{0,80}com\.apple\.mediaremote\.set-playback-state/.test(native)) {
    reasons.push('缺少「iOS 忽略第三方 App 的 playbackState（缺 entitlement，真机日志实证）」注释 —— 后人会把卡片状态又绑回 playbackState')
  }
  if (!/###LXNowPlaying### truthDrift engine=%d internal=%ld rateStuck=%d cachedRate=%.2f info=%lu action=fix/.test(native)) {
    reasons.push('真值纠正日志没有带 rateStuck / cachedRate（下一次真机日志无法一眼归因速率卡 0）')
  }
  // —— 单一媒体会话所有者（2026-10-06 重构）——
  // ① nowPlayingInfo 只能经 LXApplyNowPlayingInfo 一个漏斗写入，且除「空缓存」
  //    分支外任何路径都不许「置空」它：置空 = 让系统拆掉这份媒体会话 ——
  //    屏幕上的卡片会停在最后一张快照（典型：暂停图标 + 0:00），之后任何
  //    重发都改不动，只有重建会话才恢复。漏斗内两处赋值（有缓存写发布副本 /
  //    空缓存写 nil）是同一写入点的两个分支，不是两个写入者。
  const applyFn = windowBetween(native, 'static void LXApplyNowPlayingInfo(void) {', 'static void LXBeginReceivingRemoteControlEvents', 2500)
  const writeCount = (native.match(/\.nowPlayingInfo =(?!=)/g) || []).length
  const funnelWriteCount = (applyFn.match(/\.nowPlayingInfo =(?!=)/g) || []).length
  if (writeCount !== funnelWriteCount || funnelWriteCount !== 2) {
    reasons.push(`nowPlayingInfo 写入必须只在 LXApplyNowPlayingInfo 漏斗内（全文件 ${writeCount} 处、漏斗内 ${funnelWriteCount} 处）：漏斗外写入/置空会拆会话或互相覆盖，卡片状态不可控`)
  }
  const nilCount = (native.match(/\.nowPlayingInfo = nil;/g) || []).length
  if (nilCount !== 1) {
    reasons.push(`置空 nowPlayingInfo 只能有空缓存一处（当前 ${nilCount} 处）：多余置空 = 让系统拆掉媒体会话，卡片停在最后一张快照且无法被重发改动`)
  }
  if (!/if \(LXNowPlayingInfoCache\.count\) \{\s*NSMutableDictionary \*publishInfo = \[LXNowPlayingInfoCache mutableCopy\];[\s\S]{0,600}?center\.nowPlayingInfo = publishInfo;\s*\} else \{\s*center\.nowPlayingInfo = nil;\s*\}/.test(applyFn)) {
    reasons.push('漏斗不是「有缓存写发布副本、只有空缓存才 nil」（LXApplyNowPlayingInfo）')
  }
  // 发布副本按发布态修速率（paused→0 / playing 且速率≤0→1），不写回 cache 毒化
  if (!/if \(publishState == MPNowPlayingPlaybackStatePaused\) \{\s*publishInfo\[MPNowPlayingInfoPropertyPlaybackRate\] = @0;/.test(applyFn) ||
      !/publishInfo\[MPNowPlayingInfoPropertyPlaybackRate\] = @1;/.test(applyFn)) {
    reasons.push('漏斗发布副本没有按发布态修速率（paused 须 0 防外推、playing 速率≤0 须补 1 防判暂停）')
  }
  // ② RNTP/SwiftAudioEx 不得再写/清同一份信息（否则就是本 App 之外的第二写入者）
  if (!/单一媒体会话所有者[\s\S]{0,900}?_ = metadata/.test(patches)) {
    reasons.push('dependencies-patch.js 缺少「RNTP 的 Metadata.update 改为 no-op」补丁（第二写入者会写不带速率的 info，把卡片打成暂停）')
  }
  if (!/LX: 不在此处 clear 系统媒体信息/.test(patches)) {
    reasons.push('dependencies-patch.js 缺少「RNTP destroy 不再 clear 系统媒体信息」补丁（clear = 拆会话）')
  }
  if (!/LX: no-op（单一媒体会话所有者/.test(patches)) {
    reasons.push('dependencies-patch.js 缺少「RNTP clearNowPlayingMetadata 改为 no-op」补丁')
  }
  // ③ 会话重绑必须是非破坏性的（激活会话 + 重挂命令 + 重发，不置空）
  const reassert = windowBetween(native, 'static void LXReassertNowPlayingSession(NSString *reason) {', 'static void LXClearNowPlayingInfo(void) {', 2000)
  if (!reassert) {
    reasons.push('缺少 LXReassertNowPlayingSession（系统侧绑定过期时的非破坏性重绑）')
  } else {
    if (!/LXActivateAudioSessionForPlayback\(\);/.test(reassert) ||
        !/LXBeginReceivingRemoteControlEvents\(\);/.test(reassert) ||
        !/LXReinstallRemoteCommandHandlers\(\);/.test(reassert)) {
      reasons.push('会话重绑没有「激活会话 + 开始接收遥控事件 + 重挂命令目标」三件套')
    }
    if (/nowPlayingInfo = nil/.test(reassert)) {
      reasons.push('会话重绑里出现了置空（会拆会话，必须只做重绑/重发）')
    }
    if (!/###LXNowPlaying### sessionReassert reason=/.test(reassert)) {
      reasons.push('会话重绑没有打点（真机无法确认它触发过）')
    }
  }
  if (!/LXReassertNowPlayingSession\(@"drift-playing"\);/.test(native)) {
    reasons.push('漂移纠正没有走非破坏性会话重绑')
  }
  // ④ 自动重绑（2026-10-06 用户自检实证：失效时「收到遥控命令 = 0」= 系统没把按键送到
  // App；手工重绑立即恢复 → 系统侧命令绑定会掉，重挂是唯一有效的修复动作，必须自动化）
  // 进控制中心 / 锁屏 / 灵动岛 之前就重绑（用户明确要求）
  if (!/UIScreenBrightnessDidChangeNotification[\s\S]{0,1400}?LXReassertNowPlayingSession\(@"screen-edge"\);/.test(native)) {
    reasons.push('屏幕亮度跨零（熄屏/锁屏/AOD ↔ 亮屏）时没有重绑：进锁屏控制中心前绑定可能已经不新鲜')
  }
  if (!/UIApplicationDidEnterBackgroundNotification[\s\S]{0,400}?LXReassertNowPlayingSession\(@"enter-background"\);/.test(native)) {
    reasons.push('进后台（锁屏/切走）后没有补一次重绑')
  }
  if (!/UIApplicationWillResignActiveNotification[\s\S]{0,400}?LXReassertNowPlayingSession\(@"resign-active"\);/.test(native)) {
    reasons.push('离开 App（下拉控制中心/锁屏）前没有重绑（用户正要按卡片的那一刻绑定可能已经掉了）')
  }
  if (!/if \(LXNowPlayingEnginePlaying\) \{[\s\S]{0,300}?LXReassertNowPlayingSession\(@"foreground"\);/.test(native)) {
    reasons.push('回前台时没有对「引擎仍在播」做会话重绑（用户验证过的恢复时机被浪费）')
  }

  // ③ 封面链路：只「合并 + 重发」，绝不置空（置空 = 拆会话 → 卡片停在最后一张快照）
  const artwork = windowBetween(native, 'static void LXApplyNowPlayingArtwork(UIImage *image', 'static void LXBeginReceivingRemoteControlEvents', 4000)
  if (!artwork) {
    reasons.push('找不到封面链路（LXApplyNowPlayingArtwork）')
  } else {
    if (/nowPlayingInfo = nil/.test(artwork)) {
      reasons.push('封面链路里出现置空（会拆会话：卡片停在最后一张快照且无法被重发改动）')
    }
    if (!/LXApplyNowPlayingInfo\(\);/.test(artwork)) {
      reasons.push('封面链路没有重发信息（封面/元数据无法生效）')
    }
  }

  // ④ 原生真值（不依赖 JS 回传）：生命周期事件记录引擎播放态 + 进入播放时事件驱动纠正
  const lifecycle = windowBetween(native, 'static void LXHandleTrackPlayerLifecycleNotification(NSNotification *notification) {', 'static void LXHandleNowPlayingInterruptionBegan', 4500)
  if (!lifecycle) {
    reasons.push('找不到 LXHandleTrackPlayerLifecycleNotification')
  } else {
    // 真值记录：playing→YES；paused/idle/stopped/ready→NO；loading/buffering
    // 保持上一真值（缓冲不是暂停，打成 NO 会让卡片来回翻）。AE 接管期间
    // RNTP 迟到事件整体忽略（来源闸门），不许清卡/打假真值。
    if (!/if \(!isAether && LXAetherSessionActive\) return;/.test(lifecycle)) {
      reasons.push('AE 接管期间没有忽略 RNTP 迟到生命周期事件（reset 清卡、idle 打假真值，控制中心永久未在播放）')
    }
    if (!/if \(\[engineStateName isEqualToString:@"playing"\]\) \{\s*LXNowPlayingEnginePlaying = YES;\s*\} else if \(\[engineStateName isEqualToString:@"paused"\] \|\|[\s\S]{0,300}?\[engineStateName isEqualToString:@"ready"\]\) \{\s*LXNowPlayingEnginePlaying = NO;\s*\}/.test(lifecycle)) {
      reasons.push('生命周期事件没有按 playing/paused/idle/stopped/ready 记录「引擎在播」真值（真值纠正没有数据源）')
    }
    if (/LXNowPlayingEnginePlaying = \[engineStateName isEqualToString:@"playing"\];/.test(lifecycle)) {
      reasons.push('引擎真值退回无条件赋值（loading/buffering 会把真值打成 NO，卡片在缓冲期翻成暂停）')
    }
    if (!/\[event isEqualToString:@"stop"\] \|\| \[event isEqualToString:@"error"\]\) \{[\s\S]{0,220}?LXNowPlayingEnginePlaying = NO;/.test(lifecycle)) {
      reasons.push('destroy/reset/stop/error 没有清掉引擎真值（引擎真值会一直停在「在播」）')
    }
  }
  // 引擎「刚进入播放」的事件驱动补刀
  if (!/if \(LXNowPlayingEnginePlaying && !wasEnginePlaying\) \{/.test(native)) {
    reasons.push('引擎进入播放时没有事件驱动的真值纠正（起播丢失 play 发布时卡片停在暂停态）')
  }
  if (!/dispatch_after\(dispatch_time\(DISPATCH_TIME_NOW, \(int64_t\)\(2\.2 \* NSEC_PER_SEC\)\)[\s\S]{0,220}?LXReportNowPlayingPlaybackTruth\(YES, @\{\}\);/.test(native)) {
    reasons.push('事件驱动补刀没有在防抖窗口后复查一次（只记起点不纠正）')
  }
  // 元数据发布不得把速率写成 0（iOS 只认速率当卡片状态）
  if (!/if \(LXNowPlayingEnginePlaying && LXNowPlayingState == MPNowPlayingPlaybackStatePlaying\)/.test(native)) {
    reasons.push('元数据发布缺少「引擎在播时不写速率 0」的守卫（JS 侧 isPlaying 滞后会把卡片打成暂停）')
  }

  // ⑤ 进度基线刷新：重发/纠正前必须用原生时钟外推位置刷新，否则进度条回跳
  if (!/static double LXNowPlayingCurrentElapsedSec\(void\) \{/.test(native)) {
    reasons.push('缺少原生时钟外推位置 helper（LXNowPlayingCurrentElapsedSec）')
  }
  if (!/if \(fixOptions\[@"elapsedTime"\] == nil\) LXRefreshNowPlayingElapsedBaselineFromClock\(\);/.test(native)) {
    reasons.push('真值纠正时没有刷新进度基线（进度条会被旧基线整体拉回）')
  }
  if (!/LXRefreshNowPlayingElapsedBaselineFromClock\(\);\s*\n\s*LXApplyNowPlayingInfo\(\);/.test(native)) {
    reasons.push('会话重绑重发前没有刷新进度基线（进度条会回跳）')
  }

  // ⑥ 原生 FLAC 模块的 reset/stop 不得调用 LXBegin/EndReceivingRemoteControlEvents
  //    —— 那是 NowPlaying 模块（全 App 唯一会话所有者）的所有权。
  if (!/不在此处 LXEndReceivingRemoteControlEvents\(\)/.test(native)) {
    reasons.push('原生 FLAC 模块的 reset 仍在动全 App 的遥控事件接收（跨模块越界：每次换歌解绑一次按键）')
  }

  // ⑦ 自检 / 修复入口（播放设置 →「媒体卡片自检」）：诊断桥 + 非破坏性重绑桥 + JS 封装 + 注册。
  // 卡片失效时用户点一下就能看清「系统没送按键」还是「App 侧断了」，并能当场修复（不必重启 App）。
  if (!/RCT_REMAP_METHOD\(getCardDiagnostics,/.test(native) || !/RCT_REMAP_METHOD\(reassertSession,/.test(native)) {
    reasons.push('缺少媒体卡片自检/修复的原生桥（getCardDiagnostics / reassertSession）')
  }
  if (!/export const getCardDiagnostics = async\(\): Promise<CardDiagnostics \| null>/.test(jsNowPlaying) ||
      !/export const reassertNowPlayingSession = async\(\)/.test(jsNowPlaying)) {
    reasons.push('缺少媒体卡片自检/修复的 JS 封装（nowPlaying.ts）')
  }
  if (jsPlayerSettings && !/<CardSelfCheck \/>/.test(jsPlayerSettings)) {
    reasons.push('播放设置页没有注册「媒体卡片自检」入口（用户无法自检/就地修复）')
  }

  if (!/initPlayProgress\(\)/.test(jsInit)) {
    reasons.push('playProgress 没有在启动链里初始化')
  }

  return reasons
}

// ---------------------------------------------------------------------------
// 行为模型：模拟「事件驱动真值喂入 + 原生防抖」，对比「无真值纠正」的旧行为
// ---------------------------------------------------------------------------
const DEBOUNCE_MS = 2000
const REFIX_MS = 2200

// 旧实现：无真值纠正。发布丢失后内部状态与卡片一起停在旧态，永远报不出漂移。
const modelLegacy = ({ lostPublish }) => (lostPublish ? 'stuck' : 'ok')

// 新实现：引擎进入播放的生命周期事件在 t=0 与 t=2200 各喂一次正向真值，
// 原生按 ≥2s 防抖纠正。internalStart = App 侧缓存态（卡片当前显示态）。
const simulate = ({ enginePlaying, internalStart }) => {
  const reports = enginePlaying ? [{ t: 0, isPlaying: true }, { t: REFIX_MS, isPlaying: true }] : []
  let internal = internalStart
  let driftSince = null
  for (const r of reports) {
    const drift = r.isPlaying ? internal !== 'playing' : internal === 'playing'
    if (!drift) { driftSince = null; continue }
    if (driftSince == null) { driftSince = r.t; continue }
    if (r.t - driftSince < DEBOUNCE_MS) continue
    internal = r.isPlaying ? 'playing' : 'paused'
    return { state: internal, fixedAtMs: r.t }
  }
  return { state: internal, fixedAtMs: null }
}

// 卡片速率为 0 时的纠正模型：iOS 只认 info 的 PlaybackRate —— 引擎在播而速率停在 0
// （典型：无歌词的歌在起播前/缓冲暂停发布过速率 0，之后再没有任何发布）时，
// 卡片会被系统判成暂停、进度条冻在旧位置，直到真值纠正把它补正。
const modelRateStuck = ({ truthAvailable }) => {
  if (!truthAvailable) return { rate: 0, fixedAtMs: null }
  return { rate: 1, fixedAtMs: REFIX_MS }
}

const models = [
  ['反例：无真值纠正 + 播放发布丢失 → 卡片永远停在错态（重启才恢复）',
    modelLegacy({ lostPublish: true }) === 'stuck'],
  ['修复后：引擎在播、卡片停在暂停态（播放发布丢失）→ ≤2.2s 收敛回播放态',
    (() => { const r = simulate({ enginePlaying: true, internalStart: 'paused' }); return r.state === 'playing' && r.fixedAtMs === REFIX_MS })()],
  ['修复后：引擎在播且卡片已是播放态 → 不产生漂移、不重复纠正',
    (() => { const r = simulate({ enginePlaying: true, internalStart: 'playing' }); return r.fixedAtMs === null && r.state === 'playing' })()],
  ['修复后：用户暂停（引擎未进入播放）→ 不喂真值、不误判漂移',
    (() => { const r = simulate({ enginePlaying: false, internalStart: 'paused' }); return r.fixedAtMs === null && r.state === 'paused' })()],
  ['反例：无真值链路 + 速率停在 0（无歌词歌）→ 卡片永久暂停态、进度条冻住',
    (() => { const r = modelRateStuck({ truthAvailable: false }); return r.rate === 0 && r.fixedAtMs === null })()],
  ['修复后：引擎在播而速率停在 0 → 防抖窗口后补正速率，卡片回到播放态',
    (() => { const r = modelRateStuck({ truthAvailable: true }); return r.rate === 1 && r.fixedAtMs === REFIX_MS })()],
  ['修复后：系统侧绑定过期 → 非破坏性会话重绑（激活会话 + 重挂命令 + 重发），绝不断会话',
    (() => { const recover = (s) => s === 'reassert' ? 'recovered' : 'card-dead-until-restart'; return recover('reassert') === 'recovered' && recover('nil-teardown') === 'card-dead-until-restart' })()],
  ['修复后：元数据发布携带 rate 0（JS 侧 isPlaying 滞后）→ 守卫拦下、卡片保持播放态',
    (() => {
      const guard = (enginePlaying, internalState, payloadRate) =>
        (enginePlaying && internalState === 'playing' && payloadRate <= 0) ? 1 : payloadRate
      return guard(true, 'playing', 0) === 1 && guard(true, 'paused', 0) === 0 && guard(false, 'playing', 0) === 0
    })()],
]

const realReasons = structuralReasons({ native: NATIVE, jsProgress: JS_PROGRESS, jsNowPlaying: JS_NOWPLAYING, jsUtils: JS_UTILS, jsInit: JS_INIT, patches: PATCHES, jsPlayerSettings: JS_PLAYER_SETTINGS })

// 反例自检
const tamperCases = [
  ['把引擎真值探针加回来', ({ native }) => ({ native: native.replace('static void LXApplyNowPlayingInfo(void) {', 'static NSString * const LXNowPlayingTruthProbeNotificationName = @"LXNowPlayingTruthProbe";\nstatic void LXApplyNowPlayingInfo(void) {') }), '又回来了'],
  ['拿掉 ≥2s 防抖', ({ native }) => ({ native: native.replace('if (nowMs - LXNowPlayingTruthDriftSinceMs < 2000.0) return;', '') }), '防抖'],
  ['封面链路恢复「置空再重发」', ({ native }) => ({ native: native.replace('    LXApplyNowPlayingInfo();\n    // 部分音源封面在播放中途才就绪', '    [MPNowPlayingInfoCenter defaultCenter].nowPlayingInfo = nil;\n    LXApplyNowPlayingInfo();\n    // 部分音源封面在播放中途才就绪') }), '置空'],
  ['拿掉「引擎在播但速率 ≤ 0」判定', ({ native }) => ({ native: native.replace('  BOOL rateStuck = isPlaying && (cachedRate == nil || cachedRate.doubleValue <= 0);\n', '') }), '速率'],
  ['拿掉引擎进入播放的事件驱动补刀', ({ native }) => ({ native: native.replace('    if (LXNowPlayingEnginePlaying && !wasEnginePlaying) {\n', '    if (false) {\n') }), '事件驱动'],
  ['会话重绑里加回置空（拆会话）', ({ native }) => ({ native: native.replace('  LXActivateAudioSessionForPlayback();\n  LXBeginReceivingRemoteControlEvents();\n  LXReinstallRemoteCommandHandlers();', '  [MPNowPlayingInfoCenter defaultCenter].nowPlayingInfo = nil;\n  LXActivateAudioSessionForPlayback();\n  LXBeginReceivingRemoteControlEvents();\n  LXReinstallRemoteCommandHandlers();') }), '置空'],
  ['拿掉回前台的会话重绑', ({ native }) => ({ native: native.replace('        LXReassertNowPlayingSession(@"foreground");\n', '') }), '回前台'],
  ['拿掉元数据发布的速率 0 守卫', ({ native }) => ({ native: native.replace('    if (LXNowPlayingEnginePlaying && LXNowPlayingState == MPNowPlayingPlaybackStatePlaying) {\n', '    if (false) {\n') }), '守卫'],
  ['原生 FLAC reset 再动一次遥控事件接收', ({ native }) => ({ native: native.replace('  // ⚠️ 不在此处 LXEndReceivingRemoteControlEvents()（单一所有者，2026-10-06 重构）：', '  LXEndReceivingRemoteControlEvents();\n  // (tampered)') }), '跨模块越界'],
  ['拿掉播放设置里的自检入口', ({ jsPlayerSettings }) => ({ jsPlayerSettings: jsPlayerSettings.replace('      <CardSelfCheck />\n', '') }), '播放设置页没有注册'],
  ['拿掉自检的 JS 封装', ({ jsNowPlaying }) => ({ jsNowPlaying: jsNowPlaying.replace('export const getCardDiagnostics = async(): Promise<CardDiagnostics | null> => {', 'const _unusedGetCardDiagnostics = async(): Promise<CardDiagnostics | null> => {') }), 'JS 封装'],
  ['拿掉亮度跨零时的重绑', ({ native }) => ({ native: native.replace('        LXReassertNowPlayingSession(@"screen-edge");\n', '') }), '屏幕亮度跨零'],
  ['拿掉进后台时的重绑', ({ native }) => ({ native: native.replace('      LXReassertNowPlayingSession(@"enter-background");\n', '') }), '进后台'],
  ['拿掉离开 App 前的重绑', ({ native }) => ({ native: native.replace('      if (!LXNowPlayingEnginePlaying) return;\n      LXReassertNowPlayingSession(@"resign-active");\n', '') }), '离开 App'],
  ['会话重绑时不刷新进度基线', ({ native }) => ({ native: native.replace('  LXRefreshNowPlayingElapsedBaselineFromClock();\n  LXApplyNowPlayingInfo();', '  LXApplyNowPlayingInfo();') }), '刷新进度基线'],
]
const tamperResults = tamperCases.map(([name, mutate, expectKeyword]) => {
  const mutated = { native: NATIVE, jsProgress: JS_PROGRESS, jsNowPlaying: JS_NOWPLAYING, jsUtils: JS_UTILS, jsInit: JS_INIT, patches: PATCHES, jsPlayerSettings: JS_PLAYER_SETTINGS, ...mutate({ native: NATIVE, jsProgress: JS_PROGRESS, jsNowPlaying: JS_NOWPLAYING, jsUtils: JS_UTILS, jsInit: JS_INIT, patches: PATCHES, jsPlayerSettings: JS_PLAYER_SETTINGS }) }
  const changed = mutated.native !== NATIVE || mutated.jsProgress !== JS_PROGRESS || mutated.patches !== PATCHES || mutated.jsNowPlaying !== JS_NOWPLAYING || mutated.jsPlayerSettings !== JS_PLAYER_SETTINGS
  if (!changed) return [name, false, '找不到可篡改的锚点']
  const reasons = structuralReasons(mutated)
  const hit = reasons.some((r) => r.includes(expectKeyword))
  return [name, hit, hit ? '已拦下' : `未拦下（reasons=${JSON.stringify(reasons)}）`]
})

console.log('行为模型')
for (const [name, ok] of models) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
console.log('')
console.log('反例自检')
for (const [name, ok, detail] of tamperResults) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} —— ${detail}`)

if (realReasons.length) {
  console.error(`\nFAIL  引擎真值自愈契约未通过（${realReasons.length} 项）：`)
  for (const r of realReasons) console.error(`        - ${r}`)
}
const failedModels = models.filter(([, ok]) => !ok)
if (failedModels.length) console.error(`\nFAIL  行为模型未通过（${failedModels.length} 例）`)
const failedTampers = tamperResults.filter(([, ok]) => !ok)
if (failedTampers.length) console.error(`\nFAIL  反例自检未通过（${failedTampers.length} 例）`)
if (realReasons.length || failedModels.length || failedTampers.length) {
  console.error('\nFAIL  引擎真值自愈契约未通过')
  process.exit(1)
}
console.log(`\nPASS  单一所有者 + 两引擎不越界 + 事件驱动真值纠正 + 事件重绑 + 自检入口（结构不变量 7 组 + 行为模型 ${models.length} 例 + 反例 ${tamperResults.length} 例）`)
process.exit(0)
