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
import RNFS from 'react-native-fs'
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
// 暂停位置意图：暂停退后台久了 AE 会话可能被系统回收，resume 只 play()
// 会从 0 重新起播（用户报「过会儿进去点播放从头开始」）。暂停时记位置，
// 恢复时若会话已死/位置归零，按暂停位置重载。
let pausedPosition = 0
let pausedTrackId = ''

// —— 整首后台下载 + 本地切源 ——
// 为什么：AE 的 audioOnly 裸音频路径没有整首预缓冲开关（#55 的
// forwardBufferSegments 对该路径是死设置：无 segment producer，seek 到
// 窗口外要新开 Range + FLAC 二分探针，静默 1.8~3.6s）；原作者 AVPlayer
// 全曲缓存拖动即时。等价做法：远程起播成功后后台把整首下到本地缓存，
// 下载完成后第一次 seek 切到本地文件源，本地文件 seek 才是即时的。
// 只留当前一首（防占盘）；下到 .part 临时文件、完成才改名到正式路径，
// 取消/被杀留下的半截文件永远不会被当成完整缓存复用。
interface AetherCacheState {
  trackId: string
  url: string
  jobId: number | null
  localPath: string
  partPath: string | null
  downloadComplete: boolean
  usingLocal: boolean
}

let cacheState: AetherCacheState | null = null

const aetherCacheDir = () => `${RNFS.CachesDirectoryPath}/aether-cache`

const hashUrl = (url: string): string => {
  // 双 32 位简单哈希（FNV-1a + djb2）+ 长度，够区分单文件缓存的 URL
  let fnv = 0x811c9dc5
  let djb = 5381
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i)
    fnv = Math.imul(fnv ^ code, 0x01000193)
    djb = Math.imul(djb, 33) ^ code
  }
  return `${(fnv >>> 0).toString(16)}-${(djb >>> 0).toString(16)}-${url.length.toString(16)}`
}

const localPathForUrl = (url: string): string => {
  let ext = 'audio'
  try {
    const match = /\.([a-zA-Z0-9]{1,10})$/.exec(new URL(url).pathname)
    if (match) ext = match[1].toLowerCase()
  } catch {}
  return `${aetherCacheDir()}/${hashUrl(url)}.${ext}`
}

const unlinkQuiet = async(path: string) => {
  await RNFS.unlink(path).catch(() => {})
}

// mkdir + 删目录内其它文件，只留 keepPath 这一首（防占盘）。
// 失败不阻断播放：缓存只是 seek 加速，远程流本身能播。
const prepareCacheDir = async(keepPath: string) => {
  try {
    await RNFS.mkdir(aetherCacheDir())
    const items = await RNFS.readDir(aetherCacheDir()).catch(() => [])
    await Promise.all(items
      .filter(item => item.path != keepPath)
      .map(async item => unlinkQuiet(item.path)))
  } catch {}
}

const cachedFileSize = async(path: string): Promise<number> => {
  try {
    const info = await RNFS.stat(path)
    return info.size
  } catch {
    return 0
  }
}

// 取消在途下载并清下载状态（reset/stop/new start/ended/error 共用）。
// 已下完的正式文件不清：同歌重播可直接复用；未下完只删 .part 半截文件。
const invalidateCacheDownload = () => {
  const state = cacheState
  cacheState = null
  if (!state) return
  if (state.jobId != null) {
    try { RNFS.stopDownload(state.jobId) } catch {}
  }
  if (!state.downloadComplete && state.partPath) void unlinkQuiet(state.partPath)
}

