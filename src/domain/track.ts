import type {SourceTitleContext} from './sourceTitle'
import type {ImportedEntry} from './importedEntry'
import type {RecommendationBindingRef} from './recommendation'
export type TrackSource = {
  provider: 'bilibili' | 'local'
  bvid: string
  aid?: number
  cid: number
  page: number
  uploaderId?: number
  uploaderName?: string
}

export type Track = {
  id: string
  source: TrackSource
  title: string
  artist?: string
  album?: string
  coverUrl?: string
  durationSeconds: number
  liked: boolean
  sourceExpired?: boolean
  resolveParts?: boolean
  chapterContext?: boolean
  sourceTitleContext?: SourceTitleContext
  titleOverridden?: boolean
  displayTitle?: string
  videoTitle?: string
  publishedAt?: number
  playCount?: number
  partCount?: number
  /** Playlist-local catalog presentation; never a manual metadata override. */
  importedEntry?: ImportedEntry
  importedSourceMetadata?: Pick<Track, 'title' | 'displayTitle' | 'artist' | 'album' | 'coverUrl'>
  recommendationBinding?: RecommendationBindingRef
}

// Imported media has an opaque library key. Legacy local:<id> tracks referred
// to retired files and must never be restored as new library entries.
export function isLocalTrackId(id?: string | null): boolean {
  return !!id && /^local:music:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)
}

export function isLocalTrack(track?: Track | null): boolean {
  return track?.source?.provider === 'local' && isLocalTrackId(track.id)
}

export function canRestoreTrack(track: Track) {
  if (!track.id.startsWith('local:')) return track.source?.provider !== 'local'
  return isLocalTrack(track) && track.source.bvid === track.id && track.source.cid === 1 && track.source.page === 1 && !track.resolveParts
}

export const sourceIdentity = (source: TrackSource) => `${source.provider}:${source.bvid}:${source.cid}`
