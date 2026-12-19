import {visualExtensionForEntry} from '../motion/visualBridge'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from './rules'
import {compileVisualWidget, validateVisualAction, type VisualManifestLike} from './compiler'
import type {VisualPlaybackController, VisualPlaybackMode} from './visualPlayback'

export type VisualWidgetActionValue = string | number | boolean | undefined

export type VisualWidgetActionCallbacks = {
  readonly onDisplayToggle?: () => void
  readonly onBack?: () => void
  readonly onExpand?: () => void
  readonly onQueue?: () => void
  readonly onFavorite?: () => void
}

const DISPLAY_ACTIONS = new Set(['display.next', 'display.previous', 'display.toggle'])
const DISPLAY_MODES = new Set(['lyrics', 'stage', 'cover'])
const PLAY_CONTROLS = new Set(['player.toggle', 'player.playPause'])
const FAVORITE_ACTIONS = new Set(['player.favorite', 'player.toggleFavorite'])
const BACK_ACTIONS = new Set(['host.back', 'host.close', 'host.collapse'])
const PLAYBACK_MODES = new Set<string>(['ordered', 'repeat', 'single', 'shuffle'])

function seekToRatio(playback: VisualPlaybackController, value: VisualWidgetActionValue) {
  const duration = playback.state.durationSeconds
  if (typeof value !== 'number' || duration <= 0) return
  playback.actions.seek(Math.max(0, Math.min(duration, value * duration)))
}

function dispatchPlayerAction(playback: VisualPlaybackController, action: string, value: VisualWidgetActionValue): boolean {
  if (action === 'player.setVolume' && typeof value === 'number') {
    playback.actions.setVolume(value)
    return true
  }
  if (PLAY_CONTROLS.has(action)) {
    playback.actions.toggle()
    return true
  }
  if (action === 'player.play') {
    if (playback.state.status !== 'playing') playback.actions.toggle()
    return true
  }
  if (action === 'player.pause') {
    if (playback.state.status === 'playing') playback.actions.toggle()
    return true
  }
  if (action === 'player.next') {
    playback.actions.next()
    return true
  }
  if (action === 'player.previous') {
    playback.actions.previous()
    return true
  }
  if (action === 'player.seek') {
    seekToRatio(playback, value)
    return true
  }
  if (action === 'player.setMode' && typeof value === 'string' && PLAYBACK_MODES.has(value)) {
    playback.actions.setPlaybackMode(value as VisualPlaybackMode)
    return true
  }
  if (FAVORITE_ACTIONS.has(action)) {
    playback.actions.toggleFavorite()
    return true
  }
  return false
}

function dispatchHostAction(playback: VisualPlaybackController, action: string, callbacks: VisualWidgetActionCallbacks): boolean {
  if (BACK_ACTIONS.has(action)) {
    ;(callbacks.onBack ?? callbacks.onExpand)?.()
    return true
  }
  if (action === 'host.expand') {
    ;(callbacks.onExpand ?? callbacks.onBack)?.()
    return true
  }
  if (action === 'host.openQueue') {
    playback.actions.toggleQueue()
    return true
  }
  return false
}

export function dispatchVisualWidgetAction(action: string, value: VisualWidgetActionValue, playback: VisualPlaybackController, callbacks: VisualWidgetActionCallbacks = {}) {
  if (DISPLAY_ACTIONS.has(action)) {
    callbacks.onDisplayToggle?.()
    return
  }
  if (action === 'display.set') {
    if (typeof value === 'string' && DISPLAY_MODES.has(value)) callbacks.onDisplayToggle?.()
    return
  }
  if (dispatchPlayerAction(playback, action, value)) return
  dispatchHostAction(playback, action, callbacks)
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
