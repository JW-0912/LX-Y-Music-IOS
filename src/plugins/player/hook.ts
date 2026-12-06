import { useEffect, useState, useRef } from 'react'
import TrackPlayer, { State, Event } from 'react-native-track-player'
import { Platform } from 'react-native'
import {
  getMpvPlaybackBufferedPosition,
  getMpvPlaybackDuration,
  isMpvActive,
  onMpvPlayerEvent,
} from './mpvPlayer'

/** Get current playback state and subsequent updatates  */
export const usePlaybackState = () => {
  const [state, setState] = useState(State.None)

  useEffect(() => {
    async function setPlayerState() {
      const playerState = await TrackPlayer.getState()
      setState(playerState)
    }

    void setPlayerState()

    const sub = TrackPlayer.addEventListener(Event.PlaybackState, (data) => {
      setState(data.state as State)
    })

    return () => {
      sub.remove()
    }
  }, [])

  return state
}

/**
 * Attaches a handler to the given TrackPlayer events and performs cleanup on unmount
 * @param events - TrackPlayer events to subscribe to
 * @param handler - callback invoked when the event fires
 */
// export const useTrackPlayerEvents = (events, handler) => {
//   const savedHandler = useRef()

//   useEffect(() => {
//     savedHandler.current = handler
//   }, [handler])

//   useEffect(() => {
//     if (__DEV__) {
//       const allowedTypes = Object.values(Event)
//       const invalidTypes = events.filter(type => !allowedTypes.includes(type))
//       if (invalidTypes.length) {
//         console.warn(
//           'One or more of the events provided to useTrackPlayerEvents is ' +
//             `not a valid TrackPlayer event: ${invalidTypes.join("', '")}. ` +
//             'A list of available events can be found at ' +
//             'https://react-native-kit.github.io/react-native-track-player/documentation/#events',
//         )
//       }
//     }

//     const subs = events.map(event =>
//       TrackPlayer.addEventListener(event, payload => savedHandler.current({ ...payload, type: event })),
//     )

//     return () => subs.forEach(sub => sub.remove())
//   }, [events])
// }

const pollTrackPlayerStates = [State.Playing, State.Buffering] as const
/**
 * Poll for track progress for the given interval (in miliseconds)
 * @param updateInterval - ms interval
 */
export function useProgress(updateInterval: number) {
  const [state, setState] = useState({ position: 0, duration: 0, buffered: 0 })
  const playerState = usePlaybackState()
  const stateRef = useRef(state)
  const isUnmountedRef = useRef(true)
  useEffect(() => {
    isUnmountedRef.current = false
    return () => {
      isUnmountedRef.current = true
    }
  }, [])

  const getProgress = async () => {
    const [position, duration, buffered] = await Promise.all([
      TrackPlayer.getPosition(),
      TrackPlayer.getDuration(),
      TrackPlayer.getBufferedPosition(),
    ])
    // After the asynchronous code is executed, if the component has been uninstalled, do not update the status
    if (isUnmountedRef.current) return

    if (
      position === stateRef.current.position &&
      duration === stateRef.current.duration &&
      buffered === stateRef.current.buffered
    )
      return

    const state = { position, duration, buffered }
    stateRef.current = state
    setState(state)
  }

  useEffect(() => {
    // @ts-expect-error
    if (!pollTrackPlayerStates.includes(playerState)) return

    void getProgress()

    const poll = setInterval(getProgress, updateInterval || 1000)
    return () => {
      clearInterval(poll)
    }
  }, [playerState, updateInterval])

  return state
}

export function useBufferProgress() {
  const [progress, setProgress] = useState(0)

  useEffect(() => {
    let isUnmounted = false
    let preBuffered = 0
    let duration = 0
    let interval: NodeJS.Timer | null = null

    const clearItv = () => {
      if (!interval) return
      clearInterval(interval as any)
      interval = null
    }
    // mpv 播放时 TrackPlayer 没有在播，缓冲位置改从 mpv 取（原生已有 getBufferedPosition）。
    const getBuffered = async (): Promise<{ buffered: number, duration: number }> => {
      if (Platform.OS == 'ios' && isMpvActive()) {
        const [buffered, mpvDuration] = await Promise.all([
          getMpvPlaybackBufferedPosition().catch(() => 0),
          getMpvPlaybackDuration().catch(() => 0),
        ])
        return { buffered, duration: mpvDuration }
      }
      const buffered = await (duration
        ? TrackPlayer.getBufferedPosition()
        : Promise.all([TrackPlayer.getBufferedPosition(), TrackPlayer.getDuration()]).then(
            ([buffered, _duration]) => {
              duration = _duration
              return buffered
            }
          ))
      return { buffered, duration }
    }
    const updateBuffer = async () => {
      const info = await getBuffered().catch(() => ({ buffered: 0, duration: 0 }))
      const buffered = info.buffered
      if (info.duration > 0) duration = info.duration
      const total = duration
      // console.log('updateBuffer', buffered, total, buffered > 0, buffered == total)
      // After the asynchronous code is executed, if the component has been uninstalled, do not update the status
      if (buffered > 0 && total > 0 && buffered == total) clearItv()
      if (buffered == preBuffered || isUnmounted) return
      preBuffered = buffered
      setProgress(total ? buffered / total : 0)
    }
    const startItv = () => {
      clearItv()
      duration = 0
      interval = setInterval(updateBuffer, 1000)
      void updateBuffer()
    }

    const sub = TrackPlayer.addEventListener(Event.PlaybackState, (data) => {
      switch (data.state) {
        case State.None:
          // console.log('state', 'None')
          setProgress(0)
          break
        // case State.Ready:
        //   console.log('state', 'Ready')
        //   break
        // case State.Stopped:
        //   console.log('state', 'Stopped')
        //   break
        // case State.Paused:
        //   console.log('state', 'Paused')
        //   break
        // case State.Playing:
        //   console.log('state', 'Playing')
        //   break
        case State.Buffering:
          // console.log('state', 'Buffering')
          startItv()
          break
        // case State.Connecting:
        //   console.log('state', 'Connecting')
        //   break
        // default:
        //   console.log('playback-state', data)
        //   break
      }
    })

    // mpv 播放时 TrackPlayer 不会发出 Buffering 事件，改听 mpv 自己的状态事件驱动轮询。
    const removeMpvListener = onMpvPlayerEvent((event) => {
      if (Platform.OS != 'ios') return
      if (event.type == 'state') {
        if (event.state == 'buffering' || event.state == 'playing') {
          if (!interval) startItv()
        }
      } else if (event.type == 'ended' || event.type == 'error') {
        clearItv()
        preBuffered = 0
        duration = 0
        setProgress(0)
      }
    })

    void updateBuffer()
    if (Platform.OS == 'ios' && isMpvActive()) startItv()
    void TrackPlayer.getState().then((state) => {
      if (state == State.Buffering && !interval) interval = setInterval(updateBuffer, 1000)
    })
    return () => {
      isUnmounted = true
      sub.remove()
      removeMpvListener()
      clearItv()
    }
  }, [])

  return progress
}
