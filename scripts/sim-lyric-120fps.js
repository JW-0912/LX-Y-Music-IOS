/**
 * sim-lyric-120fps.js
 *
 * 逐字扫亮 + 位置时钟 120FPS 契约（2026-12-14 用户亲定「做到120」）。
 *
 * 链路核查结论：
 * - Info.plist CADisableMinimumFrameDurationOnPhone=true 已解锁 ProMotion，
 *   RN 的 CADisplayLink 未设 preferredFramesPerSecond 上限，rAF 在
 *   120Hz 设备上可达 120FPS（帧间隔约 8.3ms）；
 * - audioClock 锚点外推是连续时钟（performance.now），输出分辨率不受
 *   100ms 桥校准限制，校准只纠漂移、看门狗软纠偏；
 * - 真正压帧率的是自家代码：逐字 2% 进度量化（1s 长字实测约 40FPS 视觉更新）、
 *   歌词列表 scrollEventThrottle=16、每帧重复解析颜色字符串。
 *
 * 本契约守住：逐字每帧送最新进度不量化、时钟毫秒直取、滚动事件
 * 节流 8ms、混色解析缓存、ProMotion 解锁键在位。
 * 运行：node scripts/sim-lyric-120fps.js
 */

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

let failures = 0
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  if (!ok) failures++
}

const plist = read('ios/LxMusicMobile/Info.plist')
check('ProMotion 解锁键 CADisableMinimumFrameDurationOnPhone=true',
  /<key>CADisableMinimumFrameDurationOnPhone<\/key>\s*<true\/>/.test(plist))

const karaoke = read('src/screens/PlayDetail/components/KaraokeLyric.tsx')
check('逐字 rAF 每帧驱动（无 setInterval 节流）',
  /requestAnimationFrame\(tick\)/.test(karaoke) && !/setInterval/.test(karaoke))
check('逐字进度不量化（旧 2% 步长已撤，每帧送最新进度）',
  /prev\.progress !== s\.progress/.test(karaoke) && !/>=\s*0\.02/.test(karaoke))
check('逐字时钟毫秒直取 getTimeMs（免每帧秒↔毫秒换算）',
  /audioClock\.getTimeMs\(\)/.test(karaoke))

const clock = read('src/core/player/audioClock.ts')
check('位置时钟连续外推（performance.now 锚点，非采样保持）',
  /performance\.now\(\) - this\.anchorSystemMs/.test(clock) &&
  /getTimeMs\(\)/.test(clock))

const line = read('src/screens/PlayDetail/components/KaraokeLine.tsx')
check('混色颜色解析缓存（120FPS 每帧不重复正则解析）',
  /rgbCache/.test(line) && /rgbCache\.get\(color\)/.test(line))

const lyric = read('src/screens/PlayDetail/Vertical/Lyric.tsx')
check('歌词滚动 rAF 每帧驱动', /requestAnimationFrame\(loop\)/.test(lyric))
check('滚动事件节流 8ms（约 120Hz，旧 16ms 已撤）',
  /scrollEventThrottle=\{8\}/.test(lyric) && !/scrollEventThrottle=\{16\}/.test(lyric))

// 行为模型：1s 长字在 120FPS 下，旧 2% 量化 vs 新每帧更新的视觉更新次数
const frames = 120
let oldUpdates = 0
let lastOld = 0
for (let i = 1; i <= frames; i++) {
  const progress = i / frames
  if (Math.abs(progress - lastOld) >= 0.02) { oldUpdates++; lastOld = progress }
}
check(`行为模型：1s 长字旧量化视觉更新约 40 次/秒（实测 ${oldUpdates}），新版每帧 120 次/秒`,
  oldUpdates >= 35 && oldUpdates <= 45)

console.log(failures ? `\n${failures} 项失败` : '\n全部通过')
process.exit(failures ? 1 : 0)
