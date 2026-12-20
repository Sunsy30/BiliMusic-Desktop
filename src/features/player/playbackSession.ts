import {logicalPlaybackIdentity, usePlayerStore} from './playerStore'

export type PlaybackSessionState = {
  readonly current?: {readonly id?: string} | null
  readonly occurrences?: {readonly current?: string} | null
}

/** The active queue occurrence, falling back to the current track for legacy
 * single-track queues. */
export function playbackOccurrenceKey(state: PlaybackSessionState | null | undefined): string {
  const occurrence = state?.occurrences?.current
  if (typeof occurrence === 'string' && occurrence.length > 0) return occurrence
  const trackId = state?.current?.id
  return typeof trackId === 'string' ? trackId : ''
}

/** Gesture ownership is bound to the real playback session and the occurrence
 * appearing at that time. A track id alone cannot distinguish a replay or A-B-A. */
export function playbackSessionKey(session: unknown, state: PlaybackSessionState | null | undefined): string {
  const trackId = state?.current?.id
  return `${String(session ?? '')}\u0000${playbackOccurrenceKey(state)}\u0000${typeof trackId === 'string' ? trackId : ''}`
}

/** Read straight from the live player store so commit checks never depend on a
 * React render having refreshed a prop or ref first. */
export function currentPlaybackSessionKey(): string {
  const state = usePlayerStore.getState()
  return playbackSessionKey(logicalPlaybackIdentity(), state)
}
