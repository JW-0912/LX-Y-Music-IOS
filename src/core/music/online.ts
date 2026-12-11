import { saveLyric, saveMusicUrl, getMusicUrl as getStoreMusicUrl } from '@/utils/data'
import {
  setLastTryQuality,
  buildLyricInfo,
  getPlayQuality,
  handleGetOnlineLyricInfo,
  handleGetOnlineMusicUrl,
  handleGetOnlinePicUrl,
  getCachedLyricInfo, QUALITY_RANK,
} from './utils'
import { updateListMusics } from '@/core/list'
import settingState from '@/store/setting/state'

import wySdk from '@/utils/musicSdk/wy'

import { fetchAndApplyDetailedQuality } from '@/utils/musicSdk/wy/musicDetail.js'
import userState from '@/store/user/state'
import playerActions from '@/store/player/action'

/* export const setMusicUrl = ({ musicInfo, type, url }: {
  musicInfo: LX.Music.MusicInfo
  type: LX.Quality
  url: string
}) => {
  saveMusicUrl(musicInfo, type, url)
}

export const setPic = (datas: {
  listId: string
  musicInfo: LX.Music.MusicInfo
  url: string
}) => {
  datas.musicInfo.img = datas.url
  updateMusicInfo({
    listId: datas.listId,
    id: datas.musicInfo.songmid,
    data: { img: datas.url },
    musicInfo: datas.musicInfo,
  })
}
 */

// 网易云 cookie 接口返回的实际档位（standard/higher/exhigh/lossless/hires/jymaster，
// 见 utils/musicSdk/wy/api-cookie.js）→ LX 音质标识。未收录的档位（jyeffect/sky 等）
// 回退为请求音质，不做猜测。
const WY_LEVEL_TO_QUALITY: Record<string, LX.Quality> = {
  standard: '128k',
  higher: '192k',
  exhigh: '320k',
  lossless: 'flac',
  hires: 'hires',
  jymaster: 'master',
}

export const getMusicUrl = async(options: {
  musicInfo: LX.Music.MusicInfoOnline
  quality?: LX.Quality
  isRefresh: boolean
  allowToggleSource?: boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
  silent?: boolean
  fetchMusicId?: string
}): Promise<string> => (await resolveMusicUrl(options)).url

/**
 * 解析播放地址，并同时报出**实际**拿到的音质（歌曲不支持请求档位时会降级）。
 * 播放链路只关心 url（用 getMusicUrl）；下载链路需要把实际音质记下来展示
 * （见 core/download.ts 的 actualQuality：请求 hires、实际降级 flac 时列表要显示 flac）。
 */
