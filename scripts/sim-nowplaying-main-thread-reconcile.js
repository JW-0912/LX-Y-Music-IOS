/**
 * sim-nowplaying-main-thread-reconcile.js
 *
 * 「卡片写入必须在主线程」契约（2026-10-06 真机：修了两轮仍复现）。
 *
 * 现象（用户真机）：打开软件 → 导入音源 → 播放，控制中心 / 灵动岛的按钮与进度条失效；
 * 播放本身正常（有声音、App 内进度条在走）。重启软件后能正常一段时间，**然后又失效**。
 *
 * 硬伤：歌词时钟跑在专用后台串行队列（com.lxmusic.nowplaying.lyric），每次歌词换行都会调用
 * LXApplyNowPlayingInfo() → 那里直接写 MPNowPlayingInfoCenter.nowPlayingInfo / .playbackState
 * 并调用 LXSyncRemoteCommandAvailability()（MPRemoteCommandCenter）。这些 MediaPlayer 接口
 * 必须在主线程使用：后台线程写入会被系统忽略，并与主线程写入互相覆盖 —— 卡片随机停在错误的
 * 播放态或丢失某次发布，表现为「按了没反应 / 进度条停走」，且随时序随机「好一阵又坏」。
 *
 * 修法：LXApplyNowPlayingInfo 开头加主线程守卫（非主线程重新派发到主队列），所有
 * MediaPlayer 写入收敛到主线程一次完成；翻转还原同样主线程化。
 *
 * 注：3s 收敛看门狗（LXReconcileNowPlayingCardNow）已于 2026-12-17 删除（单一发布者
 * 后卡片真机稳，用户拍板删看门狗省电）；本契约同时守「看门狗不得回归」。
 *
 * 运行：node scripts/sim-nowplaying-main-thread-reconcile.js
 * 退出码：全部通过 0，否则 1。
 */

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const SRC = fs.readFileSync(path.join(ROOT, 'ios/LxMusicMobile/AppDelegate.mm'), 'utf8').replace(/\r\n/g, '\n')

const windowBetween = (src, startAnchor, endAnchor, fallback = 3000) => {
  const start = src.indexOf(startAnchor)
  if (start < 0) return ''
  const end = src.indexOf(endAnchor, start + startAnchor.length)
  return end < 0 ? src.slice(start, start + fallback) : src.slice(start, end)
}

