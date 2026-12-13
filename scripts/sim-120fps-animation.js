/**
 * sim-120fps-animation.js — 全软件动画 120FPS 契约（2026-12-14 用户亲定）
 *
 * 守住四点，任一被改回去即报错：
 * 1. Info.plist 开 CADisableMinimumFrameDurationOnPhone（ProMotion 解锁，
 *    否则 RN Animated/rAF 在 iPhone 上被系统压到 60Hz）。
 * 2. 逐字扫亮每帧更新，不再量化步长（旧 2% 量化把长字压到约 50FPS）。
 * 3. 全部 scrollEventThrottle <= 8ms（120FPS 帧间隔约 8.3ms，
 *    16ms 节流会把滚动事件压到 60Hz）。
 * 4. audioClock 提供 getTimeMs 供每帧直取，免秒↔毫秒换算误差。
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
let failures = 0
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  if (!ok) failures++
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const plist = read('ios/LxMusicMobile/Info.plist')
check('Info.plist ProMotion 解锁键为 true',
  /<key>CADisableMinimumFrameDurationOnPhone<\/key>\s*<true\/>/.test(plist))

const karaoke = read('src/screens/PlayDetail/components/KaraokeLyric.tsx')
check('逐字扫亮每帧更新（无 2% 量化）',
  karaoke.includes('prev.progress !== s.progress') && !karaoke.includes('>= 0.02'))
check('逐字走 getTimeMs 直取', karaoke.includes('audioClock.getTimeMs()'))

const clock = read('src/core/player/audioClock.ts')
check('audioClock.getTimeMs 存在', /getTimeMs\(\): number/.test(clock))

const walk = (dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p)
  }
  return out
}
let throttleOk = true
let throttleCount = 0
for (const file of walk(path.join(ROOT, 'src'))) {
  const text = fs.readFileSync(file, 'utf8')
  for (const m of text.matchAll(/scrollEventThrottle\s*[=:]\s*\{?(\d+)\}?/g)) {
    throttleCount++
    if (Number(m[1]) > 8) {
      throttleOk = false
      console.log(`  超限: ${path.relative(ROOT, file)} = ${m[1]}ms`)
    }
  }
}
check(`scrollEventThrottle 全部 <=8ms（共 ${throttleCount} 处）`, throttleOk && throttleCount > 0)

console.log(failures ? `\n${failures} 项失败` : '\n全部通过')
process.exit(failures ? 1 : 0)
