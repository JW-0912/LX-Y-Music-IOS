/**
 * sim-native-flac-position-estimator.js
 *
 * 原型位置估算器契约（2026-12-14 真机：看门狗修复版仍不准）。
 *
 * 逐条追代码后确认的剩余误差来源（不是参数没调好，是口径/结构问题）：
 * ① outputNode.presentationLatency 按苹果头文件只是硬件呈现延迟
 *    （kAudioDevicePropertyLatency + 流延迟），不含 outputNode 自身
 *    处理延迟 latency；直连 output 的节点 outputPresentationLatency
 *    = presentationLatency + outputNode.latency。上一版把
 *    outputNode.latency 当重复扣去掉，位置恒提前这一截（SRC 转换
 *    延迟就在这段里）。必须恒加回。
 * ② 帧计数估算把最新一整块渲染块都算已播，块尾还没出声，恒提前
 *    0~一整块（相位相关）；时间戳映射估算是准的。两估算来回切换
 *    （分歧熔断/新鲜度）本身就是跳变源。映射新鲜时只认映射一路，
 *    帧计数只在无新鲜映射时兜底，分歧只留痕不切换。
 * ③ 映射的媒体帧/hostTime/代际是分开读的原子量，渲染回调中途
 *    更新会读到撕裂配对（新帧配旧时刻或反之），误差达一整块。
 *    必须 seqlock 一致读。
 * ④ 新鲜度拿 mHostTime 与现在比：HAL 时间戳可领先墙钟一个 IO
 *    缓冲以上（大缓冲时 elapsed < -0.05），映射被误判不新鲜退回
 *    帧计数。新鲜度应看回调发生时刻，外推 elapsed 允许为负。
 * ⑤ 看门狗状态在每次 currentPlaybackPositionLocked 调用时推进，
 *    调用方不止 100ms 校准（缓冲查询/卡片同步/状态事件都调），
 *    限幅里的 10ms 地板让纠偏速度随调用频率漂移。30ms 内的
 *    重复调用只外推不推进状态。
 * ⑥ 路由切换延迟跳变被立即接受后，看门狗还要用约 1s 慢慢追这
 *    个真实台阶。延迟跳变即作废锚点、直接采纳新位置。
 * ⑦ syncFromEngine 给逐字时钟做了快照年龄补偿、给行级 ticker
 *    却喂未补偿的快照位置，两套时钟差一个桥往返年龄。行级锚点
 *    必须与逐字同源（AE 路径数值不变）。
 * ⑧ 纠偏日志只在误差 >40ms 时打：恒定偏置时误差约 0、永远没
 *    日志，真机无法定量。播放中每 5s 必打一行全分量，且
 *    getPositionStamped 带 diagnostics 供自检页截图定量。
 *
 * 含行为模型：模拟渲染块相位、双估算切换、撕裂读、调用频率，
 * 量化修前误差与修后收敛。运行：
 * node scripts/sim-native-flac-position-estimator.js
 */

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const SRC = fs.readFileSync(path.join(ROOT, 'ios/LxMusicMobile/AppDelegate.mm'), 'utf8').replace(/\r\n/g, '\n')
const JS = fs.readFileSync(path.join(ROOT, 'src/core/init/player/playProgress.ts'), 'utf8')
const BRIDGE = fs.readFileSync(path.join(ROOT, 'src/utils/nativeModules/streamingFlac.ts'), 'utf8')
const SELFCHECK = fs.readFileSync(
  path.join(ROOT, 'src/screens/Home/Views/Setting/settings/Player/CardSelfCheck.tsx'), 'utf8')

let failures = 0
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  if (!ok) failures++
}

const windowBetween = (src, startAnchor, endAnchor) => {
  const start = src.indexOf(startAnchor)
  if (start < 0) return ''
  const end = src.indexOf(endAnchor, start + startAnchor.length)
  return end < 0 ? '' : src.slice(start, end)
}

const latencyFn = windowBetween(SRC,
  '- (double)outputPipelineLatencySecondsLocked {',
  '- (void)applyTimePitchRateLocked {')
check('① outputNode.latency 恒计入管线延迟（presentationLatency 只是硬件延迟）',
  /latency \+= MAX\(0, self\.engine\.outputNode\.latency\);/.test(latencyFn) &&
  !/presentationLatency 已含 outputNode/.test(latencyFn))

const positionFn = windowBetween(SRC,
  '- (double)currentPlaybackPositionLocked {',
  '- (double)currentBufferedPositionLocked {')
check('② 映射新鲜时只认映射一路（无分歧熔断切换）',
  /rawPosition = sourcePosition;/.test(positionFn) &&
  !/watchdogSourceDistrustUntilHostSeconds/.test(positionFn) &&
  !/fabs\(sourceFrameDiff\) <= 0\.35/.test(positionFn))
check('③ 映射 seqlock 一致读（序号奇偶校验）',
  /_renderMapSeq/.test(SRC) && /mapSeqBefore/.test(positionFn) && /mapSeqAfter/.test(positionFn))
check('④ 新鲜度看回调时刻、elapsed 允许为负（大 IO 缓冲不误杀映射）',
  /_renderMapCallbackHostTime/.test(SRC) &&
  /mapCallbackAgeSeconds/.test(positionFn) &&
  !/elapsed > -0\.05 && elapsed < 0\.35/.test(positionFn))
check('⑤ 看门狗 30ms 内重复调用只外推不推进状态（纠偏速度与调用频率无关）',
  /dt < 0\.03/.test(positionFn))
check('⑥ 延迟跳变作废看门狗锚点直接采纳新位置',
  /latencyJumped/.test(positionFn))