const structuralReasons = (src) => {
  const reasons = []

  // ① 主线程守卫
  const applyFn = windowBetween(src, 'static void LXApplyNowPlayingInfo(void) {', 'static void LXBeginReceivingRemoteControlEvents', 2500)
  if (!applyFn) {
    reasons.push('找不到 LXApplyNowPlayingInfo')
  } else {
    if (!/if \(!\[NSThread isMainThread\]\) \{\s*dispatch_async\(dispatch_get_main_queue\(\), \^\{ LXApplyNowPlayingInfo\(\); \}\);\s*return;\s*\}/.test(applyFn)) {
      reasons.push('LXApplyNowPlayingInfo 没有主线程守卫：歌词时钟（后台队列）会直接写 MediaPlayer 接口')
    }
  }

  // ② 歌词时钟不得直接碰 MediaPlayer 接口（只能经 LXApplyNowPlayingInfo）
  const step = windowBetween(src, 'static void LXNowPlayingLyricStep(void) {', 'static void LXNowPlayingLyricRedraw', 4000)
  if (!step) {
    reasons.push('找不到 LXNowPlayingLyricStep')
  } else if (/MPNowPlayingInfoCenter|MPRemoteCommandCenter/.test(step)) {
    reasons.push('歌词时钟（后台队列）直接引用 MediaPlayer 接口，必须走主线程化的 LXApplyNowPlayingInfo')
  }

  // ③ 收敛看门狗已删除，不得回归（2026-12-17 用户拍板：单一发布者后删 3s 定时器省电）
  if (/LXReconcileNowPlayingCardNow|LXStartNowPlayingReconcileTimer|LXStopNowPlayingReconcileTimer|LXNowPlayingReconcileTimer/.test(src)) {
    reasons.push('收敛看门狗（3s reconcile 定时器）又回来了（已拍板删除，勿回归）')
  }
  // iOS 26 SDK 的 AVAudioSession 没有 isActive 选择器（CI run#954 实测编译失败）：
  // 这里把「不得查询 isActive」写成硬约束。
  if (/AVAudioSession sharedInstance\] isActive\]/.test(src)) {
    reasons.push('仍查询 AVAudioSession isActive（iOS 26 SDK 无该选择器，会直接编译失败）')
  }

  // ④ 翻转还原同样必须主线程（否则这次「还原」会被系统忽略，卡片留在假状态）
  const earlyEnd = windowBetween(src, 'static void LXEndNowPlayingCardRepaintFlipEarly(void) {', 'static void LXScheduleDeferredNowPlayingCardRepaint', 1500)
  if (!earlyEnd) {
    reasons.push('找不到 LXEndNowPlayingCardRepaintFlipEarly（翻转提前结束）')
  } else if (!/if \(!\[NSThread isMainThread\]\) \{\s*dispatch_async\(dispatch_get_main_queue\(\), \^\{ LXEndNowPlayingCardRepaintFlipEarly\(\); \}\);\s*return;\s*\}/.test(earlyEnd)) {
    reasons.push('翻转还原没有主线程约束（后台线程写 MediaPlayer 会被忽略，卡片留在假状态）')
  }

  // ⑤ 封面翻转窗口记账
  if (!/LXNowPlayingArtworkRepaintFlipUntilMs = CACurrentMediaTime\(\) \* 1000\.0 \+ LXNowPlayingArtworkRepaintFlipMs;/.test(src)) {
    reasons.push('封面翻转没有记账假状态窗口')
  }
  if (!/center\.playbackState = current;\s*\n\s*LXNowPlayingArtworkRepaintFlipUntilMs = 0;/.test(src)) {
    reasons.push('封面翻转还原后没有清窗口标记')
  }

  return reasons
}

// ---------------------------------------------------------------------------
// 行为模型：后台写卡片 → 漂移是否可见；主线程化后是否收敛
// ---------------------------------------------------------------------------
const modelOld = ({ offMainWrite, driftMs }) => {
  // 旧实现：后台写被系统忽略 → 卡片停在旧状态；无自愈（无歌词时尤其明显）
  if (!offMainWrite) return 'ok'
  // 漂移后只有「歌词换行/按键/回前台」才修（模型里简化为：仅在短漂移内能自愈）
  return driftMs < 60000 ? 'flapping' : 'stuck'
}
const modelNew = ({ offMainWrite }) => {
  // 新实现：所有写入都在主线程（不再被忽略），发布即落地
  return offMainWrite ? 'flapping' : 'ok'
}

const models = [
  ['反例：后台线程写 MediaPlayer（系统忽略）+ 无自愈 → 卡片长时间停在错状态', modelOld({ offMainWrite: true, driftMs: 300000 }) === 'stuck'],
  ['反例：后台写 + 短漂移 → 看起来「好一阵又坏」', modelOld({ offMainWrite: true, driftMs: 5000 }) === 'flapping'],
  ['修复后：写入收敛到主线程（不再被忽略）', modelNew({ offMainWrite: false }) === 'ok'],
]

const realReasons = structuralReasons(SRC)

