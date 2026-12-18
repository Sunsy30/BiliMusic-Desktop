import {invoke, isTauri} from '@tauri-apps/api/core'
import {listen} from '@tauri-apps/api/event'
import {getPlayerReadonlyState, subscribePlayerReadonly} from '../player/playerShell'
import {logicalPlaybackIdentity, playbackClock} from '../player/playerStore'
import {getVisualComposition, subscribeVisualComposition} from '../visual/composition'
import {getVisualSelection, subscribeVisualSelection} from '../visual/host'
import {buildHostClock, buildHostStageRequest, type PluginWindowClock, type PluginWindowStageRequest} from './pluginWindowStage'

export const PLUGIN_WINDOW_ACTIVITY_EVENT = 'plugin-window-activity'
export const PLUGIN_WINDOW_CLOCK_INTERVAL_MS = 250
const STAGE_COMMAND = 'plugin_window_host_stage'
const CLOCK_COMMAND = 'plugin_window_host_clock'
const ACTIVITY_COMMAND = 'plugin_window_activity'

export type PluginWindowHostOptions = {
  readonly onStage?: (stage: PluginWindowStageRequest) => void
  readonly onClock?: (clock: PluginWindowClock) => void
}

let hostClockSequence = 0

/** Publish sparse host anchors only while a plugin window is present. */
export function startPluginWindowHost(options: PluginWindowHostOptions = {}) {
  if (!isTauri() || typeof window === 'undefined') return () => undefined
  let disposed = false
  let active = false
  let timer: ReturnType<typeof window.setInterval> | undefined
  let listening = true
  let activityEvents = 0
  const stopListeners: (() => void)[] = []
  const publishStage = (snapshot = getVisualSelection(), composition = getVisualComposition()) => {
    if (disposed || !active) return
    const stage = buildHostStageRequest(snapshot, composition)
    options.onStage?.(stage)
    void invoke(STAGE_COMMAND, {stage}).catch(() => undefined)
  }
  const publishClock = () => {
    if (disposed || !active) return
    const state = getPlayerReadonlyState()
    const clock = buildHostClock(
      {
        id: state.current?.id ?? '',
        session: logicalPlaybackIdentity(),
        position: playbackClock(),
        playing: state.status === 'playing',
        rate: state.rate,
        capturedAt: Date.now(),
        durationSeconds: state.durationSeconds
      },
      hostClockSequence + 1
    )
    if (!clock) return
    hostClockSequence += 1
    options.onClock?.(clock)
    void invoke(CLOCK_COMMAND, {clock}).catch(() => undefined)
  }
  const syncTimer = () => {
    if (disposed) return
    const playing = active && getPlayerReadonlyState().status === 'playing'
    if (playing && timer === undefined) timer = window.setInterval(publishClock, PLUGIN_WINDOW_CLOCK_INTERVAL_MS)
    else if (!playing && timer !== undefined) {
      window.clearInterval(timer)
      timer = undefined
    }
  }
  const setActive = (next: boolean) => {
    if (disposed || next === active) return
    active = next
    if (!active) hostClockSequence = 0
    if (active) {
      publishStage()
      publishClock()
    }
    syncTimer()
  }
  const stopPlayer = subscribePlayerReadonly((state, previous) => {
    if (disposed || !active) return
    const moved = Math.abs(state.progressSeconds - previous.progressSeconds)
    const pausedSeek = state.status !== 'playing' && state.progressSeconds !== previous.progressSeconds
    if (state.current?.id !== previous.current?.id || state.status !== previous.status || state.rate !== previous.rate || moved > 1.2 || pausedSeek) publishClock()
    syncTimer()
  })
  const stopVisual = subscribeVisualSelection(snapshot => publishStage(snapshot))
  const stopComposition = subscribeVisualComposition(() => publishStage())
  const listenerReady = listen<boolean>(PLUGIN_WINDOW_ACTIVITY_EVENT, event => {
    if (disposed) return
    activityEvents += 1
    setActive(Boolean(event.payload))
  })
    .then(stop => {
      if (disposed || !listening) {
        stop()
        return false
      }
      stopListeners.push(stop)
      return true
    })
    .catch(() => false)
  const initialize = async () => {
    const ready = await listenerReady
    if (!ready || disposed) return
    const observedEvents = activityEvents
    try {
      const value = await invoke<boolean>(ACTIVITY_COMMAND)
      if (!disposed && activityEvents === observedEvents && typeof value === 'boolean') setActive(value)
    } catch {
      /* The initial query is advisory; activity events remain authoritative. */
    }
  }
  void initialize()
  return () => {
    if (disposed) return
    disposed = true
    listening = false
    if (!active) hostClockSequence = 0
    active = false
    stopPlayer()
    stopVisual()
    stopComposition()
    if (timer !== undefined) window.clearInterval(timer)
    timer = undefined
    for (const stop of stopListeners.splice(0)) stop()
  }
}
