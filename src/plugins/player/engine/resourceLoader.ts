import TrackPlayer from 'react-native-track-player'
import { Platform } from 'react-native'
import settingState from '@/store/setting/state'
import { toast } from '@/utils/tools'
import {
  getNativeFlacTrackId,
  resetNativeFlacPlayback,
  shouldUseNativeFlacPlayer,
  startNativeFlacPlayback,
} from '../nativeFlac'
import {
  clearTracks,
  ensureCurrentTrackMetadata,
  formatNowPlayingTitleLine,
  invalidateTrackMetadata,
  loadTrackPlayerResource,
} from '../trackPlayerCore'
import {
  getAetherTrackId,
  resetAetherPlayback,
  setAetherNowPlayingIdentity,
  shouldUseAetherPlayer,
  startAetherPlayback,
} from '../aetherPlayer'

const resolveShouldAutoStart = (currentTrackIndex: number | null) => {
  if (currentTrackIndex != null) return true
  if (!global.lx.restorePlayInfo) return true
  global.lx.restorePlayInfo = null
  return false
}

export const loadPlaybackResource = async({
  musicInfo,
  url,
  time,
  quality,
}: {
  musicInfo: LX.Player.PlayMusic
  url: string
  time: number
  quality?: LX.Quality | null
}) => {
  // 新装载开始：让上一首尚未发完的延迟元数据批次全部作废（否则旧歌标题会在
  // 约 0.9s 后覆盖新歌、并清掉新歌的锁屏歌词时间轴，见 trackPlayerCore 注释）
  invalidateTrackMetadata()

  const currentTrackIndex = await TrackPlayer.getCurrentTrack()
  const shouldAutoStart = resolveShouldAutoStart(currentTrackIndex)

  const useNativeFlac = Platform.OS == 'ios' && await shouldUseNativeFlacPlayer(musicInfo, url, quality)

  const useAether = Platform.OS == 'ios' && await shouldUseAetherPlayer(musicInfo, url, quality)

  if (useAether) {
    global.lx.playerStatus.ignoreTrackPlayerLifecycle = true
    try {
      await TrackPlayer.reset().catch(async() => {
        await TrackPlayer.stop().catch(() => {})
      })
      clearTracks()
      const trackTitle = ('progress' in musicInfo ? musicInfo.metadata.musicInfo.name : musicInfo.name) ?? 'Unknow'
      const trackArtist = ('progress' in musicInfo ? musicInfo.metadata.musicInfo.singer : musicInfo.singer) ?? 'Unknow'
      const trackArtwork = 'progress' in musicInfo
        ? (typeof musicInfo.metadata.musicInfo.meta.picUrl == 'string' ? musicInfo.metadata.musicInfo.meta.picUrl : undefined)
        : (typeof musicInfo.meta.picUrl == 'string' ? musicInfo.meta.picUrl : undefined)
      // Pre-stage the identity into AE before playback starts, so its Now
      // Playing session (Dynamic Island / lock screen) is not blank. The
      // native side resolves once the text is staged; artwork follows.
      await setAetherNowPlayingIdentity(formatNowPlayingTitleLine(trackTitle, trackArtist), '', trackArtwork ?? '').catch(() => {})
      const playbackInfo = await startAetherPlayback(musicInfo, url, time, shouldAutoStart, quality ?? null)
      global.lx.playerTrackId = getAetherTrackId()
      ensureCurrentTrackMetadata({
        title: trackTitle,
        artist: trackArtist,
        album: ('progress' in musicInfo ? musicInfo.metadata.musicInfo.meta.albumName : musicInfo.meta.albumName) ?? undefined,
        artwork: trackArtwork,
        duration: playbackInfo.duration,
        elapsedTime: playbackInfo.position,
      })
      return
    } catch (err) {
      const errMsg = String((err as any)?.message ?? err)
      toast(`aether 启动失败→回退 TrackPlayer：${errMsg}`, 'long')
      console.warn('[aether] aether 播放失败，回退到 TrackPlayer:', err)
      await resetAetherPlayback().catch(() => {})
    } finally {
      global.lx.playerStatus.ignoreTrackPlayerLifecycle = false
    }
  }

  if (useNativeFlac) {
    global.lx.playerStatus.ignoreTrackPlayerLifecycle = true
    global.lx.playerStatus.ignoreTrackPlayerLifecycleAtMs = Date.now()
    try {
      try {
        await TrackPlayer.reset().catch(async() => {
          await TrackPlayer.stop().catch(() => {})
        })
        clearTracks()
        const playbackInfo = await startNativeFlacPlayback(musicInfo, url, time, shouldAutoStart, quality ?? null)
        global.lx.playerTrackId = getNativeFlacTrackId()
        ensureCurrentTrackMetadata({
          title: ('progress' in musicInfo ? musicInfo.metadata.musicInfo.name : musicInfo.name) ?? 'Unknow',
          artist: ('progress' in musicInfo ? musicInfo.metadata.musicInfo.singer : musicInfo.singer) ?? 'Unknow',
          album: ('progress' in musicInfo ? musicInfo.metadata.musicInfo.meta.albumName : musicInfo.meta.albumName) ?? undefined,
          artwork: 'progress' in musicInfo
            ? (typeof musicInfo.metadata.musicInfo.meta.picUrl == 'string' ? musicInfo.metadata.musicInfo.meta.picUrl : undefined)
            : (typeof musicInfo.meta.picUrl == 'string' ? musicInfo.meta.picUrl : undefined),
          duration: playbackInfo.duration,
          elapsedTime: playbackInfo.position,
          playbackRate: settingState.setting['player.playbackRate'],
        })
        return
      } catch (err) {
        // nativeFlac 打开失败（本地文件被禁用 / 远程流打开失败 / 原生桥不可用）：
        // 回退 AVPlayer 播放同一资源——AVPlayer 承载所有音质，是全音质兜底路径，
        // 不让高音质 + 开关开时的 native 故障演变成整次播放失败。此时 TrackPlayer
        // 已被 reset、tracks 已清空，正好是 loadTrackPlayerResource 的标准前置
        // （正常 AVPlayer 换歌同样先 reset/clearTracks 再装载），从干净状态重建即可。
        await resetNativeFlacPlayback().catch(() => {})
        console.warn('nativeFlac open failed, fallback to AVPlayer:', err instanceof Error ? err.message : err)
      }
    } finally {
      global.lx.playerStatus.ignoreTrackPlayerLifecycle = false
      global.lx.playerStatus.ignoreTrackPlayerLifecycleAtMs = 0
    }
  }

  if (Platform.OS == 'ios') {
    await resetAetherPlayback().catch(() => {})
    await resetNativeFlacPlayback().catch(() => {})
  }

  const track = await loadTrackPlayerResource(musicInfo, url, time, shouldAutoStart)
  ensureCurrentTrackMetadata({
    title: track.title,
    artist: track.artist,
    album: track.album,
    artwork: typeof track.artwork == 'string' ? track.artwork : undefined,
    duration: track.duration,
    elapsedTime: time,
  })
}

