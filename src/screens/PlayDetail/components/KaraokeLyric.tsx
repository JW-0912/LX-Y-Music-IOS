import { memo, useEffect, useRef, useState } from 'react'
import { type TextStyle } from 'react-native'
import Text from '@/components/common/Text'
import KaraokeLine from './KaraokeLine'
import { audioClock } from '@/core/player/audioClock'
import { getWordState, getLyricOffsetMs } from '@/plugins/lyric'
import type { LxLyricWord } from '@/plugins/lxLyricPlayer'
import { useAppActive, usePlayDetailCovered } from '@/store/common/hook'

// 逐字歌词渲染：自带 rAF 循环，根据 audioClock 外推时钟实时计算当前字索引与进度，
// 仅重渲染本组件（不触发整张歌词列表重渲染）。务必与音频绝对同步：时间来自 audioClock，
// 因此快进/快退/拖动进度条后，当前字的高亮会立即跟随音频真实位置。
const KaraokeLyric = memo(({
  words,
  lineTime,
  size,
  playedColor,
  inactiveColor,
  style,
  isActive,
}: {
  words: LxLyricWord[]
  lineTime: number
  size: number
  playedColor: string
  inactiveColor: string
  style?: TextStyle
  isActive: boolean
}) => {
  const [state, setState] = useState({ index: -1, progress: 0 })
  const stateRef = useRef(state)
  // 不可见即停（前台省电）：播放详情被压栈页覆盖、或 App 退到后台时，本组件不再逐帧
  // 取音频时钟重算当前字（每帧一次 bridge/JS 计算 + 命中步长时的 setState 重渲染）。
  // 只对激活行生效——非激活行本来就不跑 rAF。
  const covered = usePlayDetailCovered()
  const appActive = useAppActive()
  const canTick = isActive && !covered && appActive

  useEffect(() => {
    // 非激活行静态渲染：停掉 rAF、进度归零（全部字用未播放颜色）。
    // 激活/非激活共用同一渲染器是为了让行的换行布局恒定——若激活时才切换渲染器，
    // 嵌套 Text 与纯文本的换行断点不同，行高会在切行瞬间突变（抖动 + 居中偏移）。
    if (!isActive) {
      stateRef.current = { index: -1, progress: 0 }
      return
    }
    // 不可见：停掉 rAF 但**保留**当前进度，返回时首帧立即回到正确高亮，不会闪回未播放态。
    if (!canTick) return
    let raf = 0
    let lastT = -1
    const tick = () => {
      // audioClock 返回秒，歌词时间为毫秒
      const t = audioClock.getTimeMs()
      // 逐字时钟与行级时钟绑死：行在引擎时间+偏移到达行时间时亮起，第一个字
      // 必须同一时刻开始扫亮（人声开口那一刻），不能再等一个偏移量。
      let s = getWordState(words, t - lineTime + getLyricOffsetMs())
      const prev = stateRef.current
      // 单调守卫：同一行内扫亮只进不退。引擎位置采样/锚点重校会让外推时钟
      // 小幅回跳，逐字进度跟着缩回去再亮回来，就是用户看到的「亮一下又缩
      // 回去又亮起来」。真 seek（时钟回跳 >500ms）才放行回退。
      if (lastT >= 0 && t >= lastT - 500 &&
        (s.index < prev.index || (s.index === prev.index && s.progress < prev.progress))) {
        s = prev
      }
      lastT = t
      // 120FPS 逐字扫亮（2026-12-14 用户亲定）：rAF 在 ProMotion 设备上
      // 由 CADisplayLink 以 120Hz 驱动（Info.plist 已开
      // CADisableMinimumFrameDurationOnPhone），每帧都把最新进度送进渲染，
      // 不再量化步长——旧 2% 量化对长字（1s）把视觉更新压到约 40FPS。
      // 仅当进度真的没变（暂停/冻结）才跳过，避免无意义重渲染。
      if (prev.index !== s.index || prev.progress !== s.progress) {
        stateRef.current = s
        setState(s)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => { cancelAnimationFrame(raf) }
  }, [words, lineTime, isActive, canTick])

  const effectiveState = isActive ? state : { index: -1, progress: 0 }

  return (
    <Text style={style}>
      <KaraokeLine
        words={words}
        activeWordIndex={effectiveState.index}
        activeWordProgress={effectiveState.progress}
        size={size}
        playedColor={playedColor}
        inactiveColor={inactiveColor}
      />
    </Text>
  )
})

export default KaraokeLyric
