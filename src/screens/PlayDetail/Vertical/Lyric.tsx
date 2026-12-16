import { memo, useMemo, useEffect, useRef, useCallback, useState } from 'react'
import {
  View,
  ScrollView,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  TouchableOpacity,
  Animated,
  PanResponder,
  PixelRatio,
} from 'react-native'
// import { useLayout } from '@/utils/hooks'
import { type Line, useLrcPlay, useLrcSet, useLrcWordsMap, anchorLyric as lrcAnchorToTime, findLineIndexByTime, getLyricOffsetMs } from '@/plugins/lyric'
import type { LxLyricWord } from '@/plugins/lxLyricPlayer'
import { getPosition } from '@/plugins/player'
import { LyricScrollLayout } from '@/utils/lyricScroll'
import { audioClock } from '@/core/player/audioClock'
import { createStyle } from '@/utils/tools'
import { updateSetting } from '@/core/common'
import { useTheme } from '@/store/theme/hook'
import { useSettingValue } from '@/store/setting/hook'
import { AnimatedColorText } from '@/components/common/Text'
import { getFixedLineHeight } from '@/utils/pixelRatio'
import settingState from '@/store/setting/state'
import playerState from '@/store/player/state'
import { useWindowSize } from '@/utils/hooks'
import KaraokeLyric from '@/screens/PlayDetail/components/KaraokeLyric'
import { useAppActive, usePlayDetailCovered } from '@/store/common/hook'
// import { screenkeepAwake } from '@/utils/nativeModules/utils'
// import { log } from '@/utils/log'
// import { toast } from '@/utils/tools'


// const useLock = () => {
//   const showCommentRef = useRef(false)

//   useEffect(() => {
//     let appstateListener = AppState.addEventListener('change', (state) => {
//       switch (state) {
//         case 'active':
//           if (showLyricRef.current && !showCommentRef.current) screenkeepAwake()
//           break
//         case 'background':
//           screenUnkeepAwake()
//           break
//       }
//     })
//     return () => {
//       appstateListener.remove()
//     }
//   }, [])
//   useEffect(() => {
//     let listener: ReturnType<typeof onNavigationComponentDidDisappearEvent>
//     showCommentRef.current = !!componentIds.comment
//     if (showCommentRef.current) {
//       if (showLyricRef.current) screenUnkeepAwake()
//       listener = onNavigationComponentDidDisappearEvent(componentIds.comment as string, () => {
//         if (showLyricRef.current && AppState.currentState == 'active') screenkeepAwake()
//       })
//     }

//     const rm = global.state_event.on('componentIdsUpdated', (ids) => {

//     })

//     return () => {
//       if (listener) listener.remove()
//     }
//   }, [])
// }

interface LineProps {
  line: Line
  lineNum: number
  activeLine: number
  onLayout: (lineNum: number, height: number, width: number, isActive: boolean) => void
  onPress: (index: number) => void
  isSmallWindow?: boolean
  wordsByIndex: ReadonlyArray<LxLyricWord[] | null>
  manualScroll?: boolean
}
const LrcLine = memo(
  ({ line, lineNum, activeLine, onLayout, onPress, isSmallWindow, wordsByIndex, manualScroll }: LineProps) => {
    const theme = useTheme()
    const lrcFontSize = useSettingValue('playDetail.vertical.style.lrcFontSize')
    const textAlign = useSettingValue('playDetail.style.align')
    const isActive = activeLine == lineNum
    const size = lrcFontSize / 10
    // 1.4em 固定行高（PingFang 自然行高）：1.3em 下换行行距被压、叠字
    const lineHeight = getFixedLineHeight(size)
    // 有逐字时间轴的行始终用卡拉OK渲染器（非激活时静态显示未播放颜色）：
    // 嵌套 Text 与纯文本的换行断点不同，若激活时才切换渲染器，行高会在切行瞬间突变，
    // 造成抖动且实测高度与累计偏移基准不一致、高亮行偏离中心。
    const words = wordsByIndex[lineNum] ?? null

    // AMLL 层次（用户 2026-12-16 亲定加模糊）：非当前行按距当前行距离
    // 逐级变淡 + 文本阴影伪模糊 + 轻微缩小，当前行居中 50% 全亮。
    // 距离变化只影响距当前行 6 行内的行（memo 比较器同口径放行）。
    // 亮度阶梯只认 activeLine（整行发布行号），不认预滚动目标：滚动可提前
    // 300ms 出发，但下一行在成为当前行前保持邻行暗色、旧行保持全亮，
    // 到整行切换时刻才开始 320ms 变亮/放大过渡（参考录屏做法）。
    const dist = Math.abs(activeLine - lineNum)
    // 手动上下滑动浏览时关掉 AMLL 变淡/模糊/缩小：用户滑离当前行后，
    // 屏上每行距当前行都远，全按最淡最糊一档渲染就只剩隐隐约约的影子，
    // 没法看没法点。浏览期间全行清晰，3 秒后自动回正再恢复层次。
    const amllOpacity = manualScroll ? 1 : [1, 0.5, 0.34, 0.23, 0.16, 0.11, 0.08][Math.min(dist, 6)]
    const amllScale = manualScroll ? 1 : [1, 0.96, 0.93, 0.9, 0.88, 0.86, 0.85][Math.min(dist, 6)]
    const amllBlur = manualScroll ? 0 : [0, 2, 3.5, 5, 6.5, 8, 9.5][Math.min(dist, 6)]
    const animOpacity = useRef(new Animated.Value(amllOpacity)).current
    const animScale = useRef(new Animated.Value(amllScale)).current
    useEffect(() => {
      Animated.parallel([
        Animated.timing(animOpacity, { toValue: amllOpacity, duration: 320, useNativeDriver: true }),
        Animated.timing(animScale, { toValue: amllScale, duration: 320, useNativeDriver: true }),
      ]).start()
    }, [amllOpacity, amllScale, animOpacity, animScale])
    const colors = useMemo(() => {
      return isActive
        ? ([theme.isDark ? theme['c-font'] : theme['c-primary-font-active'], theme['c-primary-alpha-200'], 1] as const)
        : ([theme['c-450'], theme['c-400'], 1] as const)
    }, [isActive, theme])
    const blurStyle = amllBlur > 0
      ? {
          textShadowColor: theme['c-450'],
          textShadowOffset: { width: 0, height: 0 },
          textShadowRadius: amllBlur,
        }
      : null

    // 行布局（字号/字重/行高）与激活状态解耦：激活行仅靠颜色高亮，不再放大加粗。
    // 否则切行瞬间文字变宽 → 换行数变化 → 行高突变，FlatList 重布局 + 回正滚动叠加
    // 造成「换行时抖动」，且激活/非激活两套高度基准不一致会让高亮行偏离居中位置。
    // 仍上报 isActive 供 LyricScrollLayout 记录（激活高度现恒等于非激活高度，两套基准天然一致）。
    const handleLayout = ({ nativeEvent }: LayoutChangeEvent) => {
      onLayout(lineNum, nativeEvent.layout.height, nativeEvent.layout.width, isActive)
    }

    const handlePress = useCallback(() => {
      onPress(lineNum)
    }, [onPress, lineNum])

    return (
      <TouchableOpacity
        activeOpacity={0.7}
        onPress={handlePress}
        accessibilityRole="button"
        accessibilityLabel={line.text || undefined}
      >
        <Animated.View style={[styles.line, isSmallWindow && { paddingTop: 6, paddingBottom: 6 }, { opacity: animOpacity, transform: [{ scale: animScale }] }]} onLayout={handleLayout}>
          {words
            ? (
              <KaraokeLyric
                style={{
                  ...styles.lineText,
                  textAlign,
                  lineHeight,
                  fontWeight: '400',
                  opacity: colors[2],
                  ...blurStyle,
                }}
                words={words}
                lineTime={line.time}
                size={size}
                isActive={isActive}
                playedColor={colors[0]}
                inactiveColor={theme['c-450']}
              />
              )
            : (
              <AnimatedColorText
                style={{
                  ...styles.lineText,
                  textAlign,
                  lineHeight,
                  fontWeight: '400',
                  ...blurStyle,
                }}
                textBreakStrategy="simple"
                color={colors[0]}
                opacity={colors[2]}
                size={size}
                duration={0}
              >
                {line.text}
              </AnimatedColorText>
              )}
          {line.extendedLyrics.map((lrc, index) => {
            return (
              <AnimatedColorText
                style={{
                  ...styles.lineTranslationText,
                  textAlign,
                  lineHeight: getFixedLineHeight(size * 0.8),
                  ...(isSmallWindow && { paddingTop: 2 }),
                }}
                textBreakStrategy="simple"
                key={index}
                color={colors[1]}
                opacity={colors[2]}
                size={size * 0.8}
                duration={0}
              >
                {lrc}
              </AnimatedColorText>
            )
          })}
        </Animated.View>
      </TouchableOpacity>
    )
  },
  (prevProps, nextProps) => {
    const prevDist = Math.abs(prevProps.activeLine - prevProps.lineNum)
    const nextDist = Math.abs(nextProps.activeLine - nextProps.lineNum)
    return (
      prevProps.line === nextProps.line &&
      // AMLL 逐级模糊/变淡：距当前行 6 行内距离变化必须重渲染，
      // 6 行外恒为最淡最糊一档，距离再变也无需重渲染。
      (prevDist === nextDist || (prevDist > 6 && nextDist > 6)) &&
      prevProps.onPress === nextProps.onPress &&
      prevProps.wordsByIndex === nextProps.wordsByIndex &&
      // onLayout 引用稳定（useCallback），无需比较；isSmallWindow 变化时必须放行更新，
      // 否则小屏/大屏切换后行内边距不刷新。
      prevProps.isSmallWindow === nextProps.isSmallWindow &&
      prevProps.manualScroll === nextProps.manualScroll
    )
  },
)

