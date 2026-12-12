import { useEffect, useRef, useState } from 'react'
import Lyric, { type Lines } from 'lrc-file-parser'
import { getPosition } from '@/plugins/player'
import playerState from '@/store/player/state'
import settingState from '@/store/setting/state'
import { audioClock } from '@/core/player/audioClock'
import LxLyricPlayer, { type LxLyricWord } from '@/plugins/lxLyricPlayer'
export type Line = Lines[number]
type PlayHook = (line: number, text: string) => void
type SetLyricHook = (lines: Lines) => void

// 逐字歌词（lxlyric）解析器：仅用于把 lxlyric 解析成「逐字时间轴」数组，
// 不依赖它内部的 ticker（项目统一由 audioClock 外推时钟驱动，保证与音频绝对同步）。
const lxLyricParser = new LxLyricPlayer()

// 逐字映射就绪钩子：setLyric 解析完逐字后触发，让组件侧刷新逐字快照（独立于行级 onSetLyric）。
const wordMapHooks: Array<() => void> = []

// 歌词 ticker 的提前量（ms）：必须与下面 lrc-file-parser 构造时的 offset 选项同值。
// ticker 内部时钟 = 音频真实位置 + LYRIC_OFFSET_MS；行级探针（verifyLyricLineSync）
// 与重锚立即落行（anchorLyric）查行时必须用同一把「ticker 时钟」（引擎时间 +
// LYRIC_OFFSET_MS），否则每个换行边界都会出现「ticker 先亮新行 → 探针按原始时间
// 判定失步 → 硬拽回旧行 → 再切回新行」的翻跳。
// 取值沿革：原 +100 是刻意的提前亮行（避免高亮看着慢半拍）。2026-12-10 AE 真机
// 实测歌词比实际出声早亮约 1 秒：AE 回报的位置领先喇叭出声约 1 秒，+100 叠加其
// 上。一度改为 -900（相对原行为净延后 1000ms），真机复测晚约 300ms；再改 -600
// （净延后 700ms）复测仍晚——录屏逐帧实测（人声起句前有停顿的两处干净样本）
// 残余滞后 280~330ms；改 -300、-150 后真机复测仍系统性晚（人声出来三四个
// 字才亮，逐字与非逐字、各首歌都一样），且逐字补偿一直停在 1000ms 与行级
// 脱节（换行后约 1 秒才扫亮）。现拉回原设计提前量 +100，逐字补偿同步到 0，
// 两套时钟绑死同改（补偿 = 100 - LYRIC_OFFSET_MS，见 playProgress）。
// 逐字歌词时钟（audioClock）的同类补偿在 playProgress 的
// LYRIC_CLOCK_COMPENSATION_MS，两处需同改。若换引擎/版本后回报的是真实出声
// 位置，把此值改回 +100 附近再微调。
export const LYRIC_OFFSET_BASE_MS = 100
export const getLyricOffsetMs = () =>
  LYRIC_OFFSET_BASE_MS + (settingState.setting['player.lyricOffset'] ?? 0)
