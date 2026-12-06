import { NativeEventEmitter, NativeModules, Platform } from 'react-native'

type MpvPlayerState = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'stopped'

export interface MpvPlayerStateEvent {
  type: 'state'
  state: MpvPlayerState
  position?: number
  duration?: number
}

export interface MpvPlayerErrorEvent {
  type: 'error'
  message?: string
  state?: MpvPlayerState
  position?: number
  duration?: number
}

export interface MpvPlayerEndedEvent {
  type: 'ended'
  state?: MpvPlayerState
  position?: number
  duration?: number
  success?: boolean
}

export type MpvPlayerEvent =
  | MpvPlayerStateEvent
  | MpvPlayerErrorEvent
  | MpvPlayerEndedEvent

interface NativeMpvPlayerModule {
  openStream?: (url: string, headers?: Record<string, string>, volume?: number, rate?: number, autoplay?: boolean) => Promise<void>
  resume?: () => Promise<void>
  pause?: () => Promise<void>
  stop?: () => Promise<void>
  reset?: () => Promise<void>
  seekTo?: (position: number) => Promise<number>
  setVolume?: (volume: number) => Promise<void>
  setRate?: (rate: number) => Promise<void>
  getPosition?: () => Promise<number>
  getBufferedPosition?: () => Promise<number>
  getDuration?: () => Promise<number>
  getState?: () => Promise<MpvPlayerState>
  addListener?: (eventName: string) => void
  removeListeners?: (count: number) => void
}

interface NativeMpvPlayerEventModule {
  addListener: (eventName: string) => void
  removeListeners: (count: number) => void
}

const MpvPlayerModule = NativeModules.MpvPlayerModule as NativeMpvPlayerModule | undefined
const MpvPlayerEventModule = NativeModules.MpvPlayerModule as NativeMpvPlayerEventModule | undefined
const emitter = Platform.OS == 'ios' && typeof MpvPlayerEventModule?.addListener == 'function' && typeof MpvPlayerEventModule?.removeListeners == 'function'
  ? new NativeEventEmitter(MpvPlayerEventModule)
  : null

const assertSupported = <K extends keyof NativeMpvPlayerModule>(method: K) => {
  const target = MpvPlayerModule?.[method]
  if (Platform.OS != 'ios' || typeof target != 'function') {
    throw new Error(`MpvPlayerModule.${String(method)} is not supported`)
  }
  return target.bind(MpvPlayerModule) as Exclude<NativeMpvPlayerModule[K], undefined>
}

export const isMpvPlayerSupported = Platform.OS == 'ios' && !!MpvPlayerModule

export const openMpvStream = async(url: string, headers: Record<string, string> = {}, volume = 1, rate = 1, autoplay = true) => {
  const open = assertSupported('openStream')
  return open(url, headers, volume, rate, autoplay)
}

export const resumeMpv = async() => assertSupported('resume')()
export const pauseMpv = async() => assertSupported('pause')()
export const stopMpv = async() => assertSupported('stop')()
export const resetMpv = async() => assertSupported('reset')()
export const seekMpv = async(position: number) => assertSupported('seekTo')(position)
export const setMpvVolume = async(volume: number) => assertSupported('setVolume')(volume)
export const setMpvRate = async(rate: number) => assertSupported('setRate')(rate)
export const getMpvPosition = async() => assertSupported('getPosition')()
export const getMpvBufferedPosition = async() => assertSupported('getBufferedPosition')()
export const getMpvDuration = async() => assertSupported('getDuration')()
export const getMpvState = async() => assertSupported('getState')()

export const onMpvPlayerEvent = (listener: (event: MpvPlayerEvent) => void) => {
  if (!emitter) return () => {}
  const subscription = emitter.addListener('mpv-player-event', listener)
  return () => {
    subscription.remove()
  }
}
