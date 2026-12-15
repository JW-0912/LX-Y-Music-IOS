/**
 * sim-fsplayer-startup-buffering.js
 *
 * FS 原型起播缓冲契约。
 *
 * 背景（真机形态）：低门槛参数整组压低后起播一声后静音，
 * #36 与聚合版两版皆然。参数整组回退 #34 默认先恢复能播，
 * 缓冲逐项单加真机验，不再整组一起上。
 *
 * 守卫：只单加 probesize 一项，其余低门槛参数逐项不在、自动起播回默认关、整首下载延后在。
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
const lacks = (src, re, msg) => { if (re.test(src)) reasons.push(msg) }

lacks(swift, /"packet-buffering"/, 'packet-buffering 还在改（参数未回退默认）')
lacks(swift, /"min-frames"/, 'min-frames 还在改（预读停太早一声后静音）')
lacks(swift, /"next-high-water-mark-ms"/, 'next 高水位还在改（参数未回退默认）')
lacks(swift, /"last-high-water-mark-ms"/, 'last 高水位还在改（参数未回退默认）')
lacks(swift, /forKey: "vn"|forKey: "sn"|forKey: "nodisp"/, 'vn/sn/nodisp 还在改（参数未回退默认）')
has(swift, /setFormatOptionIntValue\(262144, forKey: "probesize"\)/,
  'probesize 单加项不在（逐项修缓冲第一项）')
lacks(swift, /"analyzeduration"/, 'analyzeduration 还在改（参数未回退默认）')
has(swift, /player\.shouldAutoplay = false/,
  '自动起播没回默认关（与 #34 不一致）')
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

has(swift, /noteRendered\(bytes: Int\(length\)\)/, 'PCM样本真值计数不在')
has(swift, /samplePosition\(\)/, '样本真值位置不在')
has(swift, /dt \* 0\.04/, '动态纠偏没按时间限速')
has(swift, /finishSeekSoon/, 'seek完成没代际防闪结算')
lacks(swift, /pendingSeekIsRefine|accurateRefineDone/, '二次精准微调 seek 还在（跳转缓冲两次）')
has(swift, /if let pendingSeekTarget \{ return pendingSeekTarget \}/, 'seek在途还报旧位置闪旧行')
lacks(swift, /enableAccurateSeek\(false\)/, 'seek 还关精准等二次微调（跳转缓冲两次）')
has(swift, /seek 在途状态闩锁/, 'seek在途状态没闩锁（缓冲显示翻两次）')
has(swift, /pendingSeekTarget == nil \{[\s\S]*?emitState\(player\.isPlaying\(\) \? "playing"/, '缓冲翻playing没等seek落地')
has(swift, /seekGeneration/, 'seek settle代际守卫不在')
const karaoke = read('src/screens/PlayDetail/components/KaraokeLyric.tsx')
has(karaoke, /setState\(prev =>/, '整行闪高亮失活没清React state')
const lyric = read('src/plugins/lyric.ts')
has(lyric, /audioClock\.setAnchor\(audioClock\.getTime\(\) \* 1000 \+ delta/, '偏移变更没挪audioClock锚点两路同帧生效')
lacks(karaoke, /getLyricOffsetMs/, '逐字还额外加偏移吃双份')
has(lyric, /行号只前进守卫/, '行号只前进守卫不在（换行闪一帧）')
has(lyric, /publishLineAtAudioClock/, '整行没统一吃audioClock动态真值')
has(lyric, /LYRIC_OFFSET_BASE_MS = 0/, '固定偏移基准没清零')
const progress = read('src/core/init/player/playProgress.ts')
has(progress, /getLyricClockCompensationMs = \(\) => -getLyricOffsetMs\(\)/, '逐字补偿还留固定残值')
lacks(progress, /100 - getLyricOffsetMs/, '逐字补偿还写死100')
const vertical = read('src/screens/PlayDetail/Vertical/Lyric.tsx')
lacks(vertical, /100 - getLyricOffsetMs/, '点歌词行补偿还写死100')
const offsetSetting = read('src/screens/PlayDetail/components/SettingPopup/settings/SettingLyricOffset.tsx')
has(offsetSetting, /toFixed\(2\)/, '偏移开关不是0.00秒格式')
has(offsetSetting, /step=\{10\}/, '偏移步进不是0.01秒')

if (reasons.length) {
  console.error('FAIL sim-fsplayer-startup-buffering')
  reasons.forEach(reason => console.error(` - ${reason}`))
  process.exit(1)
}
console.log('PASS sim-fsplayer-startup-buffering')
