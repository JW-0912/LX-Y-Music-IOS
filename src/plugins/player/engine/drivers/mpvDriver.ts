import { onMpvPlayerEvent } from '../../mpvPlayer'
import type { UnifiedPlayerEventBus } from '../EventBus'

export const createMpvDriver = (bus: UnifiedPlayerEventBus) => {
  let isInitialized = false

  const init = () => {
    if (isInitialized) return

    onMpvPlayerEvent((event) => {
      switch (event.type) {
        case 'state':
          bus.emit({
            type: 'state',
            driver: 'mpv',
            state: event.state == 'loading'
              ? 'loading'
              : event.state == 'buffering'
                ? 'buffering'
                : event.state == 'playing'
                  ? 'playing'
                  : event.state == 'paused'
                    ? 'paused'
                    : event.state == 'stopped'
                      ? 'stopped'
                      : 'idle',
          })
          break
        case 'ended':
          bus.emit({
            type: 'ended',
            driver: 'mpv',
            position: event.position,
            duration: event.duration,
            success: event.success,
          })
          break
        case 'error':
          bus.emit({
            type: 'error',
            driver: 'mpv',
            error: event,
          })
          break
      }
    })

    isInitialized = true
  }

  return { init }
}
