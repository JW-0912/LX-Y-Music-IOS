import { getPositionStamped, elapsedSnapshotFields } from '@/plugins/player/utils'
import { updateMetaData } from '@/plugins/player'
import playerState from '@/store/player/state'
import settingState from '@/store/setting/state'
import { pauseNowPlaying, playNowPlaying, pokeNowPlayingCardWatchdog, reportNowPlayingBridgeFailure, stopNowPlaying } from '@/utils/nativeModules/nowPlaying'

// 带快照时间信息的位置：elapsedTimeSnapshotAt/elapsedTimeAgeMs 随发布透传，
// 原生歌词时钟重锚时据此把锚点回放到快照时刻（修灵动岛/控制中心歌词恒定滞后）
const getElapsedTime = async() => {
  const stamped = await getPositionStamped().catch(() => null)
  if (!stamped) return { elapsedTime: playerState.progress.nowPlayTime }
  return { elapsedTime: stamped.position, ...elapsedSnapshotFields(stamped) }
}

export const syncNowPlayingState = async(type: 'play' | 'pause' | 'stop') => {
  const elapsed = type == 'stop'
    ? { elapsedTime: 0 }
    : await getElapsedTime()

  if (type == 'play') {
    await playNowPlaying({
      ...elapsed,
      playbackRate: settingState.setting['player.playbackRate'],
    }).catch((error) => { reportNowPlayingBridgeFailure('playNowPlaying', error) })
    // 恢复/起播后立即复核卡片，不等看门狗 3s 节拍
    void pokeNowPlayingCardWatchdog('play').catch((error) => { reportNowPlayingBridgeFailure('pokeCardWatchdog', error) })
    return
  }

  if (type == 'pause') {
    await pauseNowPlaying({
      ...elapsed,
      playbackRate: 0,
    }).catch((error) => { reportNowPlayingBridgeFailure('pauseNowPlaying', error) })
    // 暂停后立即复核：暂停卡必须保留（速率 0、上下首仍启用、skip 禁用）
    void pokeNowPlayingCardWatchdog('pause').catch((error) => { reportNowPlayingBridgeFailure('pokeCardWatchdog', error) })
    return
  }

  // 真停止：原生 stopNowPlaying 内停统一卡片看门狗，不再把卡片拉回来
  await stopNowPlaying({
    ...elapsed,
    playbackRate: 0,
  }).catch((error) => { reportNowPlayingBridgeFailure('stopNowPlaying', error) })
}

export const syncNowPlayingMetadata = (force = false) => {
  if (!playerState.playMusicInfo.musicInfo) return
  void updateMetaData(playerState.musicInfo, playerState.isPlay, playerState.lastLyric, force)
}
