import {isLocalTrack, type Track} from '../../domain/track'
import {songQueries, type SongQuery} from '../../domain/songIdentity'
import {fillLocalMusicCover} from '../../services/localMusicLyrics'
import {trackMetadataVersion} from '../../services/trackMetadataCommands'
import {accountEpoch} from '../../services/accountScope'
import {getStoredLyrics, inDesktopShell, saveStoredLyrics} from '../../services/desktopApi'
import type {LyricCandidate} from '../../domain/lyrics'
import {usePlayerStore} from '../player/playerStore'
import {useOfflinePlayback} from '../player/offlinePlayback'
import {candidateLines} from '../../domain/lrc'
import {searchBuiltInLyrics} from './lyricSearch'

import {resolveSongQueries} from '../../services/songRecognition'

export {chooseAutomaticLyrics} from '../../domain/automaticLyrics'
import {chooseAutomaticLyrics} from '../../domain/automaticLyrics'

async function findAutomaticLyrics(track: Track, queries: readonly SongQuery[], signal: AbortSignal, valid: () => boolean) {
  for (const query of queries) {
    if (!query.title || !valid()) return
    try {
      const result = await searchBuiltInLyrics({title: query.title, artist: query.artist || undefined, forceRefresh: false, durationSeconds: track.durationSeconds, signal, resolvedQuery: true})
      if (!valid()) return
      const candidate = chooseAutomaticLyrics(track, result.candidates, query)
      if (candidate) return candidate
    } catch {
      if (!valid()) return
    }
  }
}

export function startAutomaticLyrics() {
  if (!inDesktopShell) return
  let active = true
  const attempted = new Map<string, number>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let scheduled = ''
  let pending: AbortController | undefined
  const keyFor = (track: Track) => `${accountEpoch()}:${JSON.stringify([track.id, track.title, track.artist, track.source?.uploaderName, track.durationSeconds])}`
  const run = async (track: Track, key: string, signal: AbortSignal) => {
    const valid = () => {
      const current = usePlayerStore.getState().current
      return active && !signal.aborted && !useOfflinePlayback.getState().offline && current !== null && keyFor(current) === key
    }
    try {
      const local = isLocalTrack(track)
      const saved = await getStoredLyrics(track.id)
      if (!valid() || (saved && !local)) return
      const metadataVersion = trackMetadataVersion(track.id)
      // Local tags and basenames need no video title recognition. Send only
      // normalized title/artist to the configured lyric and catalog providers.
      const queries = local ? songQueries(track) : (await resolveSongQueries({...track, signal})).queries
      const cover = async (candidate?: LyricCandidate) => {
        if (!local || !valid()) return
        const query = candidate ? {title: candidate.trackName, artist: candidate.artistName} : queries[0]
        if (!query) return
        const currentCover = () => valid() && trackMetadataVersion(track.id) === metadataVersion
        const updated = await fillLocalMusicCover(track, query, candidate?.artworkUrl, currentCover)
        if (updated && currentCover()) usePlayerStore.getState().updateTrack(updated, metadataVersion)
      }
      if (saved) return await cover()
      const candidate = await findAutomaticLyrics(track, queries, signal, valid)
      if (!candidate || !candidateLines(candidate).length) return await cover()
      // Recheck after the network request: a manual selection may have won.
      if ((await getStoredLyrics(track.id)) || !valid()) return
      const result = await saveStoredLyrics(track.id, candidate, candidateLines(candidate), false)
      if (valid()) window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: result}))
      if (!result.selectedManually) await cover(candidate)
    } catch {
      /* Automatic lookup must never interrupt playback or show an error dialog. */
    }
  }
  const schedule = () => {
    const state = usePlayerStore.getState()
    const key = !useOfflinePlayback.getState().offline && state.current && state.status === 'playing' ? keyFor(state.current) : ''
    if (key === scheduled) return
    scheduled = key
    pending?.abort()
    clearTimeout(timer)
    if (!key || !state.current || Date.now() - (attempted.get(key) || 0) < 120_000) return
    const track = state.current
    const controller = new AbortController()
    pending = controller
    timer = setTimeout(() => {
      attempted.set(key, Date.now())
      if (attempted.size > 100) attempted.delete(attempted.keys().next().value!)
      void run(track, key, controller.signal)
    }, 600)
  }
  const unsubscribe = usePlayerStore.subscribe(schedule)
  const unsubscribeOffline = useOfflinePlayback.subscribe(schedule)
  schedule()
  return () => {
    active = false
    pending?.abort()
    clearTimeout(timer)
    unsubscribe()
    unsubscribeOffline()
  }
}
