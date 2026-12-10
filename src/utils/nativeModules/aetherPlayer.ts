// src/utils/nativeModules/aetherPlayer.ts — DRAFT (mirrors mpvPlayer.ts 1:1)
//
// Thin React Native bridge to the native AetherPlayerModule (Swift +
// AetherEngine). Method-for-method copy of src/utils/nativeModules/mpvPlayer.ts
// at mpv-engine-ios-adapt @ 5619ca24, with two differences:
//   1. openStream takes an extra `startPosition` (AE loads with startPosition
//      directly; mpv opened then seeked).
//   2. New event type `seekLanded` { type: 'seekLanded', position } — the
//      native seekEvents .landed(renderedTime:) forwarded for the lyric clock
//      to re-anchor on directly (see LYRIC-WIRING.md). mpv had no equivalent.
//
// Event name on the native side: 'aether-player-event' (mpv: 'mpv-player-event').
// Native module name: AetherPlayerModule (mpv: MpvPlayerModule).

import { NativeEventEmitter, NativeModules, Platform } from 'react-native'

type AetherPlayerState = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'stopped'

export interface AetherPlayerStateEvent {
  type: 'state'
  state: AetherPlayerState
  position?: number
  duration?: number
}

export interface AetherPlayerErrorEvent {
  type: 'error'
  message?: string
  state?: AetherPlayerState
  position?: number
  duration?: number
}

export interface AetherPlayerEndedEvent {
  type: 'ended'
  state?: AetherPlayerState
  position?: number
  duration?: number
  success?: boolean
}

export interface AetherPlayerSeekLandedEvent {
  type: 'seekLanded'
  position?: number
  duration?: number
}

export type AetherPlayerEvent =
  | AetherPlayerStateEvent
  | AetherPlayerErrorEvent
  | AetherPlayerEndedEvent
  | AetherPlayerSeekLandedEvent

interface NativeAetherPlayerModule {
  openStream?: (url: string, headers?: Record<string, string>, volume?: number, rate?: number, autoplay?: boolean, startPosition?: number) => Promise<void>
  resume?: () => Promise<void>
  pause?: () => Promise<void>
  stop?: () => Promise<void>
  reset?: () => Promise<void>
  seekTo?: (position: number) => Promise<number>
  setVolume?: (volume: number) => Promise<void>
  setRate?: (rate: number) => Promise<void>
  setNowPlayingIdentity?: (title: string, artist: string, artwork: string) => Promise<void>
  getPosition?: () => Promise<number>
  getBufferedPosition?: () => Promise<number>
  getDuration?: () => Promise<number>
  getState?: () => Promise<AetherPlayerState>
  addListener?: (eventName: string) => void
  removeListeners?: (count: number) => void
}

interface NativeAetherPlayerEventModule {
  addListener: (eventName: string) => void
  removeListeners: (count: number) => void
}

const AetherPlayerModule = NativeModules.AetherPlayerModule as NativeAetherPlayerModule | undefined
const AetherPlayerEventModule = NativeModules.AetherPlayerModule as NativeAetherPlayerEventModule | undefined
const emitter = Platform.OS == 'ios' && typeof AetherPlayerEventModule?.addListener == 'function' && typeof AetherPlayerEventModule?.removeListeners == 'function'
  ? new NativeEventEmitter(AetherPlayerEventModule)
  : null

const assertSupported = <K extends keyof NativeAetherPlayerModule>(method: K) => {
  const target = AetherPlayerModule?.[method]
  if (Platform.OS != 'ios' || typeof target != 'function') {
    throw new Error(`AetherPlayerModule.${String(method)} is not supported`)
  }
  return target.bind(AetherPlayerModule) as Exclude<NativeAetherPlayerModule[K], undefined>
}

export const isAetherPlayerSupported = Platform.OS == 'ios' && !!AetherPlayerModule

export const openAetherStream = async(url: string, headers: Record<string, string> = {}, volume = 1, rate = 1, autoplay = true, startPosition = 0) => {
  const open = assertSupported('openStream')
  return open(url, headers, volume, rate, autoplay, startPosition)
}

export const resumeAether = async() => assertSupported('resume')()
export const pauseAether = async() => assertSupported('pause')()
export const stopAether = async() => assertSupported('stop')()
export const resetAether = async() => assertSupported('reset')()
export const seekAether = async(position: number) => assertSupported('seekTo')(position)
// Stage title/artist/artwork into AE's own Now Playing session (Dynamic
// Island / lock screen). Silent no-op when the native method is absent.
export const setNowPlayingIdentity = async(title: string, artist: string, artwork: string) => {
  const target = AetherPlayerModule?.setNowPlayingIdentity
  if (Platform.OS != 'ios' || typeof target != 'function') return
  return target.call(AetherPlayerModule, title, artist, artwork)
}

export const setAetherVolume = async(volume: number) => assertSupported('setVolume')(volume)
export const setAetherRate = async(rate: number) => assertSupported('setRate')(rate)
export const getAetherPosition = async() => assertSupported('getPosition')()
export const getAetherBufferedPosition = async() => assertSupported('getBufferedPosition')()
export const getAetherDuration = async() => assertSupported('getDuration')()
export const getAetherState = async() => assertSupported('getState')()

export const onAetherPlayerEvent = (listener: (event: AetherPlayerEvent) => void) => {
  if (!emitter) return () => {}
  const subscription = emitter.addListener('aether-player-event', listener)
  return () => {
    subscription.remove()
  }
}