const startCacheDownload = (state: AetherCacheState) => {
  // 每次下载用独立 .part 名：上一首被取消的下载若原生侧迟到写盘，
  // 也不会写进这一首的临时文件。
  const partPath = `${state.localPath}.${Date.now()}.part`
  state.partPath = partPath
  let jobId: number
  let promise: Promise<RNFS.DownloadResult>
  try {
    const download = RNFS.downloadFile({
      fromUrl: state.url,
      toFile: partPath,
      headers: { 'User-Agent': defaultUserAgent },
    })
    jobId = download.jobId
    promise = download.promise
  } catch {
    state.partPath = null
    return
  }
  state.jobId = jobId
  const isStillCurrent = () => cacheState == state && currentTrackId == state.trackId
  void promise.then(async result => {
    // 完成回调必须校验 track/url 仍是当前：切歌后迟到的完成不许置
    // complete、不许动文件（同 URL 重播时新下载可能正在写同一路径）。
    if (!isStillCurrent() || state.jobId != jobId) return
    state.jobId = null
    state.partPath = null
    if (result.statusCode != 200 || !(result.bytesWritten > 0)) {
      await unlinkQuiet(partPath)
      return
    }
    try {
      // 正式路径理论上不存在（存在就不会走下载）；竞态下先删再改名，
      // moveFile 不覆盖已存在目标。
      await unlinkQuiet(state.localPath)
      await RNFS.moveFile(partPath, state.localPath)
    } catch {
      await unlinkQuiet(partPath)
      return
    }
    if (!isStillCurrent()) return
    if (await cachedFileSize(state.localPath) <= 0) {
      // stat 期间可能切歌（同 URL 重播正要用同一路径），复核后再删
      if (isStillCurrent()) await unlinkQuiet(state.localPath)
      return
    }
    if (isStillCurrent()) state.downloadComplete = true
  }).catch(async() => {
    if (!isStillCurrent() || state.jobId != jobId) return
    state.jobId = null
    state.partPath = null
    await unlinkQuiet(partPath)
  })
}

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
  // 原型分支 prototype-native-dual-engine：AE 摘除，不再接任何播放。
  // 双引擎 = FLAC 及以上走原生 libFLAC 解码 PCM 喂 AVAudioEngine
  // （nativeFlac.ts / StreamingFlacPlayerModule，采样计数位置、seek 重解码），
  // 普通音质走 TrackPlayer/AVPlayer。卡片/灵动岛/锁屏与遥控命令只归
  // AppDelegate 一家（MPNowPlayingInfoCenter + MPRemoteCommandCenter，
  // 上下首启用、skipForward/skipBackward 禁用），会话只有一个主人。
  // AE 代码保留在分支里不删，验证不过可整分支弃用、orig-single 不受影响。
  void musicInfo
  void url
  void quality
  return false
}

export const prefetchAetherPlayback = async(musicInfo: LX.Player.PlayMusic, url: string, quality?: LX.Quality | null) => {
  if (!await shouldUseAetherPlayer(musicInfo, url, quality)) return false
  return isRemoteUrl(url)
}

export const startAetherPlayback = async(musicInfo: LX.Player.PlayMusic, url: string, position: number, autoplay = true, quality: LX.Quality | null = null) => {
  // 只取消上一首在途下载，不调原生 reset：reset/engine.stop() 会拆
  // NowPlaying 会话（灵动岛缩回再弹出），新 load() 本就替换旧会话。
  // 已下完的正式缓存文件保留复用（见 invalidateCacheDownload）。
  invalidateCacheDownload()
  pausedPosition = 0
  pausedTrackId = ''
  const nextTrackId = `aether://${getMusicInfo(musicInfo).id}`
  const playbackContext: AetherPlaybackContext = {
    musicInfo,
    url,
    quality: quality ?? null,
  }
  const volume = settingState.setting['player.volume']
  const rate = settingState.setting['player.playbackRate']
  const startPosition = Math.max(0, position)

  currentTrackId = nextTrackId
  currentState = 'loading'
  try {
    // 远程 URL 才走整首缓存；同 URL 缓存文件已存在且大小 > 0 直接本地
    // 起播（seek 从第一下起就是即时的），不再重复下载。
    if (isRemoteUrl(url)) {
      const localPath = localPathForUrl(url)
      await prepareCacheDir(localPath)
      if (await cachedFileSize(localPath) > 0) {
        try {
          await openAetherStream(`file://${localPath}`, {}, volume, rate, autoplay, startPosition)
          currentState = autoplay ? 'buffering' : 'paused'
          currentPlaybackContext = playbackContext
          if (currentTrackId == nextTrackId) {
            cacheState = {
              trackId: nextTrackId,
              url,
              jobId: null,
              localPath,
              partPath: null,
              downloadComplete: true,
              usingLocal: true,
            }
          }
          return {
            position: startPosition,
            duration: 0,
            trackId: nextTrackId,
          }
        } catch {
          // 缓存文件损坏/不可播：删掉并回退远程起播 + 重新下载，
          // 不能让一份坏缓存把整首歌堵死。
          await unlinkQuiet(localPath)
          if (currentTrackId != nextTrackId) throw new Error('aether start superseded')
        }
      }
    }
    // AE loads at the resume point directly (startPosition); mpv needed a
    // second seek() after open. position is clamped to >= 0 by callers.
    await openAetherStream(url, { 'User-Agent': defaultUserAgent }, volume, rate, autoplay, startPosition)
    currentState = autoplay ? 'buffering' : 'paused'
    currentPlaybackContext = playbackContext
    // 远程起播成功后后台整首下载；下完后第一次 seek 切本地源。
    // 并发 start 时只有仍是当前 track 的那次才挂缓存状态/起下载。
    if (isRemoteUrl(url) && currentTrackId == nextTrackId) {
      const state: AetherCacheState = {
        trackId: nextTrackId,
        url,
        jobId: null,
        localPath: localPathForUrl(url),
        partPath: null,
        downloadComplete: false,
        usingLocal: false,
      }
      cacheState = state
      startCacheDownload(state)
    }
    return {
      position: startPosition,
      duration: 0,
      trackId: nextTrackId,
    }
  } catch (err) {
    if (currentTrackId == nextTrackId) {
      currentTrackId = ''
      currentState = 'idle'
      invalidateCacheDownload()
    }
    throw err
  }
}

