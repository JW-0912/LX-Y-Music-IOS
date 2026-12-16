import { memo, useEffect, useMemo, useRef } from 'react'
import { Animated, type StyleProp, type TextStyle, TouchableOpacity, View } from 'react-native'
import { useLrcPlay, useLrcSet } from '@/plugins/lyric'
import { createStyle } from '@/utils/tools'
import { useTheme } from '@/store/theme/hook'
import Text from '@/components/common/Text'
import { useSettingValue } from '@/store/setting/hook'
import { useWindowSize } from '@/utils/hooks'
import { getFixedLineHeight } from '@/utils/pixelRatio'

// 迷你歌词显示「上一行 / 当前行 / 下一行」三行，字号比原先明显放大。
// 相邻行只做弱化显示（保持整体高度稳定，不因首/末行缺行而抖动）。
//
// 换行弹簧顺滑滚动（用户 2026-12-16 亲定，不加模糊）：内部渲染
// activeLine-2..+2 五行窗口，容器定高裁剪，行号变化时 Animated.spring
// 推动 translateY 滑到新位置，不再三行同帧整组硬跳。只动 transform，
// 不动布局高度，信息块防跳动的定高/翻译补偿逻辑保持不变。
// 远距离跳变（seek/切歌，行号差 >1）直接落位，不滑过中间行。
//
// 小屏（winHeight < 700）空间不足，降级为「只显示当前行」静态渲染。
const SMALL_WINDOW_HEIGHT = 700
const LINE_GAP_NORMAL = 12
const LINE_GAP_SMALL = 6

const FONT = {
  normal: { current: 20, neighbor: 16, translation: 15 },
  small: { current: 17, neighbor: 15, translation: 14 },
}

// 单行：字号恒定，当前/相邻靠 scale+opacity 平滑过渡，避免切行瞬间
// 字号 16<->20 硬跳造成的下沉感。key 按行号，行身份不变动画才连续。
const MiniRow = ({ top, height, isCurrent, dist, text, translation, font, activeColor, inactiveColor, rowStyle, translationStyle }: any) => {
  const targetOpacity = isCurrent ? 1 : dist === 1 ? 0.75 : 0
  const targetScale = isCurrent ? 1 : font.neighbor / font.current
  const animOpacity = useRef(new Animated.Value(targetOpacity)).current
  const animScale = useRef(new Animated.Value(targetScale)).current
  useEffect(() => {
    Animated.parallel([
      Animated.timing(animOpacity, { toValue: targetOpacity, duration: 300, useNativeDriver: true }),
      Animated.timing(animScale, { toValue: targetScale, duration: 300, useNativeDriver: true }),
    ]).start()
  }, [targetOpacity, targetScale, animOpacity, animScale])
  return (
    <Animated.View style={{ position: 'absolute', top, left: 0, right: 0, height, opacity: animOpacity, transform: [{ scale: animScale }] }}>
      <Text size={font.current} color={isCurrent ? activeColor : inactiveColor} style={rowStyle} numberOfLines={1}>{text}</Text>
      {isCurrent && translation ? (
        <Text size={font.translation} color={activeColor} style={translationStyle} numberOfLines={1}>{translation}</Text>
      ) : null}
    </Animated.View>
  )
}

