// Local visual controls (dials, sliders, drag widgets) and host navigation
// gestures share one cancellation path. A system back or host priority change
// invalidates pending local input before it can commit.

export type VisualGestureArbiterStats = {
  readonly active: number
  readonly cancellations: number
  readonly lastReason: string | undefined
  readonly systemBackOwnsInput: boolean
}

type LocalGestureEntry = {readonly cancel: (reason: string) => void}

const localGestures = new Map<symbol, LocalGestureEntry>()
let localGestureCancellations = 0
let lastLocalCancelReason: string | undefined
let systemBackOwnsInput = false
let systemBackResetHandle: ReturnType<typeof setTimeout> | undefined

export function registerLocalVisualGesture(cancel: (reason: string) => void): () => void {
  const token = Symbol('visual-local-gesture')
  localGestures.set(token, {cancel})
  return () => {
    localGestures.delete(token)
  }
}

export function cancelLocalVisualGestures(reason = 'host') {
  const entries = [...localGestures.values()]
  for (const entry of entries) {
    try {
      entry.cancel(reason)
    } catch {
      // One broken control must not stop arbitration for the rest.
    }
  }
  if (entries.length) {
    localGestureCancellations += entries.length
    lastLocalCancelReason = reason
  }
}

export function systemBackOwnsVisualInput(): boolean {
  return systemBackOwnsInput
}

export function markSystemBackVisualInput(durationMs = 0) {
  systemBackOwnsInput = true
  if (systemBackResetHandle !== undefined) clearTimeout(systemBackResetHandle)
  systemBackResetHandle = setTimeout(
    () => {
      systemBackOwnsInput = false
      systemBackResetHandle = undefined
    },
    Math.max(0, durationMs)
  )
}

export function releaseSystemBackVisualInput() {
  systemBackOwnsInput = false
  if (systemBackResetHandle !== undefined) {
    clearTimeout(systemBackResetHandle)
    systemBackResetHandle = undefined
  }
}

export function visualGestureArbiterStats(): VisualGestureArbiterStats {
  return Object.freeze({
    active: localGestures.size,
    cancellations: localGestureCancellations,
    lastReason: lastLocalCancelReason,
    systemBackOwnsInput
  })
}

export function resetVisualGestureArbiter() {
  cancelLocalVisualGestures('reset')
  localGestures.clear()
  localGestureCancellations = 0
  lastLocalCancelReason = undefined
  releaseSystemBackVisualInput()
}
