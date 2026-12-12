import { memo, useMemo } from 'react'
import { View, Text } from 'react-native'
import { usePlayMusicInfo, useFetchSourceText } from '@/store/player/hook'
import { useSettingValue } from '@/store/setting/hook'
import { useI18n } from '@/lang'
import { getPlayQuality } from '@/core/music/utils'
import Badge, { type BadgeType } from '@/components/common/Badge'
import { createStyle } from '@/utils/tools'
import { getFixedLineHeight } from '@/utils/pixelRatio'

// 平台英文缩写映射（用户指定：酷狗=KG，网易=WY，企鹅=QQ，酷我=KW，咪咕=MG）
const SOURCE_ABBR: Record<string, string> = {
  kg: 'KG',
  wy: 'WY',
  tx: 'QQ',
  kw: 'KW',
  mg: 'MG',
  qs: 'QS',
  local: '本地',
  xm: 'XM',
  bilibili: 'BILI',
  gitee: 'GITEE',
}

// 各平台品牌色（用户 2026-12-11 亲定：平台块用各平台颜色）
const SOURCE_COLOR: Record<string, string> = {
  wy: '#ec4141',
  tx: '#31c27c',
  kg: '#2ca2f9',
  kw: '#f5a623',
  mg: '#e6007e',
  qs: '#7b61ff',
  bilibili: '#fb7299',
}

function getQualityBadge(quality: string, t: (k: string) => string): { label: string, type: BadgeType } {
  switch (quality) {
    case 'master':
      return { label: t('quality_lossless_master'), type: 'vip' }
    case 'atmos_plus':
      return { label: t('quality_lossless_atmos_plus'), type: 'secondary' }
    case 'atmos':
      return { label: t('quality_lossless_atmos'), type: 'secondary' }
    case 'hires':
      return { label: t('quality_hires'), type: 'secondary' }
    case 'flac24bit':
      return { label: t('quality_lossless_24bit'), type: 'secondary' }
    case 'flac':
      return { label: t('quality_lossless'), type: 'sq' }
    case '320k':
      return { label: t('quality_high_quality'), type: 'hq' }
    case '192k':
      return { label: '192K', type: 'hq' }
    case '128k':
      return { label: '128K', type: 'tertiary' }
    default:
      return { label: quality.toUpperCase(), type: 'tertiary' }
  }
}

export default memo(() => {
  const t = useI18n()
  const playMusicInfo = usePlayMusicInfo()
  const playQuality = useSettingValue('player.playQuality')
  const fetchSourceMap = useFetchSourceText()

  const musicInfo = playMusicInfo.musicInfo
    ? 'progress' in playMusicInfo.musicInfo
      ? playMusicInfo.musicInfo.metadata.musicInfo
      : playMusicInfo.musicInfo
    : null

  // 只认当前歌曲 id 的取链信息，上一首/预载下一首的残留不显示
  const fetchSourceText = musicInfo ? (fetchSourceMap[musicInfo.id] ?? '') : ''
  const fetchPlat = fetchSourceText ? fetchSourceText.split(' ')[0] : ''
  const badgeSource = fetchPlat || (musicInfo ? musicInfo.source : '')
  const abbr = badgeSource ? (SOURCE_ABBR[badgeSource] ?? badgeSource.toUpperCase()) : ''

  const qualityBadge = useMemo(() => {
    if (!musicInfo || musicInfo.source === 'local') return null
    try {
      const quality = getPlayQuality(playQuality as LX.Quality, musicInfo as LX.Music.MusicInfoOnline)
      return getQualityBadge(quality, t)
    } catch {
      return null
    }
  }, [musicInfo, playQuality, t])

  // 徽标行定高（与 Badge 色块同口径：固定行高 + 上下 padding 各 2），
  // 无歌曲信息时也占位，避免信息块高度在取链/切歌瞬间浮动、整块上下跳。
  const rowStyle = [styles.row, { height: getFixedLineHeight(9) + 4 }]
  if (!musicInfo) return <View style={rowStyle} />

  return (
    <View style={rowStyle}>
      {fetchSourceText
        ? <>
            <Badge type="secondary" bgColor="#b22222">{fetchSourceText.split(' · ').slice(1, -1).join(' · ')}</Badge>
            <Badge type="tertiary" bgColor={SOURCE_COLOR[badgeSource]}>{abbr}</Badge>
            <Badge type="sq" bgColor="#ffa900">{(fetchSourceText.split(' · ').pop() ?? '')}</Badge>
          </>
        : <>
            <Badge type="tertiary" bgColor={SOURCE_COLOR[badgeSource]}>{abbr}</Badge>
            {qualityBadge ? <Badge type={qualityBadge.type} bgColor={qualityBadge.type === 'sq' ? '#ffa900' : qualityBadge.type === 'hq' ? '#007aff' : '#b22222'}>{qualityBadge.label}</Badge> : null}
          </>}
    </View>
  )
})

const styles = createStyle({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 10,
    marginBottom: 0,
  },
  fetchText: {
    fontSize: 11,
    color: '#999',
    marginHorizontal: 6,
  },
})