export const pauseAetherPlayback = async() => {
  if (!currentTrackId) return
  const position = await getAetherPosition().catch(() => 0)
  if (position > 0) {
    pausedPosition = position
    pausedTrackId = currentTrackId
  }
  await pauseAether().catch(() => {})
  currentState = 'paused'
}

export const resumeAetherPlayback = async() => {
  if (!currentTrackId) return
  const trackId = currentTrackId
  const context = currentPlaybackContext
  const intent = pausedTrackId == trackId ? pausedPosition : 0
  if (intent > 2 && context) {
    const [state, position] = await Promise.all([
      getAetherState().catch(() => currentState),
      getAetherPosition().catch(() => 0),
    ])
    if (currentTrackId != trackId) return
    // 会话过期（idle/stopped）或位置已归零：按暂停位置重载起播，
    // 不能只 play() 从头开始。ended 同理（终态 play 救不回）。
    if (state == 'idle' || state == 'stopped' || position < 1) {
      pausedPosition = 0
      pausedTrackId = ''
      await startAetherPlayback(context.musicInfo, context.url, intent, true, context.quality)
      return
    }
  }
  await resumeAether()
  currentState = 'playing'
  pausedPosition = 0
  pausedTrackId = ''
}

export const stopAetherPlayback = async(reset = false) => {
  // stop/reset 都取消在途整首下载、清下载状态（已下完文件保留复用）
  invalidateCacheDownload()
  if (!currentTrackId) return
  const trackId = currentTrackId
  // AE stop() tears the session down to .idle (no mpv-style "stop but keep
  // handle"). reset=true vs false only changes the JS-side state, same as mpv.
  if (reset) await resetAether().catch(() => {})
  else await stopAether().catch(() => {})
  if (currentTrackId == trackId) clearCurrentContext(reset ? 'idle' : 'stopped')
}

export const resetAetherPlayback = async() => {
  invalidateCacheDownload()
  const trackId = currentTrackId
  if (isAetherPlayerSupported) await resetAether().catch(() => {})
  if (currentTrackId == trackId) clearCurrentContext('idle')
}

export const seekAetherPlayback = async(position: number) => {
  if (!currentTrackId) return position
  const state = cacheState
  // 整首已下完且还在远程源上：这次 seek 直接切本地文件源在目标位置
  // 重新 load（本地 seek 即时），之后所有 seek 都走本地源照常 seekAether。
  // 切源失败回退远程 seek，绝不让缓存问题堵死 seek。
  if (state && state.trackId == currentTrackId && state.downloadComplete && !state.usingLocal) {
    // downloadComplete 置位前已 stat 验证大小，不再多一次 exists 桥往返
    if (cacheState == state && currentTrackId == state.trackId) {
      const autoplay = currentState == 'playing' || currentState == 'buffering'
      try {
        await openAetherStream(`file://${state.localPath}`, {}, settingState.setting['player.volume'], settingState.setting['player.playbackRate'], autoplay, Math.max(0, position))
        if (cacheState == state && currentTrackId == state.trackId) {
          state.usingLocal = true
          currentState = autoplay ? 'buffering' : 'paused'
        }
        return position
      } catch {
        if (currentTrackId != state.trackId) return position
        // 回退下方远程 seek
      }
    } else if (currentTrackId != state.trackId) {
      return position
    }
  }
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
        // 下载状态按 track 失效（取消在途、清状态），但已下完的缓存
        // 文件不清：同歌重播 start 时直接本地起播复用。
        invalidateCacheDownload()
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
        // 同 ended：下载状态失效，已下完文件保留供重播复用
        invalidateCacheDownload()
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
