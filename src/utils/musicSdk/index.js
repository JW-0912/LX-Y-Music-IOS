import kw from './kw'
import kg from './kg'
import tx from './tx'
import wy from './wy'
import mg from './mg'
import bilibili from './bilibili'
import git from './git'
import qishui from './qishui'
// import yt from './yt'
import { supportQuality } from './api-source'

const sources = {
  sources: [
    {
      name: '酷我音乐',
      id: 'kw',
    },
    {
      name: '酷狗音乐',
      id: 'kg',
    },
    {
      name: 'QQ音乐',
      id: 'tx',
    },
    {
      name: '网易音乐',
      id: 'wy',
    },
    {
      name: '咪咕音乐',
      id: 'mg',
    },
    {
      name: '哔哩哔哩',
      id: 'bilibili',
    },
    // 已下线的平台入口（用户要求移除，2026-10-16）：git = Gitcode、qs = 汽水音乐。
    // 从本枚举数组里拿掉后，所有「平台入口」自动消失：推荐页平台按钮、歌单页平台胶囊、
    // 榜单页、搜索/热搜平台、搜索设置「启用搜索平台」、列表设置「推荐页平台按钮排序」。
    // SDK 与 registry（git, / qs: qishui,）保留：老歌单、老链接里的歌仍能取链播放 ——
    // 播放取链走 musicSdk[source]，与本枚举数组无关。
    // {
    //   name: 'Gitcode',
    //   id: 'git',
    // },
    // {
    //   name: '汽水音乐',
    //   id: 'qs',
    // },
    // {
    //   name: 'YouTube',
    //   id: 'yt',
    // },
  ],
  kw,
  kg,
  tx,
  wy,
  mg,
  bilibili,
  git,
  qs: qishui,
  // yt,
}

const musicSdk = {
  ...sources,
  supportQuality,
}

export default musicSdk

export const init = () => {
  const tasks = []
  for (let source of sources.sources) {
    let sm = sources[source.id]
    sm && sm.init && tasks.push(sm.init())
  }
  return Promise.all(tasks)
}

// 给单平台搜索加超时兜底：部分平台的搜索请求没有内置 timeout，挂起时
// Promise.all 永远不 settle，会连带卡死依赖 searchMusic 的跨平台匹配
// （歌单/排行榜封面逐首匹配、播放匹配等）。超时后按失败处理（返回 null）。
const withSearchTimeout = (promise, ms = 10000) => {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    promise.then(
      (v) => { clearTimeout(timer); resolve(v) },
      () => { clearTimeout(timer); resolve(null) },
    )
  })
}

export const searchMusic = async({ name, singer, source: s, limit = 25 }) => {
  const trimStr = (str) => (typeof str == 'string' ? str.trim() : str)
  const musicName = trimStr(name)
  const tasks = []
  const excludeSource = ['xm', 'git', 'bilibili']
  for (const source of sources.sources) {
    if (!sources[source.id].musicSearch || source.id == s || excludeSource.includes(source.id)) { continue }
    tasks.push(
      withSearchTimeout(
        sources[source.id].musicSearch.search(`${musicName} ${singer || ''}`.trim(), 1, limit),
      ),
    )
  }
  return (await Promise.all(tasks)).filter((s) => s)
}

