import type {ContentEntry} from '../../../packages/plugin-sdk/sdk.mjs'
import {editEntries, queueToken, replaceOccurrence, trackOccurrence, type EntryQueue, type Occurrence, type QueueOrigin} from '../../domain/playbackQueue'
import type {Track} from '../../domain/track'
import {orderedQueueTarget} from '../../domain/contentVisibility'
import {nextRequestedId} from '../../domain/playNext'
import {ShuffleDeck, type ShuffleState} from '../../domain/shuffle'

export type QueueSourceAdapter = {
  signal: AbortSignal
  origin: QueueOrigin
  details: (ids: string[], signal: AbortSignal) => Promise<ContentEntry[]>
  resolve: (item: ContentEntry, signal: AbortSignal) => Promise<Track | undefined>
  more?: (signal: AbortSignal) => Promise<Occurrence[]>
}
type State = {occurrences?: EntryQueue; shuffled: boolean; shuffleState?: ShuffleState; repeatMode: 'off' | 'all' | 'one'}
type Install = {title?: string; reversed?: boolean; reset?: boolean; shuffle?: ShuffleState}
type Ports = {
  read: () => State
  commit: (queue: EntryQueue, options: Install) => void
  play: (track: Track) => Promise<void>
  waiting: () => void
  stopped: (error?: unknown) => void
  offline: () => boolean
}
type Edit = Parameters<typeof editEntries>[2]
export const rowLabel = (row: Occurrence, index: number) => row.content?.title ?? row.track?.displayTitle ?? row.track?.title ?? '第 ' + (index + 1) + ' 首'
export const rowKey = (row: Occurrence) => row.queueEntryId
export const visibleRows = (q: EntryQueue) => q.entries.filter(row => !row.hidden)
function requestedIds(q: EntryQueue, rows: Occurrence[]) {
  const requests = q.requested?.map((id, ticket) => ({id, ticket}))
  return nextRequestedId(
    requests,
    rows.map(row => ({id: row.queueEntryId})),
    q.current
  )
}
export function targetEntry(state: State, direction: -1 | 1, ended: boolean, deck: ShuffleDeck) {
  const q = state.occurrences
  if (!q) return
  const rows = visibleRows(q)
  if (ended && state.repeatMode === 'one' && rows.some(row => row.queueEntryId === q.current)) return q.current
  const next = direction === 1 ? requestedIds(q, rows) : undefined
  if (next) return next
  if (state.shuffled) {
    const items = rows.map(row => ({id: row.queueEntryId, bvid: row.track?.source.bvid ?? row.sourceEntryId, artist: row.track?.artist ?? row.content?.artists?.join(' / ') ?? ''}))
    return deck.target(items, q.current ?? '', direction)
  }
  return orderedQueueTarget(q.entries.map(rowKey), rows.map(rowKey), q.current ?? '', direction, !ended || state.repeatMode === 'all')
}

