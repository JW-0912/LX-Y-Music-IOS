import { upgradeWyHttps } from '@/utils/common'
import musicSdk, { findMusic } from '@/utils/musicSdk'
import {
  getOtherSource as getOtherSourceFromStore,
  saveOtherSource as saveOtherSourceFromStore,
  removeOtherSource as removeOtherSourceFromStore,
  getMusicUrl as getStoreMusicUrl,
  getPlayerLyric,
  getLyric as getStoreLyric,
  getUserApiScript,
} from '@/utils/data'
import { langS2T, toNewMusicInfo, toOldMusicInfo } from '@/utils'
import { assertApiSupport } from '@/utils/tools'
import playerActions from '@/store/player/action'
import settingState from '@/store/setting/state'
import { requestMsg } from '@/utils/message'
import { storageDataPrefix } from '@/config/constant'
import { removeData } from '@/plugins/storage'
import { apis } from '@/utils/musicSdk/api-source'
import { log } from '@/utils/log'
import { state as userApiState } from '@/store/userApi'
import { raceUserApiMusicUrl, type ParallelRaceScript } from '@/utils/nativeModules/userApiFallback'

const isEnableUserApiLog = () => global.lx.isEnableUserApiLog

const userApiLog = {
  info: (...msgs: any[]) => {
    if (!global.lx.isEnableLog) return
    if (!isEnableUserApiLog()) return
    log.info(...msgs)
  },
  warn: (...msgs: any[]) => {
    if (!global.lx.isEnableLog) return
    if (!isEnableUserApiLog()) return
    log.warn(...msgs)
  },
  error: (...msgs: any[]) => {
    if (!global.lx.isEnableLog) return
    if (!isEnableUserApiLog()) return
    log.error(...msgs)
  },
}

const getOtherSourcePromises = new Map()
export const existTimeExp = /\[\d{1,2}:.*\d{1,4}\]/
const otherSourceCache = new Map<
LX.Music.MusicInfo | LX.Download.ListItem,
LX.Music.MusicInfoOnline[]
>()
const failedSourceMap = new Map<string, Map<string, number>>()
export const markFailedSource = (musicId: string, source: string) => {
  if (!failedSourceMap.has(musicId)) failedSourceMap.set(musicId, new Map())
  failedSourceMap.get(musicId)!.set(source, Date.now())
}
const failedSourceKeys = (musicId: string): LX.OnlineSource[] => {
  const m = failedSourceMap.get(musicId)
  if (!m) return []
  const now = Date.now()
  return [...m.entries()].filter(([, t]) => now - t < 10 * 60 * 1000).map(([s]) => s as LX.OnlineSource)
}

const cleanFileName = (name: string): string => {
  if (!name) return name
  let cleaned = name
    .replace(/\s*\(cover\)\s*/gi, ' ')
    .replace(/\s*\(MP3_\d+K\)\s*/gi, ' ')
    .replace(/\s*\(\d+K\)\s*/gi, ' ')
    .replace(/\s*\(HQ\)\s*/gi, ' ')
    .replace(/\s*\(SQ\)\s*/gi, ' ')
    .replace(/\s*\(无损\)\s*/gi, ' ')
    .replace(/\s*\(高清\)\s*/gi, ' ')
    .replace(/\s*\(原版\)\s*/gi, ' ')
    .replace(/\s*\(纯人声\)\s*/gi, ' ')
    .replace(/\s*\(伴奏\)\s*/gi, ' ')
    .replace(/\s*\(instrumental\)\s*/gi, ' ')
    .replace(/\s*\(live\)\s*/gi, ' ')
    .replace(/\s*\(remix\)\s*/gi, ' ')
    .replace(/\s*\(edit\)\s*/gi, ' ')
    .replace(/\s*\(radio\)\s*/gi, ' ')
    .replace(/\s*-\s*Remastered\s*/gi, ' ')
    .replace(/\s*-\s*Remix\s*/gi, ' ')
    .replace(/\s*-\s*Live\s*/gi, ' ')
    .replace(/\s*-\s*Acoustic\s*/gi, ' ')
    .replace(/\s+\d{4}\s*/g, ' ')
    .replace(/\s*\[\d+\]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || name
}

export const getOtherSource = async(
  musicInfo: LX.Music.MusicInfo | LX.Download.ListItem,
  _isRefresh = false,
): Promise<LX.Music.MusicInfoOnline[]> => {
  const originalName = 'progress' in musicInfo ? musicInfo.metadata.musicInfo.name : musicInfo.name
  const originalSinger = 'progress' in musicInfo ? musicInfo.metadata.musicInfo.singer : musicInfo.singer

  const cleanedName = cleanFileName(originalName)
  const cleanedSinger = cleanFileName(originalSinger)

  userApiLog.info('[在线匹配源] ========== 开始搜索 ==========')
  userApiLog.info(`[在线匹配源] 原始歌曲名: "${originalName}"`)
  userApiLog.info(`[在线匹配源] 原始歌手名: "${originalSinger}"`)
  userApiLog.info(`[在线匹配源] 清理后歌曲名: "${cleanedName}"`)
  userApiLog.info(`[在线匹配源] 清理后歌手名: "${cleanedSinger}"`)

  if (otherSourceCache.has(musicInfo)) {
    userApiLog.info('[在线匹配源] 命中缓存 - 直接返回缓存结果')
    const cachedResult = otherSourceCache.get(musicInfo)!
    userApiLog.info(`[在线匹配源] 缓存结果数量: ${cachedResult.length}`)
    return cachedResult
  }
  if (!_isRefresh) {
    const cachedInfo = await getOtherSourceFromStore(musicInfo.id)
    if (cachedInfo.length) return cachedInfo
  }
  let key: string
  let searchMusicInfo: {
    name: string
    singer: string
    source: string
    albumName: string
    interval: string
  }
  if ('progress' in musicInfo) {
    key = `local_${musicInfo.id}`
    searchMusicInfo = {
      name: cleanedName,
      singer: cleanedSinger,
      source: musicInfo.metadata.musicInfo.source,
      albumName: musicInfo.metadata.musicInfo.meta.albumName,
      interval: musicInfo.metadata.musicInfo.interval ?? '',
    }
  } else {
    key = musicInfo.id?.startsWith(`${musicInfo.source}_`)
      ? musicInfo.id
      : `${musicInfo.source}_${musicInfo.id}`
    searchMusicInfo = {
      name: cleanedName,
      singer: cleanedSinger,
      source: musicInfo.source,
      albumName: musicInfo.meta.albumName,
      interval: musicInfo.interval ?? '',
    }
  }
  userApiLog.info(`[在线匹配源] 搜索key: "${key}"`)
  userApiLog.info('[在线匹配源] 搜索参数:', JSON.stringify(searchMusicInfo, null, 2))

  if (getOtherSourcePromises.has(key)) {
    userApiLog.info('[在线匹配源] 已有相同查询在进行中，等待结果')
    return getOtherSourcePromises.get(key)
  }

  userApiLog.info('[在线匹配源] 开始调用 findMusic 进行搜索')

  const promise = new Promise<LX.Music.MusicInfoOnline[]>((resolve, reject) => {
    // 普通 setTimeout：这只是一道失败保护（超时 reject），不需要在 App 被挂起时唤醒；
    // 用 BackgroundTimer 会为整段 12s 申请后台任务断言（阻止挂起 = 净耗电）。
    let timeout: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timeout = null
      userApiLog.error('[在线匹配源] 搜索超时 (12秒)')
      userApiLog.error(`[在线匹配源] 超时详情 - 歌曲: ${originalName} - 歌手: ${originalSinger}`)
      reject(new Error('find music timeout'))
    }, 12_000)
    findMusic(searchMusicInfo)
      .then((otherSource) => {
        userApiLog.info(`[在线匹配源] findMusic 返回结果，原始数量: ${otherSource.length}`)

        if (otherSourceCache.size > 10) {
          userApiLog.info('[在线匹配源] 缓存数量超过10，清空缓存')
          otherSourceCache.clear()
        }

        const source = otherSource.map(toNewMusicInfo) as LX.Music.MusicInfoOnline[]
        otherSourceCache.set(musicInfo, source)

        userApiLog.info('[在线匹配源] 搜索完成 ==========')
        userApiLog.info(`[在线匹配源] 最终找到结果: ${source.length} 个`)

        if (source.length > 0) {
          userApiLog.info('[在线匹配源] 搜索结果详情:')
          source.forEach((item, index) => {
            userApiLog.info(`[在线匹配源]   ${index + 1}. ${item.source} - "${item.name}" - "${item.singer}"`)
          })
        }

        resolve(source)
      })
      .catch((err) => {
        userApiLog.error('[在线匹配源] 搜索失败 ==========')
        userApiLog.error(`[在线匹配源] 失败详情 - 歌曲: ${originalName} - 歌手: ${originalSinger}`)
        userApiLog.error(`[在线匹配源] 错误信息: ${err?.message || err}`)
        userApiLog.error(`[在线匹配源] 错误堆栈: ${err?.stack || '无'}`)
        reject(err)
      })
      .finally(() => {
        if (timeout) clearTimeout(timeout)
      })
  })
    .then((otherSource) => {
      if (otherSource.length) void saveOtherSourceFromStore(musicInfo.id, otherSource)
      return otherSource
    })
    .finally(() => {
      if (getOtherSourcePromises.has(key)) {
        getOtherSourcePromises.delete(key)
        userApiLog.info(`[在线匹配源] 移除查询promise, key: "${key}"`)
      }
    })
  getOtherSourcePromises.set(key, promise)
  return promise
}

