import {createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore} from 'react'
import {getSharedVisualScheduler} from './sampler'
import {logicalPlaybackIdentity, usePlayerStore} from '../player/playerStore'
import {currentPlaybackSessionKey, playbackSessionKey} from '../player/playbackSession'
import {isLocalTrack} from '../../domain/track'
import {subscribeMediaQuery} from '../../shared/subscribeMediaQuery'

export type VisualPlaybackTrack = {
  readonly id: string
  readonly title?: string
  readonly artist?: string
  readonly coverUrl?: string
  readonly liked?: boolean
  readonly durationSeconds?: number
}

export type VisualPlaybackStatus = 'idle' | 'resolving' | 'buffering' | 'playing' | 'paused' | 'error'
export type VisualPlaybackRepeatMode = 'off' | 'all' | 'one'
export type VisualPlaybackMode = 'ordered' | 'repeat' | 'single' | 'shuffle'

export type VisualPlaybackState = {
  readonly current: VisualPlaybackTrack | null
  readonly status: VisualPlaybackStatus
  readonly progressSeconds: number
  readonly durationSeconds: number
  readonly volume: number
  readonly queueOpen: boolean
  readonly shuffled: boolean
  readonly repeatMode: VisualPlaybackRepeatMode
  readonly rate: number
  /** Real playback session plus active occurrence, used to bind progress gestures. */
  readonly sessionKey?: string
}

export type VisualPlaybackActions = {
  readonly toggle: () => void
  readonly previous: () => void
  readonly next: () => void
  readonly seek: (seconds: number) => void
  readonly setVolume: (value: number) => void
  readonly toggleQueue: () => void
  readonly cyclePlaybackMode: () => void
  readonly setPlaybackMode: (mode: VisualPlaybackMode) => void
  readonly toggleFavorite: () => void
}

export type VisualPlaybackController = {
  readonly preview: boolean
  readonly sampleQueue?: readonly VisualPlaybackTrack[]
  readonly state: VisualPlaybackState
  readonly actions: VisualPlaybackActions
  readonly getState?: () => VisualPlaybackState
  readonly subscribe?: (listener: () => void) => () => void
}

type LiveVisualPlaybackCallbacks = {
  readonly onQueue?: () => void
  readonly onFavorite?: () => void
}

type PreviewPlaybackState = VisualPlaybackState & {
  readonly queue: readonly VisualPlaybackTrack[]
  readonly sessionVersion: number
}

type PreviewPlaybackAction =
  | {readonly type: 'toggle'}
  | {readonly type: 'previous'}
  | {readonly type: 'next'}
  | {readonly type: 'seek'; readonly seconds: number}
  | {readonly type: 'setVolume'; readonly value: number}
  | {readonly type: 'toggleQueue'}
  | {readonly type: 'cycleMode'}
  | {readonly type: 'setMode'; readonly mode: VisualPlaybackMode}
  | {readonly type: 'favorite'}

const PLAYBACK_STATUSES = new Set<string>(['idle', 'resolving', 'buffering', 'playing', 'paused', 'error'])
const REPEAT_MODES = new Set<string>(['off', 'all', 'one'])

// A deterministic local sample keeps the editor preview meaningful and
// offline-safe when the real player has no current track. It never points at
// the network or touches the real playback session.
const PREVIEW_SAMPLE_COVER =
  'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2296%22%20height%3D%2296%22%3E%3Cdefs%3E%3ClinearGradient%20id%3D%22g%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%23345971%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23172d3c%22%2F%3E%3C%2FlinearGradient%3E%3C%2Fdefs%3E%3Crect%20width%3D%2296%22%20height%3D%2296%22%20fill%3D%22url(%23g)%22%2F%3E%3C%2Fsvg%3E'
const PREVIEW_SAMPLE_TRACK: VisualPlaybackTrack = Object.freeze({
  id: 'preview:sample:1',
  title: '清梦测试曲',
  artist: '测试歌手',
  coverUrl: PREVIEW_SAMPLE_COVER,
  liked: false,
  durationSeconds: 120
})
const PREVIEW_SAMPLE_NEXT_TRACK: VisualPlaybackTrack = Object.freeze({
  id: 'preview:sample:2',
  title: '下一首测试曲',
  artist: '测试歌手',
  coverUrl: PREVIEW_SAMPLE_COVER,
  liked: false,
  durationSeconds: 180
})

