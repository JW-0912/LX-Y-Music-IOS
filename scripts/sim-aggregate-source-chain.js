/**
 * sim-aggregate-source-chain.js
 *
 * 聚合识别 + 栖弦串行取链契约（2026-12-31）。
 *
 * 守卫：聚合识别缓存、死档死链记忆、切歌真取消、出声作废；
 * 串行逐源/降到 128k/无重试乘法由 sim-cyshine-serial-resolver 守。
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
has(aggregate, /markDeadQuality/, '死档记忆不在')
has(utils, /isDeadQuality\(musicInfo\.id, script\.id/, '死档没有在串行取链里跳过')
has(aggregate, /isDeadUrl/, '死链记忆不在')
has(player, /cancelInFlightFetch\(\)\s*\n\s*beginFetchGeneration\(\)/, '切歌没有真取消旧取链')
has(userApiInit, /cancelUserApiRequest\(requestKey\)/, '脚本请求取消没有接 reject')
has(controller, /invalidateFetchOnSound\(playerState\.musicInfo\.id\)/, '出声后没有作废在途取链')
lacks(utils, /atLeast320k/, '320k 下限闸门回潮')
lacks(aggregate, /playUrlTimeout|greyOut|markGrey/, '借了不该借的总超时或画灰')

if (reasons.length) {
  console.error('FAIL sim-aggregate-source-chain')
  reasons.forEach(reason => console.error(` - ${reason}`))
  process.exit(1)
}
console.log('PASS sim-aggregate-source-chain')
