import type {StoredLyrics} from '../domain/lyrics'
import type {Track} from '../domain/track'
import {candidateLines, hasTimedLyrics} from '../domain/lrc'
import {songTextIdentity, songTitleIdentity, type SongQuery} from '../domain/songIdentity'
import {accountEpoch} from './accountScope'
import {commands, scopedCommand} from './desktopCommands'
import {fromStoredTrack} from './trackSerialization'

// The lyric page, overlay and subtitle controller can request the same song
// simultaneously. Read the file once; a concurrent manual choice always wins
// via lyricsSave(manual=false) in the same account session.
const fileReads = new Map<string, Promise<StoredLyrics | null>>()

export function readLocalMusicLyrics(trackId: string): Promise<StoredLyrics | null> {
  const epoch = accountEpoch()
  const key = `${epoch}:${trackId}`
  const pending = fileReads.get(key)
  if (pending) return pending
  const request = scopedCommand(async session => {
    const rawText = (await commands.localMusicLyrics(session, trackId))?.trim()
    if (!rawText || epoch !== accountEpoch()) return null
    const lines = candidateLines({
      provider: 'local',
      id: 0,
      trackName: '',
      artistName: '',
      albumName: '',
      duration: 0,
      instrumental: false,
      ...(hasTimedLyrics(rawText) ? {syncedLyrics: rawText} : {plainLyrics: rawText})
    })
    if (!lines.length) return null
    return commands.lyricsSave(session, trackId, {provider: 'local', providerLyricId: '0', rawText, parsedJson: JSON.stringify(lines)}, false)
  }).finally(() => fileReads.delete(key))
  fileReads.set(key, request)
  return request
}

// Only enrich a missing cover. Never replace tags, a manual override or a
// user-selected lyric to obtain artwork for a local recording.
export async function fillLocalMusicCover(track: Track, query: SongQuery, artwork: string | undefined, valid: () => boolean): Promise<Track | undefined> {
  if (track.coverUrl || track.titleOverridden || !valid()) return
  let cover = artwork
  if (!cover && query.title && query.artist) {
    const items = await commands.metadataCatalogSearch(query.title, query.artist, 'auto', null)
    if (!valid()) return
    const title = songTitleIdentity(query.title)
    const artist = songTextIdentity(query.artist)
    const album = songTextIdentity(track.album || '')
    const match = items.find(
      item => item.artworkUrl && songTitleIdentity(item.trackName) === title && songTextIdentity(item.artistName) === artist && (!album || songTextIdentity(item.collectionName || '') === album) && (!track.durationSeconds || !item.durationSeconds || Math.abs(item.durationSeconds - track.durationSeconds) < 15)
    )
    cover = match?.artworkUrl ?? undefined
  }
  const url = cover?.replace(/^http:\/\//, 'https://')
  if (!url?.startsWith('https://') || !valid()) return
  const record = await scopedCommand(session => (valid() ? commands.localMusicFillCover(session, track.id, url) : Promise.resolve(null)))
  if (!record || !valid()) return
  const updated = fromStoredTrack(record)
  window.dispatchEvent(new CustomEvent('bilimusic-local-music-updated', {detail: updated}))
  return updated
}