export const findMusic = async(musicInfo) => {
  const { name, singer, albumName, interval, source: s, targetName, targetSinger } = musicInfo
  console.log('[在线匹配] ========== 开始匹配 ==========')
  console.log(`[在线匹配] 输入信息: 歌名="${name}", 歌手="${singer}", 专辑="${albumName}", 时长="${interval}", 来源="${s}"`)

  const lists = await searchMusic({ name, singer, source: s, limit: 25 })
  console.log(`[在线匹配] 搜索返回 ${lists.length} 个平台的结果`)

  // 显示搜索结果详情
  lists.forEach(source => {
    console.log(`[在线匹配] [${source.source}] 返回 ${source.list.length} 条结果`)
    source.list.slice(0, 5).forEach((item, i) => {
      console.log(`[在线匹配]   ${i + 1}. "${item.name}" - "${item.singer}" (${item.interval || '未知'})`)
    })
  })

  const singersRxp = /、|&|;|；|\/|,|，|\|/
  const sortSingle = (singer) =>
    singersRxp.test(singer)
      ? singer
        .split(singersRxp)
        .sort((a, b) => a.localeCompare(b))
        .join('、')
      : singer || ''
  const sortMusic = (arr, callback) => {
    const tempResult = []
    for (let i = arr.length - 1; i > -1; i--) {
      const item = arr[i]
      if (callback(item)) {
        delete item.fSinger
        delete item.fMusicName
        delete item.fAlbumName
        delete item.fInterval
        tempResult.push(item)
        arr.splice(i, 1)
      }
    }
    tempResult.reverse()
    return tempResult
  }
  const getIntv = (interval) => {
    if (!interval) return 0
    let intvArr = interval.split(':')
    let intv = 0
    let unit = 1
    while (intvArr.length) {
      intv += parseInt(intvArr.pop()) * unit
      unit *= 60
    }
    return intv
  }
  const trimStr = (str) => (typeof str == 'string' ? str.trim() : str || '')
  const filterStr = (str) =>
    typeof str == 'string'
      ? str.replace(/\s|'|\.|,|，|&|"|、|\(|\)|（|）|`|~|-|<|>|\||\/|\]|\[|!|！/g, '')
      : String(str || '')
  // Live 版允许（用户 2026-12-11 亲定）：同歌手演唱的 Live/现场版同名歌可认，
  // 匹配时去掉 live/现场版标记再比歌名；歌手仍必须精准一致。
  const stripLive = (str) => String(str || '').replace(/\(?live\)?|现场版?|演唱会版?/gi, '')
  const fMusicName = filterStr(stripLive(name)).toLowerCase()
  const fSinger = filterStr(sortSingle(singer)).toLowerCase()
  const fAlbumName = filterStr(albumName).toLowerCase()
  const fInterval = getIntv(interval)
  console.log(`[在线匹配] 清理后: 歌名="${fMusicName}", 歌手="${fSinger}", 专辑="${fAlbumName}", 时长=${fInterval}`)

  // 版本感知（2026-12-31）：目标本身是 Live/现场版时，候选必须带 Live 证据，
  // 录音室版无论时长多接近都拒（旧闸抹掉 Live 标记后靠时长挡，接近就顶替）；
  // Live 对 Live 时长放宽（掌声/talking/剪辑差异），录音室对录音室仍 ≤3 秒。
  const liveRxp = /live|现场|演唱会/i
  const targetIsLive = liveRxp.test(targetName || name || '') || liveRxp.test(albumName || '')
  const isEqualsInterval = (intv, itemIsLive) => {
    if (!fInterval || !intv) return true
    if (targetIsLive && itemIsLive) return Math.abs(fInterval - intv) <= Math.max(15, fInterval * 0.05)
    return Math.abs(fInterval - intv) <= 3
  }
  const isIncludesName = (name) => fMusicName.includes(name) || name.includes(fMusicName)
  // 精准歌手匹配（用户 2026-12-11 亲定）：歌手必须完全一致，或多歌手时
  // 至少一位完全一致；不再用子串包含凑合（会把同名翻唱/他人版本认成原唱）。
  // 别名键须与 filterStr 清理后的形态一致（去空格/连字符/点、全小写），
  // 如 A-Lin -> alin、Jay Chou -> jaychou、G.E.M. -> gem。
  const SINGER_ALIAS = { alin: '黄丽玲', jaychou: '周杰伦', jolintsai: '蔡依林', easonchan: '陈奕迅', gem: '邓紫棋', jjlin: '林俊杰', leehomwang: '王力宏', stefaniesun: '孙燕姿', mayday: '五月天', sodagreen: '苏打绿', khalilfong: '方大同', davidtao: '陶喆', amei: '张惠妹', rainieyang: '杨丞琳', cyndiwang: '王心凌', angelachang: '张韶涵', fishleong: '梁静茹', tanyachua: '蔡健雅', ayue: '张震岳' }
  const canonSinger = (n) => SINGER_ALIAS[n] ?? n
  const singerSet = (str) => {
    const raw = String(str || '')
    let parts = raw.split(singersRxp)
    // 空格分隔的中文多歌手（如「林俊杰 胡彦斌」无顿号）：每段都是 2-4 字中文名才拆，
    // 英文名含空格不拆，避免把一个人拆成两个。
    if (parts.length == 1 && raw.includes(' ')) {
      const tokens = raw.trim().split(/\s+/)
      if (tokens.length > 1 && tokens.every(t => /^[\u4e00-\u9fa5]{2,4}$/.test(t))) parts = tokens
    }
    return new Set(parts.map(x => canonSinger(filterStr(x).toLowerCase())).filter(Boolean))
  }
  const targetSingers = singerSet(targetSinger || singer)
  const isIncludesSinger = (itemSinger) => {
    if (!targetSingers.size) return true
    const set = singerSet(itemSinger)
    // 双人/多人目标必须全对上（旧「至少一位」会放进独唱版顶替双人 Live）；
    // 单歌手目标即全等。翻唱目标歌手是翻唱者本人，原唱单独出现即拒。
    return [...targetSingers].every(x => set.has(x))
  }
  const isEqualsAlbum = (album) => (fAlbumName ? fAlbumName == album : true)

  const result = lists
    .map((source) => {
      // 优先级1：歌名完全相等 + 歌手包含
      for (const item of source.list) {
        item.name = trimStr(item.name)
        item.singer = trimStr(item.singer)
        item.fSinger = filterStr(sortSingle(item.singer).toLowerCase())
        item.fMusicName = filterStr(stripLive(String(item.name ?? '')).toLowerCase())
        item.fAlbumName = filterStr(String(item.albumName ?? '').toLowerCase())
        item.fInterval = getIntv(item.interval)

        const isLiveItem = liveRxp.test(item.name || '') || liveRxp.test(item.albumName || '')
        if (targetIsLive && !isLiveItem) {
          item.name = null
          continue
        }
        if (!isEqualsInterval(item.fInterval, isLiveItem)) {
          item.name = null
          continue
        }
        if (item.fMusicName == fMusicName && isIncludesSinger(item.singer)) {
          return item
        }
      }
      // 优先级2：歌手完全相等 + 歌名包含
      for (const item of source.list) {
        if (item.name == null) continue
        if (isIncludesSinger(item.singer) && item.fMusicName == fMusicName) {
          return item
        }
      }
      // 优先级3：专辑相等 + 歌手包含 + 歌名包含
      for (const item of source.list) {
        if (item.name == null) continue
        if (
          isEqualsAlbum(item.fAlbumName) &&
          isIncludesSinger(item.singer) &&
          item.fMusicName == fMusicName
        ) {
          return item
        }
      }
      // 不再兜底到「歌名相等但歌手不对」或第一个结果：那会播成翻唱/他人版本
      // （用户 2026-12-11 实测不是原唱）。宁可换源失败，也不播错人。
      return null
    })
    .filter((s) => s)

  // 输出匹配结果日志
  console.log('[在线匹配] ========== 匹配结果 ==========')
  if (result.length > 0) {
    console.log(`[在线匹配] 找到 ${result.length} 个匹配结果`)
    result.forEach((item, i) => {
      console.log(`[在线匹配]   ${i + 1}. ${item.source} - "${item.name}" - "${item.singer}" (${item.interval || '未知'})`)
    })
  } else {
    console.log('[在线匹配] 未找到匹配结果')
    console.log('[在线匹配] 失败原因分析:')
    console.log(`[在线匹配]   - 本地歌名: "${name}"`)
    console.log(`[在线匹配]   - 本地歌手: "${singer || '空'}"`)
    console.log(`[在线匹配]   - 本地专辑: "${albumName || '空'}"`)
    console.log(`[在线匹配]   - 本地时长: "${interval || '空'}"`)
    console.log('[在线匹配]   - 搜索结果中没有完全匹配的歌曲')
  }

  const newResult = []
  if (result.length) {
    newResult.push(
      ...sortMusic(
        result,
        (item) =>
          item.fSinger == fSinger && item.fMusicName == fMusicName && item.interval == interval,
      ),
    )
    newResult.push(
      ...sortMusic(
        result,
        (item) =>
          item.fMusicName == fMusicName && item.fSinger == fSinger && item.fAlbumName == fAlbumName,
      ),
    )
    newResult.push(
      ...sortMusic(result, (item) => item.fSinger == fSinger && item.fMusicName == fMusicName),
    )
    newResult.push(
      ...sortMusic(result, (item) => item.fMusicName == fMusicName && item.interval == interval),
    )
    newResult.push(
      ...sortMusic(result, (item) => item.fSinger == fSinger && item.interval == interval),
    )
    newResult.push(...sortMusic(result, (item) => item.interval == interval))
    newResult.push(...sortMusic(result, (item) => item.fMusicName == fMusicName))
    newResult.push(...sortMusic(result, (item) => item.fSinger == fSinger))
    newResult.push(...sortMusic(result, (item) => item.fAlbumName == fAlbumName))
    for (const item of result) {
      delete item.fSinger
      delete item.fMusicName
      delete item.fAlbumName
      delete item.fInterval
    }
    newResult.push(...result)
  }
  // log.info(newResult)
  return newResult
}
