/**
 * 切歌闪烁守卫（真机录屏 2026-12-15）：
 * 按钮闪=buffering 发 pause 翻 isPlay；进度条晚=切歌清零时长；
 * 歌词闪=新歌词先清行 -1 再亮首行。修状态发布时序，不动逐字整行逻辑。
 * 运行：node scripts/sim-track-toggle-flash.js
 */
const fs = require('fs')
const path = require('path')
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8')
let fail = 0
const has = (t, re, msg) => { if (!re.test(t)) { console.error('FAIL', msg); fail++ } }
has(read('src/plugins/player/controller.ts'), /case 'buffering':\s*\n\s*global\.lx\.isBuffering = true/, 'buffering 未置缓冲标志')
has(read('src/core/init/player/player.ts'), /if \(!global\.lx\.isBuffering\) setIsPlay\(false\)/, '缓冲仍翻按钮')
has(read('src/core/player/playInfo.ts'), /setProgress\(0, getMusicIntervalDuration\(musicInfo\)\)/, '切歌进度未带时长')
has(read('src/plugins/lyric.ts'), /hook\(lines\.length \? 0 : -1/, '歌词仍先清行闪')
if (fail) process.exit(1)
console.log('PASS sim-track-toggle-flash')