function previewSafeCoverUrl(value: string | undefined): string {
  if (typeof value === 'string' && /^data:image\/(?:svg\+xml|png|jpe?g|webp|gif)[;,]/i.test(value)) return value
  // Blob URLs are local, but a stale/revoked URL would fall back to a broken
  // image; keep the sample artwork deterministic instead.
  return PREVIEW_SAMPLE_COVER
}

export const VisualPlaybackContext = createContext<VisualPlaybackController | undefined>(undefined)

export function useVisualPlayback(): VisualPlaybackController {
  const playback = useContext(VisualPlaybackContext)
  if (!playback) throw new Error('Visual playback controls require a playback boundary')
  return playback
}

const NOOP_SUBSCRIBE = () => () => undefined

/** Local subscription for a primitive or stable-reference slice of playback
 * state. Progress/volume consumers use this while the layout tree itself only
 * subscribes to structural changes. */
export function useVisualPlaybackSelector<T>(selector: (state: VisualPlaybackState) => T): T {
  const playback = useVisualPlayback()
  const subscribe = playback.subscribe ?? NOOP_SUBSCRIBE
  const read = playback.getState ?? (() => playback.state)
  const getSnapshot = () => selector(read())
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function visualPlaybackModeLabel(shuffled: boolean, repeatMode: VisualPlaybackRepeatMode): VisualPlaybackMode {
  if (shuffled) return 'shuffle'
  if (repeatMode === 'one') return 'single'
  if (repeatMode === 'all') return 'repeat'
  return 'ordered'
}

function playbackModeState(mode: VisualPlaybackMode): Pick<VisualPlaybackState, 'shuffled' | 'repeatMode'> {
  if (mode === 'shuffle') return {shuffled: true, repeatMode: 'all'}
  if (mode === 'single') return {shuffled: false, repeatMode: 'one'}
  if (mode === 'repeat') return {shuffled: false, repeatMode: 'all'}
  return {shuffled: false, repeatMode: 'off'}
}

function nextPlaybackMode(label: VisualPlaybackMode): VisualPlaybackMode {
  if (label === 'shuffle') return 'ordered'
  if (label === 'ordered') return 'repeat'
  if (label === 'repeat') return 'single'
  return 'shuffle'
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cloneTrack(value: unknown): VisualPlaybackTrack | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id) return undefined
  return {
    id: value.id,
    ...(typeof value.title === 'string' ? {title: value.title} : {}),
    ...(typeof value.artist === 'string' ? {artist: value.artist} : {}),
    ...(typeof value.coverUrl === 'string' ? {coverUrl: value.coverUrl} : {}),
    ...(typeof value.liked === 'boolean' ? {liked: value.liked} : {}),
    ...(typeof value.durationSeconds === 'number' && Number.isFinite(value.durationSeconds) ? {durationSeconds: value.durationSeconds} : {})
  }
}

function capturePreviewPlayback(sampleQueue?: readonly VisualPlaybackTrack[]): PreviewPlaybackState {
  const sampleOnly = Boolean(sampleQueue?.length)
  const raw = (sampleOnly ? {} : usePlayerStore.getState()) as unknown as Record<string, unknown>
  const status = typeof raw.status === 'string' && PLAYBACK_STATUSES.has(raw.status) ? (raw.status as VisualPlaybackStatus) : 'idle'
  const repeatMode = typeof raw.repeatMode === 'string' && REPEAT_MODES.has(raw.repeatMode) ? (raw.repeatMode as VisualPlaybackRepeatMode) : 'off'
  const queue = Array.isArray(raw.queue) ? raw.queue.map(cloneTrack).filter((track): track is VisualPlaybackTrack => Boolean(track)) : []
  const capturedCurrent = cloneTrack(raw.current)
  if (!capturedCurrent) {
    return {
      current: sampleQueue?.[0] ?? {...PREVIEW_SAMPLE_TRACK},
      status: 'paused',
      progressSeconds: sampleOnly ? 29 : 32,
      durationSeconds: sampleQueue?.[0]?.durationSeconds ?? PREVIEW_SAMPLE_TRACK.durationSeconds ?? 120,
      volume: 0.5,
      queueOpen: false,
      shuffled: false,
      repeatMode: 'off',
      rate: 1,
      queue: sampleQueue?.length ? sampleQueue : [{...PREVIEW_SAMPLE_TRACK}, {...PREVIEW_SAMPLE_NEXT_TRACK}],
      sessionVersion: 0,
      sessionKey: 'preview:0'
    }
  }
  const durationRaw = Math.max(0, finiteNumber(raw.durationSeconds, 0))
  const durationSeconds = durationRaw > 0 ? durationRaw : Math.max(1, capturedCurrent.durationSeconds ?? 120)
  const progressSeconds = Math.min(Math.max(0, finiteNumber(raw.progressSeconds, 0)), durationSeconds)
  const safeCurrent: VisualPlaybackTrack = {...capturedCurrent, coverUrl: previewSafeCoverUrl(capturedCurrent.coverUrl)}
  const safeQueue = queue.map(track => ({...track, coverUrl: previewSafeCoverUrl(track.coverUrl)}))
  return {
    current: safeCurrent,
    status,
    progressSeconds,
    durationSeconds,
    volume: clamp01(finiteNumber(raw.volume, 0)),
    queueOpen: Boolean(raw.queueOpen),
    shuffled: Boolean(raw.shuffled),
    repeatMode,
    rate: finiteNumber(raw.rate, 1),
    queue: safeQueue.length ? safeQueue : [{...safeCurrent}],
    sessionVersion: 0,
    sessionKey: 'preview:0'
  }
}

