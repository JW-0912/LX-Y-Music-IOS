/**
 * sim-native-flac-clock-watchdog.js
 *
 * 原型位置时钟看门狗契约（2026-12-14 真机：逐字/整行时而提前时而滞后）。
 *
 * 抖动三来源与看门狗对策：
 * ① 管线延迟每拍现读现用 → 时间常数 0.35s 指数平滑，>0.25s 跳变
 *    （路由切换）立即接受；
 * ② 时间戳映射/帧计数双估算来回切换（旧容忍分歧 0.75s）→ 映射新鲜度
 *    0.35s、分歧 >0.35s 不采用、连续 3 拍 >0.25s 熔断 2s、<0.08s 解除；
 * ③ 发布位置无单调/限速 + JS 每 100ms 硬重锚 → 原生同代际只许前进、
 *    每拍纠偏按 0.3s 时间常数增益追误差并限幅 10ms+采样间隔20%
 *    （旧限幅 30ms+半采样间隔每拍放行 80ms，抖动大半穿透，真机
 *    实测看门狗没起作用）；JS 只对 nativeFlac 软纠偏（≤20ms 死区
 *    不重锚、20~300ms 追 12%、>300ms 硬重锚），AE 不动；快路径
 *    无时间戳事件 nativeFlac 不锚时钟，只认带戳慢校准一路。
 *
 * 含行为模型：用与实现相同的常数模拟抖动采样，断言输出单调、单拍
 * 跳变有界、真实偏差能收敛。运行：node scripts/sim-native-flac-clock-watchdog.js
 */

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const SRC = fs.readFileSync(path.join(ROOT, 'ios/LxMusicMobile/AppDelegate.mm'), 'utf8')
const JS = fs.readFileSync(path.join(ROOT, 'src/core/init/player/playProgress.ts'), 'utf8')

let failures = 0
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  if (!ok) failures++
}

const start = SRC.indexOf('- (double)currentPlaybackPositionLocked {')
const end = SRC.indexOf('- (double)currentBufferedPositionLocked {')
const fn = start >= 0 && end > start ? SRC.slice(start, end) : ''