const resolveMusicUrlInternal = async({
  musicInfo,
  quality,
  isRefresh,
  allowToggleSource = true,
  onToggleSource = () => {},
  silent = false,
  fetchMusicId,
}: {
  musicInfo: LX.Music.MusicInfoOnline
  quality?: LX.Quality
  isRefresh: boolean
  allowToggleSource?: boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
  silent?: boolean
  // 徽标绑原歌曲 id（toggleMusicInfo 取链时 musicInfo 已是换源后的歌）
  fetchMusicId?: string
}): Promise<{ url: string, quality: LX.Quality }> => {
  // if (!musicInfo._types[type]) {
  //   if (!(musicInfo.source == 'kw' && type == '128k')) throw new Error('该歌曲没有可播放的音频')

  //   // return Promise.reject(new Error('该歌曲没有可播放的音频'))
  // }

  let currentMusicInfo = musicInfo
  const badgeMusicId = fetchMusicId ?? musicInfo.id
  // 非 silent 是当前播放取链：先清本首旧信息，取链中/失败不残留上一轮；
  // silent 预载不清，靠 musicId 分开存隔离
  if (!silent) playerActions.clearFetchSourceText(badgeMusicId)
  const preferredQuality = settingState.setting['player.playQuality']

  const isWySource = currentMusicInfo.source === 'wy'
  const hasFullDetails = currentMusicInfo.meta._full
  if (!silent) console.log('播放：currentMusicInfo:', currentMusicInfo)

  let targetQuality = quality ?? getPlayQuality(preferredQuality, currentMusicInfo)
  const preferredQualityIndex = QUALITY_RANK.indexOf(preferredQuality)

  // 如果不是刷新请求，先检查缓存（排在音质预检之前：缓存命中毫秒级返回，
  // 不该被预检的串行等待挡住）。偏好 master/atmos（下标 ≤2）时预检可能发现
  // 更高档位，缓存档位会变，故这三档仍走预检后再查缓存（见下方）。
  if (!isRefresh && preferredQualityIndex > 2) {
    const cachedUrl = await getStoreMusicUrl(currentMusicInfo, targetQuality)
    if (cachedUrl) {
      setLastTryQuality(currentMusicInfo.id, targetQuality)
      playerActions.setFetchSourceText(badgeMusicId, `${currentMusicInfo.source} 平台 · 缓存链接 · ${targetQuality}`)
      return { url: cachedUrl, quality: targetQuality }
    }
  }

  if (isWySource && !hasFullDetails) {
    const availableQualities = Object.keys(currentMusicInfo.meta._qualitys) as LX.Quality[]
    const maxAvailableQualityIndex = Math.min(...availableQualities.map(q => QUALITY_RANK.indexOf(q)))

    // 预检只发现 master/atmos 两种更高档位：偏好在这三档且高于已知最高档时
    // 才串行等它；偏好 FLAC 及以下时发现的档位根本用不上，只后台补全
    // （典型省 0.3~2s，最坏省 45s 的重试超时）。
    if (preferredQualityIndex <= 2 && preferredQualityIndex < maxAvailableQualityIndex) {
      if (!silent) console.log('用户想要的音质比当前已知的最好音质还要高，获取音质详情')
      currentMusicInfo = await fetchAndApplyDetailedQuality(currentMusicInfo, 0, silent)
      targetQuality = quality ?? getPlayQuality(preferredQuality, currentMusicInfo)
    } else {
      if (!silent) console.log('用户想要的音质比当前已知的最好音质还要低，无需获取音质详情')
      void fetchAndApplyDetailedQuality(currentMusicInfo, 0, silent)
    }
  }

  // master/atmos 偏好：预检后按新档位再查一次缓存
  if (!isRefresh && preferredQualityIndex <= 2) {
    const cachedUrl = await getStoreMusicUrl(currentMusicInfo, targetQuality)
    if (cachedUrl) {
      setLastTryQuality(currentMusicInfo.id, targetQuality)
      playerActions.setFetchSourceText(badgeMusicId, `${currentMusicInfo.source} 平台 · 缓存链接 · ${targetQuality}`)
      return { url: cachedUrl, quality: targetQuality }
    }
  }

  const highQualityLevels: LX.Quality[] = ['flac', 'hires', 'master', 'atmos', 'atmos_plus']

  const isVipUser = userState.wy_vip_type !== 0
  const isVipSong = currentMusicInfo.meta.fee === 1
  const isHighQuality = highQualityLevels.includes(targetQuality)

  const preferApi = !isWySource || (!isVipUser && (isVipSong || isHighQuality))

  if (!silent) console.log('vip:' + userState.wy_vip_type)
  if (preferApi) {
    try {
      if (!silent) console.log('Attempting to get music URL via custom API')
      const result = await handleGetOnlineMusicUrl({
        musicInfo: currentMusicInfo,
        quality: targetQuality,
        onToggleSource,
        isRefresh,
        allowToggleSource,
        fetchMusicId: badgeMusicId,
      })
      if (!silent) console.log('Custom API request succeeded', result)
      if (!silent) console.log('### [WHITEBOX_API_URL] 异步 URL 真正就绪 ###', { title: currentMusicInfo.name, songId: currentMusicInfo.id, url: result.url })
      void saveMusicUrl(currentMusicInfo, result.quality, result.url)
      setLastTryQuality(currentMusicInfo.id, result.quality)
      return { url: result.url, quality: result.quality ?? targetQuality }
    } catch (apiError) {
      if (!silent) console.log('Custom API request failed', apiError)
      throw apiError
    }
  }

  if (musicInfo.source == 'wy' && settingState.setting['common.wy_cookie']) {
    try {
      const result: any = await wySdk.cookie.getMusicUrl(currentMusicInfo, targetQuality).promise
      const url: string | undefined = result?.url
      if (url) {
        // 缓存按实际档位存，降档链不冒充请求档位
        const actualQuality = WY_LEVEL_TO_QUALITY[result?.level] ?? targetQuality
        void saveMusicUrl(currentMusicInfo, actualQuality, url)
        setLastTryQuality(currentMusicInfo.id, actualQuality)
        playerActions.setFetchSourceText(badgeMusicId, `${currentMusicInfo.source} 平台 · 网易云Cookie · ${actualQuality}`)
        if (currentMusicInfo.id !== musicInfo.id) void saveMusicUrl(musicInfo, actualQuality, url)
        return { url, quality: actualQuality }
      }
    } catch (error) {
      if (!silent) console.log('Get music url with cookie failed, fallback to custom api', error)
    }
  }

  return handleGetOnlineMusicUrl({
    musicInfo: currentMusicInfo,
    quality: targetQuality,
    onToggleSource,
    isRefresh,
    allowToggleSource,
    fetchMusicId: badgeMusicId,
  }).then(({ url, quality: resolvedQuality, musicInfo: targetMusicInfo, isFromCache, verified }) => {
    if (!isFromCache) {
      if (targetMusicInfo.id != currentMusicInfo.id) { void saveMusicUrl(targetMusicInfo, resolvedQuality, url, verified) }
      void saveMusicUrl(currentMusicInfo, resolvedQuality, url, verified)
    }
    setLastTryQuality(currentMusicInfo.id, resolvedQuality)
    if (!isFromCache && currentMusicInfo.id !== musicInfo.id) void saveMusicUrl(musicInfo, resolvedQuality, url, verified)
    return { url, quality: resolvedQuality ?? targetQuality }
  })
}

