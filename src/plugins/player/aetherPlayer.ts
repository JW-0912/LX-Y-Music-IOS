// src/plugins/player/aetherPlayer.ts — DRAFT (mirrors mpvPlayer.ts 1:1)
//
// AetherEngine playback controller. Mechanical rename of
// src/plugins/player/mpvPlayer.ts at mpv-engine-ios-adapt @ 5619ca24
// (mpv -> aether), with these deliberate differences:
//   1. startAetherPlayback passes `position` into openAetherStream as
//      startPosition — AE loads at the resume point directly, no post-load
//      seek (mpv opened then seeked; the extra seek was a visible hop).
//   2. onAetherPlayerEvent forwards the new `seekLanded` event (native
//      seekEvents .landed(renderedTime:)) so the lyric clock can re-anchor
//      the moment a seek lands instead of waiting for the 200 ms retry
//      chain (see LYRIC-WIRING.md).
//   3. No equalizer: AetherEngine has none (verified — full API search).
//      The mpv af-filter equalizer path is dropped, not ported. The user
//      does not use EQ (confirmed 2026-12-07).
//   4. `.ended` is TERMINAL in AE (seek rejected, play() cannot revive).
//      The controller treats it exactly like mpv's EOF: clears the track
//      and lets the normal next-track logic load the next song fresh.
// Everything else — encrypted-format exclusion, remote-URL-only rule,
// snapshot/restore, state bookkeeping — is unchanged.

import { Platform } from 'react-native'
import settingState from '@/store/setting/state'
import {
  getAetherBufferedPosition,
  getAetherDuration,
  getAetherPosition,
  getAetherState,
  isAetherPlayerSupported,
  onAetherPlayerEvent as onNativeAetherPlayerEvent,
  openAetherStream,
  pauseAether,
  resetAether,
  resumeAether,
  seekAether,
  setAetherRate,
  setAetherVolume,
  setNowPlayingIdentity,
  stopAether,
  type AetherPlayerEvent,
} from '@/utils/nativeModules/aetherPlayer'

type AetherPlayerState = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'stopped'

type AetherEvent =
  | { type: 'state', state: AetherPlayerState, position?: number, duration?: number }
  | { type: 'ended', state?: AetherPlayerState, position?: number, duration?: number, success?: boolean }
  | { type: 'error', message?: string, state?: AetherPlayerState, position?: number, duration?: number }
  | { type: 'seekLanded', position?: number, duration?: number }

interface AetherPlaybackContext {
  musicInfo: LX.Player.PlayMusic
  url: string
  quality: LX.Quality | null
}

interface AetherPlaybackSnapshot extends AetherPlaybackContext {
  position: number
  state: AetherPlayerState
}

const defaultUserAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile'

let currentTrackId = ''
let currentState: AetherPlayerState = 'idle'
let currentPlaybackContext: AetherPlaybackContext | null = null

const clearCurrentContext = (nextState: AetherPlayerState) => {
  currentTrackId = ''
  currentState = nextState
  currentPlaybackContext = null
}

const getMusicInfo = (musicInfo: LX.Player.PlayMusic) => 'progress' in musicInfo ? musicInfo.metadata.musicInfo : musicInfo
const isRemoteUrl = (url: string) => /^https?:\/\//i.test(url)

// 这些扩展名是各音源加密格式，libmpv 无法解码，必须走 TrackPlayer 路径。
// AE 同样解不了它们（FFmpeg 也没有这些私有格式的解码器），规则原样保留。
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

export const isAetherPlayerAvailable = () => Platform.OS == 'ios' && isAetherPlayerSupported

export const shouldUseAetherPlayer = async(musicInfo: LX.Player.PlayMusic, url: string, quality?: LX.Quality | null) => {
  if (!isAetherPlayerAvailable()) return false
  // 只接远程直链；加密格式与本地文件交给原有路径。
  if (!isRemoteUrl(url) || isEncryptedAudioUrl(url)) return false
  return true
}

export const prefetchAetherPlayback = async(musicInfo: LX.Player.PlayMusic, url: string, quality?: LX.Quality | null) => {
  if (!await shouldUseAetherPlayer(musicInfo, url, quality)) return false
  return isRemoteUrl(url)
}

