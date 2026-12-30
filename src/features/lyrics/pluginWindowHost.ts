import {invoke, isTauri} from '@tauri-apps/api/core'
import {listen} from '../../shared/documentEvents'
import {getPlayerReadonlyState, subscribePlayerReadonly} from '../player/playerShell'
import {logicalPlaybackIdentity, playbackClock} from '../player/playerStore'
import {getVisualComposition, subscribeVisualComposition} from '../visual/composition'
import * as visualHost from '../visual/host'
import {VISUAL_DEVICE_FLOATING_WINDOW} from '../visual/device'
import type {VisualSelectionSnapshot} from '../visual/rules'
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

async function prepareStageSnapshot(snapshot: VisualSelectionSnapshot): Promise<VisualSelectionSnapshot> {
  if (snapshot.window === VISUAL_DEVICE_FLOATING_WINDOW) return snapshot
  const prepare = visualHost.prepareVisualSelection
  if (typeof prepare !== 'function') return snapshot
  try {
    const prepared = await prepare({
      intents: snapshot.intents,
      context: {platform: snapshot.platform, device: snapshot.device, window: VISUAL_DEVICE_FLOATING_WINDOW}
    })
    try {
      return prepared.ok ? prepared.snapshot : snapshot
    } finally {
      try {
        if (typeof prepared.dispose === 'function') prepared.dispose()
      } catch {
        /* Disposing a prepared snapshot must not block stage publication. */
      }
    }
  } catch {
    return snapshot
  }
}

/** Publish sparse host anchors only while a plugin window is present. */
export function startPluginWindowHost(options: PluginWindowHostOptions = {}) {
  if (!isTauri() || typeof window === 'undefined') return () => undefined
  let disposed = false
  let active = false
  let timer: number | undefined
  let listening = true
  let activityEvents = 0
  let stageRequest = 0
  let lastStageRevision = -1
  const stopListeners: (() => void)[] = []
  const publishStage = (snapshot = visualHost.getVisualSelection(), composition = getVisualComposition()) => {
    if (disposed || !active) return
    const request = ++stageRequest
    const send = (floatingSnapshot: VisualSelectionSnapshot) => {
      if (disposed || !active || request !== stageRequest) return
      const revision = Math.max(floatingSnapshot.revision, lastStageRevision)
      lastStageRevision = revision
      const stage = buildHostStageRequest(revision === floatingSnapshot.revision ? floatingSnapshot : Object.freeze({...floatingSnapshot, revision}), composition)
      options.onStage?.(stage)
      void invoke(STAGE_COMMAND, {stage}).catch(() => undefined)
    }
    if (snapshot.window === VISUAL_DEVICE_FLOATING_WINDOW || typeof visualHost.prepareVisualSelection !== 'function') {
      send(snapshot)
      return
    }
    void (async () => {
      let floatingSnapshot = snapshot
      try {
        floatingSnapshot = await prepareStageSnapshot(snapshot)
      } catch {
        /* Fall back to the host snapshot; the stage still publishes. */
      }
      send(floatingSnapshot)
    })()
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
  const stopVisual = visualHost.subscribeVisualSelection(snapshot => publishStage(snapshot))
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
