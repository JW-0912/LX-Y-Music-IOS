import { aesEncryptSync, AES_MODE, rsaEncryptSync, RSA_PADDING } from '@/utils/nativeModules/crypto'
import { stringMd5 } from 'react-native-quick-md5'
import BackgroundTimer from 'react-native-background-timer'
import { fetchData } from '@/core/init/userApi/request'
import { upgradeWyHttps } from '@/utils/common'

type ApiAction = 'init' | 'request' | 'cancelRequest' | 'response' | 'showUpdateAlert' | 'log'

export interface FallbackScriptEvent {
  action: ApiAction
  data?: any
  type?: 'log' | 'info' | 'warn' | 'error'
  log?: string
}

export interface ScriptInfo {
  id: string
  name: string
  description: string
  version: string
  author: string
  homepage: string
  script: string
}

type ScriptRequestHandler = (event: { source: LX.Source, action: string, info: any }) => any
type Listener = (event: FallbackScriptEvent) => void

const listeners = new Set<Listener>()

const KEY_PREFIX = {
  publicKeyStart: '-----BEGIN PUBLIC KEY-----',
  publicKeyEnd: '-----END PUBLIC KEY-----',
}

const EVENT_NAMES = {
  request: 'request',
  inited: 'inited',
  updateAlert: 'updateAlert',
} as const

const allSources = ['kw', 'kg', 'tx', 'wy', 'mg', 'local'] as const
const supportQualitys: Record<string, LX.Quality[]> = {
  kw: ['128k', '320k', 'flac', 'flac24bit'] as LX.Quality[],
  kg: ['128k', '320k', 'flac', 'flac24bit'] as LX.Quality[],
  tx: ['128k', '320k', 'flac', 'flac24bit'] as LX.Quality[],
  wy: ['128k', '320k', 'flac', 'flac24bit'] as LX.Quality[],
  mg: ['128k', '320k', 'flac', 'flac24bit'] as LX.Quality[],
  local: [],
}
const supportActions: Record<string, LX.UserApi.UserApiSourceInfoActions[]> = {
  kw: ['musicUrl'],
  kg: ['musicUrl'],
  tx: ['musicUrl'],
  wy: ['musicUrl'],
  mg: ['musicUrl'],
  xm: ['musicUrl'],
  local: ['musicUrl', 'lyric', 'pic'],
}

const emit = (event: FallbackScriptEvent) => {
  for (const listener of Array.from(listeners)) listener(event)
}

const isTypedArray = (value: any): value is Uint8Array => ArrayBuffer.isView(value)

const toUint8Array = (input: string | number[] | Uint8Array, encoding?: string) => {
  if (typeof input == 'string') {
    switch (encoding) {
      case 'base64':
        return Uint8Array.from(Buffer.from(input, 'base64'))
      case 'hex':
        return Uint8Array.from(Buffer.from(input, 'hex'))
      case 'binary':
        return Uint8Array.from(Buffer.from(input, 'binary'))
      case 'utf-8':
      case 'utf8':
      case undefined:
        return Uint8Array.from(Buffer.from(input, 'utf8'))
      default:
        throw new Error(`Unsupported string encoding: ${encoding}`)
    }
  }
  if (Array.isArray(input)) return Uint8Array.from(input)
  if (isTypedArray(input)) return Uint8Array.from(input)
  throw new Error('Unsupported input type')
}

const bufferToString = (input: number[] | Uint8Array, format = 'utf8') => {
  const buffer = Buffer.from(Array.isArray(input) ? input : Array.from(input))
  switch (format) {
    case 'binary':
      return buffer.toString('binary')
    case 'hex':
      return buffer.toString('hex')
    case 'base64':
      return buffer.toString('base64')
    case 'utf-8':
    case 'utf8':
    default:
      return buffer.toString('utf8')
  }
}

