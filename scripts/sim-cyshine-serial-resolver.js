'use strict'
// 栖弦串行取链 + 定时直接暂停契约（2026-12-31 用户亲定语义）
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n')
let fail = 0
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) fail += 1 }
const utils = read('src/core/music/utils.ts')
const player = read('src/core/player/player.ts')
const controller = read('src/plugins/player/controller.ts')
const userApi = read('src/core/init/userApi/index.ts')
const timer = read('src/core/player/timeoutExit.ts')
const sdk = read('src/utils/musicSdk/index.js')

check('音质外层脚本内层串行', /for \(const q of qualities\) \{\s*\n\s*for \(const script of scripts\)/.test(utils))
check('降档到底 128k 无下限闸', utils.includes("'320k', '192k', '128k'") && !utils.includes('atLeast320k'))
check('每源 6 秒硬上界', userApi.includes('}, 6_000)'))
check('成功路径零 HEAD 验真', !userApi.includes("method: 'HEAD'"))
check('无整首重试/延迟重试乘法', !player.includes('delayRetry') && !player.includes('isRetryed'))
check('失败立即跳歌上限 10', player.includes('consecutiveFailureSkips <= 10'))
check('播放失败排除续跑', controller.includes('excludeCurrentAttempt') && controller.includes('markDeadUrl'))
check('跨平台救援版本感知', sdk.includes('targetIsLive') && sdk.includes('every(x => set.has(x))'))
check('换源缓存 v2 防旧顶替', utils.includes('_v2'))
check('定时到期直接暂停不退出', timer.includes('pauseHandler?.()') && !timer.includes("exitApp('"))
check('定时回前台墙钟复核', timer.includes('deadlineAt'))
if (fail) process.exit(1)
console.log('PASS  栖弦串行取链定时契约')
