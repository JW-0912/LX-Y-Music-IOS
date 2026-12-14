import { useEffect, useRef, useState } from 'react'

import { View } from 'react-native'
import { useTheme } from '@/store/theme/hook'
import Slider, { type SliderProps } from '@/components/common/Slider'
import { useSettingValue } from '@/store/setting/hook'
import { updateSetting } from '@/core/common'
import Text from '@/components/common/Text'
import { useI18n } from '@/lang'
import styles from './style'
import ButtonPrimary from '@/components/common/ButtonPrimary'

const THROTTLE_MS = 120

export default () => {
  const theme = useTheme()
  const lyricOffset = useSettingValue('player.lyricOffset') ?? 0
  const [sliderValue, setSliderValue] = useState(lyricOffset)
  const [isSliding, setSliding] = useState(false)
  const t = useI18n()
  const lastSentAtRef = useRef(0)
  const pendingValueRef = useRef<number | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current)
  }, [])

  const clearPending = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    pendingValueRef.current = null
  }
  const sendValue = (value: number) => {
    lastSentAtRef.current = Date.now()
    pendingValueRef.current = null
    updateSetting({ 'player.lyricOffset': value })
  }
  const handleSlidingStart: SliderProps['onSlidingStart'] = (value) => {
    setSliding(true)
    setSliderValue(Math.round(value / 10) * 10)
  }
  const handleValueChange: SliderProps['onValueChange'] = (value) => {
    const nextValue = Math.round(value / 10) * 10
    setSliderValue(nextValue)
    const elapsed = Date.now() - lastSentAtRef.current
    if (elapsed >= THROTTLE_MS) {
      clearPending()
      sendValue(nextValue)
      return
    }
    pendingValueRef.current = nextValue
    if (timerRef.current) return
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      if (pendingValueRef.current != null) sendValue(pendingValueRef.current)
    }, THROTTLE_MS - elapsed)
  }
  const handleSlidingComplete: SliderProps['onSlidingComplete'] = (value) => {
    setSliding(false)
    clearPending()
    const nextValue = Math.round(value / 10) * 10
    setSliderValue(nextValue)
    sendValue(nextValue)
  }
  const handleReset = () => {
    clearPending()
    setSliderValue(0)
    if (lyricOffset == 0) return
    sendValue(0)
  }

  const displayValue = isSliding ? sliderValue : lyricOffset

  return (
    <View style={styles.container}>
      <Text>{t('play_detail_setting_lyric_offset')}</Text>
      <View style={styles.content}>
        <Text
          style={styles.label}
          color={theme['c-font-label']}
        >{displayValue > 0 ? `+${(displayValue / 1000).toFixed(2)}秒` : `${(displayValue / 1000).toFixed(2)}秒`}</Text>
        <Slider
          minimumValue={-1000}
          maximumValue={1000}
          onSlidingComplete={handleSlidingComplete}
          onValueChange={handleValueChange}
          onSlidingStart={handleSlidingStart}
          step={10}
          value={lyricOffset}
        />
      </View>
      <ButtonPrimary onPress={handleReset}>
        {t('play_detail_setting_playback_rate_reset')}
      </ButtonPrimary>
    </View>
  )
}