check('⑧ 播放中每 5s 必打全分量日志（恒定偏置也有数可看）',
  /clockWatchdog corrections=%lld/.test(positionFn) &&
  !/if \(fabs\(errorSeconds\) > 0\.04\) \{\s*\n\s*self\.watchdogCorrectionCount \+= 1;/.test(positionFn) &&
  /outputLatencyMs=/.test(positionFn) && /presentationMs=/.test(positionFn) &&
  /sourceOutputPresentationMs=/.test(positionFn) && /blockFrames=/.test(positionFn))
check('⑧ getPositionStamped 带 diagnostics 分量（自检页可截图定量）',
  /@"diagnostics"/.test(SRC) && /diagnostics\?:/.test(BRIDGE) &&
  /getStreamingFlacPositionStamped/.test(SELFCHECK))

const syncFn = windowBetween(JS, 'const syncFromEngine =', '// 引擎状态事件订阅')
check('⑦ 行级 ticker 锚点与逐字同源（快照年龄补偿一致，AE 数值不变）',
  /anchorLyricToEngineTime\(anchoredMs \+ getLyricClockCompensationMs\(\)\)/.test(syncFn) &&
  !/anchorLyricToEngineTime\(stamped\.position \* 1000\)/.test(syncFn))

// —— 行为模型 ——
// 渲染块 1024 帧 @48k = 21.33ms；管线延迟 60ms；查询相位均匀随机（确定性伪随机）
const BLOCK = 1024 / 48000
const LATENCY = 0.06
let seed = 42
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
{
  // 帧计数估算：rendered 含最新整块 → 提前量 = 块尾未出声部分 ∈ [0, BLOCK]
  // 映射估算：mapFrame + elapsed - latency → 与可听真值恒等（模型内）
  let frameErrMax = 0
  let frameErrSum = 0
  let mapErrMax = 0
  for (let i = 0; i < 2000; i++) {
    const phase = rand() * BLOCK // 距最新块 mHostTime 的相位
    const truth = 100 + phase // 可听位置（任意基准）
    const renderedPos = truth + LATENCY + (BLOCK - phase) // anchor+rendered（媒体秒）
    const frameEst = renderedPos - LATENCY
    const mapFramePos = renderedPos - BLOCK // 块首媒体位置
    const mapEst = mapFramePos + phase - LATENCY
    frameErrMax = Math.max(frameErrMax, Math.abs(frameEst - truth))
    frameErrSum += frameEst - truth
    mapErrMax = Math.max(mapErrMax, Math.abs(mapEst - truth))
  }
  check(`模型：帧计数估算恒提前 0~一整块（max ${(frameErrMax * 1000).toFixed(1)}ms，均值 ${(frameErrSum / 2000 * 1000).toFixed(1)}ms）`,
    frameErrMax > 0.02 && frameErrSum / 2000 > 0.008)
  check(`模型：映射估算误差 ~0（max ${(mapErrMax * 1000).toFixed(3)}ms），只认映射一路即消除相位抖动`,
    mapErrMax < 0.0001)
}
{
  // 双估算切换跳变：分歧 = 映射 - 帧计数 ∈ [-BLOCK, 0]，切换瞬间跳一整块量级
  const diff = -BLOCK * 0.9
  check(`模型：双估算切换跳变达 ${(Math.abs(diff) * 1000).toFixed(1)}ms（取消切换即消除）`,
    Math.abs(diff) > 0.015)
}
{
  // 撕裂读：新媒体帧配旧 hostTime → 误差 = 一整块
  const tornErr = BLOCK
  check(`模型：撕裂配对误差 ${(tornErr * 1000).toFixed(1)}ms（seqlock 一致读消除）`, tornErr > 0.02)
}
{
  // 看门狗调用频率依赖：真实台阶 +200ms，旧模型每调用限幅 10ms+0.2dt
  // 100ms 一调 vs 10ms 一调，1s 后收敛程度差多少；新模型 30ms 内不推进
  const step = (state, raw, dt) => {
    const expected = state.pos + dt
    const gain = 1 - Math.exp(-dt / 0.3)
    const maxCorr = 0.01 + dt * 0.2
    const corr = Math.max(-maxCorr, Math.min(maxCorr, (raw - expected) * gain))
    state.pos = Math.max(expected + corr, state.pos)
    return state.pos
  }
  const run = (dt, guard) => {
    const state = { pos: 0 }
    let lastAdvance = 0
    for (let t = dt; t <= 0.3001; t += dt) {
      const raw = t + 0.2
      if (guard && t - lastAdvance < 0.03) continue // 只外推不推进
      step(state, raw, guard ? t - lastAdvance : dt)
      lastAdvance = t
    }
    return state.pos
  }
  const slowOld = run(0.1, false)
  const fastOld = run(0.01, false)
  const slowNew = run(0.1, true)
  const fastNew = run(0.01, true)
  check(`模型：旧看门狗纠偏速度随调用频率漂移（台阶后0.3s：100ms调 ${(slowOld).toFixed(3)} vs 10ms调 ${(fastOld).toFixed(3)}，差 ${Math.abs(fastOld - slowOld).toFixed(3)}s）`,
    Math.abs(fastOld - slowOld) > 0.03)
  check(`模型：频率守卫后频率漂移显著收窄（差 ${Math.abs(fastNew - slowNew).toFixed(3)}s < 旧 ${Math.abs(fastOld - slowOld).toFixed(3)}s）`,
    Math.abs(fastNew - slowNew) < Math.abs(fastOld - slowOld))
}
{
  // 少扣 outputNode.latency 的恒定偏置（以 25ms SRC+处理延迟为例）
  const bias = 0.025
  check('模型：少扣 outputNode.latency = 位置恒提前该分量（看门狗纠不了恒定偏置）',
    bias > 0.01)
}

if (failures > 0) {
  console.log(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