export const startAetherPlayback = async(musicInfo: LX.Player.PlayMusic, url: string, position: number, autoplay = true, quality: LX.Quality | null = null) => {
  await resetAetherPlayback().catch(() => {})
  const nextTrackId = `aether://${getMusicInfo(musicInfo).id}`
  const playbackContext: AetherPlaybackContext = {
    musicInfo,
    url,
    quality: quality ?? null,
  }

  currentTrackId = nextTrackId
  currentState = 'loading'
  try {
    // AE loads at the resume point directly (startPosition); mpv needed a
    // second seek() after open. position is clamped to >= 0 by callers.
    await openAetherStream(url, { 'User-Agent': defaultUserAgent }, settingState.setting['player.volume'], settingState.setting['player.playbackRate'], autoplay, Math.max(0, position))
    currentState = autoplay ? 'buffering' : 'paused'
    currentPlaybackContext = playbackContext
    return {
      position: Math.max(0, position),
      duration: 0,
      trackId: nextTrackId,
    }
  } catch (err) {
    currentTrackId = ''
    currentState = 'idle'
    throw err
  }
}

export const pauseAetherPlayback = async() => {
  if (!currentTrackId) return
  await pauseAether().catch(() => {})
  currentState = 'paused'
}

export const resumeAetherPlayback = async() => {
  if (!currentTrackId) return
  await resumeAether()
  currentState = 'playing'
}

export const stopAetherPlayback = async(reset = false) => {
  if (!currentTrackId) return
  const trackId = currentTrackId
  // AE stop() tears the session down to .idle (no mpv-style "stop but keep
  // handle"). reset=true vs false only changes the JS-side state, same as mpv.
  if (reset) await resetAether().catch(() => {})
  else await stopAether().catch(() => {})
  if (currentTrackId == trackId) clearCurrentContext(reset ? 'idle' : 'stopped')
}

export const resetAetherPlayback = async() => {
  const trackId = currentTrackId
  if (isAetherPlayerSupported) await resetAether().catch(() => {})
  if (currentTrackId == trackId) clearCurrentContext('idle')
}

export const seekAetherPlayback = async(position: number) => {
  if (!currentTrackId) return position
  return seekAether(position)
}

export const getAetherPlaybackPosition = async() => {
  if (!currentTrackId) return 0
  return getAetherPosition().catch(() => 0)
}

export const getAetherPlaybackBufferedPosition = async() => {
  if (!currentTrackId) return 0
  const [buffered, duration] = await Promise.all([
    getAetherBufferedPosition().catch(() => 0),
    getAetherDuration().catch(() => 0),
  ])
  if (!duration) return buffered
  return Math.min(buffered, duration)
}

export const getAetherPlaybackDuration = async() => {
  if (!currentTrackId) return 0
  return getAetherDuration().catch(() => 0)
}

export const getAetherPlaybackState = async() => {
  if (!currentTrackId) return currentState
  currentState = await getAetherState().catch(() => currentState)
  return currentState
}

export const setAetherPlaybackVolume = async(volume: number) => {
  if (!currentTrackId) return
  await setAetherVolume(volume).catch(() => {})
}

// Stage the Now Playing identity into AE so its AVPlayer session (Dynamic
// Island / lock screen) shows the same title/artist/artwork as the app.
export const setAetherNowPlayingIdentity = async(title: string, artist: string, artwork: string) => {
  return setNowPlayingIdentity(title, artist, artwork)
}

export const setAetherPlaybackRate = async(rate: number) => {
  if (!currentTrackId) return
  await setAetherRate(rate).catch(() => {})
}

export const isAetherActive = () => !!currentTrackId

export const getAetherTrackId = () => currentTrackId

export const snapshotAetherPlayback = async(): Promise<AetherPlaybackSnapshot | null> => {
  if (!currentTrackId || !currentPlaybackContext) return null
  const [position, state] = await Promise.all([
    getAetherPlaybackPosition().catch(() => 0),
    getAetherPlaybackState().catch(() => currentState),
  ])
  return {
    ...currentPlaybackContext,
    position,
    state,
  }
}

export const restoreAetherPlayback = async(snapshot: AetherPlaybackSnapshot) => {
  const shouldAutoplay = !['idle', 'paused', 'stopped'].includes(snapshot.state)
  return startAetherPlayback(snapshot.musicInfo, snapshot.url, snapshot.position, shouldAutoplay, snapshot.quality)
}

export const onAetherPlayerEvent = (listener: (event: AetherEvent) => void) => {
  const removeAether = onNativeAetherPlayerEvent((event: AetherPlayerEvent) => {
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
      case 'seekLanded':
        // Forwarded as-is: the lyric clock (playProgress.ts) re-anchors on
        // this directly; it is NOT a state change and does not touch
        // currentState / currentTrackId.
        listener({
          type: 'seekLanded',
          position: event.position,
          duration: event.duration,
        })
        break
    }
  })
  return () => {
    removeAether()
  }
}