function stepPreviewTrack(state: PreviewPlaybackState, direction: -1 | 1): PreviewPlaybackState {
  if (state.queue.length > 1) {
    const index = state.queue.findIndex(track => track.id === state.current?.id)
    if (index >= 0) {
      const next = state.queue[(index + direction + state.queue.length) % state.queue.length]
      if (next) {
        const sessionVersion = state.sessionVersion + 1
        return {
          ...state,
          current: {...next},
          progressSeconds: 0,
          durationSeconds: next.durationSeconds ?? state.durationSeconds,
          status: state.status === 'idle' ? 'playing' : state.status,
          sessionVersion,
          sessionKey: `preview:${sessionVersion}`
        }
      }
    }
  }
  if (direction < 0 && state.current && state.progressSeconds > 0) return {...state, progressSeconds: 0}
  return state
}

function togglePreviewPlayback(state: PreviewPlaybackState): PreviewPlaybackState {
  if (!state.current) return state
  return {...state, status: state.status === 'playing' ? 'paused' : 'playing'}
}

function seekPreviewPlayback(state: PreviewPlaybackState, seconds: number): PreviewPlaybackState {
  const target = Math.max(0, finiteNumber(seconds, state.progressSeconds))
  return {...state, progressSeconds: state.durationSeconds > 0 ? Math.min(target, state.durationSeconds) : target}
}

function togglePreviewFavorite(state: PreviewPlaybackState): PreviewPlaybackState {
  if (!state.current) return state
  return {...state, current: {...state.current, liked: !state.current.liked}}
}

function setPreviewMode(state: PreviewPlaybackState, mode: VisualPlaybackMode): PreviewPlaybackState {
  return {...state, ...playbackModeState(mode)}
}

function cyclePreviewMode(state: PreviewPlaybackState): PreviewPlaybackState {
  return setPreviewMode(state, nextPlaybackMode(visualPlaybackModeLabel(state.shuffled, state.repeatMode)))
}

function previewPlaybackReducer(state: PreviewPlaybackState, action: PreviewPlaybackAction): PreviewPlaybackState {
  switch (action.type) {
    case 'toggle':
      return togglePreviewPlayback(state)
    case 'previous':
      return stepPreviewTrack(state, -1)
    case 'next':
      return stepPreviewTrack(state, 1)
    case 'seek':
      return seekPreviewPlayback(state, action.seconds)
    case 'setVolume':
      return {...state, volume: clamp01(action.value)}
    case 'toggleQueue':
      return {...state, queueOpen: !state.queueOpen}
    case 'cycleMode':
      return cyclePreviewMode(state)
    case 'setMode':
      return setPreviewMode(state, action.mode)
    case 'favorite':
      return togglePreviewFavorite(state)
    default:
      return state
  }
}

function liveVisualPlaybackState(): VisualPlaybackState {
  const raw = usePlayerStore.getState() as unknown as Record<string, unknown>
  const status = typeof raw.status === 'string' && PLAYBACK_STATUSES.has(raw.status) ? (raw.status as VisualPlaybackStatus) : 'idle'
  const repeatMode = typeof raw.repeatMode === 'string' && REPEAT_MODES.has(raw.repeatMode) ? (raw.repeatMode as VisualPlaybackRepeatMode) : 'off'
  const sessionKey = playbackSessionKey(logicalPlaybackIdentity(), raw)
  return {
    current: raw.current && typeof raw.current === 'object' ? (raw.current as VisualPlaybackTrack) : null,
    status,
    progressSeconds: Math.max(0, finiteNumber(raw.progressSeconds, 0)),
    durationSeconds: Math.max(0, finiteNumber(raw.durationSeconds, 0)),
    volume: clamp01(finiteNumber(raw.volume, 0)),
    queueOpen: Boolean(raw.queueOpen),
    shuffled: Boolean(raw.shuffled),
    repeatMode,
    rate: finiteNumber(raw.rate, 1),
    sessionKey
  }
}

