// src/plugins/player/engine/drivers/aetherDriver.ts — DRAFT (mirrors mpvDriver.ts 1:1)
//
// Unified-player driver for AetherEngine. Mechanical rename of
// src/plugins/player/engine/drivers/mpvDriver.ts at mpv-engine-ios-adapt
// @ 5619ca24, plus the `seekLanded` event forwarded to the bus as a new
// event kind (see note below).
//
// Wiring needed elsewhere (see PORT-PLAN.md — not in this file):
//   - src/plugins/player/engine/types.ts: add 'aether' to UnifiedDriverName,
//     and add the seekLanded variant to UnifiedPlayerEvent.
//   - src/plugins/player/engine/index.ts: create + init the aether driver,
//     and route getUnifiedPlaybackState through isAetherActive() /
//     getAetherPlaybackState() (same position as the mpv branch).

import { onAetherPlayerEvent } from '../../aetherPlayer'
import type { UnifiedPlayerEventBus } from '../EventBus'

export const createAetherDriver = (bus: UnifiedPlayerEventBus) => {
  let isInitialized = false

  const init = () => {
    if (isInitialized) return

    onAetherPlayerEvent((event) => {
      switch (event.type) {
        case 'state':
          bus.emit({
            type: 'state',
            driver: 'aether',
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
            driver: 'aether',
            position: event.position,
            duration: event.duration,
            success: event.success,
          })
          break
        case 'error':
          bus.emit({
            type: 'error',
            driver: 'aether',
            error: event,
          })
          break
        case 'seekLanded':
          // New event kind (mpv had no equivalent). Requires the matching
          // variant in src/plugins/player/engine/types.ts (see PORT-PLAN.md):
          //   | { type: 'seekLanded', driver: UnifiedDriverName, position?: number, duration?: number }
          // playProgress.ts subscribes to the bus and re-anchors the lyric
          // clock on it. If the bus type is not extended, drop this case
          // and subscribe to onAetherPlayerEvent directly in playProgress.ts.
          bus.emit({
            type: 'seekLanded',
            driver: 'aether',
            position: event.position,
            duration: event.duration,
          })
          break
      }
    })

    isInitialized = true
  }

  return { init }
}
