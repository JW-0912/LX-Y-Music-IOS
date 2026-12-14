/**
 * sim-aggregate-source-chain.js
 *
 * 聚合音源专用链契约（借 LX-FMusic 1.1.3，爸爸 2026-12-14 拍板）。
 *
 * 守卫：聚合识别（正文带聚合、导入缓存）、专用链顺序不回落、
 * 死档死链记忆、切歌真取消、出声作废；不借总超时与画灰；
 * 精准匹配/徽标/降到 320k 定版不被本批改动碰掉。
 *
 * 运行：node scripts/sim-aggregate-source-chain.js
 * 退出码：全部通过 0，否则 1。
 */

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const aggregate = read('src/core/music/aggregateSource.ts')
const utils = read('src/core/music/utils.ts')
const player = read('src/core/player/player.ts')
const controller = read('src/plugins/player/controller.ts')
const userApi = read('src/core/userApi.ts')
const userApiInit = read('src/core/init/userApi/index.ts')
const reasons = []
const has = (src, re, msg) => { if (!re.test(src)) reasons.push(msg) }
const lacks = (src, re, msg) => { if (re.test(src)) reasons.push(msg) }

has(aggregate, /script\.includes\('聚合'\)/, '聚合识别不是按正文带聚合')
has(aggregate, /@user_api_aggregate_v1/, '聚合标记没有缓存键')
has(userApi, /warmAggregateFlag\(info\.id, script\)/, '导入时没有识别缓存聚合标记')
has(utils, /聚合专用链/, '聚合专用链不在取链入口')
has(player, /!isRetryed && !aggregate/, '聚合链还会回落普通重试')
has(aggregate, /markDeadQuality/, '死档记忆不在')
has(utils, /跳过死档/, '死档没有跳过不再重复刷新')
has(aggregate, /isDeadUrl/, '死链记忆不在')
has(player, /cancelInFlightFetch\(\)\s*\n\s*beginFetchGeneration\(\)/, '切歌没有真取消旧取链')
has(userApiInit, /cancelUserApiRequest\(requestKey\)/, '脚本请求取消没有接 reject')
has(controller, /invalidateFetchOnSound\(playerState\.musicInfo\.id\)/, '出声后没有作废在途取链')
has(utils, /atLeast320k/, '降到 320k 定版被碰掉了')
lacks(aggregate, /playUrlTimeout|greyOut|markGrey/, '借了不该借的总超时或画灰')

if (reasons.length) {
  console.error('FAIL sim-aggregate-source-chain')
  reasons.forEach(reason => console.error(` - ${reason}`))
  process.exit(1)
}
console.log('PASS sim-aggregate-source-chain')
