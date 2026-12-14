import { getData, saveData } from '@/plugins/storage'
import { getUserApiScript } from '@/utils/data'
import { requestMsg } from '@/utils/message'

/**
 * 聚合音源逻辑（借 LX-FMusic 1.1.3 音源优化，2026-12-14 爸爸拍板）。
 *
 * 借：聚合脚本识别（正文带「聚合」、导入识别一次缓存）、聚合专用链
 * （降音质 → 换平台 → 换脚本 → 下一首兜底，不回落普通策略）、
 * 死档死链记忆不再重复刷新、切歌真取消旧取链、出声作废在途取链。
 * 不借：总超时（咱们无总超时定版不推翻）、画灰列表。
 * 精准匹配、别名表、徽标三块、降到 320k 止全部保留原定版。
 */

const AGGREGATE_FLAGS_KEY = '@user_api_aggregate_v1'
const DEAD_TTL_MS = 10 * 60 * 1000

export const scriptIsAggregate = (script: string): boolean => script.includes('聚合')

let aggregateFlags: Record<string, boolean> | null = null
let aggregateFlagsPromise: Promise<Record<string, boolean>> | null = null

const loadAggregateFlags = async(): Promise<Record<string, boolean>> => {
  if (aggregateFlags) return aggregateFlags
  aggregateFlagsPromise ??= getData<Record<string, boolean>>(AGGREGATE_FLAGS_KEY)
    .then(data => {
      aggregateFlags = data ?? {}
      return aggregateFlags
    })
    .catch(() => {
      aggregateFlags = {}
      return aggregateFlags
    })
  return aggregateFlagsPromise
}

const saveAggregateFlags = async() => {
  if (!aggregateFlags) return
  await saveData(AGGREGATE_FLAGS_KEY, aggregateFlags).catch(() => {})
}

/** 导入/替换脚本时识别一次并缓存，之后冷启动跳过识别。 */
export const warmAggregateFlag = async(apiId: string, script?: string): Promise<boolean> => {
  if (!/^user_api/.test(apiId)) return false
  const flags = await loadAggregateFlags()
  const text = script ?? await getUserApiScript(apiId).catch(() => '')
  flags[apiId] = scriptIsAggregate(text)
  await saveAggregateFlags()
  return flags[apiId]
}

export const forgetAggregateFlags = async(apiIds: string[]) => {
  const flags = await loadAggregateFlags()
  let changed = false
  for (const id of apiIds) {
    if (id in flags) {
      delete flags[id]
      changed = true
    }
  }
  if (changed) await saveAggregateFlags()
}

/** 当前脚本是否聚合：有缓存用缓存，没缓存现读补识别并缓存。 */
export const isAggregateApi = async(apiId: string): Promise<boolean> => {
  if (!/^user_api/.test(apiId)) return false
  const flags = await loadAggregateFlags()
  if (apiId in flags) return flags[apiId]
  return warmAggregateFlag(apiId)
}

// —— 死档死链记忆：确认拿不到流的档位/地址不再重复刷新 ——
// 按 歌曲|脚本|平台|档位 记，10 分钟过期；成功取链清本首记忆。
// 聚合脚本把同一条失效地址返给低档位时，死链集合挡住反复挂同一死链。
const deadQualityMap = new Map<string, number>()
const deadUrlMap = new Map<string, number>()

const deadKey = (musicId: string, apiId: string, source: string, quality: string) =>
  `${musicId}|${apiId}|${source}|${quality}`

const pruneDead = (map: Map<string, number>) => {
  const now = Date.now()
  for (const [key, at] of map) {
    if (now - at >= DEAD_TTL_MS) map.delete(key)
  }
  if (map.size > 500) map.clear()
}

export const markDeadQuality = (musicId: string, apiId: string, source: string, quality: string) => {
  pruneDead(deadQualityMap)
  deadQualityMap.set(deadKey(musicId, apiId, source, quality), Date.now())
}

export const isDeadQuality = (musicId: string, apiId: string, source: string, quality: string): boolean => {
  const at = deadQualityMap.get(deadKey(musicId, apiId, source, quality))
  return at != null && Date.now() - at < DEAD_TTL_MS
}

export const markDeadUrl = (musicId: string, url: string) => {
  if (!url) return
  pruneDead(deadUrlMap)
  deadUrlMap.set(`${musicId}|${url}`, Date.now())
}

export const isDeadUrl = (musicId: string, url: string): boolean => {
  if (!url) return false
  const at = deadUrlMap.get(`${musicId}|${url}`)
  return at != null && Date.now() - at < DEAD_TTL_MS
}

export const clearDeadForMusic = (musicId: string) => {
  for (const key of deadQualityMap.keys()) {
    if (key.startsWith(`${musicId}|`)) deadQualityMap.delete(key)
  }
  for (const key of deadUrlMap.keys()) {
    if (key.startsWith(`${musicId}|`)) deadUrlMap.delete(key)
  }
}

// —— 取链代际与真取消：切歌取消旧取链，出声作废在途取链 ——
// 在途请求登记 cancel 回调（脚本请求 reject 取消、HTTP 探针不再等），
// 代际递增后旧结果一律丢弃，不抢占新歌、不回落普通策略重试。
let fetchGeneration = 0
const inFlightCancels = new Set<() => void>()

export const beginFetchGeneration = (): number => {
  fetchGeneration += 1
  return fetchGeneration
}

export const currentFetchGeneration = (): number => fetchGeneration

export const isFetchGenerationCurrent = (generation: number): boolean =>
  generation === fetchGeneration

export const registerFetchCancel = (cancel: () => void): (() => void) => {
  inFlightCancels.add(cancel)
  return () => { inFlightCancels.delete(cancel) }
}

/** 切歌/出声时调用：作废在途取链并真取消已登记的请求。 */
export const cancelInFlightFetch = () => {
  fetchGeneration += 1
  const cancels = [...inFlightCancels]
  inFlightCancels.clear()
  for (const cancel of cancels) {
    try { cancel() } catch {}
  }
}

export const fetchCancelledError = (): Error => new Error(requestMsg.cancelRequest)

export const isFetchCancelled = (err: any): boolean =>
  err?.message == requestMsg.cancelRequest

let soundedTrackId: string | null = null

/** 出声确认后作废在途取链：每首歌只作废一次，不误杀播放中启动的下一首预载。 */
export const invalidateFetchOnSound = (trackId: string) => {
  if (!trackId || soundedTrackId === trackId) return
  soundedTrackId = trackId
  cancelInFlightFetch()
}
