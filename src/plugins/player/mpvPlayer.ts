import { Platform } from 'react-native'
import settingState from '@/store/setting/state'
import {
  getMpvBufferedPosition,
  getMpvDuration,
  getMpvPosition,
  getMpvState,
  isMpvPlayerSupported,
  onMpvPlayerEvent as onNativeMpvPlayerEvent,
  openMpvStream,
  pauseMpv,
  resetMpv,
  resumeMpv,
  seekMpv,
  setMpvRate,
  setMpvVolume,
  stopMpv,
  type MpvPlayerEvent,
} from '@/utils/nativeModules/mpvPlayer'

type MpvPlayerState = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'stopped'

type MpvEvent =
  | { type: 'state', state: MpvPlayerState, position?: number, duration?: number }
  | { type: 'ended', state?: MpvPlayerState, position?: number, duration?: number, success?: boolean }
  | { type: 'error', message?: string, state?: MpvPlayerState, position?: number, duration?: number }

interface MpvPlaybackContext {
  musicInfo: LX.Player.PlayMusic
  url: string
  quality: LX.Quality | null
}

interface MpvPlaybackSnapshot extends MpvPlaybackContext {
  position: number
  state: MpvPlayerState
}

const defaultUserAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile'

let currentTrackId = ''
let currentState: MpvPlayerState = 'idle'
let currentPlaybackContext: MpvPlaybackContext | null = null

const clearCurrentContext = (nextState: MpvPlayerState) => {
  currentTrackId = ''
  currentState = nextState
  currentPlaybackContext = null
}

const getMusicInfo = (musicInfo: LX.Player.PlayMusic) => 'progress' in musicInfo ? musicInfo.metadata.musicInfo : musicInfo
const isRemoteUrl = (url: string) => /^https?:\/\//i.test(url)

// 这些扩展名是各音源加密格式，libmpv 无法解码，必须走 TrackPlayer 路径。
const ENCRYPTED_AUDIO_EXTENSIONS = new Set([
  'mflac', 'mflac0', 'mgg', 'mgg0', 'mgg1', 'ncm',
  'kgm', 'kgma', 'kgg', 'vpr', 'kwm', 'kwl', 'kwb',
  'kwmv', 'kwac', 'kwring', 'kwshort',
])

const isEncryptedAudioUrl = (url: string): boolean => {
  try {
    const pathname = new URL(url).pathname.toLowerCase()
    const ext = pathname.split('.').pop() || ''
    return ENCRYPTED_AUDIO_EXTENSIONS.has(ext)
  } catch {
    return false
  }
}

export const isMpvPlayerAvailable = () => Platform.OS == 'ios' && isMpvPlayerSupported

export const shouldUseMpvPlayer = async(musicInfo: LX.Player.PlayMusic, url: string, quality?: LX.Quality | null) => {
  if (!isMpvPlayerAvailable()) return false
  // 只接远程直链；加密格式与本地文件交给原有路径。
  if (!isRemoteUrl(url) || isEncryptedAudioUrl(url)) return false
  return true
}

export const prefetchMpvPlayback = async(musicInfo: LX.Player.PlayMusic, url: string, quality?: LX.Quality | null) => {
  if (!await shouldUseMpvPlayer(musicInfo, url, quality)) return false
  return isRemoteUrl(url)
}

export const startMpvPlayback = async(musicInfo: LX.Player.PlayMusic, url: string, position: number, autoplay = true, quality: LX.Quality | null = null) => {
  await resetMpvPlayback().catch(() => {})
  const nextTrackId = `mpv://${getMusicInfo(musicInfo).id}`
  const playbackContext: MpvPlaybackContext = {
    musicInfo,
    url,
    quality: quality ?? null,
  }

  currentTrackId = nextTrackId
  currentState = 'loading'
  try {
    await openMpvStream(url, { 'User-Agent': defaultUserAgent }, settingState.setting['player.volume'], settingState.setting['player.playbackRate'], autoplay)
    const seekPosition = position > 0
      ? await seekMpv(position).catch(() => position)
      : 0
    currentState = autoplay ? 'buffering' : 'paused'
    currentPlaybackContext = playbackContext
    return {
      position: seekPosition,
      duration: 0,
      trackId: nextTrackId,
    }
  } catch (err) {
    currentTrackId = ''
    currentState = 'idle'
    throw err
  }
}