let appliedAdjustMs = settingState.setting['player.lyricOffset'] ?? 0
export const applyLyricOffset = () => {
  const adjust = settingState.setting['player.lyricOffset'] ?? 0
  const delta = adjust - appliedAdjustMs
  appliedAdjustMs = adjust
  if (!lrcTools.lrc || delta === 0) return
  ;(lrcTools.lrc as any).offset = getLyricOffsetMs()
  if (audioClock.hasAnchor && playerState.isPlay) {
    audioClock.setAnchor(audioClock.getTime() * 1000 + delta,
      settingState.setting['player.playbackRate'], true)
  }
  void getPosition().then(p => {
    try { anchorLyric((p ?? playerState.progress.nowPlayTime) * 1000, playerState.isPlay) } catch {}
  })
}
const lrcTools = {
  isInited: false,
  lrc: null as Lyric | null,
  currentLineData: { line: 0, text: '' },
  currentLines: [] as Lines,
  playHooks: [] as PlayHook[],
  setLyricHooks: [] as SetLyricHook[],
  isPlay: false,
  isShowTranslation: false,
  isShowRoma: false,
  lyricText: '',
  translationText: '' as string | null | undefined,
  romaText: '' as string | null | undefined,
  // 与 currentLines 同序：第 i 项为第 i 行歌词的逐字时间轴；无逐字（纯 LRC）为 null。
  // 用「索引对齐」而非「时间相等」匹配，以容忍 lrc-file-parser 与 lxlyric 在 offset 处理上的微小差异。
  currentWordsByIndex: [] as Array<LxLyricWord[] | null>,
  init() {
    if (this.isInited) return
    this.isInited = true
    global.state_event.on('configUpdated', (keys: string[]) => {
      if (keys.includes('player.lyricOffset')) applyLyricOffset()
    })
    this.lrc = new Lyric({
      onPlay: this.onPlay.bind(this),
      onSetLyric: this.onSetLyric.bind(this),
      offset: getLyricOffsetMs(), // offset time(ms), default is 150 ms
    })
  },
  // 高亮最短停留（ms）：快段里一行刚亮起就被下一行顶掉时（录屏逐帧实测：
  // 一行只亮了 1 帧 / 33ms，随即双行连跳、滚动速度翻倍成重影），把下一行
  // 的显示推迟到本行亮满 300ms 再切。只对「孤立的短停留」生效：下一行自身
  // 时长 >= 600ms 时才推迟（推迟量 <= 300ms，占其时长比例小、随后自动追回）；
  // 持续快段（行行都短）不推迟，避免显示越拖越滞后。seek/重锚（force）与
  // 清行（-1）不推迟，立即落行。currentLineData 立即更新（探针以它为准，
  // 不能让探针误判失步再锚回来），只推迟 hook 的显示派发。
  displayedLine: -1,
  displayedAt: 0,
  pendingPlayTimer: null as ReturnType<typeof setTimeout> | null,
  pendingPlayLine: -1,
  pendingPlayText: '',
  dispatchPlay(line: number, text: string) {
    if (line !== this.displayedLine) {
      this.displayedLine = line
      this.displayedAt = Date.now()
    }
    for (const hook of this.playHooks) hook(line, text)
  },
  cancelPendingPlay() {
    if (this.pendingPlayTimer) {
      clearTimeout(this.pendingPlayTimer)
      this.pendingPlayTimer = null
    }
    this.pendingPlayLine = -1
    this.pendingPlayText = ''
  },
  flushPendingPlay() {
    if (!this.pendingPlayTimer) return
    const line = this.pendingPlayLine
    const text = this.pendingPlayText
    this.cancelPendingPlay()
    if (line >= 0) this.dispatchPlay(line, text)
  },
  onPlay(line: number, text: string, force = false) {
    this.currentLineData.line = line
    // console.log(line)
    this.currentLineData.text = text
    if (force || line < 0) {
      this.cancelPendingPlay()
      this.dispatchPlay(line, text)
      return
    }
    // 已有待派发的下一行：同行重复回调不提前派发；更新的行到达说明是
    // 持续快段/追赶跳行，取消待派发、直接显示最新行，不逐行补闪。
    if (this.pendingPlayTimer) {
      if (line === this.pendingPlayLine) return
      this.cancelPendingPlay()
      this.dispatchPlay(line, text)
      return
    }
    const dwell = Date.now() - this.displayedAt
    const nextLine = this.currentLines[line + 1]
    const lineDuration = nextLine ? nextLine.time - (this.currentLines[line]?.time ?? 0) : Infinity
    if (this.displayedLine >= 0 && line === this.displayedLine + 1 &&
      dwell < 300 && lineDuration >= 600) {
      this.pendingPlayLine = line
      this.pendingPlayText = text
      this.pendingPlayTimer = setTimeout(() => {
        this.pendingPlayTimer = null
        const pendingLine = this.pendingPlayLine
        const pendingText = this.pendingPlayText
        this.pendingPlayLine = -1
        this.pendingPlayText = ''
        // 期间 currentLineData 已被更新的行覆盖时不回派旧行
        if (pendingLine >= 0 && this.currentLineData.line === pendingLine) {
          this.dispatchPlay(pendingLine, pendingText)
        }
      }, 300 - dwell)
      return
    }
    this.dispatchPlay(line, text)
  },
  onSetLyric(lines: Lines) {
    this.currentLines = lines
    this.cancelPendingPlay()
    this.displayedLine = -1
    this.displayedAt = 0
    this.currentLineData.line = 0
    this.currentLineData.text = ''
    for (const hook of this.playHooks) hook(-1, '')
    for (const hook of this.setLyricHooks) hook(lines)
  },
  addPlayHook(hook: PlayHook) {
    this.playHooks.push(hook)
    hook(this.currentLineData.line, this.currentLineData.text)
  },
  removePlayHook(hook: PlayHook) {
    this.playHooks.splice(this.playHooks.indexOf(hook), 1)
  },
  addSetLyricHook(hook: SetLyricHook) {
    this.setLyricHooks.push(hook)
    hook(this.currentLines)
  },
  removeSetLyricHook(hook: SetLyricHook) {
    this.setLyricHooks.splice(this.setLyricHooks.indexOf(hook), 1)
  },
  setLyric() {
    const extendedLyrics = [] as string[]
    if (this.isShowTranslation && this.translationText) extendedLyrics.push(this.translationText)
    if (this.isShowRoma && this.romaText) extendedLyrics.push(this.romaText)
    this.lrc!.setLyric(this.lyricText, extendedLyrics)
  },
}