check('存在 currentPlaybackPositionLocked', fn.length > 0)
check('管线延迟指数平滑（时间常数 0.35s）而非每拍现读现用',
  /1\.0 - exp\(-latencyDt \/ 0\.35\)/.test(fn) &&
  /watchdogSmoothedLatencySeconds \* MAX\(self\.currentRate/.test(fn))
check('延迟跳变 >0.25s（路由切换）立即接受不拖尾',
  /fabs\(rawLatencySeconds - self\.watchdogSmoothedLatencySeconds\) > 0\.25/.test(fn))
check('映射新鲜度守卫 0.35s（旧映射不外推穿静音/欠载间隙）',
  /elapsed > -0\.05 && elapsed < 0\.35/.test(fn) && !/elapsed < 2\.0/.test(fn))
check('双估算分歧 >0.35s 不采用映射（旧 0.75s 容忍已收紧）',
  /fabs\(sourceFrameDiff\) <= 0\.35/.test(fn) && !/<= 0\.75/.test(fn))
check('连续 3 拍分歧 >0.25s 熔断映射 2s、<0.08s 解除',
  /fabs\(sourceFrameDiff\) > 0\.25/.test(fn) &&
  /watchdogSourceBadStreak >= 3/.test(fn) &&
  /watchdogSourceDistrustUntilHostSeconds = nowHostSeconds \+ 2\.0/.test(fn) &&
  /fabs\(sourceFrameDiff\) < 0\.08/.test(fn))
check('发布位置单调守卫（同代际永不后退）',
  /correctedPosition = MAX\(correctedPosition, self\.watchdogPositionSeconds\)/.test(fn))
check('每拍纠偏增益模型（0.3s 时间常数）+ 限幅 10ms+采样间隔20%',
  /watchdogGain = 1\.0 - exp\(-dt \/ 0\.3\)/.test(fn) &&
  /maxCorrectionSeconds = 0\.01 \+ dt \* 0\.2/.test(fn) &&
  /LXClampDouble\(errorSeconds \* watchdogGain, -maxCorrectionSeconds, maxCorrectionSeconds\)/.test(fn))
check('管线延迟不重复扣 outputNode.latency（presentationLatency 已含）',
  /presentationLatency 已含 outputNode/.test(SRC))
check('代际/变速/长间隔重新锚定不跨断点限速',
  /watchdogGeneration != self\.playbackGeneration/.test(fn) &&
  /fabsf\(self\.watchdogRate - self\.currentRate\) > 0\.001f/.test(fn) &&
  /dt <= 0 \|\| dt > 2\.0/.test(fn))
check('暂停/缓冲作废看门狗锚点（恢复不按墙钟虚涨）',
  /if \(!watchdogActive\) \{[\s\S]*?self\.watchdogPositionSeconds = -1;/.test(fn))
check('纠偏留痕日志节流 5s（raw/expected/分歧/延迟原值与平滑值）',
  /clockWatchdog corrections=%lld/.test(fn) &&
  /nowHostSeconds - self\.watchdogLastLogHostSeconds >= 5\.0/.test(fn))

check('JS 看门狗只对 nativeFlac 软纠偏、其它引擎硬重锚不变（AE 不动）',
  /if \(!isNativeFlacActive\(\) \|\| forceHard \|\| !audioClock\.hasAnchor\) \{\s*\n\s*audioClock\.setAnchor\(sampledMs, rate, true\)/.test(JS))
check('JS 死区 20ms 不重锚、20~300ms 追 12%、>300ms 硬重锚',
  /Math\.abs\(errorMs\) <= 20\) return/.test(JS) &&
  /Math\.abs\(errorMs\) > 300/.test(JS) &&
  /clockMs \+ errorMs \* 0\.12/.test(JS))
check('周期校准走看门狗、缓冲恢复首拍 forceHard；快路径 nativeFlac 不锚时钟',
  /anchorAudioClockWatchdog\(anchoredPositionMs\(position, stamped\.snapshotAt, stamped\.ageMs, calibStartedAt\), settingState\.setting\['player\.playbackRate'\], wasBufferingHold\)/.test(JS) &&
  /if \(!isNativeFlacActive\(\)\) \{\s*\n\s*anchorAudioClockWatchdog\(position \* 1000/.test(JS))
check('行级探针 nativeFlac 用纠偏后时钟时间不用原始采样',
  (JS.match(/verifyLyricLineSync\(watchdogEngineTimeMs\(position\)\)/g) || []).length === 2)

// —— 行为模型：与实现相同常数 ——
// 原生限速：dt=0.1、rate=1，采样在真值 ±120ms 间横跳（提前/滞后交替）
const nativeStep = (state, raw, dt = 0.1, rate = 1) => {
  if (state.pos == null) { state.pos = raw; return raw }
  const expected = state.pos + dt * rate
  const gain = 1 - Math.exp(-dt / 0.3)
  const maxCorr = 0.01 + dt * 0.2
  const err = Math.max(-maxCorr, Math.min(maxCorr, (raw - expected) * gain))
  state.pos = Math.max(expected + err, state.pos)
  return state.pos
}
{
  const state = { pos: null }
  let prev = -Infinity
  let maxJump = 0
  let monotonic = true
  for (let i = 0; i < 200; i++) {
    const truth = i * 0.1
    const raw = truth + (i % 2 === 0 ? 0.12 : -0.12)
    const out = nativeStep(state, raw)
    if (out < prev) monotonic = false
    if (i > 0) maxJump = Math.max(maxJump, Math.abs(out - prev - 0.1))
    prev = out
  }
  check('模型：±120ms 交替抖动下输出单调不后退', monotonic)
  check('模型：单拍偏离匀速推进 ≤30ms（增益+限幅生效）', maxJump <= 0.0301)
  check('模型：抖动下输出贴近真值（末拍误差 <150ms）', Math.abs(prev - 19.9) < 0.15)
}
{
  // 真实偏差 300ms（恒定提前）：约 1s 内平滑收敛且不跳变
  const state = { pos: 0 }
  let out = 0
  for (let i = 1; i <= 20; i++) out = nativeStep(state, i * 0.1 + 0.3)
  check('模型：恒定 300ms 偏差 20 拍内收敛到 <60ms', Math.abs(out - (2.0 + 0.3)) < 0.06)
}
// JS 软纠偏：死区内不动、部分追赶、超限硬锚
const jsStep = (clockMs, sampledMs) => {
  const errorMs = sampledMs - clockMs
  if (Math.abs(errorMs) <= 20) return clockMs
  if (Math.abs(errorMs) > 300) return sampledMs
  return clockMs + errorMs * 0.12
}
check('模型：JS 死区内不重锚（扫亮匀速）', jsStep(10000, 10012) === 10000)
check('模型：JS 100ms 误差只追 12ms 不跳变', jsStep(10000, 10100) === 10012)
check('模型：JS >300ms 真实失步硬重锚', jsStep(10000, 10400) === 10400)
{
  // JS 交替 ±80ms 采样：时钟每拍推进量应远小于采样跳变 160ms
  let clock = 0
  let maxDelta = 0
  for (let i = 1; i <= 100; i++) {
    clock += 100 // 锚点外推一拍
    const sampled = i * 100 + (i % 2 === 0 ? 80 : -80)
    const before = clock
    clock = jsStep(clock, sampled)
    maxDelta = Math.max(maxDelta, Math.abs(clock - before))
  }
  check('模型：JS 交替抖动下单拍纠偏 ≤16ms（采样跳变 160ms 的十分之一）', maxDelta <= 16.01)
}

if (failures > 0) {
  console.log(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
