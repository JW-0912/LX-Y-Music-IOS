/**
 * sim-fsplayer-startup-buffering.js
 *
 * FS 原型起播缓冲契约。
 *
 * 背景（真机形态）：同样的 FLAC，LX-FMusic 没开预加载不用缓冲，
 * 咱们 FS 原型开了预载还缓冲。差距在起播门槛：FS 默认视频向参数
 * （packet-buffering 开、min-frames 50000、探针大默认值）、prepared
 * 后等通知回主队列才 play、起播后整首下载立刻抢同一条带宽。
 *
 * 守卫：低门槛 options 逐项在、自动起播条件在、整首下载延后在。
 * 取链/逐字/整行/第一歌词页不在本契约改动面。
 *
 * 运行：node scripts/sim-fsplayer-startup-buffering.js
 * 退出码：全部通过 0，否则 1。
 */

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const swift = read('ios/LxMusicMobile/AetherPlayerModule.swift')
const player = read('src/plugins/player/aetherPlayer.ts')
const reasons = []
const has = (src, re, msg) => { if (!re.test(src)) reasons.push(msg) }

has(swift, /setPlayerOptionIntValue\(0, forKey: "packet-buffering"\)/,
  'packet-buffering 没关（卡顿后攒够才出声）')
has(swift, /setPlayerOptionIntValue\(5, forKey: "min-frames"\)/,
  'min-frames 没压到 5（默认 50000 视频向预读）')
has(swift, /setPlayerOptionIntValue\(300, forKey: "next-high-water-mark-ms"\)/,
  'next 高水位没压到 300ms')
has(swift, /setPlayerOptionIntValue\(1000, forKey: "last-high-water-mark-ms"\)/,
  'last 高水位没压到 1000ms')
has(swift, /setPlayerOptionIntValue\(1, forKey: "vn"\)/, '视频轨没关')
has(swift, /setFormatOptionIntValue\(262144, forKey: "probesize"\)/,
  'probesize 没压到 256KB（建项探针等满）')
has(swift, /setFormatOptionIntValue\(500000, forKey: "analyzeduration"\)/,
  'analyzeduration 没压到 0.5 秒')
has(swift, /player\.shouldAutoplay = autoplay\.boolValue && startPosition\.doubleValue <= 0/,
  '无偏移自动起播条件不在（prepared 后等主队列 play）')
has(swift, /setPlayerOptionIntValue\(1, forKey: "enable-accurate-seek"\)/,
  '精准 seek 被关了（落点不许退）')
has(player, /setTimeout\(\(\) => \{\s*\n\s*if \(cacheState == state && currentTrackId == state\.trackId/,
  '整首下载延后自检不在（起播抢带宽）')
has(player, /\}, 20000\)/, '整首下载延后不是 20 秒')
has(swift, /session\.outputLatency\) \+ max\(0, session\.ioBufferDuration\)/,
  '锚点没扣输出延迟真值（歌词比人声快）')
has(swift, /lastKnownPosition = max\(lastKnownPosition, extrapolated\)/,
  '位置外推不是只前进（歌词回跳）')
has(swift, /let position = audiblePosition\(rawPosition\)/,
  'seek 落地重锚没扣延迟')

if (reasons.length) {
  console.error('FAIL sim-fsplayer-startup-buffering')
  reasons.forEach(reason => console.error(` - ${reason}`))
  process.exit(1)
}
console.log('PASS sim-fsplayer-startup-buffering')
