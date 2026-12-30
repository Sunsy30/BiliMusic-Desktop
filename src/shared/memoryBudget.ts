export type MemoryKind = 'decoded' | 'page' | 'draw'

export type MemoryBudget = {
  used: number
  peak: number
  limit: number
  entries: number
}

export type MemorySnapshot = Record<MemoryKind, MemoryBudget>

export type MemoryLease = {
  readonly bytes: number
  set(bytes: number): void
  release(): void
}

const MIB = 1024 * 1024

// Native auxiliary pages render snapshots. They never receive a second
// pool for private resource handles or standard-page data.
export const viewGeneration = (globalThis as typeof globalThis & {__BM_VIEW_GENERATION__?: string}).__BM_VIEW_GENERATION__
export const MEMORY_LIMITS: Readonly<Record<MemoryKind, number>> = Object.freeze({
  decoded: viewGeneration ? 0 : 64 * MIB,
  page: viewGeneration ? 0 : 64 * MIB,
  draw: 32 * MIB
})

type State = {used: number; peak: number; entries: number}
const states: Record<MemoryKind, State> = {
  decoded: {used: 0, peak: 0, entries: 0},
  page: {used: 0, peak: 0, entries: 0},
  draw: {used: 0, peak: 0, entries: 0}
}
const kinds: readonly MemoryKind[] = ['decoded', 'page', 'draw']

function bytesOf(value: number) {
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : 0
}

function account(kind: MemoryKind, delta: number) {
  const state = states[kind]
  state.used = Math.max(0, state.used + delta)
  if (state.used > state.peak) state.peak = state.used
}

export function reserveMemory(kind: MemoryKind, bytes: number): MemoryLease {
  const state = states[kind]
  let current = bytesOf(bytes)
  let counted = current > 0
  let released = false
  if (counted) {
    state.entries++
    account(kind, current)
  }
  return {
    get bytes() {
      return current
    },
    set(next) {
      if (released) return
      const value = bytesOf(next)
      if (value > 0 && !counted) {
        counted = true
        state.entries++
      } else if (value === 0 && counted) {
        counted = false
        state.entries = Math.max(0, state.entries - 1)
      }
      const delta = value - current
      current = value
      if (delta) account(kind, delta)
    },
    release() {
      if (released) return
      released = true
      if (counted) {
        counted = false
        state.entries = Math.max(0, state.entries - 1)
      }
      if (current) {
        const delta = current
        current = 0
        account(kind, -delta)
      }
    }
  }
}

export function memoryAvailable(kind: MemoryKind, limit = MEMORY_LIMITS[kind]) {
  return Math.max(0, limit - states[kind].used)
}

export function memorySnapshot(): MemorySnapshot {
  const snapshot = {} as MemorySnapshot
  for (const kind of kinds) {
    const state = states[kind]
    snapshot[kind] = {used: state.used, peak: state.peak, limit: MEMORY_LIMITS[kind], entries: state.entries}
  }
  return snapshot
}

export function resetMemoryPeaks() {
  for (const kind of kinds) states[kind].peak = states[kind].used
}

// Measured UTF-16 payload size of retained structured data, matching the
// maximum storage cost used for page-owned artwork strings.
export function serializedMemoryBytes(value: unknown) {
  if (value === undefined) return 0
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text.length * 2 : 0
  } catch {
    return 0
  }
}
