import { memo, useMemo } from 'react'
import { View } from 'react-native'
import { createStyle } from '@/utils/tools'
import { getFixedLineHeight } from '@/utils/pixelRatio'
import { useTheme } from '@/store/theme/hook'
import Text from './Text'
// const menuItemHeight = 42
// const menuItemWidth = 100

const styles = createStyle({
  text: {
    // paddingLeft: 4,
    // paddingRight: 4,
    // borderRadius: 2,
    // lineHeight: 12,
    // marginTop: 2,
    marginRight: 5,
    fontWeight: '400',
    // marginRight: 5,
    // marginBottom: 2,
    // alignSelf: 'flex-start',
    alignSelf: 'center',
  },
})

export type BadgeType = 'normal' | 'secondary' | 'tertiary' | 'sq' | 'hq' | 'vip'

export default memo(({ type = 'normal', children, color, bgColor }: { type?: BadgeType, children: string, color?: string, bgColor?: string }) => {
  const theme = useTheme()
  // console.log(visible)
  const colors = useMemo(() => {
    const colors = { textColor: '' }
    switch (type) {
      case 'normal':
        // colors.bgColor = theme.primary
        colors.textColor = theme['c-badge-primary']
        break
      case 'vip':
        colors.textColor = 'rgb(214, 69, 65)' // A strong red color
        break
      case 'sq':
        colors.textColor = '#ffa900' // Golden yellow
        break
      case 'hq':
        colors.textColor = '#007aff' // Blue
        break
      case 'secondary':
        colors.textColor = '#b22222' // Brownish red / Dark red (24bit)
        break
      case 'tertiary':
        // colors.bgColor = theme.primary
        colors.textColor = theme['c-badge-secondary']
        break
    }
    return colors
  }, [type, theme])

  if (bgColor) {
    // 色块徽标定高（固定行高 + 上下 padding 各 2）：插件名是中文、平台/音质
    // 是拉丁时 iOS 量出的行高不同，不定高则徽标块高度随取链结果浮动，
    // 播放页信息块跟着上下跳。bgColor 分支目前只有播放页徽标在用。
    const lineHeight = getFixedLineHeight(9)
    return (
      <View style={{ backgroundColor: bgColor, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2, marginRight: 5, alignSelf: 'center', height: lineHeight + 4, justifyContent: 'center' }}>
        <Text size={9} color={color ?? '#fff'} style={{ lineHeight }}>{children}</Text>
      </View>
    )
  }
  return (
    <Text style={styles.text} size={9} color={color ?? colors.textColor}>
      {children}
    </Text>
  )
})