export const buildLyricInfo = async(
  lyricInfo: MakeOptional<LX.Player.LyricInfo, 'rawlrcInfo'>,
): Promise<LX.Player.LyricInfo> => {
  if (!settingState.setting['player.isS2t']) {
    // @ts-expect-error
    if (lyricInfo.rawlrcInfo) return lyricInfo
    return { ...lyricInfo, rawlrcInfo: { ...lyricInfo } }
  }

  if (settingState.setting['player.isS2t']) {
    const tasks = [
      lyricInfo.lyric ? langS2T(lyricInfo.lyric) : Promise.resolve(''),
      lyricInfo.tlyric ? langS2T(lyricInfo.tlyric) : Promise.resolve(''),
      lyricInfo.rlyric ? langS2T(lyricInfo.rlyric) : Promise.resolve(''),
      lyricInfo.lxlyric ? langS2T(lyricInfo.lxlyric) : Promise.resolve(''),
    ]
    if (lyricInfo.rawlrcInfo) {
      tasks.push(lyricInfo.lyric ? langS2T(lyricInfo.lyric) : Promise.resolve(''))
      tasks.push(lyricInfo.tlyric ? langS2T(lyricInfo.tlyric) : Promise.resolve(''))
      tasks.push(lyricInfo.rlyric ? langS2T(lyricInfo.rlyric) : Promise.resolve(''))
      tasks.push(lyricInfo.lxlyric ? langS2T(lyricInfo.lxlyric) : Promise.resolve(''))
    }
    return Promise.all(tasks).then(
      ([lyric, tlyric, rlyric, lxlyric, lyric_raw, tlyric_raw, rlyric_raw, lxlyric_raw]) => {
        const rawlrcInfo = lyric_raw
          ? {
              lyric: lyric_raw,
              tlyric: tlyric_raw,
              rlyric: rlyric_raw,
              lxlyric: lxlyric_raw,
            }
          : {
              lyric,
              tlyric,
              rlyric,
              lxlyric,
            }
        return {
          lyric,
          tlyric,
          rlyric,
          lxlyric,
          rawlrcInfo,
        }
      },
    )
  }

  // @ts-expect-error
  return lyricInfo.rawlrcInfo ? lyricInfo : { ...lyricInfo, rawlrcInfo: { ...lyricInfo } }
}

export const getCachedLyricInfo = async(
  musicInfo: LX.Music.MusicInfo,
): Promise<LX.Player.LyricInfo | null> => {
  const playerLyricInfo = await getPlayerLyric(musicInfo)
  if (playerLyricInfo?.lyric && playerLyricInfo.rawlrcInfo?.lyric !== playerLyricInfo.lyric) {
    return playerLyricInfo
  }

  let lrcInfo = await getStoreLyric(musicInfo)
  // lrcInfo = {}
  if (existTimeExp.test(lrcInfo.lyric) && lrcInfo.tlyric != null) {
    // if (musicInfo.lrc.startsWith('\ufeff[id:$00000000]')) {
    //   let str = musicInfo.lrc.replace('\ufeff[id:$00000000]\n', '')
    //   commit('setLrc', { musicInfo, lyric: str, tlyric: musicInfo.tlrc, lxlyric: musicInfo.tlrc })
    // } else if (musicInfo.lrc.startsWith('[id:$00000000]')) {
    //   let str = musicInfo.lrc.replace('[id:$00000000]\n', '')
    //   commit('setLrc', { musicInfo, lyric: str, tlyric: musicInfo.tlrc, lxlyric: musicInfo.tlrc })
    // }

    // if (lrcInfo.lxlyric == null) {
    //   switch (musicInfo.source) {
    //     case 'kg':
    //     case 'kw':
    //     case 'mg':
    //       break
    //     default:
    //       return lrcInfo
    //   }
    // } else
    if (lrcInfo.rlyric == null) {
      if (!['wy', 'kg'].includes(musicInfo.source)) return lrcInfo as LX.Player.LyricInfo
    } else return lrcInfo as LX.Player.LyricInfo
  }
  return null
}

export const getOnlineOtherSourceMusicUrlByLocal = async(
  musicInfo: LX.Music.MusicInfoLocal,
  isRefresh: boolean,
): Promise<{
  url: string
  quality: LX.Quality
  isFromCache: boolean
}> => {
  if (!(await global.lx.apiInitPromise[0])) throw new Error('source init failed')

  const quality = '128k'

  const cachedUrl = await getStoreMusicUrl(musicInfo, quality)
  if (cachedUrl && !isRefresh) return { url: cachedUrl, quality, isFromCache: true }

  let reqPromise
  try {
    reqPromise = apis('local').getMusicUrl(toOldMusicInfo(musicInfo), null).promise
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }

  return reqPromise.then(({ url }: { url: string }) => {
    return { url, quality, isFromCache: false }
  })
}