export const init = async() => {
  lrcTools.init()
}

// 把 lxlyric（逐字歌词）解析成与 currentLines 同序的「逐字时间轴」数组。
// 仅做纯解析，不启动 LxLyricPlayer 内部 ticker（时钟由 audioClock 统一外推）。
// 采用「时间就近匹配」对齐到 lrc-file-parser 的当前行，容忍两者在 offset 处理上的微小差异。
let lastWordsLyricText = ''
const buildWordsMap = (lxlrc?: string | null) => {
  const text = lxlrc ?? ''
  if (text === lastWordsLyricText) return
  lastWordsLyricText = text
  const arr: Array<LxLyricWord[] | null> = []
  const lyricLines = lrcTools.currentLines
  if (lxlrc && lyricLines.length) {
    try {
      lxLyricParser.setLyric(lxlrc)
      const lxLines = lxLyricParser.lines
      const used = new Array(lxLines.length).fill(false)
      for (let i = 0; i < lyricLines.length; i++) {
        const t = lyricLines[i].time
        let best = -1
        let bestDiff = Infinity
        for (let j = 0; j < lxLines.length; j++) {
          if (used[j]) continue
          const diff = Math.abs(lxLines[j].time - t)
          if (diff < bestDiff) { bestDiff = diff; best = j }
        }
        if (best >= 0 && bestDiff <= 300 && lxLines[best].words?.length) {
          used[best] = true
          arr[i] = lxLines[best].words
        } else {
          arr[i] = null
        }
      }
    } catch {}
  }
  lrcTools.currentWordsByIndex = arr
  // 通知组件侧刷新逐字快照（独立于行级 onSetLyric，便于控制触发时机）。
  for (const hook of wordMapHooks) hook()
}

/**
 * 计算某行在某「相对行起点的已播放毫秒」下的逐字高亮状态。
 * 返回当前正演唱的字索引与进度（0~1）。无逐字时返回 { index: -1, progress: 0 }。
 */