// The preview clock and reducer live outside the real player store. The
// snapshot is captured once at mount and later changes stay local.
type PreviewStore = {
  readonly getStructuralState: () => PreviewPlaybackState
  readonly getState: () => PreviewPlaybackState
  readonly subscribe: (listener: () => void) => () => void
  readonly dispatch: (action: PreviewPlaybackAction) => void
}

function createPreviewStore(initial: PreviewPlaybackState): PreviewStore {
  let state = initial
  let structural = initial
  const listeners = new Set<() => void>()
  return {
    getState: () => state,
    getStructuralState: () => structural,
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispatch: action => {
      const next = previewPlaybackReducer(state, action)
      if (next === state) return
      state = next
      if (action.type !== 'seek') structural = next
      for (const listener of [...listeners]) listener()
    }
  }
}

// The gallery drives both the progress bar and the lyric stage from one
// local timebase. Never advance the editor's snapshot or the actual player.
function useGalleryClock(store: PreviewStore, sampleOnly: boolean, playing: boolean) {
  useEffect(() => {
    if (!sampleOnly) return
    const preference = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    const scheduler = getSharedVisualScheduler()
    let stop: (() => void) | undefined
    let trayHidden = false
    function sync() {
      stop?.()
      stop = undefined
      const active = playing && !document.hidden && !trayHidden && !preference?.matches
      if (active !== (store.getState().status === 'playing')) store.dispatch({type: 'toggle'})
      if (!active) return
      let previous = scheduler.now()
      stop = scheduler.subscribe(
        now => {
          const elapsed = now - previous
          if (elapsed < 32) return
          previous = now
          const current = store.getState()
          if (current.status !== 'playing' || !current.durationSeconds) return
          store.dispatch({type: 'seek', seconds: (current.progressSeconds + Math.min(250, elapsed) / 1000) % current.durationSeconds})
        },
        {autoFrame: true}
      )
    }
    const onVisibilityChange = () => {
      if (!document.hidden) trayHidden = false
      sync()
    }
    const onTrayHide = () => {
      trayHidden = true
      stop?.()
      stop = undefined
      if (store.getState().status === 'playing') store.dispatch({type: 'toggle'})
    }
    const onTrayWake = () => {
      trayHidden = false
      sync()
    }
    sync()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('bm-main-tray', onTrayHide)
    window.addEventListener('pagehide', onTrayHide)
    window.addEventListener('bm-main-recall', onTrayWake)
    window.addEventListener('pageshow', onTrayWake)
    const unsubscribePreference = preference ? subscribeMediaQuery(preference, sync) : undefined
    return () => {
      stop?.()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('bm-main-tray', onTrayHide)
      window.removeEventListener('pagehide', onTrayHide)
      window.removeEventListener('bm-main-recall', onTrayWake)
      window.removeEventListener('pageshow', onTrayWake)
      unsubscribePreference?.()
    }
  }, [store, sampleOnly, playing])
}

export function usePreviewVisualPlayback(sampleQueue?: readonly VisualPlaybackTrack[], demoPlaying = true): VisualPlaybackController {
  const sampleOnly = Boolean(sampleQueue?.length)
  const store = useMemo(() => createPreviewStore(capturePreviewPlayback(sampleQueue)), [sampleQueue])
  useGalleryClock(store, sampleOnly, demoPlaying)
  // Keep tick updates local to progress and lyric consumers.
  const read = sampleOnly ? store.getStructuralState : store.getState
  const state = useSyncExternalStore(store.subscribe, read, read)
  const actions = useMemo<VisualPlaybackActions>(
    () => ({
      toggle: () => store.dispatch({type: 'toggle'}),
      previous: () => store.dispatch({type: 'previous'}),
      next: () => store.dispatch({type: 'next'}),
      seek: seconds => store.dispatch({type: 'seek', seconds}),
      setVolume: value => store.dispatch({type: 'setVolume', value}),
      toggleQueue: () => store.dispatch({type: 'toggleQueue'}),
      cyclePlaybackMode: () => store.dispatch({type: 'cycleMode'}),
      setPlaybackMode: mode => store.dispatch({type: 'setMode', mode}),
      toggleFavorite: () => store.dispatch({type: 'favorite'})
    }),
    [store]
  )
  return useMemo(
    () => ({
      preview: true,
      ...(sampleOnly ? {sampleQueue: state.queue} : {}),
      state,
      actions,
      getState: store.getState,
      subscribe: store.subscribe
    }),
    [state, actions, store, sampleOnly]
  )
}

