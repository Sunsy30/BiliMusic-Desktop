import {visualExtensionForEntry} from '../motion/visualBridge'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from './rules'
import {compileVisualWidget, validateVisualAction, type VisualManifestLike} from './compiler'
import {usePlayerStore} from '../player/playerStore'

export type VisualWidgetActionValue = string | number | boolean | undefined

export type VisualWidgetActionCallbacks = {
  readonly onDisplayToggle?: () => void
  readonly onBack?: () => void
  readonly onExpand?: () => void
  readonly onQueue?: () => void
  readonly onFavorite?: () => void
}

type PlayerStore = ReturnType<typeof usePlayerStore.getState>

const DISPLAY_ACTIONS = new Set(['display.next', 'display.previous', 'display.toggle'])
const DISPLAY_MODES = new Set(['lyrics', 'stage', 'cover'])
const PLAY_CONTROLS = new Set(['player.toggle', 'player.playPause'])
const FAVORITE_ACTIONS = new Set(['player.favorite', 'player.toggleFavorite'])
const BACK_ACTIONS = new Set(['host.back', 'host.close', 'host.collapse'])

function cycleToMode(store: PlayerStore, value: string) {
  for (let step = 0; step < 4; step++) {
    if (currentModeLabel(store) === value) break
    store.cyclePlaybackMode()
  }
}

function currentModeLabel(store: PlayerStore) {
  if (store.shuffled) return 'shuffle'
  if (store.repeatMode === 'one') return 'single'
  if (store.repeatMode === 'all') return 'repeat'
  return 'ordered'
}

function seekToRatio(store: PlayerStore, value: VisualWidgetActionValue) {
  if (typeof value !== 'number' || store.durationSeconds <= 0) return
  store.seek(Math.max(0, Math.min(store.durationSeconds, value * store.durationSeconds)))
}

function toggleFavorite(store: PlayerStore, callbacks: VisualWidgetActionCallbacks) {
  if (callbacks.onFavorite) {
    callbacks.onFavorite()
    return
  }
  if (typeof window !== 'undefined' && store.current) window.dispatchEvent(new CustomEvent('bilimusic-favorite-toggle', {detail: store.current.id}))
}

function dispatchPlayerAction(store: PlayerStore, action: string, value: VisualWidgetActionValue, callbacks: VisualWidgetActionCallbacks): boolean {
  if (action === 'player.setVolume' && typeof value === 'number') {
    store.setVolume(value)
    return true
  }
  if (PLAY_CONTROLS.has(action)) {
    void store.toggle()
    return true
  }
  if (action === 'player.play') {
    if (store.status !== 'playing') void store.toggle()
    return true
  }
  if (action === 'player.pause') {
    if (store.status === 'playing') void store.toggle()
    return true
  }
  if (action === 'player.next') {
    void store.next()
    return true
  }
  if (action === 'player.previous') {
    void store.previous()
    return true
  }
  if (action === 'player.seek') {
    seekToRatio(store, value)
    return true
  }
  if (action === 'player.setMode' && typeof value === 'string') {
    cycleToMode(store, value)
    return true
  }
  if (FAVORITE_ACTIONS.has(action)) {
    toggleFavorite(store, callbacks)
    return true
  }
  return false
}

function dispatchHostAction(store: PlayerStore, action: string, callbacks: VisualWidgetActionCallbacks): boolean {
  if (BACK_ACTIONS.has(action)) {
    ;(callbacks.onBack ?? callbacks.onExpand)?.()
    return true
  }
  if (action === 'host.expand') {
    ;(callbacks.onExpand ?? callbacks.onBack)?.()
    return true
  }
  if (action === 'host.openQueue') {
    if (callbacks.onQueue) callbacks.onQueue()
    else store.toggleQueue()
    return true
  }
  return false
}

export function dispatchVisualWidgetAction(action: string, value: VisualWidgetActionValue, callbacks: VisualWidgetActionCallbacks = {}) {
  const store = usePlayerStore.getState()
  if (DISPLAY_ACTIONS.has(action)) {
    callbacks.onDisplayToggle?.()
    return
  }
  if (action === 'display.set') {
    if (typeof value === 'string' && DISPLAY_MODES.has(value)) callbacks.onDisplayToggle?.()
    return
  }
  if (dispatchPlayerAction(store, action, value, callbacks)) return
  dispatchHostAction(store, action, callbacks)
}

export type VisualWidgetRuntimeProps = {
  readonly entry: VisualEffectiveEntry
  readonly snapshot: VisualSelectionSnapshot
  readonly surface: string
  readonly region?: string
  readonly compact?: boolean
  readonly showSlider?: boolean
  readonly disabled?: boolean
  readonly params?: Readonly<Record<string, unknown>>
  readonly callbacks?: VisualWidgetActionCallbacks
  readonly onAvailable?: (available: boolean) => void
  readonly previewManifest?: VisualManifestLike
}

export function visualWidgetManifest(entry: VisualEffectiveEntry, snapshot: VisualSelectionSnapshot, previewManifest?: VisualManifestLike): VisualManifestLike | undefined {
  const active = visualExtensionForEntry(entry, snapshot)
  if (active) return active.manifest
  return previewManifest
}

export function compileRuntimeWidget(entry: VisualEffectiveEntry, snapshot: VisualSelectionSnapshot, params?: Readonly<Record<string, unknown>>, previewManifest?: VisualManifestLike) {
  if (entry.kind !== 'plugin' || entry.category !== 'widgets' || !entry.document) return undefined
  const manifest = visualWidgetManifest(entry, snapshot, previewManifest)
  if (!manifest) return undefined
  try {
    return compileVisualWidget(entry.document, {manifest, params})
  } catch {
    try {
      return compileVisualWidget(entry.document, {manifest})
    } catch {
      return undefined
    }
  }
}

export function validateVisualWidgetAction(action: string, value: unknown, entry: VisualEffectiveEntry, snapshot: VisualSelectionSnapshot, previewManifest?: VisualManifestLike) {
  const manifest = visualWidgetManifest(entry, snapshot, previewManifest)
  return validateVisualAction(action, value, {manifest, platforms: [snapshot.platform]})
}