export default ({ active = true, pagerHeight = 0 }: { active?: boolean, pagerHeight?: number }) => {
  const lyricLines = useLrcSet()
  const { line } = useLrcPlay()
  // 逐字时间轴（与 lyricLines 同序）：第 i 项为第 i 行歌词的逐字数组；无逐字（纯 LRC）为 null。
  // 激活行据此走逐字卡拉OK渲染，否则退回整行高亮。
  const wordsByIndex = useLrcWordsMap()
  // 不可见即停（前台省电）：页面被压栈页（评论/歌单详情/设置详情…）覆盖、或 App 退到
  // 后台时，下面这条「每帧连续滚动」循环仍在跑 —— 每帧一次 bridge 调用 + 原生
  // scrollToOffset，纯属不可见的浪费（锁屏听歌时 rAF 由系统暂停，覆盖时不会）。
  const covered = usePlayDetailCovered()
  const appActive = useAppActive()
  const { height: winHeight } = useWindowSize()
  const isSmallWindow = winHeight < 700
  // 歌词页实际可用高度由父容器（PagerView 子页面）的 onLayout 给出，
  // 不再用 winHeight - HEADER_HEIGHT 估算：后者未扣除状态栏高和底部 Player
  // 控制区高，导致 FlatList 被撑得比歌词页还大，下方被 PagerView 裁剪或顶上去。
  const [pageHeight, setPageHeight] = useState(winHeight > 0 ? Math.max(0, winHeight - 180) : 0)
  // 用 ref 持有最新页面高度：handleScrollToActive 内部多处依赖 pageHeight 计算居中偏移，
  // 而 [active] effect 里延迟的 re-center（rAF / getPosition().then）闭包捕获的是旧渲染的
  // pageHeight（初始估算 winHeight-180），此时真实高度（onLayout）可能尚未到来，
  // 导致切到歌词页时高亮行偶发不居中。改为读 ref，确保延迟定位始终用真实高度。
  const pageHeightRef = useRef(pageHeight)
  const flatListRef = useRef<ScrollView>(null)
  // seek 代次：快速连点进度条时，旧的异步定位（getPosition/rAF）不得再把歌词拽回旧位置。
  const seekGenRef = useRef(0)
  // active 页面首次挂载时即可自动定位；只有用户手动拖动歌词时才暂时暂停。
  const isPauseScrollRef = useRef(false)
  const [manualScroll, setManualScroll] = useState(false)
  const scrollTimoutRef = useRef<NodeJS.Timeout | null>(null)
  const delayScrollTimeout = useRef<NodeJS.Timeout | null>(null)
  // 歌词页是从封面页切换时才挂载；初始值直接取引擎当前行，避免新页面先回到第 0 行。
  const lineRef = useRef({ line: line >= 0 ? line : 0, prevLine: line >= 0 ? line : 0 })
  // 记录上一帧的 active，用于检测“从封面页切回歌词页”的上升沿，
  // 上升沿这一次强制走 force 路径，避免被 [line, active] effect 的“舒适区动画滚动”抢先。
  const activeRef = useRef(active)
  // 缓存歌词行高与累计偏移，把滚动定位从 O(n²) 降到 O(1)。
  const lyricScrollLayoutRef = useRef(new LyricScrollLayout(isSmallWindow ? 40 : 54))
  const scrollCancelRef = useRef<(() => void) | null>(null)
  const scrollYRef = useRef(0)
  // 连续滚动指数平滑：rAF 算出的目标 offset 不直接写入列表，而是让跟随值按固定速率收敛到目标。
  // 逐字歌词「句内停住」模式下两句之间没有间隙时，切行瞬间目标会从当前行中心硬跳到下一行中心
  // （长句换行后行高更大、跳变越明显），行高测量后的回正修正同样是硬跳；
  // 平滑收敛把这些瞬跳都变成约 200ms 的短滑动，消除换行长句切行时的顿挫感。
  const smoothOffsetRef = useRef(0)
  const lastWrittenOffsetRef = useRef(-1)
  const lastFrameTsRef = useRef(0)
  const wasPauseRef = useRef(true)
  // 跳转/首开时大量行尚未测量，定位落地后需在新行完成测量时静默回正一次。
  const recentreTimerRef = useRef<NodeJS.Timeout | null>(null)

  // 用户动作（拖动进度条 / 跳转 / 恢复播放）期间强制让歌词列表立即滚动到高亮行，
  // 使高亮行与进度条（及音频）绝对同步；被动逐秒重锚时仍用舒适区节流，避免逐行微滚动卡顿。
  const forceScrollRef = useRef(false)
  const forceScrollTimer = useRef<NodeJS.Timeout | null>(null)
  const setForceScroll = useCallback((on: boolean, persist = false) => {
    forceScrollRef.current = on
    if (forceScrollTimer.current) {
      clearTimeout(forceScrollTimer.current)
      forceScrollTimer.current = null
    }
    // 瞬时动作（persist=false）在 500ms 后自动复位；持续动作（persist=true，如拖动进度条）
    // 保持 force 直到手动复位，避免拖动过程中被定时器复位后“舒适区”节流导致高亮行滞后/错位。
    if (on && !persist) {
      forceScrollTimer.current = setTimeout(() => {
        forceScrollRef.current = false
        forceScrollTimer.current = null
      }, 500)
    }
  }, [])

  const initialDistanceRef = useRef(0)
  const initialFontSizeRef = useRef(0)
  // 缩放节流：updateSetting 每次调用都会全量序列化 setting 并写 AsyncStorage，
  // 缩放手势每帧触发会导致连串写盘 + configUpdated 广播，造成掉帧。
  // move 中按 120ms 节流提交（UI 仍平滑跟随），最新期望值暂存 pending，
  // 松手时一次性提交终值，保证最终字号准确落盘。
  const lastZoomCommitRef = useRef(0)
  const pendingZoomSizeRef = useRef<number | null>(null)

  const panResponder = useMemo(() => PanResponder.create({
    // 仅当两根手指同时按下时才接管手势（双指缩放歌词字号），
    // 单指留给 FlatList 自身做垂直滚动。用 gestureState.numberActiveTouches
    // 判断，避免直接读 evt.nativeEvent.touches（iOS 某些触摸事件下为 undefined，
    // 会抛 “Cannot read property 'length' of undefined” 导致整个歌词界面崩溃）。
    onStartShouldSetPanResponder: (_, gestureState) => gestureState.numberActiveTouches === 2,
    onMoveShouldSetPanResponder: (_, gestureState) => gestureState.numberActiveTouches === 2,
    onPanResponderGrant: (evt) => {
      const touches = evt.nativeEvent.touches ?? evt.nativeEvent.changedTouches
      if (!touches || touches.length < 2) return
      const dx = touches[0].pageX - touches[1].pageX
      const dy = touches[0].pageY - touches[1].pageY
      initialDistanceRef.current = Math.sqrt(dx * dx + dy * dy)
      initialFontSizeRef.current = settingState.setting['playDetail.vertical.style.lrcFontSize']
      lastZoomCommitRef.current = 0
      pendingZoomSizeRef.current = null
    },
    onPanResponderMove: (evt) => {
      const touches = evt.nativeEvent.touches ?? evt.nativeEvent.changedTouches
      if (!touches || touches.length < 2 || initialDistanceRef.current <= 0) return
      const dx = touches[0].pageX - touches[1].pageX
      const dy = touches[0].pageY - touches[1].pageY
      const distance = Math.sqrt(dx * dx + dy * dy)

      const scale = distance / initialDistanceRef.current
      let newSize = Math.round((initialFontSizeRef.current * scale) / 2) * 2
      newSize = Math.max(100, Math.min(newSize, 300)) // ensure within bounds

      if (settingState.setting['playDetail.vertical.style.lrcFontSize'] === newSize) return
      // 节流提交：间隔内的帧只更新 pending，松手时补交终值，避免每帧写盘。
      pendingZoomSizeRef.current = newSize
      const now = Date.now()
      if (now - lastZoomCommitRef.current >= 120) {
        lastZoomCommitRef.current = now
        updateSetting({ 'playDetail.vertical.style.lrcFontSize': newSize })
      }
    },
    onPanResponderRelease: () => {
      initialDistanceRef.current = 0
      // 松手补交：把节流期间暂存的最终字号落盘，保证手势结束后的字号与用户预期一致。
      const pending = pendingZoomSizeRef.current
      pendingZoomSizeRef.current = null
      if (pending != null && settingState.setting['playDetail.vertical.style.lrcFontSize'] !== pending) {
        updateSetting({ 'playDetail.vertical.style.lrcFontSize': pending })
      }
    },
    onPanResponderTerminate: () => {
      initialDistanceRef.current = 0
      // 手势被系统接管（如来电/通知下拉）时同样补交终值，避免缩放结果丢失。
      const pending = pendingZoomSizeRef.current
      pendingZoomSizeRef.current = null
      if (pending != null && settingState.setting['playDetail.vertical.style.lrcFontSize'] !== pending) {
        updateSetting({ 'playDetail.vertical.style.lrcFontSize': pending })
      }
    },
  }), [])

  // useLock()
  // const [imgUrl, setImgUrl] = useState(null)
  // const { onLayout, ...layout } = useLayout()

  // useEffect(() => {
  //   const url = playMusicInfo ? playMusicInfo.musicInfo.img : null
  //   if (imgUrl == url) return
  //   setImgUrl(url)
  //
  // }, [playMusicInfo])

  // const imgWidth = useMemo(() => layout.width * 0.75, [layout.width])
  const getLineIndexForTime = useCallback((time: number) => {
    return findLineIndexByTime(lyricLines, time)
  }, [lyricLines])

  // 歌词高亮行定位：让当前行落在歌词界面【正中央】（等效 viewPosition≈0.5），满足第 5 条同步要求。
  // 第 7 条“高亮行上移一行”已按用户要求取消，故不再额外偏移一个 itemHeight，仅居中。
  // 跨行切换时无条件滚动到该位置，确保播放中高亮行与音频同步且位置一致。
  // 同一行重锚时再用“舒适区 15%”节流，避免逐秒重锚把歌词列表反复微滚动造成抖动。
  // force=true 时无视舒适区，用于切回歌词页 / 切歌 / 拖动进度条 / 点击歌词 / 恢复播放等需要立即定位的场景。
  const lastScrolledLineRef = useRef(-1)
  // useCallback 稳定引用：handleLinePress / scheduleRecentre / 各 effect 依赖它，
  // 若每次渲染重建会让 handleLinePress 引用跟着变，LrcLine 的 memo 比较器
  // （onPress 引用比较）将永远失效，行切换时全部可见行都被迫重渲染。
  const handleScrollToActive = useCallback((index = lineRef.current.line, force = false) => {
    if (index < 0 || !flatListRef.current || isPauseScrollRef.current) return
    if (scrollCancelRef.current) {
      scrollCancelRef.current()
      scrollCancelRef.current = null
    }
    const listHeight = pageHeightRef.current > 0 ? pageHeightRef.current : pagerHeight
    if (listHeight <= 0) return
    // 上下留白必须等于列表高的 50%（与横屏歌词页、与 contentContainerStyle 同源）：
    // 居中偏移 = 留白 + 前序行高累计 + 本行高/2 - 列表高/2，只有留白 >= 50% 时该值才恒落在
    // [0, 最大可滚距离] 区间内。留白为 12% 时，歌曲开头会算出负偏移、结尾会超出最大可滚距离，
    // 两端都被 FlatList 钳制，高亮行只能停在偏上/偏下的位置（两行及以上的长句行高更大，更显眼）。
    const paddingV = pageHeightRef.current > 0 ? pageHeightRef.current * 0.5 : 0
    // 等效 viewPosition:0.5：让高亮行落在歌词界面【正中央】（第 5 条同步要求：高亮行居中）。
    // 第 7 条“高亮行上移一行”已取消，故不再额外偏移一个 itemHeight。
    // 使用精确偏移：已测量行用真实行高，未测量行按「是否有翻译」分档估算，
    // 避免切到歌词页 / 跳到中后段时 FlatList 虚拟化导致之前行未测量、平均估算偏差过大，
    // 高亮行偶发不居中。
    const targetOffset = lyricScrollLayoutRef.current.getTargetOffsetPrecise(index, listHeight, lyricLines, 0.5, paddingV)
    const lineChanged = index !== lastScrolledLineRef.current
    // 非强制 + 同一行 + 当前行已在可视舒适区内（距目标 < 15% 视高）则跳过本次滚动（防抖动）；
    // 跨行切换 / 强制场景无条件滚动到中央，保证高亮行与音频同步且居中。
    if (!force && !lineChanged && Math.abs(targetOffset - scrollYRef.current) < listHeight * 0.15) return
    lastScrolledLineRef.current = index
    if (force) {
      // force=true（切回歌词页 / 切歌 / 初次加载 / 拖动 / 点击）时立即定位，不用动画，避免高亮行“姗姗来迟”。
      try {
        flatListRef.current.scrollTo({ y: targetOffset, animated: false })
      } catch { }
      // force 瞬时定位后把平滑跟随值直接对齐目标：连续滚动循环从同一基准出发，
      // 不会把列表拽回旧位置。
      smoothOffsetRef.current = targetOffset
      lastWrittenOffsetRef.current = targetOffset
      // 硬跳定位后清掉弹簧速度，否则下一帧弹簧会带着旧速度把列表拽回旧位置；
      // 同时把“上一次滚动到的行”对齐，避免下一帧把这次硬跳当成切行再滑一次。
      springVelRef.current = 0
      lastContinuousIndexRef.current = index
      pendingGlideToRef.current = null
    } else {
      // 非 force（行高测量回正等）：绝不再发原生 animated 滚动——它与连续滚动
      // 循环的逐帧写偏移是两个互不知情的驱动源，同帧把列表写到两个位置，
      // 快速切行时表现为重影闪烁。改为把目标交给循环：弹簧逐帧追赶过去，
      // 全程只有循环一个驱动源。
      pendingGlideToRef.current = targetOffset
    }
  }, [lyricLines, pagerHeight])
  // 连续平滑滚动：每帧把「当前高亮行」精确居中。
  // 目标行一律取高亮行本身（lineRef.current.line，与行着色同一个来源）：
  // 原先这里用 audioClock 另算一个行号，两处时间基准不同，换行边界附近会出现
  // 「滚动目标已到下一行、而高亮还停在当前行」，视觉上就是高亮行整行偏离中心；
  // 行高越大偏得越多——这正是两行及以上的长句最容易看出不居中的原因。
  // 同时不再做「句末提前滚到下一行」的预滚动：那会让整句末尾那段（最长约 0.7s）
  // 高亮行被持续拉离中心，与「高亮行必须居中」的要求冲突。
  // 现在改为切行瞬间把目标切到新行，由弹簧驱动（见下方弹簧状态）滑到新行居中。
  const lastContinuousTimeRef = useRef(-1)
  const lastContinuousIndexRef = useRef(-1)
  // 弹簧滚动（AMLL 模型）：平滑偏移由一根弹簧驱动——带速度状态，切行只换目标
  // 与弹簧参数，速度连续接管，不存在「重启一段定时动画」的顿挫；阻尼取
  // √刚度 × 2.6（过阻尼 ζ≈1.3），单调贴近、无过冲，收尾自然变慢吸附。
  // springVelRef = 当前速度（pt/s）；springK/C = 当前刚度/阻尼（切行时按行
  // 间隔动态选，见 scrollToActiveContinuous）；质量恒定 0.9（AMLL posY 默认）。
  const springVelRef = useRef(0)
  const springKRef = useRef(90)
  const springCRef = useRef(15)
  const SPRING_MASS = 0.9
  // 外部回正请求（handleScrollToActive 非 force 路径）：只登记目标偏移，由连续
  // 滚动循环在下一帧消费。绝不由 handleScrollToActive 直接发原生 animated
  // 滚动——那会与循环的逐帧写偏移构成两个驱动源（见该函数注释）。
  const pendingGlideToRef = useRef<number | null>(null)
  const scrollToActiveContinuous = (ts: number) => {
    const t = audioClock.getTime() * 1000 // ms
    if (t === lastContinuousTimeRef.current) {
      lastFrameTsRef.current = ts
      return // 暂停/无推进时跳过，避免空转 Bridge 写
    }
    lastContinuousTimeRef.current = t
    if (!flatListRef.current || !lyricLines.length) return
    const listHeight = pageHeightRef.current > 0 ? pageHeightRef.current : pagerHeight
    if (listHeight <= 0) return
    // 与 handleScrollToActive 同源：留白 50% 视高，保证任何一行（含两行以上的长句）都能被精确居中。
    const paddingV = pageHeightRef.current > 0 ? pageHeightRef.current * 0.5 : 0
    // 末位参数 false：统一用非激活行高做基准，切行前后同基准，不会突跳。
    let i = lineRef.current.line
    if (i < 0 || i >= lyricLines.length) i = 0
    // 预滚动（参考录屏做法）：下一行亮起前 300ms 就把滚动目标切到下一行，
    // 弹簧提前出发、旧行全程保持高亮、新行滚动途中保持邻行暗色，
    // 到整行切换时刻新行才淡入变亮（亮度阶梯只认 activeLine，见 LrcLine）。
    // 整行/逐字/滚动已统一吃 audioClock（锚点含偏移），下一行亮起时刻在
    // audioClock 基准就是 nextLine.time，阈值直接减 300。
    const nextLine = lyricLines[i + 1]
    if (nextLine && t >= nextLine.time - 250) i += 1
    const continuousOffset = lyricScrollLayoutRef.current.getTargetOffsetPrecise(i, listHeight, lyricLines, 0.5, paddingV, 0, false)
    if (i !== lastContinuousIndexRef.current) {
      lastContinuousIndexRef.current = i
      // 切行：按 AMLL 的动态刚度选参——行间隔（本行与上一行起始时间差）越短
      // 弹簧越硬：间隔钳到 [100, 800]ms，刚度 80~130，阻尼 = √刚度 × 2.6；
      // 首行/无上一行时用慢速参数 90/15。速度不重置，弹簧带着现有速度转向新目标。
      if (i > 0 && lyricLines[i] && lyricLines[i - 1]) {
        const interval = Math.min(Math.max(lyricLines[i].time - lyricLines[i - 1].time, 100), 800)
        const ratio = Math.pow(1 - (interval - 100) / 700, 0.2)
        springKRef.current = 200 + ratio * 80
        springCRef.current = Math.sqrt(springKRef.current) * 2.6
      } else {
        springKRef.current = 220
        springCRef.current = Math.sqrt(220) * 2.6
      }
    }
    // 外部回正请求：其目标与本循环每帧现算的居中偏移同源同值，行高重测后现算
    // 目标自动更新、弹簧逐帧追赶，回正已天然包含，消费后丢弃即可。
    if (pendingGlideToRef.current != null) pendingGlideToRef.current = null
    // 远距离跳变（快速 seek / 切歌）直接落位：弹簧滑过中间几十行会把旧行
    // 一闪而过地刷过屏幕，就是快速点进度条时的歌词闪/叠影。正常切行距离
    // 约一行高（~54pt），阈值取 3 行高不影响正常弹簧滚动。
    if (Math.abs(continuousOffset - smoothOffsetRef.current) > 162) {
      smoothOffsetRef.current = continuousOffset
      springVelRef.current = 0
    }
    const dt = lastFrameTsRef.current > 0 ? Math.min(Math.max((ts - lastFrameTsRef.current) / 1000, 0.001), 0.05) : 0.016
    lastFrameTsRef.current = ts
    // 弹簧积分（半隐式欧拉，子步 ≤ 4ms 保稳定）：目标 = 当前行居中偏移。
    // 行高测量修正目标时弹簧同样平滑吸收，不再有定时滑动轨迹与指数收敛两套机制。
    {
      let remain = dt
      while (remain > 0) {
        const h = Math.min(remain, 0.004)
        const acc = (springKRef.current * (continuousOffset - smoothOffsetRef.current) - springCRef.current * springVelRef.current) / SPRING_MASS
        springVelRef.current += acc * h
        smoothOffsetRef.current += springVelRef.current * h
        remain -= h
      }
      // 到位吸附：距目标 < 0.5pt 且速度足够小时直接落定并清速度，避免末端蠕动。
      if (Math.abs(continuousOffset - smoothOffsetRef.current) < 0.5 && Math.abs(springVelRef.current) < 5) {
        smoothOffsetRef.current = continuousOffset
        springVelRef.current = 0
      }
    }
    if (Math.abs(smoothOffsetRef.current - lastWrittenOffsetRef.current) < 0.1) return
    try {
      flatListRef.current.scrollTo({ y: PixelRatio.roundToNearestPixel(smoothOffsetRef.current), animated: false })
      lastWrittenOffsetRef.current = smoothOffsetRef.current
    } catch { }
  }

  // 跳转/歌词页中途打开时，当前行之前的大量行还没被测量，首跳落点必然有偏差；
  // 等新一批行测量完成（防抖 150ms）后静默回正一次，保证高亮行最终严格居中。
  const scheduleRecentre = useCallback(() => {
    if (recentreTimerRef.current) clearTimeout(recentreTimerRef.current)
    recentreTimerRef.current = setTimeout(() => {
      recentreTimerRef.current = null
      if (!active || isPauseScrollRef.current) return
      // 非 force：测量修正交给连续滚动循环平滑收敛，避免 force 硬跳在长句测量后产生可见顿挫。
      handleScrollToActive(lineRef.current.line)
    }, 150)
  }, [active, handleScrollToActive])
  const handleScrollBeginDrag = () => {
    isPauseScrollRef.current = true
    setManualScroll(true)
    if (delayScrollTimeout.current) {
      clearTimeout(delayScrollTimeout.current)
      delayScrollTimeout.current = null
    }
    if (scrollTimoutRef.current) {
      clearTimeout(scrollTimoutRef.current)
      scrollTimoutRef.current = null
    }
    if (scrollCancelRef.current) {
      scrollCancelRef.current()
      scrollCancelRef.current = null
    }
  }

  const onScrollEndDrag = () => {
    if (!isPauseScrollRef.current) return
    if (scrollTimoutRef.current) clearTimeout(scrollTimoutRef.current)
    scrollTimoutRef.current = setTimeout(() => {
      scrollTimoutRef.current = null
      isPauseScrollRef.current = false
      setManualScroll(false)
      if (!playerState.isPlay) return
      handleScrollToActive()
    }, 3000)
  }

  useEffect(() => {
    return () => {
      if (delayScrollTimeout.current) {
        clearTimeout(delayScrollTimeout.current)
        delayScrollTimeout.current = null
      }
      if (scrollTimoutRef.current) {
        clearTimeout(scrollTimoutRef.current)
        scrollTimoutRef.current = null
      }
      if (recentreTimerRef.current) {
        clearTimeout(recentreTimerRef.current)
        recentreTimerRef.current = null
      }
      if (pendingInitialScrollTimerRef.current) {
        clearTimeout(pendingInitialScrollTimerRef.current)
        pendingInitialScrollTimerRef.current = null
      }
    }
  }, [])

  // 拖动进度条 / 跳转 / 恢复播放等用户动作期间强制让歌词列表立即滚动到高亮行，
  // 保证高亮行与进度条（及音频）绝对同步，不出现“高亮行滞后 / 错位的 15% 舒适区跳过重滚动”。
  useEffect(() => {
    const handleDragState = (dragging: boolean) => {
      if (dragging) {
        // 拖动进度条期间持续强制同步：让 force 一直为 true，不被 500ms 定时器复位，
        // 否则长拖动中途被复位后“舒适区”节流会让高亮行跟不上进度条。
        setForceScroll(true, true)
      } else {
        // 拖动结束：保持一小段时间让最后一段定位动画落位，再复位。
        if (forceScrollTimer.current) clearTimeout(forceScrollTimer.current)
        forceScrollTimer.current = setTimeout(() => {
          forceScrollRef.current = false
          forceScrollTimer.current = null
        }, 500)
      }
    }
    const handleSetProgress = () => { seekGenRef.current++; setForceScroll(true) }
    const handlePlay = () => { setForceScroll(true) }
    global.app_event.on('progressDragState', handleDragState)
    global.app_event.on('setProgress', handleSetProgress)
    global.app_event.on('play', handlePlay)
    return () => {
      global.app_event.off('progressDragState', handleDragState)
      global.app_event.off('setProgress', handleSetProgress)
      global.app_event.off('play', handlePlay)
    }
  }, [setForceScroll])

  // 「引擎当前行号」的镜像：重置 effect 不能再把 line 放进依赖（原因见下），
  // 但首跳又必须用最新行号，故用 ref 镜像替代依赖项。
  const latestLineRef = useRef(line)
  latestLineRef.current = line
  // 首跳等待标记：切歌 / 异步歌词到达后会换 key 重新挂载 FlatList，
  // 必须等新列表内容布局完成（onContentSizeChange）再定位，
  // 否则会在“马上要被卸载的旧列表”上定位，位置随后丢失。
  const pendingInitialScrollRef = useRef(false)
  // 首跳兜底定时器：万一 onContentSizeChange 未触发，也要解除暂停并定位，
  // 避免列表永久卡在暂停态（不跟随播放滚动）。
  const pendingInitialScrollTimerRef = useRef<NodeJS.Timeout | null>(null)
  // handleScrollToActive 的稳定引用：重置 effect 不把它放进依赖项（否则其引用变化会连带触发重置）。
  const handleScrollToActiveRef = useRef(handleScrollToActive)
  useEffect(() => {
    handleScrollToActiveRef.current = handleScrollToActive
  }, [handleScrollToActive])
  // 歌词内容版本号：内容变化时给 FlatList 换 key 强制重新挂载。
  // 重新挂载的首次渲染会按 initialNumToRender（= 整首歌行数）把每一行都渲染一次并完成
  // onLayout 实测 —— 只在“已挂载列表”上换 data 时 FlatList 只渲染当前窗口，
  // 首播位置之前/之后的大量行永远不被渲染、行高只能估算，累计偏移因此持续偏差
  // （高亮行越走越偏的直接原因之一）。
  // 同步换 key：渲染期按 lyricLines 引用派生，内容一变当帧就重挂。
  // 此前 useEffect 里 setLyricKey 会先渲染一帧「新数据+旧列表」，
  // VirtualizedList 按 index 复用旧 cell 高度，新行塞进旧行高叠字。
  const lyricKeyRef = useRef<{ lines: typeof lyricLines, key: number }>({ lines: lyricLines, key: 0 })
  if (lyricKeyRef.current.lines !== lyricLines) {
    lyricKeyRef.current = { lines: lyricLines, key: lyricKeyRef.current.key + 1 }
  }
  const lyricKey = lyricKeyRef.current.key

  // 仅歌词内容真正变化（切歌 / 异步歌词到达）时才重置行高缓存并重新挂载列表。
  // ⚠️ 依赖项里【绝不能】放 line / active：
  // 修复前依赖了 line，导致【每切一行】都执行一次 reset() —— 清空全部实测行高、把列表
  // 拽回顶部、并把平滑跟随基准归零。清空之后累计偏移只能用 defaultHeight（54pt）等
  // 估算值累加，而两行及以上的歌词行真实高度约 71pt，每行少算约 17pt，于是偏移随播放
  // 逐行偏小、高亮行越来越靠下（用户录屏中的现象：高亮行从居中一路漂到屏幕下方）。
  // active 同理：切页只应重新定位，不该清空缓存（下面的 [active] effect 负责定位）。
  useEffect(() => {
    lyricScrollLayoutRef.current.reset()
    lastScrolledLineRef.current = -1
    lineRef.current.prevLine = 0
    lineRef.current.line = 0
    // 标记等待首跳：等新列表 onContentSizeChange 里再定位；
    // 期间暂停连续滚动循环，避免它按刚归零的行号把旧列表拽回顶部造成闪动。
    pendingInitialScrollRef.current = true
    isPauseScrollRef.current = true
    if (!flatListRef.current) return
    flatListRef.current.scrollTo({ y: 0, animated: false })
    scrollYRef.current = 0
    // 平滑跟随基准同步归零，避免切歌后循环把列表从旧位置拽回顶部。
    smoothOffsetRef.current = 0
    lastWrittenOffsetRef.current = -1
    lastFrameTsRef.current = 0
    springVelRef.current = 0
    lastContinuousIndexRef.current = -1
    if (!lyricLines.length) {
      pendingInitialScrollRef.current = false
      isPauseScrollRef.current = false
      return
    }

    // 切歌/异步歌词到达后，必须强制下一次 line 更新时立即定位到当前高亮行。
    // 否则 play/setProgress 事件可能晚于 line 更新，forceScrollRef 仍为 false，
    // 导致高亮行无法居中。
    setForceScroll(true)

    // 兜底：onContentSizeChange 未触发时也要解除暂停并定位（见 pendingInitialScrollTimerRef 注释）
    if (pendingInitialScrollTimerRef.current) clearTimeout(pendingInitialScrollTimerRef.current)
    pendingInitialScrollTimerRef.current = setTimeout(() => {
      pendingInitialScrollTimerRef.current = null
      if (!pendingInitialScrollRef.current) return
      pendingInitialScrollRef.current = false
      isPauseScrollRef.current = false
      handleScrollToActiveRef.current(Math.max(0, latestLineRef.current), true)
    }, 800)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lyricLines])

  useEffect(() => {
    if (line < 0) return
    lineRef.current.prevLine = lineRef.current.line
    lineRef.current.line = line
    if (!flatListRef.current || isPauseScrollRef.current) {
      activeRef.current = active
      return
    }

    // 非歌词页（封面页）时，歌词时钟仍在推进，但不在后台驱动 FlatList 滚动，
    // 避免 PagerView 横向滑页时与歌词的逐秒 scrollToIndex 抢帧导致卡顿。
    if (!active) {
      activeRef.current = active
      return
    }

    // 从封面页切回歌词页的“上升沿”这一次强制立刻定位（force=true）：
    // 否则本 effect 比 [active] effect 先执行，会先发一个 animated:true 的舒适区动画滚动，
    // 高亮行就“慢慢滚”到目标，而非立即到位。
    const force = forceScrollRef.current || !activeRef.current
    activeRef.current = active
    // 拖动进度条 / 跳转 / 恢复播放等用户动作（force）期间立即无动画定位；
    // 普通播放推进交给每帧连续滚动循环（scrollToActiveContinuous），实现平滑上移而非逐行跳变。
    // 例外（2026-12-10）：force 窗口内的相邻行翻转（与当前滚动目标相差 ≤1 行）不
    // 硬跳。seek 落地后的探针回拉（N→N−1→N）与快速连续切行（说唱段）都会在窗口
    // 内连翻相邻行，逐次硬跳表现为整页闪烁（真机录屏实证）；相邻行交给弹簧滑过
    // 去即可，远距离（>1 行）才是 seek 的真正落点、才值得硬跳一步到位。
    if (force) {
      const dist = Math.abs(lineRef.current.line - lastContinuousIndexRef.current)
      if (dist > 1) handleScrollToActive(lineRef.current.line, true)
    }
  }, [line, active, handleScrollToActive])

  // 每帧连续平滑滚动循环：歌词页激活且非用户手动滚动时，基于外推时钟精确时间驱动歌词连续上移。
  // iOS 后台 / 锁屏时 rAF 暂停（歌词停滚无妨）；前台播放每帧（~16ms）定位，消除原来的行级跳变。
  useEffect(() => {
    if (!active || covered || !appActive) return
    // 从「被覆盖 / 退后台」恢复的首帧：把平滑基准重置为列表真实位置（与「用户暂停
    // 滚动后恢复」同款处理），否则会沿用停顿前的旧基准把列表瞬间拽回去。
    wasPauseRef.current = true
    let rafId = 0
    const loop = (ts: number) => {
      if (isPauseScrollRef.current) {
        wasPauseRef.current = true
      } else if (flatListRef.current && lyricLines.length) {
        // 从暂停（用户手动滚动/拖动歌词）恢复的首帧：把平滑基准重置为列表真实位置，
        // 避免沿用暂停前的旧基准把列表瞬间拽回去。
        if (wasPauseRef.current) {
          wasPauseRef.current = false
          smoothOffsetRef.current = scrollYRef.current
          lastWrittenOffsetRef.current = scrollYRef.current
          lastFrameTsRef.current = ts
          // 恢复首帧不承接暂停前的弹簧速度
          springVelRef.current = 0
          lastContinuousIndexRef.current = -1
        }
        scrollToActiveContinuous(ts)
      }
      rafId = requestAnimationFrame(loop)
    }
    rafId = requestAnimationFrame(loop)
    return () => { cancelAnimationFrame(rafId) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, lyricLines, covered, appActive])

  // 从封面页切回歌词页时，立即把歌词时钟重锚到真实音频位置，并强制把当前行定位到 42% 位置，
  // 避免“长暂停后再播放 / 重开后”高亮行姗姗来迟、与音频不同步。
  useEffect(() => {
    if (!active) return
    const gen = seekGenRef.current

    // 先用同步的播放进度做一次立即重锚（播放中重启 ticker 从该位置推进），
    // 再按歌词引擎当前行定位；不等待原生 getPosition Promise，保证切页首个
    // 布局帧就显示接近真实位置的高亮行。
    isPauseScrollRef.current = false
    setManualScroll(false)
    const cachedPosition = playerState.progress.nowPlayTime
    let immediateLine = lineRef.current.line
    if (Number.isFinite(cachedPosition) && cachedPosition >= 0) {
      immediateLine = getLineIndexForTime(cachedPosition * 1000 + getLyricOffsetMs())
      if (immediateLine >= 0) {
        lineRef.current.prevLine = lineRef.current.line
        lineRef.current.line = immediateLine
        try { lrcAnchorToTime(cachedPosition * 1000, playerState.isPlay) } catch {}
      }
    }
    setForceScroll(true)
    handleScrollToActive(immediateLine, true)
    requestAnimationFrame(() => {
      if (gen !== seekGenRef.current) return
      handleScrollToActive(lineRef.current.line, true)
    })

    // 再用音频引擎真实位置校正一次，纠正切歌/恢复播放时 store 进度尚未更新的情况。
    void getPosition().then((p) => {
      // 期间发生过 seek：p 是旧位置，锚回去会让旧行残留闪现，直接丢弃。
      if (gen !== seekGenRef.current) return
      if (p == null || !playerState.musicInfo.id) return
      try { lrcAnchorToTime(p * 1000, playerState.isPlay) } catch {}
      requestAnimationFrame(() => {
        setForceScroll(true)
        handleScrollToActive(lineRef.current.line, true)
      })
    })
  }, [active, getLineIndexForTime, handleScrollToActive, setForceScroll])

  // 页面真实高度（onLayout）到来后用精确高度把高亮行重新定位到中央，
  // 修正首次用估算高度（winHeight-180）计算偏移、导致切到歌词页时高亮行偶发不居中的问题。
  useEffect(() => {
    if (!active || pageHeight <= 0 || isPauseScrollRef.current) return
    handleScrollToActive(lineRef.current.line, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageHeight, active])

  // 仅记录当前滚动偏移，供“舒适区感知滚动”判断使用；不触发重渲染。
  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollYRef.current = e.nativeEvent.contentOffset.y
  }, [])

  const handleLineLayout = useCallback<LineProps['onLayout']>((lineNum, height, _width, isActive) => {
    const layout = lyricScrollLayoutRef.current
    const wasMeasured = layout.isMeasured(lineNum)
    // 把该行是否有翻译传给布局，使其未测量行估算能区分「无翻译/有翻译」两类真实平均高度，
    // 避免快进/快退到中后段时高亮行偏高/偏低一行。
    // isActive：激活态高度只用于该行自身定位，不计入累计偏移（见 LyricScrollLayout 说明）。
    layout.updateLineHeight(lineNum, height, !!(lyricLines[lineNum]?.extendedLyrics?.length), isActive)
    if (!active || isPauseScrollRef.current) return
    const current = lineRef.current.line
    // 当前行首次测量（切歌/跳转后激活行真实高度就位），或非激活行首次测量导致累计偏移变化时，
    // 防抖回正：避免跳到中段后估算误差让高亮行一直停在非居中位置。
    if (lineNum === current || (!wasMeasured && lineNum < current)) {
      scheduleRecentre()
    }
  }, [active, scheduleRecentre, lyricLines])

  // 小屏/大屏切换时同步估算行高，保证滚动定位偏移计算准确。
  useEffect(() => {
    lyricScrollLayoutRef.current.setDefaultHeight(isSmallWindow ? 40 : 54)
  }, [isSmallWindow])

  const handleLinePress = useCallback((index: number) => {
    if (scrollTimoutRef.current) {
      clearTimeout(scrollTimoutRef.current)
      scrollTimoutRef.current = null
    }
    if (scrollCancelRef.current) {
      scrollCancelRef.current()
      scrollCancelRef.current = null
    }
    isPauseScrollRef.current = false
    setManualScroll(false)
    const line = lyricLines[index]
    if (line) {
      // 触摸跟随：点歌词行立即把歌词锚到该行（预览），逐字时钟也对到该行时间，
      // 不用等 seek 落地；seek 落地后引擎位置接管（syncFromEngine 重锚）。
      // 旧行高亮由 anchorLyric 的立即 onPlay 同步清掉，点/拖后只亮一行。
      // 逐字时钟锚点要减补偿量（与 playProgress 的 LYRIC_CLOCK_COMPENSATION_MS
      // 同值 = 100 - LYRIC_OFFSET_MS）：audioClock 是补偿基准，直接塞原始行
      // 时间会让逐字高亮瞬跳快一个补偿量、再被随后的重锚拽回。
      try { lrcAnchorToTime(line.time, playerState.isPlay) } catch {}
      try { audioClock.setAnchor(line.time + getLyricOffsetMs(), settingState.setting['player.playbackRate'], playerState.isPlay) } catch {}
      global.app_event.setProgress(line.time / 1000)
    }
    // 用户点击歌词行属于主动跳转：强制让歌词列表立即、无动画地定位到被点行，
    // 越过“舒适区 15%”节流与动画延迟，使高亮行与音频（及进度条）绝对同步跟随。
    setForceScroll(true)
    handleScrollToActive(index, true)
  }, [lyricLines, setForceScroll, handleScrollToActive])

  const handlePageLayout = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    const h = Math.round(nativeEvent.layout.height)
    if (h > 0) {
      pageHeightRef.current = h
      if (h !== pageHeight) setPageHeight(h)
    }
  }, [pageHeight])

  // 列表内容尺寸就绪（切歌换 key 重新挂载后的首批布局完成）：执行等待中的首跳定位。
  // 用最新行号镜像（latestLineRef），而不是 lineRef.current.line（刚被重置为 0 或残留旧歌行号）。
  const handleContentSizeChange = useCallback(() => {
    if (pendingInitialScrollTimerRef.current) {
      clearTimeout(pendingInitialScrollTimerRef.current)
      pendingInitialScrollTimerRef.current = null
    }
    if (!pendingInitialScrollRef.current) return
    pendingInitialScrollRef.current = false
    isPauseScrollRef.current = false
    handleScrollToActiveRef.current(Math.max(0, latestLineRef.current), true)
  }, [])

  return (
    <View style={{ flex: 1, width: '100%' }} onLayout={handlePageLayout} collapsable={false}>
      {/* 全量渲染 ScrollView，不用 FlatList 虚拟化：歌词仅几十行，虚拟化 cell
          复用 + getItemLayout 估高与真实行高不一致时，快速 seek 跳到未渲染区
          会先按估高排一帧、测量后纠正，表现为叠字/闪。全量渲染每行位置由
          布局系统按真实高度排布，不存在估高与 cell 复用，叠字无从发生。 */}
      <ScrollView
        key={lyricKey}
        onContentSizeChange={handleContentSizeChange}
        style={{ height: pageHeight > 0 ? pageHeight : pagerHeight, width: '100%' }}
        contentContainerStyle={{
          paddingHorizontal: isSmallWindow ? 12 : 20,
          paddingTop: pageHeight > 0 ? pageHeight * 0.5 : 0,
          paddingBottom: pageHeight > 0 ? pageHeight * 0.5 : 0,
        }}
        ref={flatListRef}
        showsVerticalScrollIndicator={false}
        onScroll={handleScroll}
        scrollEventThrottle={16}
        onScrollBeginDrag={handleScrollBeginDrag}
        onScrollEndDrag={onScrollEndDrag}
        removeClippedSubviews={false}
        {...panResponder.panHandlers}
      >
        {lyricLines.map((item, index) => (
          <LrcLine key={index} line={item} lineNum={index} activeLine={line} onLayout={handleLineLayout} onPress={handleLinePress} isSmallWindow={isSmallWindow} wordsByIndex={wordsByIndex} manualScroll={manualScroll} />
        ))}
      </ScrollView>
    </View>
  )
}

const styles = createStyle({
  line: {
    paddingTop: 12,
    paddingBottom: 12,
  },
  lineText: {
    textAlign: 'center',
    // fontSize: 16,
    // lineHeight: 20,
    // paddingTop: 5,
    // paddingBottom: 5,
    // opacity: 0,
  },
  lineTranslationText: {
    textAlign: 'center',
    // fontSize: 13,
    // lineHeight: 17,
    paddingTop: 5,
    // paddingBottom: 5,
  },
})
