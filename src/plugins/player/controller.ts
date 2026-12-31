import TrackPlayer from 'react-native-track-player'
import { Platform } from 'react-native'
import BackgroundTimer from 'react-native-background-timer'
import { getCurrentStreamInfo, isGettingUrlIdGateActive, playNext, setMusicUrl } from '@/core/player/player'
import { getLastTryQuality, removeAllMusicUrl } from '@/core/music/utils'
import { invalidateFetchOnSound, markDeadQuality, markDeadUrl } from '@/core/music/aggregateSource'
import { setStatusText } from '@/core/player/playStatus'
import playerState from '@/store/player/state'
import settingState from '@/store/setting/state'
import { removeOtherSource } from '@/utils/data'
import { addPlayHook } from '@/plugins/lyric'
import { isEmpty, setStop } from './utils'
import { isAetherActive } from './aetherPlayer'
import { initUnifiedPlayerEngine, onUnifiedPlayerEvent } from './engine'
import { updateMetaData } from './playList'

let isInitialized = false

export const initUnifiedPlayerController = () => {
  if (isInitialized) return
  initUnifiedPlayerEngine()

  let retryNum = 0
  let prevTimeoutId: string | null = null
  let loadingTimeout: number | null = null
  let delayNextTimeout: number | null = null


  const clearLoadingTimeout = () => {
    if (!loadingTimeout) return
    BackgroundTimer.clearTimeout(loadingTimeout)
    loadingTimeout = null
  }

  const startLoadingTimeout = () => {
    // 【对齐上游】autoSkipOnError 关闭时不启动加载超时看门狗（URL 失效不自动刷新/
    // 跳歌），完全交由用户手动处理。
    if (!settingState.setting['player.autoSkipOnError']) return
    clearLoadingTimeout()
    // 栖弦卡死恢复：缓冲 12 秒无进展视为该源失败，排除后重取；同首第二次直接下一首
    loadingTimeout = BackgroundTimer.setTimeout(() => {
      if (prevTimeoutId == playerState.musicInfo.id) {
        prevTimeoutId = null
        if (!global.lx.isPlayedStop) void playNext(true)
      } else {
        prevTimeoutId = playerState.musicInfo.id
        excludeCurrentAttempt()
        void removeAllMusicUrl(playerState.playMusicInfo.musicInfo as LX.Music.MusicInfo).catch(() => {})
        if (playerState.playMusicInfo.musicInfo) setMusicUrl(playerState.playMusicInfo.musicInfo, true)
      }
    }, 12000)
  }

  const clearDelayNextTimeout = () => {
    if (!delayNextTimeout) return
    BackgroundTimer.clearTimeout(delayNextTimeout)
    delayNextTimeout = null
  }

  const addDelayNextTimeout = () => {
    clearDelayNextTimeout()
    delayNextTimeout = BackgroundTimer.setTimeout(() => {
      if (global.lx.isPlayedStop) {
        setStatusText('')
        return
      }
      void playNext(true)
    }, 0)
  }

  const resetRecoveryState = () => {
    retryNum = 0
    prevTimeoutId = null
    clearDelayNextTimeout()
    clearLoadingTimeout()
  }

  // 播放失败排除：当前 URL 记死链、当前档记死档，串行取链重跑时自动跳过
  // 该组合、试同档其它脚本或降档（栖弦排除语义的 LX 落点）。
  const excludeCurrentAttempt = () => {
    const info = playerState.playMusicInfo.musicInfo
    if (!info || !('source' in info)) return
    const stream = getCurrentStreamInfo()
    if (stream.musicId == info.id && stream.url) markDeadUrl(info.id, stream.url)
    const quality = stream.quality ?? getLastTryQuality(info.id)
    if (quality) markDeadQuality(info.id, settingState.setting['common.apiSource'], info.source, quality)
  }

  const handleControllerError = () => {
    if (!playerState.musicInfo.id) return
    clearLoadingTimeout()
    if (global.lx.isPlayedStop) return
    if (!isEmpty()) void setStop()

    // 栖弦语义：排除失败源后串行续跑（同档其它脚本→降档到底），
    // 不再逐档手动降、不再同链刷新两次。续跑上限防死循环，耗尽跳下一首。
    if (playerState.playMusicInfo.musicInfo && retryNum < 10) {
      retryNum++
      excludeCurrentAttempt()
      void removeAllMusicUrl(playerState.playMusicInfo.musicInfo as LX.Music.MusicInfo).catch(() => {})
      void removeOtherSource(playerState.playMusicInfo.musicInfo.id).catch(() => {})
      setMusicUrl(playerState.playMusicInfo.musicInfo, true)
      setStatusText(global.i18n.t('player__refresh_url'))
      return
    }
    setStatusText(global.i18n.t('player__error'))
    if (settingState.setting['player.autoSkipOnError'] && !global.lx.isPlayedStop) setTimeout(addDelayNextTimeout)
  }
  onUnifiedPlayerEvent(async(event) => {
    // 换源闸门：换源期间丢弃旧引擎事件（避免把上一首的收尾事件当成新歌的），但闸门
    // **必须有上界** —— 以前这里直接看 global.lx.gettingUrlId 是否非空，而该值可能永久
    // 残留（详见 isGettingUrlIdGateActive 注释），会把引擎事件永久掐断：不发布
    // nowPlaying（卡片冻结 / 按钮方向反 / 进度条停走）、不派发 trackChanged / ended
    // （自动下一首停摆），而音频照播、App 内进度照走（不经此闸门）—— 正是用户反复
    // 反馈的「有声音但卡片失效、重启才恢复」，也是「失效时在 App 内暂停→播放也无效」
    // 的原因（那两次按键产生的 state 事件同样被闸门丢掉）。
    if (
      event.driver == 'trackPlayer' &&
      (
        isGettingUrlIdGateActive() ||
        (isEmpty(global.lx.playerTrackId) && /\/\/default\/\/restorePlay$/.test(global.lx.playerTrackId))
      )
    ) return
    switch (event.type) {
      case 'state':
        switch (event.state) {
          case 'loading':
            global.lx.isBuffering = true
            if (!global.lx.isPlayedStop && playerState.musicInfo.id) startLoadingTimeout()
            global.app_event.playerLoadstart()
            setStatusText(global.i18n.t('player__loading'))
            break
          case 'buffering':
            global.lx.isBuffering = true
            if (!global.lx.isPlayedStop && playerState.musicInfo.id) startLoadingTimeout()
            global.app_event.pause()
            global.app_event.playerWaiting()
            setStatusText(global.i18n.t('player__buffering'))
            break
          case 'playing':
            global.lx.isBuffering = false
            // 出声确认后作废在途取链（借 LX-F，每首只作废一次）
            if (playerState.musicInfo.id) invalidateFetchOnSound(playerState.musicInfo.id)
            clearLoadingTimeout()
            setStatusText('')
            if (Platform.OS == 'ios') {
              void TrackPlayer.setVolume(settingState.setting['player.volume'])
            }
            if (Platform.OS == 'ios' && playerState.musicInfo.id) {
              // Refresh duration/elapsed metadata after playback actually starts so the
              // iOS lockscreen can render an active progress bar.
              void updateMetaData(playerState.musicInfo, true, playerState.lastLyric, true)
            }
            global.app_event.playerPlaying()
            global.app_event.play()
            break
          case 'paused':
          case 'stopped':
          case 'idle':
            global.lx.isBuffering = false
            clearLoadingTimeout()
            global.app_event.playerPause()
            global.app_event.pause()
            break
        }
        break
      case 'error':
        global.app_event.error()
        global.app_event.playerError()
        handleControllerError()
        break
      case 'trackChanged':
        global.lx.playerTrackId = event.trackId
        if (event.info?.track == null) return
        if (global.lx.isPlayedStop) return
        if (Platform.OS == 'ios' && event.driver == 'trackPlayer') {
          void TrackPlayer.setVolume(settingState.setting['player.volume'])
        }
        if (Platform.OS != 'ios' && event.driver == 'trackPlayer' && isEmpty()) {
          await TrackPlayer.pause()
          global.app_event.playerPause()
          global.app_event.pause()
          global.app_event.playerEnded()
          global.app_event.playerEmptied()
          clearDelayNextTimeout()
          clearLoadingTimeout()
        }
        break
      case 'ended':
        global.lx.playerTrackId = ''
        global.app_event.playerPause()
        global.app_event.pause()
        global.app_event.playerEnded()
        global.app_event.playerEmptied()
        clearDelayNextTimeout()
        clearLoadingTimeout()
        break
    }
  })

  global.app_event.on('musicToggled', () => {
    resetRecoveryState()
  })

  // 锁屏歌词逐行刷新：歌词时钟每行变化都会触发 onPlay，这里订阅它，
  // 行变了就把当行歌词写进锁屏副标题（updateMetaData 的 lyric 参数，iOS 上进
  // NowPlaying 的 singer 字段，force=true 才真写）。playerState.lastLyric
  // 之前从未被赋值过（这条锁屏歌词路径一直是死的），这里顺手补上。
  // 只在 iOS + AE 激活 + 开了「显示蓝牙歌词」设置时做；文本没变不重复写，
  // 切歌后先清掉上一首的记录，避免两首歌第一行歌词相同被误判为没变。
  let lastLockLyricSongId = ''
  let lastLockLyricText = ''
  addPlayHook((_line, text) => {
    if (Platform.OS != 'ios') return
    if (!isAetherActive()) return
    if (!settingState.setting['player.isShowBluetoothLyric']) return
    if (!playerState.musicInfo.id) return
    if (playerState.musicInfo.id != lastLockLyricSongId) {
      lastLockLyricSongId = playerState.musicInfo.id
      lastLockLyricText = ''
    }
    if (text == lastLockLyricText) return
    lastLockLyricText = text
    playerState.lastLyric = text
    void updateMetaData(playerState.musicInfo, playerState.isPlay, text, true)
  })

  isInitialized = true
}
