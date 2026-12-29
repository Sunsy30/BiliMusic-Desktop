import {listen} from '../shared/documentEvents'
import type {Track} from '../domain/track'
import {accountEpoch} from './accountScope'
import {scopedCommand, commands, type LocalMusicPlaylist, type LocalMusicImport} from './desktopCommands'
import {fromStoredTrack} from './trackSerialization'

export type LocalPlaylist = LocalMusicPlaylist
export type ImportCounts = Omit<LocalMusicImport, 'cancelled'>
export const localMusicChanged = 'bilimusic-local-music-changed'

export const localSummary = () => scopedCommand(session => commands.localMusicSummary(session))
export const localCover = (trackId: string) => scopedCommand(session => commands.localMusicCover(session, trackId))
export const createLocalPlaylist = (name: string, ids?: string[]) => scopedCommand(session => commands.localMusicCreatePlaylist(session, name, ids ?? null))
export const renameLocalPlaylist = (id: string, name: string) => scopedCommand(session => commands.localMusicRenamePlaylist(session, id, name))
export const deleteLocalPlaylist = (id: string) => scopedCommand(session => commands.localMusicDeletePlaylist(session, id))
export const addLocalTracks = (playlist: string, ids: string[]) => scopedCommand(session => commands.localMusicAddTracks(session, playlist, ids))
export const removeLocalTracks = (playlist: string | null, ids: string[]) => scopedCommand(session => commands.localMusicRemoveTracks(session, playlist, ids))

export function pickLocalMusic(directory: boolean, progress: (counts: ImportCounts) => void) {
  const epoch = accountEpoch()
  return scopedCommand(async expectedAccountSession => {
    const stop = await listen<ImportCounts & {accountSession: string}>('local-music-import-progress', ({payload}) => {
      if (epoch === accountEpoch() && payload.accountSession === expectedAccountSession) progress(payload)
    })
    try {
      if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
      return await commands.localMusicImport(expectedAccountSession, directory)
    } finally {
      stop()
    }
  })
}

// Publish early pages immediately, then double the interval between snapshots.
// A fixed IPC page size bounds serialization without capping library size.
export function readLocalTracks(playlistId: string | null, signal: AbortSignal, preview: (items: Track[]) => void) {
  const epoch = accountEpoch()
  return scopedCommand(async expectedAccountSession => {
    const tracks: Track[] = []
    let next = 1
    let limit = 80
    while (!signal.aborted && epoch === accountEpoch()) {
      const rows = await commands.localMusicTracks(expectedAccountSession, playlistId, tracks.length, limit)
      if (signal.aborted || epoch !== accountEpoch()) break
      for (const row of rows) tracks.push(fromStoredTrack(row))
      if (rows.length < limit) return tracks
      if (tracks.length >= next) {
        preview(tracks.slice())
        next = tracks.length * 2
      }
      limit = 500
    }
    throw new Error('ACCOUNT_SESSION_EXPIRED')
  })
}