const MiniLyric = ({ onPress, style }: { onPress?: () => void, style?: any }) => {
  const theme = useTheme()
  const { line: activeLine } = useLrcPlay()
  const lyricLines = useLrcSet()
  const textAlign = useSettingValue('playDetail.style.miniLyricAlign')
  const { height: winHeight } = useWindowSize()
  const isSmallWindow = winHeight < SMALL_WINDOW_HEIGHT
  const font = isSmallWindow ? FONT.small : FONT.normal
  const showNeighbor = !isSmallWindow

  const currentLineData = activeLine >= 0 && activeLine < lyricLines.length ? lyricLines[activeLine] : null
  const currentLine = currentLineData?.text ?? null
  const translationLine = currentLineData && currentLineData.extendedLyrics.length > 0
    ? currentLineData.extendedLyrics[0]
    : null

  const activeColor = theme.isDark ? theme['c-font'] : theme['c-primary']
  const inactiveColor = theme['c-font-label']
  const lineGap = isSmallWindow ? LINE_GAP_SMALL : LINE_GAP_NORMAL
  const neighborLineHeight = getFixedLineHeight(font.neighbor)
  const currentLineHeight = getFixedLineHeight(font.current)
  const translationLineHeight = getFixedLineHeight(font.translation)
  // 翻译行出现时多出的高度从 marginTop 扣回（口径同旧版，信息区总高不变）。
  const translationCompensation = translationLine
    ? Math.min(lineGap + translationLineHeight, (isSmallWindow ? 4 : 30) + 8 + 4 - (isSmallWindow ? 4 : 9))
    : 0
  const containerMarginTop = 8 - translationCompensation
  const BLANK = '\u00A0'

  // 每行槽高恒定：相邻行高 + 行距（翻译行存在时再加翻译高 + 行距，
  // 翻译挂在当前行槽内随行一起滑）。窗口高 = 三槽 - 一份行距，
  // 与旧静态三行总高口径一致（差值仅当前/相邻行高差的一半量级）。
  const slotHeight = neighborLineHeight + lineGap + (translationLine ? translationLineHeight + lineGap : 0)
  const windowHeight = showNeighbor ? slotHeight * 3 - lineGap : currentLineHeight

  const translateY = useRef(new Animated.Value(0)).current
  const prevActiveRef = useRef(activeLine)
  const prevSlotRef = useRef(slotHeight)
  useEffect(() => {
    const target = showNeighbor && activeLine >= 0 ? -(activeLine - 1) * slotHeight : 0
    const jumped = Math.abs(activeLine - prevActiveRef.current) > 1 || prevSlotRef.current !== slotHeight
    prevActiveRef.current = activeLine
    prevSlotRef.current = slotHeight
    if (jumped || !showNeighbor) {
      translateY.setValue(target)
      return
    }
    const anim = Animated.spring(translateY, {
      toValue: target,
      stiffness: 110,
      damping: 21,
      mass: 0.9,
      useNativeDriver: true,
    })
    anim.start()
    return () => { anim.stop() }
  }, [activeLine, slotHeight, showNeighbor, translateY])

  const rowStyle = useMemo<StyleProp<TextStyle>>(
    () => ({ textAlign, lineHeight: neighborLineHeight }),
    [textAlign, neighborLineHeight],
  )
  const currentRowStyle = useMemo<StyleProp<TextStyle>>(
    () => ({ textAlign, lineHeight: currentLineHeight }),
    [textAlign, currentLineHeight],
  )
  const translationStyle = useMemo<StyleProp<TextStyle>>(
    () => ({ textAlign, marginTop: lineGap, lineHeight: translationLineHeight }),
    [textAlign, lineGap, translationLineHeight],
  )

  const renderRow = (index: number) => {
    const isCurrent = index === activeLine
    const data = index >= 0 && index < lyricLines.length ? lyricLines[index] : null
    return (
      <MiniRow
        key={index}
        top={index * slotHeight}
        height={slotHeight}
        isCurrent={isCurrent}
        dist={Math.abs(index - activeLine)}
        text={data?.text || BLANK}
        translation={translationLine}
        font={font}
        activeColor={activeColor}
        inactiveColor={inactiveColor}
        rowStyle={currentRowStyle}
        translationStyle={translationStyle}
      />
    )
  }

  return (
    <TouchableOpacity
      onPress={onPress}
      activeOpacity={0.7}
      style={[styles.container, style, { marginTop: containerMarginTop }]}
      accessibilityRole="button"
      accessibilityLabel={currentLine ?? undefined}
    >
      {currentLine && showNeighbor ? (
        <View style={{ height: windowHeight, width: '100%', overflow: 'hidden' }}>
          <Animated.View style={{ width: '100%', transform: [{ translateY }] }}>
            {[activeLine - 2, activeLine - 1, activeLine, activeLine + 1, activeLine + 2].map(renderRow)}
          </Animated.View>
        </View>
      ) : (
        <View style={{ height: windowHeight, justifyContent: 'center' }}>
          <Text
            size={font.current}
            color={currentLine ? activeColor : theme['c-font-label']}
            style={currentRowStyle}
            numberOfLines={1}
          >
            {currentLine ?? '...'}
          </Text>
          {translationLine ? (
            <Text size={font.translation} color={activeColor} style={translationStyle} numberOfLines={1}>
              {translationLine}
            </Text>
          ) : null}
        </View>
      )}
    </TouchableOpacity>
  )
}

const styles = createStyle({
  container: {
    paddingVertical: 4,
    paddingLeft: 20,
    paddingRight: 20,
    alignItems: 'stretch',
  },
})

export default memo(MiniLyric)
