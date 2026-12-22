import {visualExtensionForEntry} from '../motion/visualBridge'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from './rules'
import {compileVisualWidget, type CompiledWidget, type CompiledGesture, validateVisualAction, type VisualManifestLike} from './compiler'
import type {VisualPlaybackController} from './visualPlayback'
import {resolveVisualWidgetCommand} from './controlRegistry'

export type VisualWidgetActionValue = string | number | boolean | undefined

export type VisualWidgetActionCallbacks = {
  readonly onDisplayToggle?: () => void
  readonly onBack?: () => void
  readonly onExpand?: () => void
  readonly onQueue?: () => void
  readonly onFavorite?: () => void
}

function isActiveStatus(status: string): boolean {
  return status === 'playing' || status === 'buffering' || status === 'resolving'
}

function dispatchCommand(playback: VisualPlaybackController, action: string, value: VisualWidgetActionValue, callbacks: VisualWidgetActionCallbacks): boolean {
  const command = resolveVisualWidgetCommand(action, value)
  if (!command) return false
  switch (command.type) {
    case 'display-toggle':
      callbacks.onDisplayToggle?.()
      return true
    case 'player-toggle':
      playback.actions.toggle()
      return true
    case 'player-play':
      if (!isActiveStatus(playback.state.status)) playback.actions.toggle()
      return true
    case 'player-pause':
      if (isActiveStatus(playback.state.status)) playback.actions.toggle()
      return true
    case 'player-next':
      playback.actions.next()
      return true
    case 'player-previous':
      playback.actions.previous()
      return true
    case 'player-seek': {
      const duration = playback.state.durationSeconds
      if (duration > 0) playback.actions.seek(Math.max(0, Math.min(duration, command.ratio * duration)))
      return true
    }
    case 'player-set-volume':
      playback.actions.setVolume(command.value)
      return true
    case 'player-set-mode':
      playback.actions.setPlaybackMode(command.mode)
      return true
    case 'player-favorite':
      playback.actions.toggleFavorite()
      return true
    case 'host-back':
      ;(callbacks.onBack ?? callbacks.onExpand)?.()
      return true
    case 'host-expand':
      ;(callbacks.onExpand ?? callbacks.onBack)?.()
      return true
    case 'host-queue':
      playback.actions.toggleQueue()
      return true
  }
}

export function dispatchVisualWidgetAction(action: string, value: VisualWidgetActionValue, playback: VisualPlaybackController, callbacks: VisualWidgetActionCallbacks = {}) {
  dispatchCommand(playback, action, value, callbacks)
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
// a different slider action, or report bindings that were not mounted. A
// widget may declare both a dial and a horizontal bar for the same action;
// they share one renderer/model so only one control exists and each pointer
// or keyboard operation dispatches one command.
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

export function widgetControlValue(control: Pick<WidgetControl, 'action'>, state: VisualPlaybackController['state']): number {
  if (control.action === 'player.setVolume') return state.volume
  return state.durationSeconds > 0 ? state.progressSeconds / state.durationSeconds : 0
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

function selectRatioGestures(gestures: readonly CompiledGesture[]): readonly CompiledGesture[] {
  const dial = gestures.find(gesture => gesture.kind === 'rotation' || gesture.axis === 'angle')
  const bar = gestures.find(gesture => gesture.kind !== 'rotation' && gesture.axis !== 'angle')
  if (dial) return bar ? [dial, bar] : [dial]
  return bar ? [bar] : []
}

export function prepareWidgetControls(entry: VisualEffectiveEntry, snapshot: VisualSelectionSnapshot, surface: string, _params: Readonly<Record<string, unknown>>, previewManifest?: VisualManifestLike): readonly WidgetControl[] | undefined {
  const manifest = visualWidgetManifest(entry, snapshot, previewManifest)
  // Parameter values are delivered separately as `paramOverrides` so option and
  // instance edits update appearance without recompiling the gesture shell.
  const widget = compileRuntimeWidget(entry, snapshot, undefined, previewManifest)
  if (!manifest || !widget) return
  // The player layout doubles as the compact layout on narrow screens.
  const compactAccessory = surface === 'player' && widget.surfaces.includes('compact-player') && widget.regions.includes('player.accessory')
  if (!widget.surfaces.includes(surface) && !compactAccessory) return
  const controls: WidgetControl[] = []
  for (const control of RATIO_CONTROLS) {
    const gestures = widget.gestures.map(gesture => ratioGesture(gesture, control)).filter((item): item is CompiledGesture => Boolean(item))
    const activeGestures = selectRatioGestures(gestures)
    const selected = activeGestures[0]
    if (!selected) continue
    const mapping = selected.bindings[0]?.mapping
    if (!mapping) continue
    const reachesInput = selected.kind === 'rotation' ? mapping.input === 'angle' && mapping.inMin === -180 && mapping.inMax === 180 : (mapping.input === 'progress' || mapping.input === 'value') && mapping.inMin === 0 && mapping.inMax === 1
    const fullRange = reachesInput && Math.min(mapping.outMin, mapping.outMax) === 0 && Math.max(mapping.outMin, mapping.outMax) === 1
    controls.push({...control, fullRange, widget: {...widget, gestures: activeGestures}, manifest, preview: Boolean(previewManifest && !visualExtensionForEntry(entry, snapshot))})
  }
  return controls
}