export class EntryPlayer {
  private readonly sources = new Map<string, QueueSourceAdapter>()
  private readonly loading = new Set<string>()
  private action?: AbortController
  private metadata = new AbortController()
  private deck = new ShuffleDeck()
  constructor(private ports: Ports) {}
  get queue() {
    return this.ports.read().occurrences
  }
  get resolving() {
    return !!this.action
  }
  stop() {
    this.action?.abort()
    this.action = undefined
  }
  pause() {
    this.stop()
    const q = this.queue
    if (q) this.commit({...q, entries: q.entries.map(row => (row.status === 'resolving' ? {...row, status: 'pending'} : row))})
    this.ports.stopped()
  }
  filter(allowed: (track: Track) => boolean) {
    const q = this.queue
    if (!q) return
    const entries = q.entries.map(row => (row.track && Boolean(row.hidden) === allowed(row.track) ? {...row, hidden: !row.hidden} : row))
    if (entries.some((row, i) => row !== q.entries[i])) this.commit({...q, entries, revision: q.revision + 1})
  }
  reset() {
    this.stop()
    this.metadata.abort()
    this.metadata = new AbortController()
    this.sources.clear()
    this.loading.clear()
    this.deck.reset()
  }
  attach(id: string, source: QueueSourceAdapter) {
    this.sources.set(id, source)
  }
  private commit(queue: EntryQueue, options: Install = {}) {
    for (const id of this.sources.keys()) if (!Object.prototype.hasOwnProperty.call(queue.sources, id)) this.sources.delete(id)
    this.ports.commit(queue, options)
  }
  install(queue: EntryQueue, title: string, sourceId: string, source: QueueSourceAdapter) {
    this.reset()
    this.attach(sourceId, source)
    this.commit(queue, {title, reset: true})
  }
  edit(queue: EntryQueue, token: string, edit: Edit, source?: {id: string; adapter: QueueSourceAdapter}) {
    if (this.queue && queueToken(this.queue) !== token) throw new Error('队列已更新')
    const next = editEntries(this.queue ?? queue, token, edit)
    if (source) this.attach(source.id, source.adapter)
    if (!next.current && queue.current && this.resolving) {
      this.stop()
      this.ports.stopped()
    }
    if (!next.entries.length) this.reset()
    this.commit(next, {reversed: edit.kind === 'reverse'})
    return next
  }
  append(tracks: Track[], where: 'next' | 'last' | number) {
    const q = this.queue
    if (!q || !tracks.length) return
    return this.edit(q, queueToken(q), {kind: 'insert', rows: tracks.map(t => trackOccurrence(t)), where})
  }
  change(edit: Edit) {
    const q = this.queue
    if (q) this.edit(q, queueToken(q), edit)
  }
  rebind(qid: string, id: string, track: Track, manual = true) {
    const q = this.queue
    const item = q?.entries.find(r => r.queueEntryId === id)
    if (!q || q.queueId !== qid || !item) return
    if (q.current === id && this.resolving) {
      this.stop()
      this.ports.stopped()
    }
    this.commit(replaceOccurrence(q, id, item.bindingVersion, {track, status: 'ready', manual}))
  }
  private async fetchGroup(queueId: string, sourceId: string, rows: Occurrence[], signal: AbortSignal) {
    const source = this.sources.get(sourceId)
    if (!source || source.signal.aborted || signal.aborted) return
    const items = await source.details(
      rows.map(row => row.sourceEntryId),
      signal
    )
    const q = this.queue
    if (!q || q.queueId !== queueId || signal.aborted || source.signal.aborted) return
    const result = new Map(items.map(item => [item.sourceEntryId, item]))
    const targets = new Set(rows.map(rowKey))
    const entries = q.entries.map(row => {
      if (row.sourceId !== sourceId || !targets.has(row.queueEntryId) || row.content) return row
      const content = result.get(row.sourceEntryId)
      return content ? {...row, content} : row
    })
    this.commit({...q, entries})
  }
  async details(rows: Occurrence[]) {
    const q = this.queue
    if (!q || this.ports.offline()) return
    const groups = new Map<string, Occurrence[]>()
    for (const row of rows) {
      if (row.content || !row.sourceId || this.loading.has(row.queueEntryId)) continue
      const group = groups.get(row.sourceId) ?? []
      group.push(row)
      groups.set(row.sourceId, group)
      this.loading.add(row.queueEntryId)
    }
    const signal = this.metadata.signal
    try {
      for (const [id, group] of groups) await this.fetchGroup(q.queueId, id, group, signal)
    } finally {
      for (const group of groups.values()) for (const row of group) this.loading.delete(row.queueEntryId)
    }
  }
  private async resolve(row: Occurrence, signal: AbortSignal) {
    if (row.track) return row.track
    const source = this.sources.get(row.sourceId ?? '')
    if (!source || source.signal.aborted || this.ports.offline()) return
    const content = row.content ?? (await source.details([row.sourceEntryId], signal))[0]
    if (!content || content.sourceEntryId !== row.sourceEntryId || signal.aborted || source.signal.aborted) return
    const active = this.queue
    if (active && !row.content) {
      const entries = active.entries.map(r => (r.queueEntryId === row.queueEntryId && !r.content ? {...r, content} : r))
      this.commit({...active, entries})
    }
    const track = await source.resolve(content, signal)
    if (!signal.aborted && !source.signal.aborted) return track
  }
  private async bind(q: EntryQueue, row: Occurrence, signal: AbortSignal) {
    const track = await this.resolve(row, signal)
    const active = this.queue
    if (signal.aborted || active?.queueId !== q.queueId || active.current !== row.queueEntryId) return
    if (!track) throw new Error('未找到可播放的视频')
    if (!row.track) {
      const next = replaceOccurrence(active, row.queueEntryId, row.bindingVersion, {track, status: 'ready'})
      if (active === next) return
      this.commit(next)
    }
    return track
  }
  async select(id: string, options: Install = {}) {
    const q = this.queue
    const row = q?.entries.find(r => r.queueEntryId === id && !r.hidden)
    if (!q || !row) return false
    this.stop()
    const action = (this.action = new AbortController())
    const selected = {
      ...q,
      current: id,
      requested: q.requested?.filter(r => r !== id),
      entries: q.entries.map(r => {
        if (r.track) return r
        if (r === row) return {...r, status: 'resolving' as const}
        return r.status === 'resolving' ? {...r, status: 'pending' as const} : r
      })
    }
    this.ports.waiting()
    this.commit(selected, options)
    try {
      const track = await this.bind(q, row, action.signal)
      if (!track || action.signal.aborted) return false
      this.action = undefined
      await this.ports.play(track)
      return true
    } catch (error) {
      const active = this.queue
      if (action.signal.aborted || active?.queueId !== q.queueId || active.current !== id) return false
      if (!row.track) this.commit(replaceOccurrence(active, id, row.bindingVersion, {status: 'unavailable'}))
      this.ports.stopped(error)
      return false
    } finally {
      if (this.action === action) this.action = undefined
    }
  }
  private async extend(q: EntryQueue) {
    const id = q.entries.at(-1)?.sourceId
    const source = id ? this.sources.get(id) : undefined
    if (!source?.more || source.signal.aborted || this.ports.offline()) return
    const extra = await source.more(this.metadata.signal)
    const active = this.queue
    if (!id || !active?.sources[id] || active.queueId !== q.queueId || !extra.length || source.signal.aborted) return
    this.change({kind: 'insert', where: 'last', rows: extra, sources: {[id]: source.origin}})
  }
  async advance(direction: -1 | 1, ended = false) {
    const q = this.queue
    if (!q) return
    if (direction === 1 && q.current === q.entries.at(-1)?.queueEntryId && this.ports.read().repeatMode !== 'one') {
      try {
        await this.extend(q)
      } catch (error) {
        if (this.queue?.queueId === q.queueId && this.queue.current === q.current) this.ports.stopped(error)
        return
      }
      if (this.queue?.queueId !== q.queueId || this.queue.current !== q.current) return
    }
    const state = this.ports.read()
    if (!state.shuffled) this.deck.reset()
    else if (state.shuffleState) this.deck = new ShuffleDeck(Math.random, state.shuffleState)
    const target = targetEntry(state, direction, ended, this.deck)
    if (!target) {
      this.ports.stopped()
      return
    }
    await this.select(target, state.shuffled ? {shuffle: this.deck.snapshot()} : {})
  }
}