export const getWordState = (
  words: LxLyricWord[] | undefined,
  elapsed: number,
): { index: number, progress: number } => {
  if (!words?.length) return { index: -1, progress: 0 }
  if (elapsed < 0) return { index: -1, progress: 0 }
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    if (elapsed < w.startTime) return { index: Math.max(i - 1, -1), progress: 1 }
    if (elapsed <= w.startTime + w.duration) {
      const progress = w.duration > 0 ? Math.min(Math.max((elapsed - w.startTime) / w.duration, 0), 1) : 1
      return { index: i, progress }
    }
  }
  return { index: words.length - 1, progress: 1 }
}

// 词曲版权 credits 行过滤：带「标签+冒号」的署名行不参与滚动/高亮，
// 否则整屏大半是 credits、正文被顶偏，同 timestamp 多行署名还白占行高。
// 只删标签行不删无标签正文；解析前对四份文本同删，保证行号/翻译/逐字对齐。
const CREDITS_LINE_RE = /^\s*(\[[0-9:.]+\]\s*)*(作词|作曲|编曲|制作人?|监制|演唱|词|曲|版权|发行|出品|混音|录音|母带|和声|Lyrics?|Music|Composer|Arranger|Producer|Written by|Composed by)\s*[:：]/i
const stripCreditsLines = (text?: string | null): string | undefined => {
  if (!text) return text ?? undefined
  return text.split('\n').filter(line => !CREDITS_LINE_RE.test(line)).join('\n')
}