function applyLivePlaybackMode(mode: VisualPlaybackMode) {
  for (let step = 0; step < 4; step++) {
    const state = usePlayerStore.getState()
    if (visualPlaybackModeLabel(state.shuffled, state.repeatMode) === mode) return
    state.cyclePlaybackMode()
  }
}

// Player commands are plain module-level functions. They read the current
// store at invocation time, outside the React layout tree and outside any
// component closure, so remounting or replacing layout nodes never owns or
// recreates the playback clock/session.
export const visualPlaybackCommands = Object.freeze({
  toggle: () => {
    void usePlayerStore.getState().toggle()
  },
  previous: () => {
    void usePlayerStore.getState().previous()
  },
  next: () => {
    void usePlayerStore.getState().next()
  },
  seek: (seconds: number) => {
    usePlayerStore.getState().seek(seconds)
  },
  setVolume: (value: number) => {
    usePlayerStore.getState().setVolume(value)
  },
  toggleQueue: () => {
    usePlayerStore.getState().toggleQueue()
  },
  cyclePlaybackMode: () => {
    usePlayerStore.getState().cyclePlaybackMode()
  },
  setPlaybackMode: applyLivePlaybackMode,
  favorite: (callbacks: LiveVisualPlaybackCallbacks) => {
    const track = usePlayerStore.getState().current
    if (isLocalTrack(track)) return
    if (callbacks.onFavorite) {
      callbacks.onFavorite()
      return
    }
    if (track?.id && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('bilimusic-favorite-toggle', {detail: track.id}))
  }
})

export function useLiveVisualPlayback(callbacks: LiveVisualPlaybackCallbacks = {}): VisualPlaybackController {
  const current = usePlayerStore(state => state.current)
  const status = usePlayerStore(state => state.status)
  const durationSeconds = usePlayerStore(state => state.durationSeconds)
  const queueOpen = usePlayerStore(state => state.queueOpen)
  const shuffled = usePlayerStore(state => state.shuffled)
  const repeatMode = usePlayerStore(state => state.repeatMode)
  const rate = usePlayerStore(state => state.rate)
  const readRaw = () => usePlayerStore.getState() as unknown as Record<string, unknown>
  const state = useMemo<VisualPlaybackState>(
    () => ({
      current,
      status,
      durationSeconds,
      queueOpen,
      shuffled,
      repeatMode,
      rate,
      get progressSeconds() {
        return Math.max(0, finiteNumber(readRaw().progressSeconds, 0))
      },
      get volume() {
        return clamp01(finiteNumber(readRaw().volume, 0))
      },
      get sessionKey() {
        return currentPlaybackSessionKey()
      }
    }),
    [current, status, durationSeconds, queueOpen, shuffled, repeatMode, rate]
  )
  const {onFavorite, onQueue} = callbacks
  const actions = useMemo<VisualPlaybackActions>(
    () =>
      Object.freeze({
        toggle: visualPlaybackCommands.toggle,
        previous: visualPlaybackCommands.previous,
        next: visualPlaybackCommands.next,
        seek: visualPlaybackCommands.seek,
        setVolume: visualPlaybackCommands.setVolume,
        toggleQueue: () => {
          if (onQueue) onQueue()
          else visualPlaybackCommands.toggleQueue()
        },
        cyclePlaybackMode: visualPlaybackCommands.cyclePlaybackMode,
        setPlaybackMode: visualPlaybackCommands.setPlaybackMode,
        toggleFavorite: () => visualPlaybackCommands.favorite({onFavorite})
      }),
    [onFavorite, onQueue]
  )
  const subscribe = useCallback((listener: () => void) => {
    const store = usePlayerStore as unknown as {subscribe?: (callback: () => void) => () => void}
    return typeof store.subscribe === 'function' ? store.subscribe(listener) : () => undefined
  }, [])
  return useMemo(
    () => ({
      preview: false,
      state,
      actions,
      getState: liveVisualPlaybackState,
      subscribe
    }),
    [state, actions, subscribe]
  )
}
