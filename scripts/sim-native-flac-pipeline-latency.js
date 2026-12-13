/**
 * sim-native-flac-pipeline-latency.js
 *
 * 「原生 FLAC 位置必须扣下游管线延迟、seek 必须清管线残留」契约
 * （2026-12-14 原型版真机：逐字和 seek 落点都不准）。
 *
 * 根因：_renderedFrames 在源节点回调取帧时计数，但帧还要穿过
 * timePitch → mixer 链 → mainMixer → outputNode → 硬件呈现才到耳朵。
 * 不扣这段管线延迟，报出的位置恒比可听位置靠前（逐字提前）；seek 时
 * 下游节点还压着旧位置已取走未出声的帧，不清就会先漏旧声音（落点不准）。
 *
 * 修法：位置 = anchor + rendered - 实测管线延迟（节点 latency +
 * outputNode.presentationLatency，报 0 时退回会话 outputLatency +
 * IOBufferDuration）× 倍率；1 倍速旁路 timePitch 去掉其算法延迟；
 * seek 两条路径（桥侧 seekToStream / 解码侧 applyPendingSeekIfNeeded）
 * 都逐节点 reset 清残留。
 *
 * 运行：node scripts/sim-native-flac-pipeline-latency.js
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

let failures = 0
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  if (!ok) failures++
}

const latencyFn = windowBetween(SRC, '- (double)outputPipelineLatencySecondsLocked {', '- (void)applyTimePitchRateLocked {')
check('存在 outputPipelineLatencySecondsLocked', latencyFn.length > 0)
check('管线延迟只算干路不用 outputPresentationLatency 最大值（湿路 reverb 不拖晚主信号）',
  !/outputPresentationLatency/.test(latencyFn.replace(/\/\/[^\n]*/g, '')))
check('管线延迟含 timePitch 节点 latency（非旁路时）',
  /!self\.timePitchNode\.bypass\) latency \+= MAX\(0, self\.timePitchNode\.latency\)/.test(latencyFn))
check('管线延迟含 outputNode.presentationLatency',
  /self\.engine\.outputNode\.presentationLatency/.test(latencyFn))
check('presentationLatency 为 0 时退回会话 outputLatency + IOBufferDuration',
  /session\.outputLatency\) \+ MAX\(0, session\.IOBufferDuration\)/.test(latencyFn))
check('管线延迟钳在合理区间防异常值拖偏歌词',
  /LXClampDouble\(latency, 0, 2\.0\)/.test(latencyFn))

const positionFn = windowBetween(SRC, '- (double)currentPlaybackPositionLocked {', '- (double)currentBufferedPositionLocked {')
check('位置扣管线延迟（×倍率）作兜底',
  /outputPipelineLatencySecondsLocked\] \* MAX\(self\.currentRate/.test(positionFn) &&
  /framePosition = MAX\(0, \(double\)self\.completedFrames \/ self\.sampleRate - latencySeconds\)/.test(positionFn))
check('照 AE sourceTime：渲染时间戳映射优先、帧计数兜底',
  /_renderMapValid\.load/.test(positionFn) &&
  /secondsForHostTime:mach_absolute_time\(\)/.test(positionFn) &&
  /fabs\(sourcePosition - framePosition\) <= 0\.75/.test(positionFn) &&
  /_renderMapGeneration\.load\(std::memory_order_acquire\) == self\.playbackGeneration/.test(positionFn))
check('mHostTime 是渲染时刻非呈现时刻：外推必须再扣管线延迟',
  /elapsed \* MAX\(self\.currentRate, 0\.0f\) - latencySeconds/.test(positionFn))
check('渲染回调存媒体帧↔hostTime 映射（anchor+renderedBefore）',
  /_renderMapMediaFrame\.store\(_anchorFrameAtomic\.load\(std::memory_order_acquire\) \+ renderedBefore/.test(SRC) &&
  /kAudioTimeStampHostTimeValid/.test(SRC))
check('seek/切歌锚点写入同步原子锚点并作废旧映射',
  (SRC.match(/_anchorFrameAtomic\.store\(/g) || []).length >= 5 &&
  (SRC.match(/_renderMapValid\.store\(false/g) || []).length >= 4)

const rateFn = windowBetween(SRC, '- (void)applyTimePitchRateLocked {', '- (void)flushDownstreamPipelineLocked {')
check('1 倍速旁路 timePitch、变速解除旁路',
  /self\.timePitchNode\.bypass = fabsf\(self\.currentRate - 1\.0f\) < 0\.001f/.test(rateFn))
check('无绕过 helper 的 timePitch.rate 直写（旁路状态不会被覆盖）',
  (SRC.match(/timePitchNode\.rate = self\.currentRate/g) || []).length === 1)

const flushFn = windowBetween(SRC, '- (void)flushDownstreamPipelineLocked {', '- (void)resetRealtimeRenderStateLocked {')
check('清管线逐节点 reset（timePitch/reverb/mixer 链/mainMixer）',
  /\[self\.timePitchNode reset\]/.test(flushFn) &&
  /\[self\.reverbNode reset\]/.test(flushFn) &&
  /\[self\.engine\.mainMixerNode reset\]/.test(flushFn))

const seekBridge = windowBetween(SRC, 'RCT_REMAP_METHOD(seekTo,', 'RCT_REMAP_METHOD(setVolume,')
check('桥侧 seek 清下游管线残留', /\[self flushDownstreamPipelineLocked\]/.test(seekBridge))

const seekDecoder = windowBetween(SRC, '- (void)applyPendingSeekIfNeeded {', '- (void)schedulePCMBufferWithFrame:')
check('解码侧 applyPendingSeek 清下游管线残留', /\[self flushDownstreamPipelineLocked\]/.test(seekDecoder))

check('引擎启动留痕实测管线延迟（再不准先看数不猜常数）',
  /pipelineLatency=%\.1fms/.test(SRC))

const bufferingFn = windowBetween(SRC, '- (void)scheduleBufferingStateForGeneration:', '- (void)scheduleEndedStateForGeneration:')
check('缓冲通知不先关源、提前 return 复位标记（防位置永久冻结）',
  !/_sourceRenderingEnabled\.store\(false/.test(bufferingFn.split('dispatch_async')[0]) &&
  /_bufferingNotificationScheduled\.store\(false/.test(bufferingFn))
check('PCM 写入与 seek 清环同队列串行+代际校验（旧帧不串到落点前）',
  /frameGeneration != self\.playbackGeneration \|\| self\.seekRequested/.test(SRC))
check('渲染回调代际守卫（旧帧计数/映射不记到新锚点）',
  /callbackGeneration == generationAtEntry/.test(SRC))
check('seek/缓冲恢复低阈值出声',
  /resumeAfterBuffering \? MIN\(self\.startThresholdSeconds, 0\.5\)/.test(SRC))

const playProgress = fs.readFileSync(path.join(ROOT, 'src/core/init/player/playProgress.ts'), 'utf8')
check('nativeFlac 不走未验证 seek 重发/出声回拉/缓冲探测（精确帧 seek 不二次缓冲）',
  (playProgress.match(/driver != 'nativeFlac'/g) || []).length >= 2 &&
  /isAetherActive\(\) \|\| isNativeFlacActive\(\)\) return/.test(playProgress))
check('nativeFlac 位置校准 100ms + 快照年龄补偿',
  /isAetherActive\(\) \|\| isNativeFlacActive\(\)\) \? 100 : 1000/.test(playProgress) &&
  /anchoredPositionMs\(position, stamped\.snapshotAt/.test(playProgress))

if (failures > 0) {
  console.log(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