export const getPicUrl = async({
  musicInfo,
  listId,
  isRefresh,
  allowToggleSource = true,
  onToggleSource = () => {},
}: {
  musicInfo: LX.Music.MusicInfoOnline
  listId?: string | null
  isRefresh: boolean
  allowToggleSource?: boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<string> => {
  if (musicInfo.meta.picUrl && !isRefresh) return musicInfo.meta.picUrl
  return handleGetOnlinePicUrl({ musicInfo, onToggleSource, isRefresh, allowToggleSource }).then(
    ({ url }) => {
      // picRequest = null
      if (listId) {
        musicInfo.meta.picUrl = url
        void updateListMusics([{ id: listId, musicInfo }])
      }
      // savePic({ musicInfo, url, listId })
      return url
    },
  )
}
export const getLyricInfo = async({
  musicInfo,
  isRefresh,
  allowToggleSource = true,
  onToggleSource = () => {},
}: {
  musicInfo: LX.Music.MusicInfoOnline
  isRefresh: boolean
  allowToggleSource?: boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<LX.Player.LyricInfo> => {
  let cachedLyricInfo: LX.Music.LyricInfo | null = null
  if (!isRefresh) {
    cachedLyricInfo = await getCachedLyricInfo(musicInfo)
    if (cachedLyricInfo) {
      const hasTranslation = !!(cachedLyricInfo.tlyric && cachedLyricInfo.tlyric.trim().length > 0)
      if (hasTranslation || musicInfo.source !== 'tx') {
        return buildLyricInfo(cachedLyricInfo)
      }
    }
  }
  // lrcRequest = music[musicInfo.source].getLyric(musicInfo)
  return handleGetOnlineLyricInfo({ musicInfo, onToggleSource, isRefresh, allowToggleSource }).then(
    async({ lyricInfo, musicInfo: targetMusicInfo, isFromCache }) => {
      if (isFromCache) return buildLyricInfo(lyricInfo)

      const apiHasTranslation = !!(lyricInfo.tlyric && lyricInfo.tlyric.trim().length > 0)
      if (!apiHasTranslation && cachedLyricInfo?.lyric) {
        const merged = { ...lyricInfo, lyric: lyricInfo.lyric || cachedLyricInfo.lyric }
        if (targetMusicInfo.id == musicInfo.id) void saveLyric(musicInfo, merged)
        else void saveLyric(targetMusicInfo, merged)
        return buildLyricInfo(merged)
      }

      if (targetMusicInfo.id == musicInfo.id) void saveLyric(musicInfo, lyricInfo)
      else void saveLyric(targetMusicInfo, lyricInfo)

      return buildLyricInfo(lyricInfo)
    },
  ).catch(async(err) => {
    if (cachedLyricInfo?.lyric) {
      return buildLyricInfo(cachedLyricInfo)
    }
    throw err
  })
}

const resolveMusicUrlPromises = new Map<string, Promise<{ url: string, quality: LX.Quality }>>()
export const resolveMusicUrl = async(options: Parameters<typeof resolveMusicUrlInternal>[0]): Promise<{ url: string, quality: LX.Quality }> => {
  const key = `${options.musicInfo.id}_${options.quality ?? 'auto'}_${options.isRefresh ? 'refresh' : 'normal'}`
  // 搭上 silent 预载的在途请求时内部入口不会重跑，清零在这里补
  if (!options.silent) playerActions.clearFetchSourceText(options.fetchMusicId ?? options.musicInfo.id)
  const existing = resolveMusicUrlPromises.get(key)
  if (existing) return existing
  const promise = resolveMusicUrlInternal(options).finally(() => {
    if (resolveMusicUrlPromises.get(key) === promise) resolveMusicUrlPromises.delete(key)
  })
  resolveMusicUrlPromises.set(key, promise)
  return promise
}
