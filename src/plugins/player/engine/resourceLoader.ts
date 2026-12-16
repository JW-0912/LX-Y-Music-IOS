import TrackPlayer from 'react-native-track-player'
import { Platform } from 'react-native'
import settingState from '@/store/setting/state'
import { toast } from '@/utils/tools'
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

  const useAether = Platform.OS == 'ios' && await shouldUseAetherPlayer(musicInfo, url, quality)

  if (useAether) {
    global.lx.playerStatus.ignoreTrackPlayerLifecycle = true
    global.lx.playerStatus.ignoreTrackPlayerLifecycleAtMs = Date.now()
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
      global.lx.playerStatus.ignoreTrackPlayerLifecycleAtMs = 0
    }
  }

  if (Platform.OS == 'ios') {
    await resetAetherPlayback().catch(() => {})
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