export const setLyric = (lyric: string, translation?: string, romalrc?: string, lxLyric?: string | null) => {
  lyric = stripCreditsLines(lyric) ?? ''
  translation = stripCreditsLines(translation)
  romalrc = stripCreditsLines(romalrc)
  lxLyric = stripCreditsLines(lxLyric)
  // 切歌判定：新歌词文本与上一首不同 → 这是切歌（新歌的 LRC），不是同首歌词刷新。
  // 必须在覆盖 lyricText 之前取旧值。
  const isNewLyric = lyric !== lrcTools.lyricText
  // 切歌时先停掉旧 ticker：否则旧 ticker 会拿旧位置继续推进、把新歌词锚到旧行。
  if (isNewLyric) {
    try { lrcTools.lrc!.pause() } catch {}
  }
  // 歌词就绪后立即用【引擎实时位置】重锚时钟，避免“进度条已跳到记忆位置、
  // 歌词却停在顶部/第 0 行”的错位（尤其“杀死后台再点击播放”的记忆恢复场景：
  // 歌词异步加载后才就绪）。
  // 必须用 getPosition() 实时值，绝不能改用 store 的 nowPlayTime——后者在切歌/恢复瞬间
  // 常残留上一首或旧进度，会把歌词锚到错误位置（高亮行整体错位，回归 bug）。
  // ——但切歌（新歌词）除外：此时引擎还在放上一首，getPosition() 读到的是上一首的位置
  // （02:35），nowPlayTime 也可能还没清零，两者都是旧值，绝不能拿它们锚新歌词；
  // 新歌词先锚到 0，引擎真正起播新歌时 playing 事件 / 慢校准会重锚到真实位置。
  // 无论暂停还是播放都重锚：暂停态下用户也可能刚切歌/seek，歌词仍需立即对齐。
  const wasPlaying = lrcTools.isPlay
  lrcTools.isPlay = false
  // 同文本重复 setLyric（同一首歌的歌词分片二次到达：lrc 先到、逐字/翻译后到）：
  // 文本与翻译/罗马参数都未变时解析结果必然相同，跳过 lrcTools.setLyric() 重解析。
  // 重解析会先经 onSetLyric 发 -1 清行（高亮整行熄灭约一拍才随异步重锚恢复），且
  // currentLines 换新数组引发歌词列表重挂与行高缓存 reset（真机实锤的周期性闪烁）。
  // 逐字表仍照常重建（二次到达的载荷常正是逐字数据），重锚也照常走下方流程；
  // 翻译/罗马开关走 toggleTranslation/toggleRoma 直调 lrcTools.setLyric()，不受影响。
  const isSameTextRefresh = !isNewLyric && translation === lrcTools.translationText && romalrc === lrcTools.romaText
  lrcTools.lyricText = lyric
  lrcTools.translationText = translation
  lrcTools.romaText = romalrc
  // 先让 lrc-file-parser 解析出行（写入 currentLines），再据此把逐字时间轴按索引对齐，
  // 最后触发逐字钩子刷新组件侧快照。
  if (!isSameTextRefresh) lrcTools.setLyric()
  buildWordsMap(lxLyric)
  if (isNewLyric) {
    // 新歌词（切歌）：直接锚到 0，不读引擎位置（旧值）。解析时 onSetLyric 已把当前行
    // 清到 0 并通知 UI（playHooks(-1, '')），旧行高亮同步清掉，不会双高亮。
    // 随后 core 层 play() / 引擎 playing 事件会按新歌真实位置重锚。
    const isPlayingNow = playerState.isPlay || wasPlaying
    // 切歌锚 0 不立即亮行：引擎还没起播，先亮第一行再被真实位置拽回，
    // 就是切歌开头来回亮一句。等 playing/探针按真实位置亮。
    try { anchorLyric(0, isPlayingNow, true) } catch {}
    return
  }
  void getPosition()
    .then((position) => {
      // 切歌/恢复瞬间用【引擎实时位置】重锚（≈上游 setLyric → syncLyricPosition(true, true)）：
      // 播放中重启 ticker 从该位置继续推进，暂停中只落行不推进。
      // 启动恢复/恢复起播窗口内引擎尚在占位轨或未完成落点（position <= 1）而进度已指向记忆位置
      // （progressPosition >= 2）时，以记忆进度重锚，避免把刚恢复的歌词打回第 0 行。
      const progressPosition = Math.max(playerState.progress.nowPlayTime, 0)
      let targetPosition = position || 0
      if (progressPosition <= 1) {
        if (targetPosition > 5) targetPosition = progressPosition
      } else if (targetPosition <= 1 && progressPosition >= 2) {
        targetPosition = progressPosition
      }
      const isPlayingNow = playerState.isPlay || lrcTools.isPlay || wasPlaying
      try { anchorLyric(targetPosition * 1000, isPlayingNow) } catch {}
    })
    .catch(() => {
      lrcTools.isPlay = playerState.isPlay || wasPlaying
    })
}
export const setPlaybackRate = (playbackRate: number) => {
  lrcTools.lrc!.setPlaybackRate(playbackRate)
}
export const toggleTranslation = (isShow: boolean) => {
  lrcTools.isShowTranslation = isShow
  if (!lrcTools.lyricText) return
  lrcTools.setLyric()
}
export const toggleRoma = (isShow: boolean) => {
  lrcTools.isShowRoma = isShow
  if (!lrcTools.lyricText) return
  lrcTools.setLyric()
}
export const play = (time?: number) => {
  // 对齐上游 core/lyric.ts play()：lrc.play(引擎绝对时间) 启动歌词引擎【内部 ticker】，
  // 由它按自身时钟（锚点 + playbackRate 外推 + 逐行漂移补偿）推进行高亮；
  // 音频位置变化（seek 落点出声 / 暂停恢复 / 缓冲恢复）时由引擎 playing 事件
  // （controller：state playing → app_event.play）重新以引擎绝对时间重锚，
  // 与上游 onPlaying → lrc.play(currentTime) 完全同构。
  // 此前这里 play 后立即 pause 杀掉 ticker，行级只能靠 playProgress 的 rAF
  // 每帧前向推进 + 轮询行同步驱动——那些是对「无事件驱动」架构打的补丁，
  // 且重锚永远滞后轮询周期（seek 后歌词不同步的根源之一）。
  // 调用方统一传入【毫秒】（lrc-file-parser 的语义）。
  lrcTools.isPlay = true
  lrcTools.lrc!.play(time ?? 0)
}
export const pause = () => {
  // console.log('pause')
  lrcTools.isPlay = false
  lrcTools.lrc!.pause()
  // 暂停时把最短停留待派发的行立即显示，不让高亮停在上一行
  lrcTools.flushPendingPlay()
}

