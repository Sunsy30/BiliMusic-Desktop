// Isolated R95 experiment. No production imports, timers or window authority.
import {canDestroy, sameOwner, type Checkpoint} from '../../src/runtime/backgroundHandoff'

export type Preflight = {
  owner: Checkpoint
  modules: Parameters<typeof canDestroy>[0]
  pending: string[]
  operation: number
  reliableRecall: boolean
  audioOnly: boolean
  deadline: number
}
export function lastView(start: Preflight) {
  let phase: 'armed' | 'cancelled' | 'destroying' | 'absent' | 'building' | 'live' = 'armed'
  let requested = false
  let attempt = 0
  const original = {...start.owner}
  const operation = start.operation
  const deadline = start.deadline
  const safe = (p: Preflight) => p.audioOnly && p.reliableRecall && canDestroy(p.modules, p.pending)
  const eligible = safe(start)
  function wake() {
    if (phase === 'armed') phase = 'cancelled'
    if (phase === 'destroying') requested = true
    if (phase !== 'absent') return
    phase = 'building'
    return ++attempt
  }
  return {
    wake,
    destroy(p: Preflight, now: number) {
      if (phase !== 'armed') return false
      phase = eligible && safe(p) && now < Math.min(deadline, p.deadline) && operation === p.operation && sameOwner(original, p.owner) ? 'destroying' : 'cancelled'
      return phase === 'destroying'
    },
    destroyed(ok: boolean) {
      if (phase !== 'destroying') return
      phase = ok ? 'absent' : 'live'
      if (requested) return wake()
    },
    built(id: number, ok: boolean) {
      if (phase !== 'building' || id !== attempt) return
      phase = ok ? 'live' : 'absent'
    },
    phase: () => phase
  }
}
