import {visualExtensionForEntry} from '../motion/visualBridge'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from './rules'
import {compileVisualWidget, type CompiledWidget, type CompiledGesture, validateVisualAction, type VisualManifestLike} from './compiler'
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
  readonly controls: readonly WidgetControl[]
  readonly disabled?: boolean
  readonly params?: Readonly<Record<string, unknown>>
  readonly callbacks?: VisualWidgetActionCallbacks
  readonly onAvailable?: (available: boolean) => void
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

// A renderer owns one value domain. Never mix the dial's initial value with
// a different slider action, or report bindings that were not mounted.
const RATIO_CONTROLS = [
  {action: 'player.setVolume', capability: 'volume', label: '音量', commit: 'live', read: (state: VisualPlaybackController['state']) => state.volume},
  {action: 'player.seek', capability: 'seek', label: '播放进度', commit: 'end', read: (state: VisualPlaybackController['state']) => (state.durationSeconds > 0 ? state.progressSeconds / state.durationSeconds : 0)}
] as const

type RatioControl = (typeof RATIO_CONTROLS)[number]
export type WidgetControl = RatioControl & {
  readonly widget: CompiledWidget
  readonly manifest: VisualManifestLike
  readonly preview: boolean
  readonly fullRange: boolean
}

function ratioGesture(gesture: CompiledGesture, control: RatioControl): CompiledGesture | undefined {
  if (gesture.kind !== 'rotation' && !(gesture.kind === 'drag' && (!gesture.axis || gesture.axis === 'x'))) return
  const binding = gesture.bindings.find(item => item.action === control.action && item.mapping && (item.event === 'end' || item.event === 'update'))
  if (!binding) return
  const event = control.commit === 'end' ? 'end' : binding.event
  // A drag is one continuous input. Preserve its secondary tap, never send
  // player commands on cancellation or dispatch a second numeric binding.
  const taps = gesture.bindings.filter(item => item.event === 'tap' && !item.mapping)
  return {...gesture, continuous: event === 'update', bindings: [{...binding, event}, ...taps]}
}

export function prepareWidgetControls(entry: VisualEffectiveEntry, snapshot: VisualSelectionSnapshot, surface: string, params: Readonly<Record<string, unknown>>, previewManifest?: VisualManifestLike): readonly WidgetControl[] | undefined {
  const manifest = visualWidgetManifest(entry, snapshot, previewManifest)
  const widget = compileRuntimeWidget(entry, snapshot, params, previewManifest)
  if (!manifest || !widget) return
  // The player layout doubles as the compact layout on narrow screens.
  const compactAccessory = surface === 'player' && widget.surfaces.includes('compact-player') && widget.regions.includes('player.accessory')
  if (!widget.surfaces.includes(surface) && !compactAccessory) return
  const controls: WidgetControl[] = []
  for (const control of RATIO_CONTROLS) {
    const gestures = widget.gestures.map(gesture => ratioGesture(gesture, control)).filter((item): item is CompiledGesture => Boolean(item))
    const selected = gestures.find(item => item.kind === 'rotation') ?? gestures[0]
    const mapping = selected?.bindings[0]?.mapping
    if (!mapping) continue
    const reachesInput = selected.kind === 'rotation' ? mapping.input === 'angle' && mapping.inMin === -180 && mapping.inMax === 180 : (mapping.input === 'progress' || mapping.input === 'value') && mapping.inMin === 0 && mapping.inMax === 1
    const fullRange = reachesInput && Math.min(mapping.outMin, mapping.outMax) === 0 && Math.max(mapping.outMin, mapping.outMax) === 1
    controls.push({...control, fullRange, widget: {...widget, gestures: [selected]}, manifest, preview: Boolean(previewManifest && !visualExtensionForEntry(entry, snapshot))})
  }
  return controls
}
