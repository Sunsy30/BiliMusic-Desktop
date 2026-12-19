import type {ContentEntry} from '../../../packages/plugin-sdk/sdk.mjs'
import {normalizeQueueSource, normalizeQueueSources, type EntryQueue, type Occurrence, type QueueOrigin} from '../../domain/playbackQueue'
import type {Track} from '../../domain/track'
import type {QueueSourceAdapter} from './entryPlayer'
import {buildListPlayback, type BuiltListPlayback, type ListPlaybackInput} from './listPlayback'

export type CatalogSnapshotInput = ListPlaybackInput & {
  sourceId?: string
  origin?: QueueOrigin
  adapter?: QueueSourceAdapter
}
export type BuiltInCatalogAdapterOptions = {
  signal?: AbortSignal
  origin?: QueueOrigin
  readTrack?: (ref: string) => Track | undefined
  details?: (ids: string[], signal: AbortSignal) => Promise<ContentEntry[]>
  resolve?: (item: ContentEntry, signal: AbortSignal) => Promise<Track | undefined>
  more?: (signal: AbortSignal) => Promise<Occurrence[]>
}
export function hasExistingTrackReference(row: Occurrence): boolean {
  return Boolean(row.track) || row.content?.playback?.kind === 'track'
}

export function needsOccurrenceResolution(row: Occurrence): boolean {
  return !(row.hidden || row.status === 'unavailable' || Boolean(row.track))
}

export function defaultBuiltInOrigin(sourceId: string): QueueOrigin {
  return {kind: 'builtin', query: {directory: sourceId}, listRevision: 'v1', orderDigest: sourceId}
}

function snapshotOrigins(snapshot: CatalogSnapshotInput): Record<string, QueueOrigin> | undefined {
  if (snapshot.origins) return normalizeQueueSources(snapshot.origins)
  if (snapshot.sourceId === undefined) return undefined
  let fallback = snapshot.origin
  if (!fallback) fallback = snapshot.adapter?.origin
  if (!fallback) fallback = defaultBuiltInOrigin(snapshot.sourceId)
  return {[snapshot.sourceId]: normalizeQueueSource(fallback).origin}
}

export function admitCatalogSnapshot(snapshot: CatalogSnapshotInput, visible?: ListPlaybackInput['allowed']): BuiltListPlayback | null {
  const entries = snapshot.sourceId === undefined ? snapshot.entries : snapshot.entries.map(entry => (entry.sourceId === undefined ? {...entry, sourceId: snapshot.sourceId} : entry))
  return buildListPlayback({...snapshot, entries, origins: snapshotOrigins(snapshot)}, visible)
}

export function isBuiltInResolution(q: EntryQueue, row: Occurrence, source?: QueueSourceAdapter): boolean {
  if (source?.origin) return normalizeQueueSource(source.origin).origin.kind === 'builtin'
  if (row.sourceId === undefined) return false
  return Object.hasOwn(q.sources, row.sourceId) && normalizeQueueSource(q.sources[row.sourceId]).origin.kind === 'builtin'
}

export function createBuiltInCatalogAdapter(options: BuiltInCatalogAdapterOptions = {}): QueueSourceAdapter {
  const signal = options.signal ?? new AbortController().signal
  const normalized = options.origin ? normalizeQueueSource(options.origin).origin : defaultBuiltInOrigin('builtin')
  const rawOrigin = normalized.kind === 'builtin' ? normalized : {...normalized, kind: 'builtin' as const}
  const origin: QueueOrigin = {...rawOrigin, query: rawOrigin.query, listRevision: rawOrigin.listRevision, orderDigest: rawOrigin.orderDigest}
  const readTrack = options.readTrack
  const adapter: QueueSourceAdapter = {
    signal,
    origin,
    matches: candidate => normalizeQueueSource(candidate).origin.kind === 'builtin',
    details: (ids, cancel) => (options.details ? options.details(ids, cancel) : Promise.resolve([])),
    resolve: (item, cancel) => {
      if (item.playback?.kind === 'track' && readTrack) return Promise.resolve(readTrack(item.playback.track))
      return options.resolve ? options.resolve(item, cancel) : Promise.resolve(undefined)
    }
  }
  if (readTrack) {
    adapter.read = ref => {
      const track = readTrack(ref)
      if (!track) throw new Error('曲目引用已失效')
      return track
    }
  }
  if (options.more) adapter.more = options.more
  return adapter
}
