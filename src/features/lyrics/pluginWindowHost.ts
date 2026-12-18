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

/** Publish sparse host anchors only while a plugin window is present. */
export function startPluginWindowHost(options: PluginWindowHostOptions = {}) {
  if (!isTauri() || typeof window === 'undefined') return () => undefined
  let disposed = false
  let active = false
  let sequence = 0
  let timer: ReturnType<typeof window.setInterval> | undefined
  let listening = true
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
      sequence + 1
    )
    if (!clock) return
    sequence += 1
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
  void listen<boolean>(PLUGIN_WINDOW_ACTIVITY_EVENT, event => {
    if (!disposed) setActive(Boolean(event.payload))
  })
    .then(stop => {
      if (listening) stopListeners.push(stop)
      else stop()
      return undefined
    })
    .catch(() => undefined)
  void invoke<boolean>(ACTIVITY_COMMAND)
    .then(value => {
      if (!disposed && typeof value === 'boolean') setActive(value)
      return undefined
    })
    .catch(() => undefined)
  return () => {
    if (disposed) return
    disposed = true
    listening = false
    active = false
    stopPlayer()
    stopVisual()
    stopComposition()
    if (timer !== undefined) window.clearInterval(timer)
    timer = undefined
    for (const stop of stopListeners.splice(0)) stop()
  }
}