export const getOnlineOtherSourceLyricByLocal = async(
  musicInfo: LX.Music.MusicInfoLocal,
  isRefresh: boolean,
): Promise<{
  lyricInfo: LX.Music.LyricInfo
  isFromCache: boolean
}> => {
  if (!(await global.lx.apiInitPromise[0])) {
    userApiLog.error('[在线匹配歌词] API 未初始化')
    throw new Error('source init failed')
  }

  userApiLog.info('[在线匹配歌词] ========== 开始匹配 ==========')
  userApiLog.info(`[在线匹配歌词] 原始信息 - 歌曲: "${musicInfo.name}" - 歌手: "${musicInfo.singer}"`)
  userApiLog.info(`[在线匹配歌词] 音乐ID: "${musicInfo.id}"`)
  userApiLog.info(`[在线匹配歌词] 来源: "${musicInfo.source}"`)
  userApiLog.info(`[在线匹配歌词] 是否刷新: ${isRefresh}`)

  const lyricInfo = await getCachedLyricInfo(musicInfo)
  if (lyricInfo && !isRefresh) {
    userApiLog.info('[在线匹配歌词] 命中缓存，直接返回')
    userApiLog.info(`[在线匹配歌词] 缓存歌词长度: ${lyricInfo.lyric?.length || 0}`)
    return { lyricInfo, isFromCache: true }
  }

  const cleanedName = cleanFileName(musicInfo.name)
  const cleanedSinger = cleanFileName(musicInfo.singer)
  userApiLog.info(`[在线匹配歌词] 清理后歌曲名: "${cleanedName}"`)
  userApiLog.info(`[在线匹配歌词] 清理后歌手名: "${cleanedSinger}"`)

  const oldMusicInfo = toOldMusicInfo({
    ...musicInfo,
    name: cleanedName,
    singer: cleanedSinger,
  })
  userApiLog.info('[在线匹配歌词] 转换后的搜索参数:', JSON.stringify(oldMusicInfo, null, 2))

  let reqPromise
  try {
    userApiLog.info('[在线匹配歌词] 调用 apis(\'local\').getLyric()')
    reqPromise = apis('local').getLyric(oldMusicInfo).promise
  } catch (err: any) {
    userApiLog.error(`[在线匹配歌词] API 调用失败 - 错误: ${err?.message || err}`)
    reqPromise = Promise.reject(err)
  }

  return reqPromise.then((lyricInfo: LX.Music.LyricInfo) => {
    const hasLyric = lyricInfo?.lyric?.length > 0
    userApiLog.info('[在线匹配歌词] 匹配完成 ==========')
    userApiLog.info(`[在线匹配歌词] 是否成功: ${hasLyric}`)
    userApiLog.info(`[在线匹配歌词] 歌词长度: ${lyricInfo?.lyric?.length || 0}`)
    userApiLog.info(`[在线匹配歌词] 歌词预览: ${lyricInfo?.lyric?.substring(0, 100) || ''}...`)
    return { lyricInfo, isFromCache: false }
  }).catch((err: any) => {
    userApiLog.error('[在线匹配歌词] 匹配失败 ==========')
    userApiLog.error(`[在线匹配歌词] 错误信息: ${err?.message || err}`)
    throw err
  })
}

export const getOnlineOtherSourcePicByLocal = async(
  musicInfo: LX.Music.MusicInfoLocal,
): Promise<{
  url: string
}> => {
  if (!(await global.lx.apiInitPromise[0])) {
    userApiLog.error('[在线匹配封面] API 未初始化')
    throw new Error('source init failed')
  }

  userApiLog.info('[在线匹配封面] ========== 开始匹配 ==========')
  userApiLog.info(`[在线匹配封面] 原始信息 - 歌曲: "${musicInfo.name}" - 歌手: "${musicInfo.singer}"`)
  userApiLog.info(`[在线匹配封面] 音乐ID: "${musicInfo.id}"`)
  userApiLog.info(`[在线匹配封面] 来源: "${musicInfo.source}"`)

  const cleanedName = cleanFileName(musicInfo.name)
  const cleanedSinger = cleanFileName(musicInfo.singer)
  userApiLog.info(`[在线匹配封面] 清理后歌曲名: "${cleanedName}"`)
  userApiLog.info(`[在线匹配封面] 清理后歌手名: "${cleanedSinger}"`)

  const oldMusicInfo = toOldMusicInfo({
    ...musicInfo,
    name: cleanedName,
    singer: cleanedSinger,
  })
  userApiLog.info('[在线匹配封面] 转换后的搜索参数:', JSON.stringify(oldMusicInfo, null, 2))

  let reqPromise
  try {
    userApiLog.info('[在线匹配封面] 调用 apis(\'local\').getPic()')
    reqPromise = apis('local').getPic(oldMusicInfo).promise
  } catch (err: any) {
    userApiLog.error(`[在线匹配封面] API 调用失败 - 错误: ${err?.message || err}`)
    reqPromise = Promise.reject(err)
  }

  return reqPromise.then((url: string) => {
    const hasUrl = !!url && url.length > 0
    userApiLog.info(`[在线匹配封面] 匹配完成 - 歌曲: ${musicInfo.name} - 是否成功: ${hasUrl} - URL: ${url || '空'}`)
    return { url }
  }).catch((err: any) => {
    userApiLog.error(`[在线匹配封面] 匹配失败 - 歌曲: ${musicInfo.name} - 错误: ${err?.message || err}`)
    throw err
  })
}

export const TRY_QUALITYS_LIST = ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k'] as const

type TryQualityType = typeof TRY_QUALITYS_LIST[number]
const lastTryQualityMap = new Map<string, LX.Quality>()
export const setLastTryQuality = (id: string, quality: LX.Quality) => {
  if (lastTryQualityMap.size > 200) lastTryQualityMap.clear()
  lastTryQualityMap.set(id, quality)
}
export const getLastTryQuality = (id: string): LX.Quality | null => lastTryQualityMap.get(id) ?? null
export const getTryQualityList = (highQuality: LX.Quality, musicInfo: LX.Music.MusicInfoOnline): LX.Quality[] => {
  const available = Object.keys(musicInfo.meta._qualitys ?? {}) as LX.Quality[]
  const tryList: LX.Quality[] = TRY_QUALITYS_LIST.includes(highQuality as TryQualityType)
    ? TRY_QUALITYS_LIST.slice(TRY_QUALITYS_LIST.indexOf(highQuality as TryQualityType)).filter(q => available.includes(q))
    : []
  if (!tryList.includes('128k')) tryList.push('128k')
  return tryList
}
export const getNextTryQuality = (highQuality: LX.Quality, musicInfo: LX.Music.MusicInfoOnline, lastQuality: LX.Quality | null): LX.Quality | null => {
  const tryList = getTryQualityList(highQuality, musicInfo)
  if (!tryList.length) return null
  if (!lastQuality) return tryList[0]
  const index = tryList.indexOf(lastQuality)
  return index == -1 ? tryList[0] : (tryList[index + 1] ?? null)
}
// 清除指定歌曲+音质的缓存 URL（失败音质重试前清掉，避免重复命中坏链）
export const removeMusicUrl = async(musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, quality: LX.Quality) => {
  await removeData(`${storageDataPrefix.musicUrl}${musicInfo.id}_${quality}`)
}
export const removeAllMusicUrl = async(musicInfo: LX.Music.MusicInfo | LX.Download.ListItem) => {
  await Promise.all(QUALITY_RANK.map(async(quality) => removeMusicUrl(musicInfo, quality)))
}
export const QUALITY_RANK: readonly LX.Quality[] = ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k', '192k', '128k']

