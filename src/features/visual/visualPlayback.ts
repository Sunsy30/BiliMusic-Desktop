import {createContext, useContext, useMemo, useReducer} from 'react'
import {usePlayerStore} from '../player/playerStore'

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
  readonly state: VisualPlaybackState
  readonly actions: VisualPlaybackActions
}

type LiveVisualPlaybackCallbacks = {
  readonly onQueue?: () => void
  readonly onFavorite?: () => void
}

type PreviewPlaybackState = VisualPlaybackState & {
  readonly queue: readonly VisualPlaybackTrack[]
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

export const VisualPlaybackContext = createContext<VisualPlaybackController | undefined>(undefined)

export function useVisualPlayback(): VisualPlaybackController {
  const playback = useContext(VisualPlaybackContext)
  if (!playback) throw new Error('Visual playback controls require a playback boundary')
  return playback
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

function capturePreviewPlayback(): PreviewPlaybackState {
  const raw = usePlayerStore.getState() as unknown as Record<string, unknown>
  const status = typeof raw.status === 'string' && PLAYBACK_STATUSES.has(raw.status) ? (raw.status as VisualPlaybackStatus) : 'idle'
  const repeatMode = typeof raw.repeatMode === 'string' && REPEAT_MODES.has(raw.repeatMode) ? (raw.repeatMode as VisualPlaybackRepeatMode) : 'off'
  const queue = Array.isArray(raw.queue) ? raw.queue.map(cloneTrack).filter((track): track is VisualPlaybackTrack => Boolean(track)) : []
  return {
    current: cloneTrack(raw.current) ?? null,
    status,
    progressSeconds: Math.max(0, finiteNumber(raw.progressSeconds, 0)),
    durationSeconds: Math.max(0, finiteNumber(raw.durationSeconds, 0)),
    volume: clamp01(finiteNumber(raw.volume, 0)),
    queueOpen: Boolean(raw.queueOpen),
    shuffled: Boolean(raw.shuffled),
    repeatMode,
    rate: finiteNumber(raw.rate, 1),
    queue
  }
}

function stepPreviewTrack(state: PreviewPlaybackState, direction: -1 | 1): PreviewPlaybackState {
  if (state.queue.length > 1) {
    const index = state.queue.findIndex(track => track.id === state.current?.id)
    if (index >= 0) {
      const next = state.queue[(index + direction + state.queue.length) % state.queue.length]
      if (next) {
        return {
          ...state,
          current: {...next},
          progressSeconds: 0,
          durationSeconds: next.durationSeconds ?? state.durationSeconds,
          status: state.status === 'idle' ? 'playing' : state.status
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

export function usePreviewVisualPlayback(): VisualPlaybackController {
  const [state, dispatch] = useReducer(previewPlaybackReducer, undefined, capturePreviewPlayback)
  const actions = useMemo<VisualPlaybackActions>(
    () => ({
      toggle: () => dispatch({type: 'toggle'}),
      previous: () => dispatch({type: 'previous'}),
      next: () => dispatch({type: 'next'}),
      seek: seconds => dispatch({type: 'seek', seconds}),
      setVolume: value => dispatch({type: 'setVolume', value}),
      toggleQueue: () => dispatch({type: 'toggleQueue'}),
      cyclePlaybackMode: () => dispatch({type: 'cycleMode'}),
      setPlaybackMode: mode => dispatch({type: 'setMode', mode}),
      toggleFavorite: () => dispatch({type: 'favorite'})
    }),
    []
  )
  return useMemo(() => ({preview: true, state, actions}), [state, actions])
}

function applyLivePlaybackMode(mode: VisualPlaybackMode) {
  for (let step = 0; step < 4; step++) {
    const state = usePlayerStore.getState()
    if (visualPlaybackModeLabel(state.shuffled, state.repeatMode) === mode) return
    state.cyclePlaybackMode()
  }
}

export function useLiveVisualPlayback(callbacks: LiveVisualPlaybackCallbacks = {}): VisualPlaybackController {
  const current = usePlayerStore(state => state.current)
  const status = usePlayerStore(state => state.status)
  const progressSeconds = usePlayerStore(state => state.progressSeconds)
  const durationSeconds = usePlayerStore(state => state.durationSeconds)
  const volume = usePlayerStore(state => state.volume)
  const queueOpen = usePlayerStore(state => state.queueOpen)
  const shuffled = usePlayerStore(state => state.shuffled)
  const repeatMode = usePlayerStore(state => state.repeatMode)
  const rate = usePlayerStore(state => state.rate)
  const {onFavorite, onQueue} = callbacks
  const actions = useMemo<VisualPlaybackActions>(
    () => ({
      toggle: () => {
        void usePlayerStore.getState().toggle()
      },
      previous: () => {
        void usePlayerStore.getState().previous()
      },
      next: () => {
        void usePlayerStore.getState().next()
      },
      seek: seconds => {
        usePlayerStore.getState().seek(seconds)
      },
      setVolume: value => {
        usePlayerStore.getState().setVolume(value)
      },
      toggleQueue: () => {
        if (onQueue) onQueue()
        else usePlayerStore.getState().toggleQueue()
      },
      cyclePlaybackMode: () => {
        usePlayerStore.getState().cyclePlaybackMode()
      },
      setPlaybackMode: applyLivePlaybackMode,
      toggleFavorite: () => {
        if (onFavorite) {
          onFavorite()
          return
        }
        const track = usePlayerStore.getState().current
        if (track?.id && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('bilimusic-favorite-toggle', {detail: track.id}))
      }
    }),
    [onFavorite, onQueue]
  )
  return useMemo(
    () => ({
      preview: false,
      state: {current, status, progressSeconds, durationSeconds, volume, queueOpen, shuffled, repeatMode, rate},
      actions
    }),
    [current, status, progressSeconds, durationSeconds, volume, queueOpen, shuffled, repeatMode, rate, actions]
  )
}
