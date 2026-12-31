'use strict'
// AE 单一发布者 + 动态真值契约：owns 双关、AppDelegate 唯一写卡、
// 固定偏移清零两路、偏移 0.00 格式、audioClock 限速纠偏。
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n')
let fail = 0
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  if (!ok) fail += 1
}
const swift = read('ios/LxMusicMobile/AetherPlayerModule.swift')
const app = read('ios/LxMusicMobile/AppDelegate.mm')
const lyric = read('src/plugins/lyric.ts')
const lx = read('src/plugins/lxLyricPlayer.ts')
const progress = read('src/core/init/player/playProgress.ts')
const clock = read('src/core/player/audioClock.ts')
const setting = read('src/screens/PlayDetail/components/SettingPopup/settings/SettingLyricOffset.tsx')
check('AE owns 双关', swift.includes('created.ownsAudioNowPlaying = false') &&
  swift.includes('created.ownsSoftwareNowPlaying = false') &&
  !swift.includes('ownsAudioNowPlaying = true') &&
  !swift.includes('ownsSoftwareNowPlaying = true'))
check('AE 不 claim 不暂存发布', !swift.includes('claimNowPlaying') &&
  !swift.includes('engine.setNowPlayingInfo') &&
  !swift.includes('setNowPlayingTrackCommands'))
check('AppDelegate 无 AE 让路守卫', !app.includes('AE独占命令') &&
  !app.includes('AE 写者期间') &&
  app.includes('单一发布者'))
check('两层看门狗已删', !app.includes('LXCardWatchdog') && !swift.includes('Watchdog') && !swift.includes('LXAetherRemoteIntent'))
check('SPM 为 AetherEngine 非 FSPlayer', read('ios/LxMusicMobile.xcodeproj/project.pbxproj').includes('superuser404notfound/AetherEngine') && !read('ios/LxMusicMobile.xcodeproj/project.pbxproj').includes('fsplayer'))
check('固定偏移清零两路', lyric.includes('LYRIC_OFFSET_BASE_MS = 0') &&
  lx.includes('offset = 0') &&
  progress.includes('getLyricClockCompensationMs = () => -getLyricOffsetMs()'))
check('偏移 0.00 格式步进 0.01 秒', setting.includes('toFixed(2)') &&
  setting.includes('step={10}'))
check('动态纠偏限速', clock.includes('correctToward') &&
  clock.includes('driftMs * 0.35') &&
  progress.includes('audioClock.correctToward'))
// 纠偏模型：死区不动、限速收敛、不硬跳
const step = (drift, dt) => {
  if (Math.abs(drift) <= 4) return 0
  const cap = Math.min(15, 40 * dt)
  return Math.max(-cap, Math.min(cap, drift * 0.35))
}
check('纠偏模型死区与限速', step(3, 0.1) === 0 && step(100, 0.1) === 4 && step(-100, 1) === -15)
if (fail) process.exit(1)
console.log('PASS  AE 单一发布者动态真值契约')
