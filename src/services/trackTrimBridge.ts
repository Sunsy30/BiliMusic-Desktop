export type RegisteredTrackTrim = {
  introSeconds: number
  outroSeconds: number
}

export type RegisteredTrackTrimBounds = {
  introSeconds: number
  endSeconds: number | undefined
}

export type TrackTrimProvider = {
  getTrackTrim: (trackId: string | undefined) => RegisteredTrackTrim | undefined
  effectiveTrackBounds: (trim: RegisteredTrackTrim | undefined, durationSeconds: number) => RegisteredTrackTrimBounds
  subscribe: (listener: () => void) => () => void
}

let provider: TrackTrimProvider | undefined
const listeners = new Set<() => void>()
let attachedUnsubscribe: (() => void) | undefined

export function registerTrackTrimProvider(next: TrackTrimProvider) {
  attachedUnsubscribe?.()
  provider = next
  attachedUnsubscribe = next.subscribe(() => {
    for (const listener of listeners) listener()
  })
}

export function getRegisteredTrackTrim(trackId: string | undefined): RegisteredTrackTrim | undefined {
  return provider?.getTrackTrim(trackId)
}

export function resolveRegisteredTrackBounds(trim: RegisteredTrackTrim | undefined, durationSeconds: number): RegisteredTrackTrimBounds {
  return provider ? provider.effectiveTrackBounds(trim, durationSeconds) : {introSeconds: 0, endSeconds: undefined}
}

export function subscribeRegisteredTrackTrim(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