// 反例自检 1：拿掉主线程守卫 → 必须报错
let tamper1 = false
let tamper1Detail = ''
// 反例自检 2：把收敛看门狗加回来 → 必须报错
let tamper2 = false
let tamper2Detail = ''
try {
  const guard = (() => {
    const start = SRC.indexOf('static void LXApplyNowPlayingInfo(void) {')
    const end = SRC.indexOf('@synchronized (LXLyricLock()) {', start)
    return start < 0 || end < 0 ? '' : SRC.slice(start, end)
  })()
  if (!guard) {
    tamper1Detail = '找不到 LXApplyNowPlayingInfo 的主线程守卫锚点'
  } else {
    const t1 = SRC.replace(guard, 'static void LXApplyNowPlayingInfo(void) {\n  ')
    const reasons = structuralReasons(t1)
    tamper1 = reasons.some((r) => r.includes('没有主线程守卫'))
    tamper1Detail = tamper1 ? '已拦下' : `未拦下（reasons=${JSON.stringify(reasons)}）`
  }
  const t2 = SRC.replace('static void LXApplyNowPlayingInfo(void) {', 'static void LXReconcileNowPlayingCardNow(void) {}\nstatic void LXApplyNowPlayingInfo(void) {')
  if (t2 === SRC) {
    tamper2Detail = '找不到可 tamper 的注入锚点'
  } else {
    const reasons = structuralReasons(t2)
    tamper2 = reasons.some((r) => r.includes('又回来了'))
    tamper2Detail = tamper2 ? '已拦下' : `未拦下（reasons=${JSON.stringify(reasons)}）`
  }
} catch (err) {
  tamper1Detail = tamper1Detail || `异常: ${err.message}`
}

console.log('行为模型')
for (const [name, ok] of models) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
console.log('')
console.log('反例自检')
console.log(`${tamper1 ? 'PASS' : 'FAIL'}  拿掉主线程守卫 —— ${tamper1Detail}`)
console.log(`${tamper2 ? 'PASS' : 'FAIL'}  把收敛看门狗加回来 —— ${tamper2Detail}`)
// 反例自检 3：拿掉翻转还原的主线程约束 → 必须报错
let tamper3 = false
let tamper3Detail = ''
try {
  const guard = 'if (![NSThread isMainThread]) {\n    dispatch_async(dispatch_get_main_queue(), ^{ LXEndNowPlayingCardRepaintFlipEarly(); });\n    return;\n  }\n'
  const t3 = SRC.replace(guard, '')
  if (t3 === SRC) {
    tamper3Detail = '找不到可 tamper 的主线程约束锚点'
  } else {
    const reasons = structuralReasons(t3)
    tamper3 = reasons.some((r) => r.includes('翻转还原没有主线程约束'))
    tamper3Detail = tamper3 ? '已拦下' : `未拦下（reasons=${JSON.stringify(reasons)}）`
  }
} catch (err) {
  tamper3Detail = `异常: ${err.message}`
}
console.log(`${tamper3 ? 'PASS' : 'FAIL'}  拿掉翻转还原的主线程约束 —— ${tamper3Detail}`)

// 反例自检 4：重新引入 AVAudioSession isActive（iOS 26 SDK 无此选择器）→ 必须报错
let tamper4 = false
let tamper4Detail = ''
try {
  const injected = SRC.replace('static void LXApplyNowPlayingInfo(void) {', 'static void LXApplyNowPlayingInfo(void) {\n  BOOL bad = ![[AVAudioSession sharedInstance] isActive];')
  if (injected === SRC) {
    tamper4Detail = '找不到可注入的锚点'
  } else {
    const reasons = structuralReasons(injected)
    tamper4 = reasons.some((r) => r.includes('AVAudioSession isActive'))
    tamper4Detail = tamper4 ? '已拦下' : `未拦下（reasons=${JSON.stringify(reasons)}）`
  }
} catch (err) {
  tamper4Detail = `异常: ${err.message}`
}
console.log(`${tamper4 ? 'PASS' : 'FAIL'}  重新引入 AVAudioSession isActive —— ${tamper4Detail}`)

if (realReasons.length) {
  console.error(`\nFAIL  主线程写入契约未通过（${realReasons.length} 项）：`)
  for (const r of realReasons) console.error(`        - ${r}`)
}
const failedModels = models.filter(([, ok]) => !ok)
if (failedModels.length) console.error(`\nFAIL  行为模型未通过（${failedModels.length} 例）`)

if (failedModels.length || realReasons.length || !tamper1 || !tamper2 || !tamper3 || !tamper4) {
  console.error('\nFAIL  主线程写入契约未通过')
  process.exit(1)
}
console.log(`\nPASS  MediaPlayer 写入主线程化 + 看门狗不得回归（结构不变量 5 组 + 行为模型 ${models.length} 例 + 反例 4 例）`)
process.exit(0)
