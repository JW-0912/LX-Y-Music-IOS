/**
 * sim-nowplaying-card-watchdog.js
 *
 * 统一卡片看门狗契约（控制中心 / 锁屏 / 灵动岛）。
 *
 * 背景（真机形态）：手动切几首或正常播几首后卡片与灵动岛消失，非暂停所致；
 * 自检曾显示 engine=paused/playing=N、卡片 state=paused rate=0、最近发布停在
 * 183 秒前、reassert 多次空转。旧链路各管一段，盲区在：取链中尚无卡片时
 * reconcile 没被拉起、AE 接管时命令可用性同步让出（上下首/skip 没人纠）、
 * AE 播放意图只在 Swift 侧且 load 后只拉回一次（播几首后落 paused 无人拉）、
 * 标题/封面/时长与中心不一致只判了「中心为空」一种。
 *
 * 状态矩阵（每格看门狗行为）：
 *   成功起播     取链已启动；起播事件 poke 复核，速率符号/标题/命令不对即纠
 *   手动切歌     setMusicUrl 重新触发启动；取链中保留旧卡，新身份落地 poke，
 *                中心还停旧歌（title-mismatch）强制重发新缓存
 *   自然下一首   ended 不停看门狗；下一首 setMusicUrl 触发，同手动切歌
 *   暂停         不停；poke 复核，暂停卡保留（rate=0、上下首开、skip 关），
 *                发布过期 15s 节流重发；意图已清，绝不拉回播放
 *   恢复         play 发布 + 引擎 state 事件 poke，rate-stale 立即纠
 *   seek         AE seekLanded poke / 非 AE seek 生命周期 poke，复核已播基线
 *   取链失败     不停（等延迟下一首的 setMusicUrl 再触发）；真停止才停
 *   缓存命中     同 setMusicUrl 入口启动，快速 load 不漏盯
 *   停止/退出    stopNowPlaying/clear/destroy 停看门狗，不把卡片拉回来
 *   意图落 paused desiredPlaying 且引擎 paused 持续 ≥2s（非中断）→ 通知 AE
 *                拉回 play + claim/restage + 强制重发，5s 节流
 *   缓存空在播   本地无信息可发，探针让 JS 重发元数据（5s 限频），不写 nil
 *
 * 运行：node scripts/sim-nowplaying-card-watchdog.js
 * 退出码：全部通过 0，否则 1。
 */

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const structuralReasons = ({ native, swift, player, bridge, coreNowPlaying, selfCheck }) => {
  const reasons = []
  const has = (src, re, msg) => { if (!re.test(src)) reasons.push(msg) }

  // ① 启动时机：取链入口触发，且在真正取链（getMusicPlayUrl）之前
  const setMusicUrl = player.slice(player.indexOf('export const setMusicUrl'))
  const startIdx = setMusicUrl.indexOf("startNowPlayingCardWatchdog('get-url')")
  const fetchIdx = setMusicUrl.indexOf('getMusicPlayUrl(musicInfo')
  if (startIdx < 0) reasons.push('setMusicUrl 没有启动卡片看门狗（取链开始不等起播）')
  else if (fetchIdx >= 0 && startIdx > fetchIdx) reasons.push('看门狗启动在取链之后（加载窗口没人盯）')
  has(bridge, /startCardWatchdog\?: \(reason: string\)/, 'JS 桥缺 startCardWatchdog 声明')
  has(native, /RCT_REMAP_METHOD\(startCardWatchdog/, '原生缺 startCardWatchdog 桥')
  has(native, /LXNowPlayingHasPlaybackSession = YES;\s*\n\s*LXStartNowPlayingReconcileTimer\(\);/,
    '启动看门狗没有保会话+拉起节拍（取链中无卡片时 reconcile 会停表）')

  // ② 节拍与立即复核：tick 调用统一复核，事件 poke 合并
  has(native, /LXCardWatchdogCheck\(@"tick"\);/, 'reconcile 节拍没有调用统一复核')
  has(native, /LXCardWatchdogPokeScheduled/, 'poke 没有合并防风暴')
  has(native, /LXCardWatchdogPoke\(isAether \? @"ae-state" : @"lifecycle"\)/,
    '引擎状态/seek 生命周期事件后没有立即复核')
  has(swift, /LXCardWatchdogPoke[\s\S]{0,200}seek-landed/, 'AE seek 落地没有 poke 看门狗')
  has(native, /if \(isNewSong\) LXCardWatchdogPoke\(@"new-song"\);/, '切歌新身份落地没有立即复核')
  has(coreNowPlaying, /pokeNowPlayingCardWatchdog\('play'\)/, '恢复/起播后没有立即复核')
  has(coreNowPlaying, /pokeNowPlayingCardWatchdog\('pause'\)/, '暂停后没有立即复核')

  // ③ 盯的面：信息/标题/歌手行/封面/时长/已播/速率/命令/skip/发布过期/意图
  for (const drift of ['info-missing', 'title-mismatch', 'artist-missing', 'artwork-missing',
    'duration-mismatch', 'elapsed-missing', 'rate-stale', 'rate-should-be-zero',
    'publish-stale', 'intent-paused', 'commands-drift', 'skip-enabled', 'cache-empty']) {
    if (!native.includes(`@"${drift}"`)) reasons.push(`看门狗缺漂移判定 ${drift}`)
  }
  has(native, /commandCenter\.skipForwardCommand\.enabled = NO;\s*\n\s*commandCenter\.skipBackwardCommand\.enabled = NO;/,
    '纠正动作没有禁用 skipForward/skipBackward（上下首会变快进快退十秒）')
  has(native, /commandCenter\.nextTrackCommand\.enabled = YES;/, '纠正动作没有启用下一首')
  has(native, /commandCenter\.previousTrackCommand\.enabled = YES;/, '纠正动作没有启用上一首')
  // AE 接管时只纠 enabled 不摘 target（摘了 AE 遥控按钮变灰）
  const checkBody = native.slice(native.indexOf('static void LXCardWatchdogCheck(NSString *reason) {'),
    native.indexOf('static void LXReconcileNowPlayingCardNow(void) {'))
  if (/removeTarget/.test(checkBody)) reasons.push('看门狗纠正摘了遥控 target（AE 接管时按钮会变灰）')
  if (/LXNowPlayingClockHold|sourceTime|currentTime/.test(checkBody)) {
    reasons.push('看门狗碰了 AE 时钟/逐字面（范围外）')
  }

  // ④ 意图落 paused：Swift 暴露意图 + 持续判定 + 拉回通知 + 中断不拉
  has(swift, /out\["desiredPlaying"\] = module\.desiredPlaying/, 'Swift 没有暴露播放意图')
  has(swift, /LXAetherWatchdogRecover[\s\S]{0,600}engine\.play\(\)/, 'Swift 没有看门狗拉回入口')
  has(native, /nowMs - LXCardWatchdogIntentPausedSinceMs >= 2000\.0/,
    '意图落 paused 没有持续 ≥2s 判定（会误拉 load 瞬时 paused）')
  has(native, /!LXCardWatchdogInterruptionActive/, '中断期间没有禁止拉回（会跟来电抢声道）')
  has(native, /LXCardWatchdogIntentRecoverMinIntervalMs = 5000\.0/, '意图拉回没有 5s 节流')
  has(native, /LXCardWatchdogFixMinIntervalMs = 2000\.0/, '普通纠正没有 2s 节流')
  has(native, /LXCardWatchdogStalePublishMs = 15000\.0/, '发布过期阈值不是 15s')

  // ⑤ 纠正复用既有机制：ForcePublish 真发 + 会话重激活；缓存空只探针不写 nil
  has(checkBody, /LXNowPlayingForcePublish = YES;\s*\n\s*LXApplyNowPlayingInfo\(\);/,
    '纠正没有走 ForcePublish 真发（reassert 空转形态会回来）')
  has(checkBody, /LXActivateAudioSessionForPlayback\(\)/, '纠正没有重激活音频会话')
  has(checkBody, /BOOL needsPublish = cacheHasTitle &&/, '无标题缓存也会强制发布（写 nil 打空卡片）')

  // ⑥ 停止才停：stop/clear/destroy 停，暂停不停
  has(native, /LXStopCardWatchdog\(@"stop"\);/, 'stopNowPlaying 没有停看门狗')
  has(native, /LXStopCardWatchdog\(@"clear"\);/, 'clear 没有停看门狗')
  has(native, /LXStopCardWatchdog\(@"destroy"\);/, 'destroy 没有停看门狗')
  if (/LXStopCardWatchdog\(@"pause"\)/.test(native)) reasons.push('暂停停了看门狗（暂停卡没人保留）')

  // ⑦ 自检可见：诊断字段 + 自检页一行
  for (const field of ['watchdogActive', 'watchdogStartedAgoMs', 'watchdogLastCheckAgoMs',
    'watchdogFixCount', 'watchdogLastFixAgoMs', 'watchdogLastFixReason', 'watchdogLastFixAction',
    'watchdogNextEnabled', 'watchdogSkipEnabled']) {
    if (!native.includes(`out[@"${field}"]`)) reasons.push(`诊断缺 ${field}`)
    if (!bridge.includes(field)) reasons.push(`JS 诊断类型缺 ${field}`)
  }
  has(selfCheck, /Watchdog: active=/, '自检页没有看门狗状态行')
  has(selfCheck, /d\.aether\?\.desiredPlaying/, '自检页没有显示播放意图')

  return reasons
}

const loadAll = () => ({
  native: read('ios/LxMusicMobile/AppDelegate.mm'),
  swift: read('ios/LxMusicMobile/AetherPlayerModule.swift'),
  player: read('src/core/player/player.ts'),
  bridge: read('src/utils/nativeModules/nowPlaying.ts'),
  coreNowPlaying: read('src/core/player/nowPlaying.ts'),
  selfCheck: read('src/screens/Home/Views/Setting/settings/Player/CardSelfCheck.tsx'),
})

const real = loadAll()
const realReasons = structuralReasons(real)

// 行为模型：决策表（与原生 LXCardWatchdogCheck 同口径的纯模型）
const decide = (s) => {
  const drifts = []
  if (s.cacheHasTitle) {
    if (!s.centerTitle) drifts.push('info-missing')
    else {
      if (!s.titleOK) drifts.push('title-mismatch')
      if (s.cacheArtist && !s.centerArtist) drifts.push('artist-missing')
      if (s.cacheArtwork && !s.centerArtwork) drifts.push('artwork-missing')
      if (s.cacheDuration > 0 && Math.abs(s.centerDuration - s.cacheDuration) > 5) drifts.push('duration-mismatch')
      if (s.cacheElapsed && s.centerElapsed == null) drifts.push('elapsed-missing')
    }
    if (s.enginePlaying && !(s.centerRate > 0)) drifts.push('rate-stale')
    if (!s.enginePlaying && !s.desiredPlaying && s.internalPaused && s.centerRate > 0) drifts.push('rate-should-be-zero')
    if (s.sincePublishMs > 15000) drifts.push('publish-stale')
  } else if (s.enginePlaying || s.desiredPlaying) drifts.push('cache-empty')
  if (s.desiredPlaying && s.aetherPaused && !s.interruption && s.intentPausedMs >= 2000) drifts.push('intent-paused')
  if (!s.nextEnabled || !s.prevEnabled) drifts.push('commands-drift')
  if (s.skipEnabled) drifts.push('skip-enabled')
  const actions = []
  if (drifts.includes('intent-paused')) actions.push('ae-play')
  if (drifts.includes('commands-drift') || drifts.includes('skip-enabled')) actions.push('commands')
  if (drifts.includes('cache-empty')) actions.push('probe-js')
  if (s.cacheHasTitle && drifts.some(d => d !== 'commands-drift' && d !== 'skip-enabled' && d !== 'cache-empty')) actions.push('force-publish')
  return { drifts, actions }
}
const base = {
  cacheHasTitle: true,
  centerTitle: '歌 - 歌手',
  titleOK: true,
  cacheArtist: '行',
  centerArtist: '行',
  cacheArtwork: true,
  centerArtwork: true,
  cacheDuration: 200,
  centerDuration: 200,
  cacheElapsed: true,
  centerElapsed: 10,
  enginePlaying: true,
  desiredPlaying: true,
  internalPaused: false,
  centerRate: 1,
  sincePublishMs: 1000,
  aetherPaused: false,
  interruption: false,
  intentPausedMs: 0,
  nextEnabled: true,
  prevEnabled: true,
  skipEnabled: false,
}
const models = [
  ['健康播放不纠', {}, []],
  ['播几首后意图落 paused+发布停滞', { enginePlaying: false, aetherPaused: true, intentPausedMs: 3000, centerRate: 0, sincePublishMs: 183000 }, ['ae-play', 'force-publish']],
  ['用户真暂停只保留不拉回', { enginePlaying: false, desiredPlaying: false, internalPaused: true, centerRate: 0, sincePublishMs: 20000 }, ['force-publish']],
  ['暂停卡速率残留正值', { enginePlaying: false, desiredPlaying: false, internalPaused: true, centerRate: 1 }, ['force-publish']],
  ['上下首变十秒快进', { skipEnabled: true, nextEnabled: false }, ['commands']],
  ['切歌中心停旧歌', { titleOK: false }, ['force-publish']],
  ['中心被系统撤卡', { centerTitle: '' }, ['force-publish']],
  ['缓存空在播只探针', { cacheHasTitle: false, centerTitle: '' }, ['probe-js']],
  ['中断中落 paused 不拉回', { enginePlaying: false, aetherPaused: true, intentPausedMs: 9000, interruption: true, centerRate: 0 }, []],
  ['load 瞬时 paused 不拉回', { enginePlaying: false, aetherPaused: true, intentPausedMs: 500, centerRate: 0 }, []],
  ['取链中旧卡保留', { enginePlaying: false, desiredPlaying: false, internalPaused: true, centerRate: 0 }, []],
]
let modelFail = 0
for (const [name, patch, expect] of models) {
  const { actions } = decide({ ...base, ...patch })
  const ok = JSON.stringify(actions) === JSON.stringify(expect)
  if (!ok) modelFail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  模型 ${name} — actions=${actions.join('+') || 'none'}`)
}

// 反例自检：逐个拿掉关键件，结构不变量必须报错
const tampers = [
  ['拿掉取链启动触发', (a) => { a.player = a.player.replace("startNowPlayingCardWatchdog('get-url')", 'void 0') }, '启动'],
  ['拿掉 skip 禁用纠正', (a) => { a.native = a.native.replaceAll('commandCenter.skipForwardCommand.enabled = NO;', '') }, 'skip'],
  ['拿掉意图持续判定', (a) => { a.native = a.native.replace('nowMs - LXCardWatchdogIntentPausedSinceMs >= 2000.0', 'YES') }, '持续'],
  ['拿掉 stop 停看门狗', (a) => { a.native = a.native.replace('LXStopCardWatchdog(@"stop");', '') }, 'stop'],
  ['拿掉自检看门狗行', (a) => { a.selfCheck = a.selfCheck.replace('Watchdog: active=', 'WD: ') }, '自检'],
]
let tamperFail = 0
for (const [name, fn, needle] of tampers) {
  const copy = { ...real }
  fn(copy)
  const reasons = structuralReasons(copy)
  const ok = reasons.some(r => r.includes(needle))
  if (!ok) tamperFail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  反例 ${name} — ${ok ? '已拦下' : `未拦下 ${JSON.stringify(reasons)}`}`)
}

if (realReasons.length) {
  console.error(`\nFAIL  统一卡片看门狗契约未通过（${realReasons.length} 项）：`)
  for (const r of realReasons) console.error(`        - ${r}`)
}
if (realReasons.length || modelFail || tamperFail) process.exit(1)
console.log(`\nPASS  统一卡片看门狗契约（结构不变量 7 组 + 行为模型 ${models.length} 例 + 反例 ${tampers.length} 例）`)