const dataToB64 = (data: string | number[] | Uint8Array) => {
  if (typeof data == 'string') return Buffer.from(data, 'utf8').toString('base64')
  if (Array.isArray(data)) return Buffer.from(data).toString('base64')
  if (isTypedArray(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
  throw new Error('data type error')
}

const verifyLyricInfo = (info: any) => {
  if (typeof info != 'object' || typeof info.lyric != 'string') throw new Error('failed')
  if (info.lyric.length > 51200) throw new Error('failed')
  return {
    lyric: info.lyric,
    tlyric: (typeof info.tlyric == 'string' && info.tlyric.length < 5120) ? info.tlyric : null,
    rlyric: (typeof info.rlyric == 'string' && info.rlyric.length < 5120) ? info.rlyric : null,
    lxlyric: (typeof info.lxlyric == 'string' && info.lxlyric.length < 8192) ? info.lxlyric : null,
  }
}

class UserApiFallbackRuntime {
  private readonly info: ScriptInfo
  private requestHandler: ScriptRequestHandler | null = null
  private readonly pendingNativeRequests = new Map<string, { callback: (err: Error | null, resp: any, body: any) => void }>()
  private readonly timeoutHandles = new Map<number, ReturnType<typeof setTimeout>>()
  private timeoutId = 1
  private isInited = false
  private isShowedUpdateAlert = false
  private destroyed = false

  constructor(info: ScriptInfo) {
    this.info = info
  }

  private emitInit(status: boolean, info: any, errorMessage?: string) {
    emit({
      action: 'init',
      data: {
        info,
        status,
        errorMessage,
      },
    })
  }

  private emitLog(type: NonNullable<FallbackScriptEvent['type']>, logText: string) {
    emit({
      action: 'log',
      type,
      log: logText,
    })
  }

  private createConsole() {
    const send = (type: NonNullable<FallbackScriptEvent['type']>, args: any[]) => {
      const text = args.map(arg => typeof arg == 'string' ? arg : arg instanceof Error ? arg.stack ?? arg.message : JSON.stringify(arg)).join(' ')
      this.emitLog(type, text)
    }
    return {
      log: (...args: any[]) => { send('log', args) },
      info: (...args: any[]) => { send('info', args) },
      warn: (...args: any[]) => { send('warn', args) },
      error: (...args: any[]) => { send('error', args) },
    }
  }

  private readonly setTimer = (callback: (...args: any[]) => void, timeout = 0, ...args: any[]) => {
    const id = this.timeoutId++
    const handle = setTimeout(() => {
      this.timeoutHandles.delete(id)
      callback(...args)
    }, Math.max(0, timeout))
    this.timeoutHandles.set(id, handle)
    return id
  }

  private readonly clearTimer = (id: number) => {
    const handle = this.timeoutHandles.get(id)
    if (!handle) return
    clearTimeout(handle)
    this.timeoutHandles.delete(id)
  }

  private buildSourceInfo(data: any) {
    if (!data) throw new Error('Missing required parameter init info')
    const sourceInfo: { sources: Partial<LX.UserApi.UserApiSources> } = { sources: {} }
    for (const source of allSources) {
      const userSource = data.sources?.[source]
      if (!userSource || userSource.type !== 'music') continue
      sourceInfo.sources[source] = {
        type: 'music',
        name: userSource.name ?? source,
        actions: supportActions[source].filter(action => userSource.actions?.includes(action)),
        qualitys: supportQualitys[source].filter(quality => userSource.qualitys?.includes(quality)),
      }
    }
    return sourceInfo
  }

  private buildUtils() {
    return {
      crypto: {
        aesEncrypt: (buffer: string | number[] | Uint8Array, mode: string, key: string | number[] | Uint8Array, iv: string | number[] | Uint8Array) => {
          switch (mode) {
            case 'aes-128-cbc':
              return toUint8Array(aesEncryptSync(dataToB64(buffer), dataToB64(key), dataToB64(iv), AES_MODE.CBC_128_PKCS7Padding), 'base64')
            case 'aes-128-ecb':
              return toUint8Array(aesEncryptSync(dataToB64(buffer), dataToB64(key), '', AES_MODE.ECB_128_NoPadding), 'base64')
            default:
              throw new Error('Unsupported aes mode')
          }
        },
        rsaEncrypt: (buffer: string | number[] | Uint8Array, key: string) => {
          if (typeof key != 'string') throw new Error('Invalid RSA key')
          const normalizedKey = key
            .replace(KEY_PREFIX.publicKeyStart, '')
            .replace(KEY_PREFIX.publicKeyEnd, '')
          return toUint8Array(rsaEncryptSync(dataToB64(buffer), normalizedKey, RSA_PADDING.NoPadding), 'base64')
        },
        randomBytes: (size: number) => {
          const bytes = new Uint8Array(size)
          for (let i = 0; i < size; i++) bytes[i] = Math.floor(Math.random() * 256)
          return bytes
        },
        md5: (str: string) => {
          if (typeof str != 'string') throw new Error('param required a string')
          return stringMd5(encodeURIComponent(str))
        },
      },
      buffer: {
        from: (input: string | number[] | Uint8Array, encoding?: string) => toUint8Array(input, encoding),
        bufToString: (buf: number[] | Uint8Array, format?: string) => bufferToString(buf, format),
      },
    }
  }

  private normalizeRequestSuccess(data: any) {
    switch (data.action) {
      case 'musicUrl':
        if (typeof data.response != 'string' || data.response.length > 2048 || !/^https?:/.test(data.response)) throw new Error('failed')
        return {
          source: data.source,
          action: data.action,
          data: {
            type: data.info.type,
            url: data.response,
          },
        }
      case 'lyric':
        return {
          source: data.source,
          action: data.action,
          data: verifyLyricInfo(data.response),
        }
      case 'pic':
        if (typeof data.response != 'string' || data.response.length > 2048 || !/^https?:/.test(data.response)) throw new Error('failed')
        return {
          source: data.source,
          action: data.action,
          data: data.response,
        }
      default:
        throw new Error('Unknown request action')
    }
  }

  private readonly handleScriptRequest = async(eventData: { requestKey: string, data: any }) => {
    if (!this.requestHandler) {
      emit({
        action: 'response',
        data: {
          requestKey: eventData.requestKey,
          status: false,
          errorMessage: 'Request event is not defined',
        },
      })
      return
    }
    try {
      const response = await Promise.resolve(this.requestHandler({
        source: eventData.data.source,
        action: eventData.data.action,
        info: eventData.data.info,
      }))
      emit({
        action: 'response',
        data: {
          requestKey: eventData.requestKey,
          status: true,
          result: this.normalizeRequestSuccess({
            ...eventData.data,
            response,
          }),
        },
      })
    } catch (error: any) {
      emit({
        action: 'response',
        data: {
          requestKey: eventData.requestKey,
          status: false,
          errorMessage: error?.message ?? 'failed',
        },
      })
    }
  }

  private handleNativeResponse(data: any) {
    const target = this.pendingNativeRequests.get(data.requestKey)
    if (!target) return
    this.pendingNativeRequests.delete(data.requestKey)
    if (data.error == null) {
      target.callback(null, {
        statusCode: data.response?.statusCode,
        statusMessage: data.response?.statusMessage,
        headers: data.response?.headers,
        body: data.response?.body,
      }, data.response?.body)
    } else {
      target.callback(new Error(data.error), null, null)
    }
  }

  sendAction(action: 'request' | 'response', data: any) {
    if (this.destroyed) return false
    switch (action) {
      case 'request':
        void this.handleScriptRequest(data)
        return true
      case 'response':
        this.handleNativeResponse(data)
        return true
      default:
        return false
    }
  }

  execute() {
    const consoleApi = this.createConsole()
    const blockedEval = () => {
      throw new Error('eval is not available')
    }
    const blockedFunction = new Proxy(Function.prototype.constructor, {
      apply() {
        throw new Error('Dynamic code execution is not allowed.')
      },
      construct() {
        throw new Error('Dynamic code execution is not allowed.')
      },
    })

    const lx = {
      EVENT_NAMES,
      request: (url: string, { method = 'get', timeout, headers, body, form, formData, binary }: any, callback: (err: Error | null, resp: any, body: any) => void) => {
        const requestKey = `script_request_${Math.random().toString().slice(2)}`
        this.pendingNativeRequests.set(requestKey, { callback })
        emit({
          action: 'request',
          data: {
            requestKey,
            url,
            options: {
              method,
              timeout,
              headers,
              body,
              form,
              formData,
              binary: binary === true,
            },
          },
        })
        return () => {
          if (!this.pendingNativeRequests.delete(requestKey)) return
          emit({
            action: 'cancelRequest',
            data: requestKey,
          })
        }
      },
      send: async(eventName: string, data: any) => {
        return new Promise<void>((resolve, reject) => {
          switch (eventName) {
            case EVENT_NAMES.inited:
              if (this.isInited) { reject(new Error('Script is inited')); return }
              this.isInited = true
              try {
                this.emitInit(true, this.buildSourceInfo(data))
                resolve()
              } catch (error: any) {
                this.emitInit(false, null, error?.message ?? 'Init failed')
                reject(error)
              }
              break
            case EVENT_NAMES.updateAlert:
              if (this.isShowedUpdateAlert) { reject(new Error('The update alert can only be called once.')); return }
              this.isShowedUpdateAlert = true
              emit({
                action: 'showUpdateAlert',
                data: {
                  name: this.info.name,
                  log: String(data?.log ?? ''),
                  updateUrl: typeof data?.updateUrl == 'string' ? data.updateUrl : '',
                },
              })
              resolve()
              break
            default:
              reject(new Error(`The event is not supported: ${eventName}`))
          }
        })
      },
      on: async(eventName: string, handler: ScriptRequestHandler) => {
        if (eventName != EVENT_NAMES.request) return Promise.reject(new Error(`The event is not supported: ${eventName}`))
        this.requestHandler = handler
        return Promise.resolve()
      },
      utils: this.buildUtils(),
      currentScriptInfo: {
        name: this.info.name,
        description: this.info.description,
        version: this.info.version,
        author: this.info.author,
        homepage: this.info.homepage,
        rawScript: this.info.script,
      },
      version: '2.0.0',
      env: 'mobile',
    }

    const sandboxGlobal: Record<string, any> = {
      lx,
      globalThis: null,
      window: null,
      self: null,
      global: null,
    }
    sandboxGlobal.globalThis = sandboxGlobal
    sandboxGlobal.window = sandboxGlobal
    sandboxGlobal.self = sandboxGlobal
    sandboxGlobal.global = sandboxGlobal
    sandboxGlobal.lx = lx
    sandboxGlobal.setTimeout = this.setTimer
    sandboxGlobal.clearTimeout = this.clearTimer
    sandboxGlobal.console = consoleApi
    sandboxGlobal.Buffer = Buffer
    sandboxGlobal.Function = blockedFunction
    sandboxGlobal.eval = blockedEval

    try {
      // 用户脚本只能运行在显式声明的沙盒里；此处的动态函数是受控入口。
      // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
      const runner = new Function(
        'globalThis',
        'window',
        'self',
        'global',
        'lx',
        'console',
        'setTimeout',
        'clearTimeout',
        'Buffer',
        'Function',
        'eval',
        `${this.info.script}\n//# sourceURL=${this.info.id}.user-api.js`,
      )
      runner.call(
        sandboxGlobal,
        sandboxGlobal,
        sandboxGlobal,
        sandboxGlobal,
        sandboxGlobal,
        lx,
        consoleApi,
        this.setTimer,
        this.clearTimer,
        Buffer,
        blockedFunction,
        blockedEval,
      )
    } catch (error: any) {
      this.emitInit(false, null, error?.message ?? 'Load script failed')
    }
  }

  destroy() {
    this.destroyed = true
    this.requestHandler = null
    this.pendingNativeRequests.clear()
    for (const handle of this.timeoutHandles.values()) clearTimeout(handle)
    this.timeoutHandles.clear()
  }
}

let runtime: UserApiFallbackRuntime | null = null

export const hasUserApiFallback = true

export const loadFallbackScript = (info: ScriptInfo) => {
  runtime?.destroy()
  runtime = new UserApiFallbackRuntime(info)
  runtime.execute()
}

export const sendFallbackAction = (action: 'request' | 'response', data: any) => {
  if (!runtime) return false
  return runtime.sendAction(action, data)
}

export const onFallbackScriptAction = (handler: Listener) => {
  listeners.add(handler)
  return () => {
    listeners.delete(handler)
  }
}

export const destroyFallbackUserApi = () => {
  runtime?.destroy()
  runtime = null
}

// ---------- 并行取链：多个音源各跑一个独立沙箱，同时抢，谁先回来用谁 ----------
// 背景：原生单脚本沙箱一次只能跑一个脚本（loadScript 会销毁旧上下文），
// 挨个切脚本试是串行的根源。UserApiFallbackRuntime 是应用自带的纯 JS 沙箱，
// 每个实例自带请求队列、回调表和定时器表，互不干扰；给每个音源各起一个实例，
// 就能真正并行跑多个脚本的 musicUrl，不动原生沙箱、不改当前已加载脚本、
// 不碰 common.apiSource，抢完即销毁。单条音源失败只影响自己那条腿。
// 事件路由：沙箱里脚本的 lx.request 由这里统一接手做 fetchData，响应按
// requestKey 广播回所有实例——不是自己的 key 的实例会静默忽略
// （handleNativeResponse 查不到就直接 return），所以不会串台。
// musicUrl 的结果同样按调用方生成的 requestKey 认领。
export interface ParallelRaceScript {
  id: string
  name: string
  description: string
  version: string
  author: string
  homepage: string
  script: string
}

export interface ParallelRaceResult {
  url: string
  type: LX.Quality
  apiSourceId: string
  apiSourceName: string
  // 全腿失败且期间撞到 429 时置位，调用方据此走限流冷却而非换源
  tooManyRequests?: boolean
  verified?: boolean
  legs?: Array<{ apiSourceId: string, ok: boolean }>
}

type WinnerVerdict = 'ok' | 'reject' | 'unknown'

const minBytesPerSec = (type: LX.Quality): number => {
  switch (type) {
    case 'master':
    case 'atmos':
    case 'atmos_plus':
    case 'hires':
    case 'flac24bit':
      return 50000
    case 'flac':
      return 40000
    case '320k':
      return 30000
    case '192k':
      return 18000
    default:
      return 12000
  }
}

const verifyWinnerUrl = async(url: string, type: LX.Quality, musicInfo: LX.Music.MusicInfo): Promise<WinnerVerdict> => {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, 2000)
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Range: 'bytes=0-1023',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      signal: controller.signal,
    })
    if (response.status === 404 || response.status === 410 || response.status === 416) return 'reject'
    if (response.status < 200 || response.status >= 300) return 'unknown'
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    if (contentType.includes('text/html') || contentType.includes('application/json')) return 'reject'
    let total: number | null = null
    const contentRange = response.headers.get('content-range')
    const rangeTotal = contentRange ? /\/(\d+)\s*$/.exec(contentRange) : null
    if (rangeTotal) total = parseInt(rangeTotal[1], 10)
    else if (response.status === 200) {
      const contentLength = response.headers.get('content-length')
      if (contentLength) total = parseInt(contentLength, 10)
    }
    const interval = (musicInfo as any)?.interval
    const parts = typeof interval === 'string' ? interval.split(':').map(part => parseInt(part, 10)) : []
    const duration = parts.length === 2 && parts.every(part => Number.isFinite(part))
      ? parts[0] * 60 + parts[1]
      : parts.length === 3 && parts.every(part => Number.isFinite(part))
        ? parts[0] * 3600 + parts[1] * 60 + parts[2]
        : 0
    if (total != null && Number.isFinite(total) && duration > 0 && total < duration * minBytesPerSec(type) * 0.6) return 'reject'
    return 'ok'
  } catch {
    return 'unknown'
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export const raceUserApiMusicUrl = async(
  scripts: ParallelRaceScript[],
  params: { source: LX.Source, type: LX.Quality, musicInfo: LX.Music.MusicInfo },
  options?: { timeoutMs?: number },
): Promise<ParallelRaceResult | null> => {
  const timeoutMs = options?.timeoutMs ?? 25_000
  if (!scripts.length) return null

  const runtimes = scripts.map((script) => {
    const runtime = new UserApiFallbackRuntime({
      id: script.id,
      name: script.name,
      description: script.description,
      version: script.version,
      author: script.author,
      homepage: script.homepage,
      script: script.script,
    })
    return { script, runtime }
  })
  // musicUrl 请求的 requestKey（调用方生成）→ 归属的音源；腿失败就删一条，删空=全失败。
  const raceLegs = new Map<string, { script: ParallelRaceScript, runtime: UserApiFallbackRuntime, index: number }>()
  const inFlightFetches = new Map<string, { request: Promise<any>, abort: () => void }>()
  // scripts 顺序即优先级：低优先级先出链只暂存，等高优先级定局或软超时过期再采纳
  const legs = scripts.map(script => ({
    script,
    status: 'pending' as 'pending' | 'won' | 'failed',
    result: null as { url: string, type: LX.Quality } | null,
  }))
  let finished = false
  let sawTooManyRequests = false
  let raceStartedAt = Date.now()
  let raceTimedOut = false
  let verifying = false
  let softTimeoutHandle: ReturnType<typeof BackgroundTimer.setTimeout> | null = null
  let resolveRace: (result: ParallelRaceResult | null) => void = () => {}
  const racePromise = new Promise<ParallelRaceResult | null>((resolve) => { resolveRace = resolve })

  const finish = (result: ParallelRaceResult | null) => {
    if (finished) return
    finished = true
    if (softTimeoutHandle != null) {
      BackgroundTimer.clearTimeout(softTimeoutHandle)
      softTimeoutHandle = null
    }
    resolveRace(result)
  }

  const finishWinner = (index: number, verified: boolean) => {
    const leg = legs[index]
    if (!leg.result) return
    finish({
      url: upgradeWyHttps(leg.result.url),
      type: leg.result.type,
      apiSourceId: leg.script.id,
      apiSourceName: leg.script.name,
      verified,
      legs: legs.flatMap((item, itemIndex) => item.status === 'pending' && itemIndex !== index ? [] : [{ apiSourceId: item.script.id, ok: itemIndex === index }]),
    })
  }

  const decide = (forceFallback = false) => {
    if (finished || verifying) return
    const winnerIndex = legs.findIndex(leg => leg.status === 'won')
    if (winnerIndex < 0) {
      if (legs.every(leg => leg.status === 'failed')) {
        finish(sawTooManyRequests
          ? { url: '', type: params.type, apiSourceId: '', apiSourceName: '', tooManyRequests: true, legs: legs.map(leg => ({ apiSourceId: leg.script.id, ok: false })) }
          : null)
      }
      return
    }
    const winner = legs[winnerIndex]
    const winnerResult = winner.result
    if (!winnerResult) return
    const higherPending = legs.slice(0, winnerIndex).some(leg => leg.status === 'pending')
    const elapsed = Date.now() - raceStartedAt
    if (higherPending && !forceFallback && elapsed < 2500) {
      if (softTimeoutHandle == null) {
        softTimeoutHandle = BackgroundTimer.setTimeout(() => {
          softTimeoutHandle = null
          decide()
        }, 2500 - elapsed)
      }
      return
    }
    verifying = true
    void verifyWinnerUrl(upgradeWyHttps(winnerResult.url), winnerResult.type, params.musicInfo).then((verdict) => {
      verifying = false
      if (finished) return
      if (verdict === 'reject' && !forceFallback && !raceTimedOut) {
        winner.status = 'failed'
        winner.result = null
        decide()
        return
      }
      if (verdict === 'reject') {
        // 整场超时兜底：优先采纳其它暂存胜者，没有才采纳这条被拒的链
        const otherIndex = legs.findIndex((leg, index) => index !== winnerIndex && leg.status === 'won')
        finishWinner(otherIndex >= 0 ? otherIndex : winnerIndex, false)
        return
      }
      finishWinner(winnerIndex, verdict === 'ok')
    })
  }

  const onRaceTimeout = () => {
    if (finished) return
    raceTimedOut = true
    if (legs.some(leg => leg.status === 'won')) decide(true)
    else finish(null)
  }

  const unsubscribe = onFallbackScriptAction((event) => {
    if (finished) return
    switch (event.action) {
      case 'request': {
        // 某个沙箱里的脚本要发 HTTP 请求：替它跑，响应广播回所有实例认领。
        const { requestKey, url, options: reqOptions } = event.data ?? {}
        if (typeof url != 'string' || !url) return
        if (inFlightFetches.has(requestKey)) return
        // 单请求超时封顶 13s（与原版 lx-music-mobile / request.js 默认值对齐）：
        // 脚本一次取链常串行发 2-3 个请求，8s 封顶会误杀唯一能出链的慢腿，
        // 导致抢链全失败掉串行换源。整场仍由 RACE_TIMEOUT_MS=25s 兜底。
        const cappedOptions = { ...(reqOptions ?? {}), timeout: Math.min(reqOptions?.timeout ?? 13_000, 13_000) }
        const req = fetchData(url, cappedOptions)
        inFlightFetches.set(requestKey, req)
        req.request
          .then((response) => {
            if (response?.statusCode == 429) sawTooManyRequests = true
            for (const { runtime } of runtimes) {
              runtime.sendAction('response', { requestKey, error: null, response })
            }
          })
          .catch((err: any) => {
            for (const { runtime } of runtimes) {
              runtime.sendAction('response', { requestKey, error: err?.message ?? 'request failed', response: null })
            }
          })
          .finally(() => {
            inFlightFetches.delete(requestKey)
          })
        break
      }
      case 'cancelRequest': {
        const target = inFlightFetches.get(event.data)
        if (target) target.abort()
        break
      }
      case 'response': {
        // 某条腿的 musicUrl 回来了（requestKey 是调用方生成的，唯一认领）。
        const { requestKey, status, result } = event.data ?? {}
        const owner = raceLegs.get(requestKey)
        if (!owner) return
        if (!status || !result?.data?.url) {
          // 这条腿失败了：不吭声，等其它腿；全部腿都失败由这里收尾。
          raceLegs.delete(requestKey)
          legs[owner.index].status = 'failed'
          decide()
          return
        }
        raceLegs.delete(requestKey)
        legs[owner.index].status = 'won'
        legs[owner.index].result = { url: result.data.url, type: result.data.type ?? params.type }
        decide()
        break
      }
      default:
        break
    }
  })

  try {
    // 先把所有脚本跑起来（同步执行；初始化失败的腿后面会直接报失败，不阻塞其它腿）。
    raceStartedAt = Date.now()
    for (const { runtime } of runtimes) runtime.execute()
    // 再同时向所有腿发 musicUrl 请求。
    for (const [index, { script, runtime }] of runtimes.entries()) {
      const requestKey = `race__${Math.random().toString().slice(2)}`
      raceLegs.set(requestKey, { script, runtime, index })
      runtime.sendAction('request', {
        requestKey,
        data: {
          source: params.source,
          action: 'musicUrl',
          info: {
            type: params.type,
            musicInfo: params.musicInfo,
          },
        },
      })
    }
    const timeoutHandle = BackgroundTimer.setTimeout(() => { onRaceTimeout() }, timeoutMs)
    const result = await racePromise
    BackgroundTimer.clearTimeout(timeoutHandle)
    return result
  } finally {
    unsubscribe()
    for (const { runtime } of runtimes) runtime.destroy()
    for (const req of inFlightFetches.values()) req.abort()
  }
}
