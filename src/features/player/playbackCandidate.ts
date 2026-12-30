import {invoke} from '@tauri-apps/api/core'

// Only speculative work occupies this slot. A seek invalidates the candidate
// without touching the current media or waiting for network completion.
let generation = 0
let warming = false
let active: 'quality' | 'warm' | undefined
export function displaceCandidate() {
  ++generation
  if (active === 'warm' && warming) void Promise.resolve(invoke('bili_cancel_warm_playback')).catch(() => undefined)
  warming = false
  active = undefined
}
export function claimCandidate(kind: 'quality' | 'warm') {
  if (kind === 'warm' && active === 'quality') return
  displaceCandidate()
  active = kind
  const ticket = generation
  return {
    current: () => generation === ticket,
    started: () => {
      if (ticket === generation) warming = true
    },
    release: () => {
      if (ticket === generation) active = undefined
    },
    cancel: () => {
      if (ticket === generation && active) displaceCandidate()
    }
  }
}