export const pauseMpvPlayback = async() => {
  if (!currentTrackId) return
  await pauseMpv().catch(() => {})
  currentState = 'paused'
}

export const resumeMpvPlayback = async() => {
  if (!currentTrackId) return
  await resumeMpv()
  currentState = 'playing'
}

export const stopMpvPlayback = async(reset = false) => {
  if (!currentTrackId) return
  const trackId = currentTrackId
  if (reset) await resetMpv().catch(() => {})
  else await stopMpv().catch(() => {})
  if (currentTrackId == trackId) clearCurrentContext(reset ? 'idle' : 'stopped')
}

export const resetMpvPlayback = async() => {
  const trackId = currentTrackId
  if (isMpvPlayerSupported) await resetMpv().catch(() => {})
  if (currentTrackId == trackId) clearCurrentContext('idle')
}

export const seekMpvPlayback = async(position: number) => {
  if (!currentTrackId) return position
  return seekMpv(position)
}

export const getMpvPlaybackPosition = async() => {
  if (!currentTrackId) return 0
  return getMpvPosition().catch(() => 0)
}

export const getMpvPlaybackBufferedPosition = async() => {
  if (!currentTrackId) return 0
  const [buffered, duration] = await Promise.all([
    getMpvBufferedPosition().catch(() => 0),
    getMpvDuration().catch(() => 0),
  ])
  if (!duration) return buffered
  return Math.min(buffered, duration)
}

export const getMpvPlaybackDuration = async() => {
  if (!currentTrackId) return 0
  return getMpvDuration().catch(() => 0)
}

export const getMpvPlaybackState = async() => {
  if (!currentTrackId) return currentState
  currentState = await getMpvState().catch(() => currentState)
  return currentState
}

export const setMpvPlaybackVolume = async(volume: number) => {
  if (!currentTrackId) return
  await setMpvVolume(volume).catch(() => {})
}

export const setMpvPlaybackRate = async(rate: number) => {
  if (!currentTrackId) return
  await setMpvRate(rate).catch(() => {})
}

export const isMpvActive = () => !!currentTrackId

export const getMpvTrackId = () => currentTrackId

export const snapshotMpvPlayback = async(): Promise<MpvPlaybackSnapshot | null> => {
  if (!currentTrackId || !currentPlaybackContext) return null
  const [position, state] = await Promise.all([
    getMpvPlaybackPosition().catch(() => 0),
    getMpvPlaybackState().catch(() => currentState),
  ])
  return {
    ...currentPlaybackContext,
    position,
    state,
  }
}

export const restoreMpvPlayback = async(snapshot: MpvPlaybackSnapshot) => {
  const shouldAutoplay = !['idle', 'paused', 'stopped'].includes(snapshot.state)
  return startMpvPlayback(snapshot.musicInfo, snapshot.url, snapshot.position, shouldAutoplay, snapshot.quality)
}

export const onMpvPlayerEvent = (listener: (event: MpvEvent) => void) => {
  const removeMpv = onNativeMpvPlayerEvent((event: MpvPlayerEvent) => {
    switch (event.type) {
      case 'state':
        currentState = event.state
        listener({
          type: 'state',
          state: currentState,
          position: event.position,
          duration: event.duration,
        })
        break
      case 'ended':
        currentState = 'stopped'
        currentTrackId = ''
        listener({
          type: 'ended',
          state: 'stopped',
          position: event.position,
          duration: event.duration,
          success: true,
        })
        break
      case 'error':
        currentState = 'paused'
        listener({
          type: 'error',
          message: event.message,
          state: 'paused',
          position: event.position,
          duration: event.duration,
        })
        break
    }
  })
  return () => {
    removeMpv()
  }
}