export const getPlayQuality = (
  preferredQuality: LX.Quality,
  musicInfo: LX.Music.MusicInfoOnline,
): LX.Quality => {
  const availableQualities = musicInfo.meta._qualitys

  const validPreferredQuality = QUALITY_RANK.includes(preferredQuality)
    ? preferredQuality
    : '128k'

  const startIndex = QUALITY_RANK.indexOf(validPreferredQuality)

  const searchIndex = startIndex === -1 ? 0 : startIndex

  for (let i = searchIndex; i < QUALITY_RANK.length; i++) {
    const quality = QUALITY_RANK[i]
    if (availableQualities[quality]) {
      console.log(`[音质选择] 偏好: ${preferredQuality} -> 实际: ${quality}`)
      return quality
    }
  }

  console.log(`[音质选择] 偏好: ${preferredQuality} -> 兜底: 128k`)
  return '128k'
}

export const getOnlineOtherSourceMusicUrl = async({
  musicInfos,
  quality,
  onToggleSource,
  isRefresh,
  retryedSource = [],
}: {
  musicInfos: LX.Music.MusicInfoOnline[]
  quality?: LX.Quality
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  retryedSource?: LX.OnlineSource[]
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  quality: LX.Quality
  isFromCache: boolean
}> => {
  if (!(await global.lx.apiInitPromise[0])) {
    userApiLog.error('[换源播放] API 未初始化，无法获取播放地址')
    throw new Error('source init failed')
  }

  const musicName = musicInfos[0]?.name || '未知歌曲'
  const musicSinger = musicInfos[0]?.singer || '未知歌手'
  userApiLog.info('[换源播放] ========== 开始尝试换源获取播放地址 ==========')
  userApiLog.info(`[换源播放] 目标歌曲: "${musicName}" - "${musicSinger}"`)
  userApiLog.info(`[换源播放] 可用音源列表: ${musicInfos.map(m => m.source).join(', ')}`)
  userApiLog.info(`[换源播放] 已尝试过的音源: ${retryedSource.length > 0 ? retryedSource.join(', ') : '无'}`)
  userApiLog.info(`[换源播放] 请求音质: ${quality || '自动选择'}`)
  userApiLog.info(`[换源播放] 是否刷新缓存: ${isRefresh}`)

  let musicInfo: LX.Music.MusicInfoOnline | null = null
  let itemQuality: LX.Quality | null = null
  let tryCount = 0

  while ((musicInfo = musicInfos.shift()!)) {
    tryCount++
    userApiLog.info(`[换源播放] 第 ${tryCount} 次尝试 - 音源: "${musicInfo.source}"`)
    userApiLog.info(`[换源播放]   歌曲名: "${musicInfo.name}"`)
    userApiLog.info(`[换源播放]   歌手名: "${musicInfo.singer}"`)
    userApiLog.info(`[换源播放]   时长: ${musicInfo.interval || '未知'}`)

    if (retryedSource.includes(musicInfo.source)) {
      userApiLog.info('[换源播放]   跳过 - 该音源已尝试过')
      continue
    }
    retryedSource.push(musicInfo.source)

    if (!assertApiSupport(musicInfo.source)) {
      userApiLog.info('[换源播放]   跳过 - 该音源API不支持当前平台')
      continue
    }

    const preferredQuality = quality ?? settingState.setting['player.playQuality']
    itemQuality = getPlayQuality(preferredQuality, musicInfo)
    userApiLog.info(`[换源播放]   用户偏好音质: ${preferredQuality}`)
    userApiLog.info(`[换源播放]   实际选择音质: ${itemQuality}`)
    userApiLog.info(`[换源播放]   支持的音质: ${Object.keys(musicInfo.meta._qualitys ?? {}).join(', ')}`)

    if (preferredQuality !== itemQuality) {
      userApiLog.info(`[换源播放]   音质降级: ${preferredQuality} -> ${itemQuality}`)
    }

    userApiLog.info('[换源播放]   选择该音源进行尝试')
    onToggleSource(musicInfo)
    break
  }

  if (!musicInfo) {
    userApiLog.error('[换源播放] ========== 换源失败 ==========')
    userApiLog.error('[换源播放] 所有音源均已尝试，无法获取播放地址')
    userApiLog.error(`[换源播放] 歌曲: "${musicName}" - "${musicSinger}"`)
    userApiLog.error(`[换源播放] 尝试过的音源: ${retryedSource.join(', ')}`)
    throw new Error(global.i18n.t('toggle_source_failed'))
  }

  if (!itemQuality) {
    userApiLog.error('[换源播放] ========== 换源失败 ==========')
    userApiLog.error('[换源播放] 无法确定可用音质')
    throw new Error(global.i18n.t('toggle_source_failed'))
  }

  const cachedUrl = await getStoreMusicUrl(musicInfo, itemQuality)
  if (cachedUrl && !isRefresh) {
    userApiLog.info('[换源播放]   命中缓存，直接返回播放地址')
    userApiLog.info('[换源播放] ========== 换源成功 ==========')
    userApiLog.info(`[换源播放] 最终音源: "${musicInfo.source}"`)
    userApiLog.info(`[换源播放] 音质: ${itemQuality}`)
    playerActions.setFetchSourceText(`${musicInfo.source} 平台 · 缓存链接 · ${itemQuality}`)
    return { url: cachedUrl, musicInfo, quality: itemQuality, isFromCache: true }
  }

  const tryGetMusicUrlWithFallback = async(qualities: LX.Quality[], info: LX.Music.MusicInfoOnline = musicInfo): Promise<{ url: string, type: LX.Quality }> => {
    if (qualities.length === 0) {
      throw new Error('no available quality')
    }

    const currentQuality = qualities[0]
    userApiLog.info(`[换源播放]   尝试音质: ${currentQuality}`)

    let reqPromise
    try {
      reqPromise = musicSdk[musicInfo.source].getMusicUrl(
        toOldMusicInfo(musicInfo),
        currentQuality,
      ).promise
    } catch (err: any) {
      userApiLog.error(`[换源播放]   API调用失败: ${err?.message || err}`)
      reqPromise = Promise.reject(err)
    }

    return reqPromise
      .then((result: { url: string, type: LX.Quality }) => {
        userApiLog.info('[换源播放]   请求成功，获取到播放地址')
        userApiLog.info(`[换源播放]   播放地址长度: ${result.url.length} 字符`)
        userApiLog.info(`[换源播放]   实际音质: ${result.type}`)
        return result
      })
      .catch(async(err: any) => {
        if (err.message == requestMsg.tooManyRequests) {
          userApiLog.error('[换源播放]   请求失败 - 请求过于频繁')
          throw err
        }
        userApiLog.error(`[换源播放]   音质 ${currentQuality} 请求失败: ${err?.message || err}`)

        if (qualities.length > 1) {
          userApiLog.info('[换源播放]   尝试更低音质...')
          return tryGetMusicUrlWithFallback(qualities.slice(1), info)
        }

        throw err
      })
  }

  const availableQualities = Object.keys(musicInfo.meta._qualitys ?? {}) as LX.Quality[]
  const sortedQualities = availableQualities
    .filter(q => QUALITY_RANK.includes(q))
    .sort((a, b) => QUALITY_RANK.indexOf(a) - QUALITY_RANK.indexOf(b))

  const startIndex = sortedQualities.indexOf(itemQuality)
  const fallbackQualities = startIndex >= 0
    ? sortedQualities.slice(startIndex)
    : sortedQualities

  userApiLog.info('[换源播放]   未命中缓存，发起网络请求获取播放地址')

  return tryGetMusicUrlWithFallback(fallbackQualities)
    .then(({ url, type }) => {
      userApiLog.info('[换源播放] ========== 换源成功 ==========')
      userApiLog.info(`[换源播放] 最终音源: "${musicInfo.source}"`)
      userApiLog.info(`[换源播放] 歌曲: "${musicInfo.name}" - "${musicInfo.singer}"`)
      userApiLog.info(`[换源播放] 音质: ${type}`)
      playerActions.setFetchSourceText(`${musicInfo.source} 平台 · ${currentApiName()} · ${type}`)
      return { musicInfo, url: upgradeWyHttps(url), quality: type, isFromCache: false, verified: false }
    })
    .catch(async(err: any) => {
      if (err.message == requestMsg.tooManyRequests) {
        throw err
      }
      userApiLog.error('[换源播放]   该音源所有音质均尝试失败')
      userApiLog.info('[换源播放]   尝试下一个音源...')
      return getOnlineOtherSourceMusicUrl({
        musicInfos,
        quality,
        onToggleSource,
        isRefresh,
        retryedSource,
      })
    })
}

// 音源健康熔断：连败 3 次或撞 429 后冷却 90s，冷却腿只沉底不剔除，成功清零
const sourceHealthMap = new Map<string, { failCount: number, coolUntil: number }>()

const isSourceCooling = (id: string): boolean => (sourceHealthMap.get(id)?.coolUntil ?? 0) > Date.now()

const recordSourceOutcome = (id: string, ok: boolean, tooManyRequests = false) => {
  if (ok) {
    sourceHealthMap.delete(id)
    return
  }
  const health = sourceHealthMap.get(id) ?? { failCount: 0, coolUntil: 0 }
  health.failCount += 1
  if (tooManyRequests || health.failCount >= 3) health.coolUntil = Date.now() + 90_000
  sourceHealthMap.set(id, health)
}

const currentApiName = () => userApiState.list.find(api => api.id === settingState.setting['common.apiSource'])?.name ?? '自定义音源'

export const getUserDefinedSourceList = (
  excludeSourceId?: string,
): Array<{ id: string, name: string }> => {
  const currentSource = settingState.setting['common.apiSource']

  // 只有「音源脚本」才是真正的 API 源：用户导入的自定义音源 id 形如 user_api_xxx。
  // 内置平台 id（kw/kg/tx/wy/mg/...）是【音乐平台】而不是【音源接口】，
  // 把它们当作 apiSource 写入后，apis() 会走到 getAPI() 找不到实现而抛
  // 'Api is not found'（api-source-info 的内置音源列表当前为空），结果是：
  // 1) 白耗换源尝试次数（maxRetry 被这些必然失败的“音源”吃光）；
  // 2) 换源期间 common.apiSource 被写成非法值，并行的歌词 / 封面 / 预加载请求全部失败。
  // 因此这里只返回用户导入的自定义音源。
  // 排序：当前音源放最后 —— 先试其它脚本，最后再重试当前脚本（故障可能是瞬时的）。
  return userApiState.list
    .filter(api => /^user_api/.test(api.id) && api.id !== excludeSourceId)
    .map(api => ({ id: api.id, name: api.name }))
    .sort((a, b) => {
      const weightA = (isSourceCooling(a.id) ? 2 : 0) + (a.id === currentSource ? -1 : 0)
      const weightB = (isSourceCooling(b.id) ? 2 : 0) + (b.id === currentSource ? -1 : 0)
      return weightA - weightB
    })
}

export const tryUserDefinedSourceToggle = async({
  musicInfo,
  isRefresh,
  maxRetry,
  onToggleSource,
  quality,
  onlyPluginId,
  timeoutMs,
}: {
  musicInfo: LX.Music.MusicInfoOnline
  isRefresh: boolean
  maxRetry: number
  onlyPluginId?: string
  timeoutMs?: number
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  // 点歌即抢时传降级后的目标音质（getPlayQuality 已按歌曲支持情况降级）；
  // 不传则沿用播放设置里的偏好音质（同 master 第 2 轮）。
  quality?: LX.Quality
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  quality: LX.Quality
  isFromCache: boolean
  verified?: boolean
  apiSourceName?: string
}> => {
  const sourceList = getUserDefinedSourceList(musicInfo.source)
  const preferredQuality = quality ?? settingState.setting['player.playQuality']
  const platformSdk = (musicSdk as any)[musicInfo.source]

  console.log('[播放策略] [切换音源] ========== 开始切换插件 ==========')
  console.log('[播放策略] [切换音源] 当前平台:', musicInfo.source, '| 当前API源:', settingState.setting['common.apiSource'])
  console.log('[播放策略] [切换音源] 可用插件列表:', sourceList.map(s => `${s.name}(${s.id})`).join(', ') || '无')
  console.log('[播放策略] [切换音源] 最大尝试次数:', maxRetry)

  // 该平台没有 getMusicUrl（例如汽水 qs 走跨平台匹配播放），换源无从下手，直接失败，
  // 避免把 maxRetry 全部浪费在必然抛异常的调用上。
  if (!platformSdk?.getMusicUrl) {
    console.log('[播放策略] [切换音源] 当前平台不支持 getMusicUrl，放弃换源:', musicInfo.source)
    throw new Error(global.i18n.t('toggle_source_failed'))
  }

  // 并行抢：全部已导入音源各跑一个独立的 JS 沙箱实例，同时取链，谁先返回可用链接就用谁。
  // 原生单脚本沙箱一次只能跑一个脚本，挨个切脚本试是串行的根源；这里用应用自带的
  // 纯 JS 备用沙箱（UserApiFallbackRuntime）给每个音源各起一个独立实例并行跑，
  // 不动原生沙箱、不改当前已加载脚本、不碰 common.apiSource，抢完即销毁。
  // 超时放宽到 25 秒：万象单次取链实测 6-15 秒，8 秒一刀切会把慢音源误判失败。
  // 单条音源失败不弹换源提示，等这一轮全部出结果（或超时）再说。
  const RACE_TIMEOUT_MS = timeoutMs ?? (onlyPluginId ? 12_000 : 25_000)
  // 限腿：并行腿越多越互相抢带宽/触发源站限流（原版与 Sollin 都是单脚本串行）
  const candidates = onlyPluginId ? sourceList.filter(s2 => s2.id === onlyPluginId) : sourceList.slice(0, Math.max(maxRetry, 6))
  if (!candidates.length) {
    console.log('[播放策略] [切换音源] 没有可用的自定义音源')
    throw new Error(global.i18n.t('toggle_source_failed'))
  }
  if (global.lx.isPlayedStop) throw new Error(global.i18n.t('toggle_source_failed'))

  const scriptSlots = new Array<ParallelRaceScript | undefined>(candidates.length)
  // 候选脚本并行读取（原串行逐个读存储，脚本多时白等）
  await Promise.all(candidates.map(async(source, index) => {
    try {
      const scriptText = await getUserApiScript(source.id)
      if (!scriptText) return
      const info = userApiState.list.find(api => api.id === source.id)
      scriptSlots[index] = {
        id: source.id,
        name: source.name,
        description: info?.description ?? '',
        version: info?.version ?? '',
        author: info?.author ?? '',
        homepage: info?.homepage ?? '',
        script: scriptText,
      }
    } catch (err: any) {
      console.log(`[播放策略] [切换音源]   读音源 "${source.name}" 脚本失败: ${err?.message || err}`)
    }
  }))
  const scripts = scriptSlots.filter((script): script is ParallelRaceScript => !!script)
  if (!scripts.length) throw new Error(global.i18n.t('toggle_source_failed'))

  console.log(`[播放策略] [切换音源] 并行抢链: ${scripts.map(s => s.name).join(' / ')}，超时 ${RACE_TIMEOUT_MS / 1000} 秒`)
  const raceResult = await raceUserApiMusicUrl(
    scripts,
    { source: musicInfo.source, type: preferredQuality, musicInfo: toOldMusicInfo(musicInfo) },
    { timeoutMs: RACE_TIMEOUT_MS },
  )
  raceResult?.legs?.forEach(leg => { recordSourceOutcome(leg.apiSourceId, leg.ok, raceResult.tooManyRequests) })
  if (raceResult?.tooManyRequests) throw new Error(requestMsg.tooManyRequests)
  if (raceResult?.url) {
    if (global.lx.isPlayedStop) throw new Error(global.i18n.t('toggle_source_failed'))
    console.log('[播放策略] [切换音源] ========== 并行抢链成功! ==========')
    console.log(`[播放策略] [切换音源] 胜出音源: "${raceResult.apiSourceName}" (${raceResult.apiSourceId})`)
    onToggleSource(musicInfo)
    playerActions.setFetchSourceText(`${musicInfo.source} 平台 · ${raceResult.apiSourceName} · ${raceResult.type}`)
    return {
      url: raceResult.url,
      musicInfo,
      quality: raceResult.type,
      isFromCache: false,
      verified: raceResult.verified,
      apiSourceName: raceResult.apiSourceName,
    }
  }
  console.log('[播放策略] [切换音源] ========== 所有音源并行抢链均失败 ==========')
  throw new Error(global.i18n.t('toggle_source_failed'))
}

/**
 * Get online music URL
 */
export const handleGetOnlineMusicUrl = async({
  musicInfo,
  quality,
  onToggleSource,
  isRefresh,
  allowToggleSource,
}: {
  musicInfo: LX.Music.MusicInfoOnline
  quality?: LX.Quality
  isRefresh: boolean
  allowToggleSource: boolean
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  quality: LX.Quality
  isFromCache: boolean
  verified?: boolean
}> => {
  if (!(await global.lx.apiInitPromise[0])) {
    userApiLog.error('[在线播放] API 未初始化，无法获取播放地址')
    throw new Error('source init failed')
  }

  userApiLog.info('[在线播放] ========== 开始获取播放地址 ==========')
  userApiLog.info(`[在线播放] 歌曲: "${musicInfo.name}" - "${musicInfo.singer}"`)
  userApiLog.info(`[在线播放] 音源: "${musicInfo.source}"`)
  userApiLog.info(`[在线播放] 音乐ID: "${musicInfo.id}"`)
  userApiLog.info(`[在线播放] 时长: ${musicInfo.interval || '未知'}`)

  if (musicInfo.source === 'tx') {
    if (!musicInfo.meta.songmid || musicInfo.meta.songmid === undefined) {
      const fallbackSongmid = (musicInfo as any).songmid || musicInfo.meta.songId || musicInfo.meta.id || musicInfo.id
      userApiLog.info('[在线播放] === 修复 TX songmid ===', {
        currentSongmid: musicInfo.meta.songmid,
        fallbackSongmid,
        musicInfoSongmid: (musicInfo as any).songmid,
        metaSongId: musicInfo.meta.songId,
        metaId: musicInfo.meta.id,
        musicId: musicInfo.id,
      })
      musicInfo.meta.songmid = String(fallbackSongmid)
    }
  }

  userApiLog.info('[在线播放] === 音乐元信息诊断 ===')
  userApiLog.info(`[在线播放]   songId: ${musicInfo.meta.songId}`)
  userApiLog.info(`[在线播放]   songmid: ${(musicInfo.meta as any).songmid}`)
  userApiLog.info(`[在线播放]   meta.mid: ${(musicInfo.meta as any).mid}`)
  userApiLog.info(`[在线播放]   meta 完整 keys: ${JSON.stringify(Object.keys(musicInfo.meta ?? {}))}`)
  userApiLog.info(`[在线播放]   strMediaMid: ${(musicInfo.meta as any).strMediaMid}`)
  userApiLog.info(`[在线播放]   albumId: ${musicInfo.meta.albumId}`)
  userApiLog.info(`[在线播放]   albumMid: ${(musicInfo.meta as any).albumMid}`)
  userApiLog.info(`[在线播放]   vid: ${(musicInfo.meta as any).vid || '(空)'}`)
  userApiLog.info(`[在线播放]   支持音质列表: ${JSON.stringify(Object.keys(musicInfo.meta._qualitys ?? {}))}`)

  const preferredQuality = quality ?? settingState.setting['player.playQuality']
  const targetQuality = getPlayQuality(preferredQuality, musicInfo)
  userApiLog.info(`[在线播放] 用户偏好音质: ${preferredQuality}`)
  userApiLog.info(`[在线播放] 实际选择音质: ${targetQuality}`)
  userApiLog.info(`[在线播放] 支持的音质: ${Object.keys(musicInfo.meta._qualitys ?? {}).join(', ')}`)
  if (preferredQuality !== targetQuality) {
    userApiLog.info(`[在线播放] 音质降级: ${preferredQuality} -> ${targetQuality}`)
  }
  userApiLog.info(`[在线播放] 是否刷新缓存: ${isRefresh}`)
  userApiLog.info(`[在线播放] 是否允许换源: ${allowToggleSource}`)

  const cachedUrl = await getStoreMusicUrl(musicInfo, targetQuality)
  if (cachedUrl && !isRefresh) {
    userApiLog.info('[在线播放] 命中缓存，直接返回播放地址')
    userApiLog.info('[在线播放] ========== 获取成功 ==========')
    playerActions.setFetchSourceText(`${musicInfo.source} 平台 · 缓存链接 · ${targetQuality}`)
    return { url: cachedUrl, musicInfo, quality: targetQuality, isFromCache: true, verified: undefined }
  }

  const tryGetMusicUrlWithFallback = async(qualities: LX.Quality[], info: LX.Music.MusicInfoOnline = musicInfo): Promise<{ url: string, type: LX.Quality }> => {
    if (qualities.length === 0) {
      throw new Error('no available quality')
    }

    const currentQuality = qualities[0]

    const oldMusicInfo = toOldMusicInfo(info)

    let reqPromise
    try {
      reqPromise = musicSdk[info.source].getMusicUrl(
        oldMusicInfo,
        currentQuality,
      ).promise
    } catch (err: any) {
      reqPromise = Promise.reject(err)
    }

    return reqPromise
      .then((result: { url: string, type: LX.Quality }) => {
        if (!result.url || result.url.length < 10) {
          userApiLog.warn('[在线播放]   警告: 播放地址可能无效')
        }
        return result
      })
      .catch(async(err: any) => {
        if (err.message == requestMsg.tooManyRequests) {
          throw err
        }
        userApiLog.error(`[在线播放]   音质 ${currentQuality} 请求失败: ${err?.message || err}`)

        if (qualities.length > 1) {
          userApiLog.info('[在线播放]   尝试更低音质...')
          return tryGetMusicUrlWithFallback(qualities.slice(1), info)
        }

        throw err
      })
  }

  const availableQualities = Object.keys(musicInfo.meta._qualitys ?? {}) as LX.Quality[]
  const sortedQualities = availableQualities
    .filter(q => QUALITY_RANK.includes(q))
    .sort((a, b) => QUALITY_RANK.indexOf(a) - QUALITY_RANK.indexOf(b))

  const startIndex = sortedQualities.indexOf(targetQuality)
  const fallbackQualities = startIndex >= 0
    ? sortedQualities.slice(startIndex)
    : sortedQualities

  // 跨平台换源：单音源直取失败 / 并行抢全失败后，先弹换源提示，再按平台
  // 挨个搜其它平台的同名歌曲取链（两处共用）。
  const fallbackToOtherSource = async(err: any, preSearched?: Promise<any>) => {
    userApiLog.info('[在线播放] 尝试切换到其他音源...')
    onToggleSource()

    // preSearched 是抢链期间对冲启动的跨平台搜索（见下方 hedgeTimer）；
    // 对冲搜索失败（null）时在这里重新搜，不拿失败结果当无结果。
    const searchPromise = preSearched
      ? preSearched.then((r: any) => r ?? getOtherSource(musicInfo))
      : getOtherSource(musicInfo)
    return searchPromise.then(async(otherSource) => {
      userApiLog.info(`[在线播放] 搜索到 ${otherSource.length} 个其他音源`)
      if (otherSource.length > 0) {
        userApiLog.info('[在线播放] 搜索到的音源列表:')
        otherSource.forEach((item: any, index: number) => {
          userApiLog.info(`[在线播放]   ${index + 1}. ${item.source} - "${item.name}" - "${item.singer}"`)
        })
        return getOnlineOtherSourceMusicUrl({
          musicInfos: [...otherSource],
          onToggleSource,
          quality,
          isRefresh,
          retryedSource: [musicInfo.source, ...failedSourceKeys(musicInfo.id)],
        }).then((result) => {
          void saveOtherSourceFromStore(musicInfo.id, [result.musicInfo])
          return result
        })
      }
      userApiLog.error('[在线播放] ========== 获取失败 ==========')
      userApiLog.error('[在线播放] 未找到其他可用音源')
      throw err
    })
  }

  // 点歌即并行抢（陈陈定）：不再先等当前音源失败；点歌就让全部已导入的
  // 自定义音源各跑一个独立 JS 沙箱并行取链，谁先返回可用链接用谁，超时 25 秒
  // （万象单次取链实测 6-15 秒）。当前音源本身就在已导入列表里，算抢的一份，
  // 不在抢之外再单独调它一次。抢的过程里不弹换源提示，抢赢直接返回；
  // 整轮都失败了才落到跨平台换源、那时才弹提示。
  if (allowToggleSource && getUserDefinedSourceList(musicInfo.source).length > 0) {
    // 对冲搜索的 Promise 声明在 try 外，catch 回退时要用（见下方 hedgeTimer）。
    let hedgeSearch: Promise<any> | null = null
    try {
      // 设置项在输入框里被清空时会存成空字符串（''），直接拿来比较会被当成 0，
      // 导致一次换源都不尝试；非正数 / NaN 一律回落到默认 5 次（同 master 第 2 轮）。
      const rawMaxRetry = Number(settingState.setting['player.toggleSourceMaxRetry'])
      const maxRetry = Number.isFinite(rawMaxRetry) && rawMaxRetry > 0 ? Math.trunc(rawMaxRetry) : 5
      // 对冲：抢链 8 秒无胜者就并行启动跨平台搜索（只搜不取链）。抢链全失败
      // 时回退直接用搜索结果，省掉串行搜索的最多 12 秒；抢赢则丢弃。
      const hedgeTimer = setTimeout(() => {
        hedgeSearch = getOtherSource(musicInfo).catch(() => null)
      }, 8000)
      let raceResult
      try {
        // 单音源多平台并行（用户 2026-12-11 亲定试版）：只用当前插件，
        // 同时向原平台与精准匹配到的其它平台取链，谁先回来用谁。
        const currentPluginId = settingState.setting['common.apiSource']
        const tryOne = async(info: LX.Music.MusicInfoOnline) => tryUserDefinedSourceToggle({
          musicInfo: info,
          isRefresh,
          maxRetry,
          onToggleSource: () => {},
          quality: targetQuality,
          onlyPluginId: currentPluginId,
        })
        raceResult = await new Promise<any>((resolve, reject) => {
          let settled = false
          // pending 计两份：原平台这一腿 + 跨平台搜索本身。搜索回来后
          // 先把其它平台的腿数加上、再扣掉搜索这一份；搜到 0 个也只扣
          // 搜索这一份，不能连还在跑的原平台腿一起判死（原平台秒拒、
          // 或搜到 0 个但原平台慢成功，都是常见路径）。
          let pending = 2
          const fail = (e: any) => {
            if (settled) return
            if (--pending <= 0) { settled = true; reject(e) }
          }
          const ok = (r: any) => { if (!settled) { settled = true; resolve(r) } }
          void tryOne(musicInfo).then(ok, fail)
          void getOtherSource(musicInfo).then((others: any[]) => {
            if (settled) return
            if (others?.length) {
              pending += others.length
              others.forEach((info: any) => { void tryOne(info).then(ok, fail) })
            }
            fail(new Error('search done'))
          }).catch(fail)
          setTimeout(() => {
            if (!settled) { settled = true; reject(new Error(global.i18n.t('toggle_source_failed'))) }
          }, 25000)
        })
      } finally {
        clearTimeout(hedgeTimer)
      }
      playerActions.setFetchSourceText(`${raceResult.musicInfo.source} 平台 · ${raceResult.apiSourceName ?? '自定义音源'} · ${raceResult.quality}`)
      return { url: raceResult.url, musicInfo: raceResult.musicInfo, quality: raceResult.quality, isFromCache: false, verified: raceResult.verified }
    } catch (raceErr: any) {
      if (global.lx.isPlayedStop) throw raceErr
      if (raceErr?.message == requestMsg.tooManyRequests) throw raceErr
      userApiLog.info(`[在线播放] 并行抢链均失败（${raceErr?.message || raceErr}），尝试切换到其他音源...`)
      return fallbackToOtherSource(raceErr, hedgeSearch ?? undefined)
    }
  }

  // 没有可抢的音源（未导入任何自定义音源）或不允许换源：走原来的单音源直取。
  return tryGetMusicUrlWithFallback(fallbackQualities)
    .then(({ url, type }) => {
      playerActions.setFetchSourceText(`${musicInfo.source} 平台 · 内置 · ${type}`)
      return { musicInfo, url: upgradeWyHttps(url), quality: type, isFromCache: false, verified: false }
    })
    .catch(async(err: any) => {
      if (!allowToggleSource) {
        throw err
      }

      if (err.message == requestMsg.tooManyRequests) {
        throw err
      }

      // 到这里说明前面没有跑并行抢（未导入任何自定义音源），不再重复抢，
      // 直接走原来的跨平台换源。
      return fallbackToOtherSource(err)
    })
}

export const getOnlineOtherSourcePicUrl = async({
  musicInfos,
  onToggleSource,
  isRefresh,
  retryedSource = [],
}: {
  musicInfos: LX.Music.MusicInfoOnline[]
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  retryedSource?: LX.OnlineSource[]
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  isFromCache: boolean
}> => {
  let musicInfo: LX.Music.MusicInfoOnline | null = null

  while ((musicInfo = musicInfos.shift()!)) {
    if (retryedSource.includes(musicInfo.source)) continue
    retryedSource.push(musicInfo.source)
    // if (!assertApiSupport(musicInfo.source)) continue
    console.log(
      'try toggle to: ',
      musicInfo.source,
      musicInfo.name,
      musicInfo.singer,
      musicInfo.interval,
    )
    onToggleSource(musicInfo)
    break
  }
  if (!musicInfo) throw new Error(global.i18n.t('toggle_source_failed'))

  if (musicInfo.meta.picUrl && !isRefresh) { return { musicInfo, url: musicInfo.meta.picUrl, isFromCache: true } }

  let reqPromise
  try {
    reqPromise = musicSdk[musicInfo.source].getPic(toOldMusicInfo(musicInfo)) as Promise<string>
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }
  // retryedSource.includes(musicInfo.source)
  return reqPromise
    .then((url: string) => {
      return { musicInfo, url, isFromCache: false }
    })
    .catch(async(err: any) => {
      console.log(err)
      return getOnlineOtherSourcePicUrl({ musicInfos, onToggleSource, isRefresh, retryedSource })
    })
}

/**
 * Get online song cover
 */
export const handleGetOnlinePicUrl = async({
  musicInfo,
  isRefresh,
  onToggleSource,
  allowToggleSource,
}: {
  musicInfo: LX.Music.MusicInfoOnline
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  allowToggleSource: boolean
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  isFromCache: boolean
}> => {
  // console.log(musicInfo.source)
  let reqPromise
  try {
    reqPromise = musicSdk[musicInfo.source].getPic(toOldMusicInfo(musicInfo)) as Promise<string>
  } catch (err) {
    reqPromise = Promise.reject(err)
  }
  return reqPromise
    .then((url: string) => {
      return { musicInfo, url, isFromCache: false }
    })
    .catch(async(err: any) => {
      console.log(err)
      if (!allowToggleSource) throw err
      onToggleSource()

      return getOtherSource(musicInfo).then(async(otherSource) => {
        // console.log('find otherSource', otherSource.length)
        if (otherSource.length) {
          return getOnlineOtherSourcePicUrl({
            musicInfos: [...otherSource],
            onToggleSource,
            isRefresh,
            retryedSource: [musicInfo.source],
          })
        }
        throw err
      })
    })
}

export const getOnlineOtherSourceLyricInfo = async({
  musicInfos,
  onToggleSource,
  isRefresh,
  retryedSource = [],
}: {
  musicInfos: LX.Music.MusicInfoOnline[]
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  retryedSource?: LX.OnlineSource[]
}): Promise<{
  lyricInfo: LX.Music.LyricInfo | LX.Player.LyricInfo
  musicInfo: LX.Music.MusicInfoOnline
  isFromCache: boolean
}> => {
  let musicInfo: LX.Music.MusicInfoOnline | null = null

  while ((musicInfo = musicInfos.shift()!)) {
    if (retryedSource.includes(musicInfo.source)) continue
    retryedSource.push(musicInfo.source)
    // if (!assertApiSupport(musicInfo.source)) continue
    console.log(
      'try toggle to: ',
      musicInfo.source,
      musicInfo.name,
      musicInfo.singer,
      musicInfo.interval,
    )
    onToggleSource(musicInfo)
    break
  }
  if (!musicInfo) throw new Error(global.i18n.t('toggle_source_failed'))

  if (!isRefresh) {
    const lyricInfo = await getCachedLyricInfo(musicInfo)
    if (lyricInfo) return { musicInfo, lyricInfo, isFromCache: true }
  }

  let reqPromise
  try {
    // TODO: remove any type
    reqPromise = (musicSdk[musicInfo.source].getLyric(toOldMusicInfo(musicInfo))).promise
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }
  // retryedSource.includes(musicInfo.source)
  return reqPromise
    .then(async(lyricInfo: LX.Music.LyricInfo) => {
      return existTimeExp.test(lyricInfo.lyric)
        ? {
            lyricInfo,
            musicInfo,
            isFromCache: false,
          }
        : Promise.reject(new Error('failed'))
    })
    .catch(async(err: any) => {
      console.log(err)
      return getOnlineOtherSourceLyricInfo({ musicInfos, onToggleSource, isRefresh, retryedSource })
    })
}

/**
 * Get online lyric info
 */
export const handleGetOnlineLyricInfo = async({
  musicInfo,
  onToggleSource,
  isRefresh,
  allowToggleSource,
}: {
  musicInfo: LX.Music.MusicInfoOnline
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  allowToggleSource: boolean
}): Promise<{
  musicInfo: LX.Music.MusicInfoOnline
  lyricInfo: LX.Music.LyricInfo | LX.Player.LyricInfo
  isFromCache: boolean
}> => {
  // console.log(musicInfo.source)
  let reqPromise
  try {
    // TODO: remove any type
    reqPromise = (musicSdk[musicInfo.source].getLyric(toOldMusicInfo(musicInfo))).promise
  } catch (err) {
    reqPromise = Promise.reject(err)
  }
  return reqPromise
    .then(async(lyricInfo: LX.Music.LyricInfo) => {
      return existTimeExp.test(lyricInfo.lyric)
        ? {
            musicInfo,
            lyricInfo,
            isFromCache: false,
          }
        : Promise.reject(new Error('failed'))
    })
    .catch(async(err: any) => {
      console.log(err)
      if (!allowToggleSource) throw err

      onToggleSource()

      return getOtherSource(musicInfo).then(async(otherSource) => {
        // console.log('find otherSource', otherSource.length)
        if (otherSource.length) {
          return getOnlineOtherSourceLyricInfo({
            musicInfos: [...otherSource],
            onToggleSource,
            isRefresh,
            retryedSource: [musicInfo.source],
          })
        }
        throw err
      })
    })
}
