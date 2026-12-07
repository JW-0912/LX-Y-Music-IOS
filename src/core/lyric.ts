import {
  play as lrcPlay,
  setLyric as lrcSetLyric,
  pause as lrcPause,
  onLyricPlay as onPluginLyricPlay,
  setPlaybackRate as lrcSetPlaybackRate,
  toggleTranslation as lrcToggleTranslation,
  toggleRoma as lrcToggleRoma,
  init as lrcInit,
} from '@/plugins/lyric'
import { getPosition } from '@/plugins/player/utils'
import { audioClock } from '@/core/player/audioClock'
import playerState from '@/store/player/state'
// import settingState from '@/store/setting/state'

const getReliableLyricPosition = async() => {
  const progressPosition = Math.max(playerState.progress.nowPlayTime, 0)
  const playerPosition = await getPosition().catch(() => progressPosition)

  // Right after switching songs, progress belongs to the new song and is reset
  // immediately, while native/player position may still transiently report the
  // previous song. In that window, always trust the new track progress.
  if (progressPosition <= 1) {
    if (playerPosition > 5) return progressPosition
    return Math.max(progressPosition, 0)
  }
  // 对齐上游 core/lyric.play()：lrc.play(getCurrentTime()) 无条件信任引擎当前时间。
  // 此前的「|引擎-进度|>2s 时偏好进度」分支会拿 seek 窗口期的 store 目标值覆盖引擎
  // 真实位置，属于旧轮询架构的补丁；重锚由引擎 playing 事件驱动时引擎位置即真相。
  if (playerPosition <= 0 || (playerPosition <= 1 && progressPosition >= 2)) return progressPosition
  return playerPosition
}

/**
 * init lyric
 */
export const init = async() => {
  return lrcInit()
}

/**
 * set lyric
 * @param lyric lyric str
 * @param translation lyric translation
 */
const handleSetLyric = async(lyric: string, translation = '', romalrc = '', lxLyric = '') => {
  // 本项目逐字歌词走独立参数：主歌词始终是标准 LRC，lxlrc 由歌词插件单独解析为
  // 逐字时间轴。参考分支把 lxlrc当作主歌词（它用 LxLyricPlayer 直接播），
  // 若照搬会让 lrc-file-parser 解析出带 <...> 标记的行，逐字与行文本都会错乱。
  lrcSetLyric(lyric, translation, romalrc, lxLyric)
}

/**
 * play lyric
 * @param time play time
 */
export const handlePlay = (time: number) => {
  lrcPlay(time)
}

/**
 * pause lyric
 */
export const pause = () => {
  lrcPause()
}

export const onLyricPlay = onPluginLyricPlay

// 行级同步自愈探针（透传插件层实现，消费方为 playProgress 的慢校准/快路径）
export { verifyLyricLineSync } from '@/plugins/lyric'

/**
 * stop lyric
 */
export const stop = () => {
  void handleSetLyric('')
}

/**
 * set playback rate
 * @param playbackRate playback rate
 */
export const setPlaybackRate = async(playbackRate: number) => {
  lrcSetPlaybackRate(playbackRate)
  if (playerState.isPlay) {
    setTimeout(() => {
      void getReliableLyricPosition().then((position) => {
        handlePlay(position * 1000)
      })
    })
  }
}

/**
 * toggle show translation
 * @param isShowTranslation is show translation
 */
export const toggleTranslation = async(isShowTranslation: boolean) => {
  lrcToggleTranslation(isShowTranslation)
  if (playerState.isPlay) play()
}

/**
 * toggle show roma lyric
 * @param isShowLyricRoma is show roma lyric
 */
export const toggleRoma = async(isShowLyricRoma: boolean) => {
  lrcToggleRoma(isShowLyricRoma)
  if (playerState.isPlay) play()
}

export const play = () => {
  void getReliableLyricPosition().then((position) => {
    handlePlay(position * 1000)
  })
}

export const seek = (time: number) => {
  handlePlay(time * 1000)
  if (!playerState.isPlay) {
    setTimeout(() => {
      pause()
    })
  }
}


export const setLyric = async() => {
  if (!playerState.musicInfo.id) return
  const musicInfo = playerState.musicInfo
  // 切歌（新歌词到）：歌词时钟清零（位置归 0、锚点清除），不准再拿上一首的位置去套新歌的 LRC。
  // 此时引擎可能还在放上一首，getPosition() 读到的是上一首的位置（02:35），
  // 若不先清零，重锚会把新歌词锚到 02:35（屏幕冒出新歌 02:35 那行“幸福 不能碰触”）。
  // 清零后由 play() / syncFromEngine 按新歌的真实位置重锚。
  audioClock.reset()
  const source = (musicInfo as { source?: string }).source ?? ''
  if (musicInfo.lrc) {
    let tlrc = ''
    let rlrc = ''
    if (musicInfo.tlrc) tlrc = musicInfo.tlrc
    if (musicInfo.rlrc) rlrc = musicInfo.rlrc
    let lxlrc = ''
    // 咪咕/汽水的 lxlrc 格式异常，不进入逐字解析
    if (musicInfo.lxlrc && source != 'mg' && source != 'qs') {
      lxlrc = musicInfo.lxlrc
    }
    await handleSetLyric(musicInfo.lrc, tlrc, rlrc, lxlrc)
  } else {
    // 无歌词 / 歌词加载失败：必须显式清空解析器，不能沿用上一首的行与时间轴。
    //
    // 历史坑（2026-10 审计）：此前只在 lrc 非空时才调用 handleSetLyric，于是从有歌词的
    // A 切到「接口成功但返回空歌词」或加载失败的 B 时，lrc-file-parser 里仍是 A 的
    // currentLines；异步到达的 lyricUpdated 又把 A 的时间轴重新推给原生，
    // 表现为 B 显示/朗读 A 的歌词，控制中心歌词整首错位。
    await handleSetLyric('')
  }

  if (playerState.isPlay) play()
}
