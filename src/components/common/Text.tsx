import { memo, type ComponentProps, type ReactNode } from 'react'
import { Text, type TextProps as _TextProps, StyleSheet, Animated, type ColorValue, type StyleProp, type TextStyle } from 'react-native'
import { useTextShadow, useTheme } from '@/store/theme/hook'
import { setSpText } from '@/utils/pixelRatio'
import { useAnimateColor } from '@/utils/hooks/useAnimateColor'
import { DEFAULT_DURATION, useAnimateNumber } from '@/utils/hooks/useAnimateNumber'

export interface TextProps extends _TextProps {
  /**
   * 字体大小
   */
  size?: number
  /**
   * 字体颜色
   */
  color?: ColorValue
}

// const warpText = <P extends TextProps>(Component: ComponentType<TextProps>) => {
//   return ({ style, size = 15, color, children, ...props }: P) => {
//     const theme = useTheme()
//     return (
//       <Component
//         style={StyleSheet.compose({ fontFamily: 'System', fontSize: setSpText(size), color: color ?? theme['c-font'] }, style)}
//         {...props}
//       >{children}</Component>
//     )
//   }
// }

export default memo(({ style, size = 15, color, children, ...props }: TextProps) => {
  const theme = useTheme()
  const textShadow = useTextShadow()
  style = StyleSheet.compose(textShadow ? {
    // fontFamily: 'System',
    textShadowColor: theme['c-primary-dark-300-alpha-800'],
    textShadowOffset: { width: 0.2, height: 0.2 },
    textShadowRadius: 2,
    fontSize: setSpText(size),
    color: color ?? theme['c-font'],
  } : {
    // fontFamily: 'System',
    fontSize: setSpText(size),
    color: color ?? theme['c-font'],
  }, style)

  return (
    <Text
      style={style}
      {...props}
    >{children}</Text>
  )
})

export interface AnimatedTextProps extends _AnimatedTextProps {
  /**
   * 字体大小
   */
  size?: number
  /**
   * 字体颜色
   */
  color?: ColorValue
}
export const AnimatedText = ({ style, size = 15, color, children, ...props }: AnimatedTextProps) => {
  const theme = useTheme()
  const textShadow = useTextShadow()
  style = StyleSheet.compose(textShadow ? {
    // fontFamily: 'System',
    textShadowColor: theme['c-primary-dark-300-alpha-800'],
    textShadowOffset: { width: 0.2, height: 0.2 },
    textShadowRadius: 2,
    fontSize: setSpText(size),
    color: color ?? theme['c-font'],
  } : {
    // fontFamily: 'System',
    fontSize: setSpText(size),
    color: color ?? theme['c-font'],
  }, style as TextStyle)

  return <Animated.Text style={style} {...props}>{children}</Animated.Text>
}


type _AnimatedTextProps = ComponentProps<(typeof Animated)['Text']>
export interface AnimatedColorTextProps extends _AnimatedTextProps {
  /**
   * 字体大小
   */
  size?: number
  /**
   * 字体颜色
   */
  color?: string
  /**
   * 字体透明度
   */
  opacity?: number
  /**
   * 颜色/透明度过渡时长(ms)。默认 DEFAULT_DURATION(800)，用于主题/切歌平滑过渡；
   * 传 0 表示瞬时切换（如歌词整行高亮，避免换行后高亮行出现延迟/渐变）。
   */
  duration?: number
}
const AnimatedColorTextAnimated = ({ style, size = 15, opacity: _opacity, color: _color, duration, children, ...props }: AnimatedColorTextProps) => {
  const theme = useTheme()
  const textShadow = useTextShadow()

  const [color] = useAnimateColor(_color ?? theme['c-font'], duration ?? DEFAULT_DURATION)
  // opacity 必须与 color 同为原生驱动：二者挂在同一个 Animated.Text 的 style 上，
  // RN 原生动画启动时 __makeNative 会沿共享 props 图传播，把 opacity 节点也标记为
  // native；若 opacity 仍走 JS 驱动（false），切歌歌词行 opacity 变化时对已标记
  // native 的节点启动 JS 动画会直接 Fatal："Attempting to run JS driven animation
  // on animated node that has been moved to 'native' earlier..."（表现为播放详情页
  // 切歌即崩，JS 线程停止后只剩背景层 = 全屏封面底色）。opacity 在原生驱动白名单
  // 内，转 true 后两个节点驱动方式一致，混用即消除。
  const [opacity] = useAnimateNumber(_opacity ?? 1, duration ?? DEFAULT_DURATION, true)

  style = StyleSheet.compose(textShadow ? {
    // fontFamily: 'System',
    textShadowColor: theme['c-primary-dark-300-alpha-800'],
    textShadowOffset: { width: 0.2, height: 0.2 },
    textShadowRadius: 2,
    fontSize: setSpText(size),
    color: color as unknown as ColorValue,
    opacity,
  } : {
    // fontFamily: 'System',
    fontSize: setSpText(size),
    color: color as unknown as ColorValue,
    opacity,
  }, style as TextStyle)

  return <Animated.Text style={style} {...props}>{children}</Animated.Text>
}

// StaticColorText 只接受普通 Text 能接受的 props（RN TextProps + 本组件的
// size/color/opacity/duration），把 Animated.Text 的动画 style/children/ref
// 与 duration 挡在类型外面，避免动画类型漏进普通 <Text>（TS2769）。
interface StaticColorTextProps extends _TextProps {
    size?: number
    color?: string
    opacity?: number
    duration?: number
}

// duration === 0 的静态变体：歌词行高亮要求瞬时落色，但 useAnimateColor /
// useAnimateNumber 即使 duration=0 也要走一遍 Animated.Value + rAF 回写，快速
// 换行时动画状态会与逻辑高亮行脱节（2026-12-10 真机实测：三行同时亮绿）。
// duration=0 时改走普通 Text 静态渲染，颜色/透明度直接来自 props，没有动画
// 状态可脱节；默认 800ms 的主题过渡路径不受影响。
const StaticColorText = ({ style, size = 15, opacity, color: _color, children, ...props }: StaticColorTextProps) => {
  const theme = useTheme()
  const textShadow = useTextShadow()
  const textStyle: StyleProp<TextStyle> = StyleSheet.compose(textShadow ? {
    textShadowColor: theme['c-primary-dark-300-alpha-800'],
    textShadowOffset: { width: 0.2, height: 0.2 },
    textShadowRadius: 2,
    fontSize: setSpText(size),
    color: _color ?? theme['c-font'],
    opacity: opacity ?? 1,
  } : {
    fontSize: setSpText(size),
    color: _color ?? theme['c-font'],
    opacity: opacity ?? 1,
  }, style as TextStyle)

  return <Text style={textStyle} {...props}>{children as unknown as ReactNode}</Text>
}

export const AnimatedColorText = ({ duration, ...rest }: AnimatedColorTextProps) => {
  if (duration === 0) return <StaticColorText {...(rest as unknown as StaticColorTextProps)} />
  return <AnimatedColorTextAnimated duration={duration} {...rest} />
}