/**
 * 二分查找当前时间（ms）对应的歌词行索引。
 * 返回「最后一个 time <= 当前时间」的行：
 * - 时间恰为某行起点时，立即亮起该行（不再滞后一行）；
 * - 早于首行返回 0，晚于末行返回最后一行，空列表返回 -1。
 * 相较原线性扫描，把 80ms 重锚热路径从 O(n) 降为 O(log n)，
 * 并修复原 `time <= lines[i].time 减一` 导致的整拍边界高亮滞后问题。
 * lines 需按 time 升序（lrc-file-parser 已保证）。
 */
export const findLineIndexByTime = (lines: Lines, time: number): number => {
  const length = lines.length
  if (!length) return -1
  if (time <= lines[0].time) return 0
  let low = 0
  let high = length - 1
  while (low < high) {
    const mid = (low + high) >>> 1
    if (lines[mid].time <= time) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return lines[low].time > time ? low - 1 : low
}

/**
 * 同 timestamp 行去重：把查行结果收敛到该 timestamp 组的最后一行。
 * findLineIndexByTime 本就返回「最后一个 time <= 查询时间」的行（组内最后一行），
 * 这里再显式收一遍，保证锚点/探针永远只亮组内唯一一行：切歌开头若多行署名行同
 * timestamp，绝不因边界取整落到组内非最后一行、让上一行残留高亮。
 * 与歌词 ticker 一致（ticker 内部时钟 +LYRIC_OFFSET_MS，同样落到组内最后一行）。
 */
const dedupeSameTimestampLine = (lines: Lines, idx: number): number => {
  if (idx < 0 || idx >= lines.length) return idx
  const t = lines[idx].time
  let i = idx
  while (i + 1 < lines.length && lines[i + 1].time === t) i++
  return i
}

/**
 * 根据时间（ms）获取当前应高亮的歌词行文本。
 * 用于后台定时器在 JS 歌词 ticker 被节流时继续刷新 NowPlaying 歌词。
 */
export const getLyricLineTextByTime = (time: number): string => {
  const lines = lrcTools.currentLines
  if (!lines.length) return ''
  const index = findLineIndexByTime(lines, time)
  if (index < 0) return ''
  return lines[index]?.text ?? ''
}

/**
 * 当前歌词时间轴副本（time 单位 ms）：交给原生 NSTimer 驱动控制中心歌词。
 * 原生侧按时间二分查行，直接写 MPNowPlayingInfoCenter，不经过 JS 定时器。
 */
export const getCurrentLyricLines = (): Array<{ time: number, text: string }> => {
  return lrcTools.currentLines.map(l => ({ time: l.time, text: l.text }))
}

/**
 * 把歌词重锚到给定音频位置（ms），播放中时【重启内部 ticker】从该位置继续推进，
 * 暂停中则只落行不推进——与上游 core/lyric.ts 的 syncLyricPosition 完全同构
 * （lrc.play(time); if (!playing) lrc.pause()）。
 * 用于歌词就绪重锚（setLyric）、歌词页可见性恢复等「以引擎时间为准重新出发」的场景；
 * seek 落点的重锚走 app_event.play（core/lyric.play），不经过这里。
 */
export const anchorLyric = (timeMs: number, isPlaying: boolean, suppressImmediateLine = false) => {
  lrcTools.lrc!.play(timeMs)
  if (!isPlaying) lrcTools.lrc!.pause()
  lrcTools.isPlay = isPlaying
  // 立即把 UI 行切到目标时间对应的行：lrc.play 的 onPlay 回调可能要等下一个 tick，
  // 触摸跟随（点歌词/拖进度条）时要立刻看到目标行、旧行立即失活，不能等。
  // 直接按时间二分查行并触发 onPlay；ticker 随后也会为同一行发一次 onPlay，
  // useLrcPlay 的去重会跳过，不会重复渲染。
  // 查行必须用 ticker 时钟（目标时间 + LYRIC_OFFSET_MS）：lrc.play 启动的 ticker
  // 内部时钟比音频快 LYRIC_OFFSET_MS；用原始时间查会在换行边界前 100ms 内查到旧行，
  // 与 ticker 随后发的新行打架，造成翻跳。锚点目标本身（lrc.play 的入参）仍是原始时间，不变。
  try {
    const lines = lrcTools.currentLines
    if (lines.length) {
      const idx = dedupeSameTimestampLine(lines, findLineIndexByTime(lines, timeMs + getLyricOffsetMs()))
      if (idx >= 0 && !suppressImmediateLine) lrcTools.onPlay(idx, lines[idx]?.text ?? '', true)
    }
  } catch {}
}

/**
 * 行级同步自愈探针：用引擎绝对时间推导「应有行」，与歌词引擎当前行不一致即视为失步，
 * 立即以引擎时间重锚（重启内部 ticker），返回是否发生了纠正。
 *
 * 为什么必须有这道网：上游桌面版行级重锚的最终保证是 HTMLMediaElement 的引擎级契约
 * 「seek 完成后必发 playing → lrc.play(currentTime)」，事件永不丢失；我们的引擎没有
 * 这个保证——AVPlayer 对不引起状态变化的 seek 完全不发事件，且任一引擎的 playing
 * 事件都可能被 syncFromEngine 的状态查询守卫（快照恰逢微卡顿 re-buffering）丢弃。
 * 事件驱动重锚一旦全部落空，行级 ticker 会永久冻在旧行而音频照常出声（真机实锤的
 * 「快进/快退后歌词与音频一直不同步」）。本探针是事件驱动架构下的兜底网：调用方
 * （慢校准 tick / 4Hz 快路径）保证仅在「引擎确认 playing、非缓冲、非 seek 生效窗口、
 * 非进度拖动」时调用，事件正常时行号恒一致（零开销二分比对），事件丢失时 ≤1 个
 * 校准周期内自愈。
 * 首行前的 -1 态（解析器对前奏的表示）与期望行 0 视为一致，避免整段前奏被误判失步。
 */
export const verifyLyricLineSync = (engineTimeMs: number): boolean => {
  const lines = lrcTools.currentLines
  if (!lines.length) return false
  // 必须按 ticker 时钟（引擎时间 + LYRIC_OFFSET_MS）推导应有行：ticker 本身就比音频
  // 早 LYRIC_OFFSET_MS 亮行；用原始引擎时间查会在每个换行边界前 100ms 内误判失步，
  // 把行硬拽回旧行，造成「新行 → 旧行 → 新行」的翻跳。
  const expected = dedupeSameTimestampLine(lines, findLineIndexByTime(lines, engineTimeMs + getLyricOffsetMs()))
  const actual = lrcTools.currentLineData.line
  if (expected === actual) return false
  if (expected === 0 && actual < 0) return false
  // 边界迟滞：ticker 已亮新行、探针按引擎时间算还差一点没到界（400ms 内）时
  // 不把行拽回旧行。引擎采样与 ticker 时钟在换行边界附近来回跨界，会造成
  // 「新行→旧行→新行」翻跳（真机录屏 4.43/4.47/4.53s 三连跳实证）。
  if (expected === actual - 1 && lines[actual] &&
    lines[actual].time - (engineTimeMs + getLyricOffsetMs()) < 400) return false
  // 引擎在出声（调用方守卫），重锚并让 ticker 从引擎真实位置继续推进
  anchorLyric(engineTimeMs, true)
  return true
}

// 逐行歌词 play hook：iOS 无原生 LyricModule，蓝牙歌词 / 网络歌词改用此 JS 引擎钩子驱动。
export const addPlayHook = (hook: PlayHook) => { lrcTools.addPlayHook(hook) }
export const removePlayHook = (hook: PlayHook) => { lrcTools.removePlayHook(hook) }

// 参考 Q-1515/lx-music-mobile ios-adaptation：注册逐行播放钩子并返回取消函数。
export const onLyricPlay = (hook: PlayHook) => {
  lrcTools.addPlayHook(hook)
  return () => {
    lrcTools.removePlayHook(hook)
  }
}

// on lyric play hook
export const useLrcPlay = (autoUpdate = true) => {
  // 注意：初值必须是 currentLineData 的【副本】，绝不能直接引用这个可变对象。
  // 因为 lrcTools.onPlay 会先改写 currentLineData.line/text 再回调 playCallback，
  // 若 lrcInfo 初值就是该共享对象，prev 永远等 line，setLrcInfo 返回同一引用会导致
  // React 跳过重渲染，表现为歌词高亮整段卡死（播放不前进、点击不跟随）。
  const [lrcInfo, setLrcInfo] = useState(() => ({
    line: lrcTools.currentLineData.line,
    text: lrcTools.currentLineData.text,
  }))
  // 行级重锚（引擎事件 / seek 落点）会以同值回弹 onPlay（即使行未变），用 ref 记录上次值，
  // 行/文案未变时跳过重渲染，避免歌词 FlatList 空转。
  const lastLrcRef = useRef({ line: -1, text: '' })
  useEffect(() => {
    if (!autoUpdate) return
    const setLrcCallback: SetLyricHook = () => {
      lastLrcRef.current = { line: -1, text: '' }
      // 新歌词就绪时先清高亮（无行高亮），不要默认亮第 0 行：切歌开头若第 0 行只是
      // 署名行、锚点实际落在同 timestamp 组的后一行，先亮第 0 行会造成开头两行同时亮；
      // 锚点（anchorLyric）随后立即把正确行亮起。-1 与 0 在探针里视为一致，不会误判失步。
      setLrcInfo({ line: -1, text: '' })
    }
    const playCallback: PlayHook = (line, text) => {
      // 行未变化（仅进度重锚回弹）时跳过，避免每拍重渲染整张歌词列表。
      if (lastLrcRef.current.line === line && lastLrcRef.current.text === text) return
      lastLrcRef.current = { line, text }
      // 生成新对象，确保 React 在跨行时重新渲染高亮行。
      setLrcInfo({ line, text })
    }
    lrcTools.addSetLyricHook(setLrcCallback)
    lrcTools.addPlayHook(playCallback)
    setLrcInfo({
      line: lrcTools.currentLineData.line,
      text: lrcTools.currentLineData.text,
    })
    return () => {
      lrcTools.removeSetLyricHook(setLrcCallback)
      lrcTools.removePlayHook(playCallback)
    }
  }, [autoUpdate])

  return lrcInfo
}

// on lyric set hook
export const useLrcSet = () => {
  const [lines, setLines] = useState<Lines>(lrcTools.currentLines)
  useEffect(() => {
    const callback = (lines: Lines) => {
      setLines(lines)
    }
    lrcTools.addSetLyricHook(callback)
    return () => {
      lrcTools.removeSetLyricHook(callback)
    }
  }, [])

  return lines
}

// 逐字映射 hook：歌词（含逐字）就绪时返回最新「与行同序的逐字数组」快照。
export const useLrcWordsMap = () => {
  const [wordsByIndex, setWordsByIndex] = useState<ReadonlyArray<LxLyricWord[] | null>>(lrcTools.currentWordsByIndex)
  useEffect(() => {
    const callback = () => {
      setWordsByIndex(lrcTools.currentWordsByIndex)
    }
    wordMapHooks.push(callback)
    return () => {
      const idx = wordMapHooks.indexOf(callback)
      if (idx >= 0) wordMapHooks.splice(idx, 1)
    }
  }, [])

  return wordsByIndex
}
