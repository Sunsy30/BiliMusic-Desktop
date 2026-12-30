import type {NativeAudioState} from './contracts'
import {desktopOutput, receive} from './desktopOutput'
import type {Resolved} from './queueSchedule'
import type {Occurrence} from '../../domain/playbackQueue'
import {requireRandomUuid} from '../../shared/randomUuid'
import type {StorageValue} from 'zustand/middleware'
import {invoke} from '@tauri-apps/api/core'
import {configureQueueIdGenerator, legacyQueue, normalizeQueueSources, persistQueueSources, queueSourceBindings, readyTracks, type QueueDraft, type EntryQueue, type PluginSourceBinding} from '../../domain/playbackQueue'
import {isLocalTrackId, type Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {packQueueBase} from '../../domain/contentVisibility'

configureQueueIdGenerator(requireRandomUuid)

type Draft = QueueDraft & {progressSeconds?: number; durationSeconds?: number; queueReversed?: boolean; queueSource?: unknown; queueOrigins?: unknown; queueSourceBindings?: Record<string, PluginSourceBinding>; shuffleState?: unknown; shuffled?: boolean; offlineQueue?: boolean}
type Stored = Omit<EntryQueue, 'sources'> & Pick<Draft, 'queueReversed' | 'queueSource' | 'queueOrigins'> & {sources?: unknown}
type Checkpoint = Pick<Draft, 'progressSeconds' | 'durationSeconds' | 'shuffleState'> & {current?: string; detached?: Track; nativeSession?: string}
type Result = {session: string; stamp?: string; document?: Stored; checkpoint?: Checkpoint; legacy?: StorageValue<Draft>}
type Page = Result & {structure?: string; length?: number; offset?: number; playback?: NativeAudioState}
function checkContinuation(first: Page, page: Page, offset: number) {
  const previous = first.playback
  if (previous && (page.playback?.engineInstanceId !== previous.engineInstanceId || (page.playback?.sequence ?? -1) < (previous.sequence ?? -1))) throw Error('播放快照已失效')
  if (page.session !== first.session || page.structure !== first.structure || page.offset !== offset || page.length !== first.length || !page.document?.entries.length) throw Error('队列分页已失效')
  return page.document.entries
}
export async function readQueuePages(read: (offset: number) => Promise<Page>, valid: () => boolean, preview: (rows: Track[] | EntryQueue) => void, project: (state: NativeAudioState) => void = () => {}) {
  const first = await read(0)
  if (!first.document || first.length === undefined) return first
  if (!valid() || first.offset !== 0 || !first.structure) throw Error('队列读取已失效')
  const entries = first.document.entries
  if (entries.length < first.length && entries.length === 0) throw Error('缺少队列首页')
  if (first.playback) project(first.playback)
  if (entries.length < first.length) {
    const doc = first.document
    preview(doc.managed ? {...doc, entries: entries.slice(), current: first.checkpoint?.current, sources: normalizeQueueSources(doc.sources)} : entries.flatMap(r => (!r.hidden && r.track ? [r.track] : [])))
  }
  const seen = new Set(entries.map(r => r.queueEntryId))
  while (entries.length < first.length) {
    const page = await read(entries.length)
    if (!valid()) throw Error('队列读取已失效')
    for (const entry of checkContinuation(first, page, entries.length)) {
      if (seen.has(entry.queueEntryId)) throw Error('队列分页重复')
      seen.add(entry.queueEntryId)
      entries.push(entry)
    }
    first.checkpoint = page.checkpoint
    first.stamp = page.stamp
    if (page.playback && (page.playback.sequence ?? 0) > (first.playback?.sequence ?? -1)) {
      first.playback = page.playback
      project(page.playback)
    }
  }
  if (entries.length !== first.length || seen.size !== entries.length) throw Error('队列不完整')
  return first
}
// Only unresolved bindings are eligible for automatic adoption. On a gap
// discard the entire tentative batch and fall back to a paged snapshot.
export async function readBindingChanges(model: EntryQueue, read: (known: [number, string, number][]) => Promise<[number, Occurrence][] | null>, valid: () => boolean) {
  const changes: Occurrence[] = []
  for (let start = 0; start < model.entries.length; start += 512) {
    const known: [number, string, number][] = []
    for (let i = start; i < Math.min(start + 512, model.entries.length); i++) {
      const row = model.entries[i]
      if (!row.track && !row.hidden && !row.manual) known.push([i, row.queueEntryId, row.bindingVersion])
    }
    if (!known.length) continue
    const batch = await read(known)
    if (!valid()) throw Error('队列绑定已失效')
    if (!batch) return
    let previous = start - 1
    for (const [pos, row] of batch) {
      const old = model.entries[pos]
      if (!old || pos <= previous || pos >= start + 512 || old.queueEntryId !== row.queueEntryId || old.sourceId !== row.sourceId || old.sourceEntryId !== row.sourceEntryId || old.bindingVersion >= row.bindingVersion) return
      previous = pos
      changes.push(row)
    }
  }
  return changes
}
type Transport = <T>(command: string, args?: Record<string, unknown>) => Promise<T>
type Loaded = {queue: Track[]; base?: Track[]; model: EntryQueue}

export class QueueIndex {
  private last?: Loaded
  read(state: Draft) {
    if (state.occurrences) return state.occurrences
    const last = this.last
    if (last && last.queue === state.queue && last.base === state.queueBase && last.model.entries.length === (state.queueBase ?? state.queue).length && (!state.queueId || last.model.queueId === state.queueId)) return last.model
    const model = legacyQueue(state, last?.model)
    this.remember(state, model)
    return model
  }
  remember(state: Draft, model: EntryQueue) {
    this.last = {queue: state.queue, base: state.queueBase, model}
  }
}
export const playbackIndex = new QueueIndex()

// Persist media identities only. A resolver can recreate transient URLs and
// page/session capabilities, which must never survive a process restart.
function durable(_key: string, value: unknown) {
  if (['password', 'cookie', 'token', 'authorization', 'accountSession', 'trackRef', 'viewHandle', 'playUrl', 'audioUrl', 'mediaUrl', 'artwork', 'artworkUrls'].includes(_key)) return undefined
  if (_key === 'coverUrl' && typeof value === 'string' && !isLocalTrackId(value)) return /^https?:\/\//.test(value) ? value.split(/[?#]/, 1)[0] : undefined
  if (_key === 'playback' && (value as {kind?: string} | undefined)?.kind === 'track') return undefined
  if (_key === 'status' && value === 'resolving') return 'pending'
  return value
}
const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value, durable)) as T
function documentFor(state: Draft, model: EntryQueue): Stored {
  const {queueOrigins, queueReversed, queueSource, queueSourceBindings} = state
  const sources = persistQueueSources(model.sources, queueSourceBindings)
  return clean({...model, sources, queueOrigins, queueReversed, queueSource})
}
function tick(state: Draft, model: EntryQueue): Checkpoint {
  const {progressSeconds, durationSeconds, shuffleState} = state
  const current = model.managed ? model.current : model.entries.find(row => row.track?.id === state.current?.id)?.queueEntryId
  return clean({progressSeconds, durationSeconds, shuffleState: state.shuffled === false ? null : shuffleState, current, detached: (!current && state.current) || undefined})
}
function applyDocument(doc: Stored, checkpoint: Checkpoint): Draft {
  const {queueOrigins, queueReversed, queueSource, ...rest} = doc
  const {current, detached, ...progress} = checkpoint
  delete progress.nativeSession
  const queueBase = doc.entries.flatMap(r => (r.track ? [r.track] : []))
  const active = doc.entries.find(row => row.queueEntryId === current)?.track ?? detached ?? null
  const sources = normalizeQueueSources(doc.sources)
  const bindings = queueSourceBindings(doc.sources)
  const queue = readyTracks({...doc, sources})
  const occurrences = {...rest, sources, current}
  return {
    ...progress,
    current: active,
    queueId: doc.queueId,
    queueOrigins,
    queueReversed,
    queueSource,
    ...(Object.keys(bindings).length ? {queueSourceBindings: bindings} : {}),
    queue,
    queueBase,
    occurrences: doc.managed ? occurrences : undefined
  }
}
function preferenceState(state: Draft) {
  const {queueId, queue, current, queueOrder, hiddenQueueTracks, currentIndex, queueBase, occurrences, queueOrigins, queueSource, queueSourceBindings, queueReversed, progressSeconds, durationSeconds, shuffleState, offlineQueue, ...prefs} = state
  return prefs
}
function safePreferences(key: string, state: Draft, version?: number) {
  if (Reflect.get(globalThis, 'biliMusicQueueRecoveryReady') === true) return
  const raw = JSON.stringify({state: preferenceState(state), version})
  if (localStorage.getItem(key) !== raw) localStorage.setItem(key, raw)
}

function hasQueueSnapshot(state: Draft | undefined) {
  return Boolean(state && ((Array.isArray(state.queue) && state.queue.length) || state.current || state.occurrences))
}

// Only the main window owns persistence. Writes are serialized within the
// session and compare the previous transaction stamp under the SQLite lock.
export class QueueJournal {
  preview?: (rows: Track[] | EntryQueue) => void
  private session?: string
  private stamp?: string
  private nativeSession?: string
  private authority?: Checkpoint
  private clockRevision = 0
  private retiredQueue?: string
  observeNative(session: string) {
    this.nativeSession = session
  }
  handoffToWeb() {
    this.nativeSession = undefined
    this.authority = undefined
    this.clockRevision++
    if (!this.ready || !this.session) return
    const {generation, session, epoch} = this
    this.chain = this.chain
      .then(async () => {
        if (!this.live(generation, epoch) || session !== this.session || this.nativeSession !== undefined) return undefined
        const latest = await this.transport<Result>('playback_queue_read')
        if (!this.live(generation, epoch) || latest.session !== session || this.nativeSession !== undefined) return undefined
        if (latest.stamp && (!this.written || latest.document?.queueId === this.written.queueId)) {
          this.stamp = latest.stamp
          this.authority = undefined
        }
        return undefined
      })
      .catch((error: unknown) => {
        console.warn('BiliMusic: 同步切回网页播放队列状态失败', error)
      })
  }
  private written?: EntryQueue
  private chain: Promise<void> = Promise.resolve()
  private generation = 0
  private ready = false
  private failed = false
  private loading = false
  private epoch = -1
  private baseline = false
  private edited?: StorageValue<Draft>
  private request?: {key: string; legacy: StorageValue<Draft> | null}
  private retryTimer?: ReturnType<typeof setTimeout>
  private retryDelay = 0
  private retryTask?: Promise<void>
  constructor(
    private readonly transport: Transport = invoke,
    private readonly index = playbackIndex
  ) {}
  suspend() {
    this.generation++
    this.ready = false
    this.failed = false
    this.loading = false
    this.session = undefined
    this.stamp = undefined
    this.nativeSession = undefined
    this.authority = undefined
    this.retiredQueue = undefined
    this.written = undefined
    this.edited = undefined
    this.request = undefined
    this.retryDelay = 0
    this.clearRetryTimer()
  }
  private clearRetryTimer() {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }
  private async load(key: string, legacy: StorageValue<Draft> | null, gen: number, epoch: number) {
    await this.chain
    const pages = () =>
      readQueuePages(
        offset => this.transport<Page>('desktop_audio', {request: {action: 'queuePage', offset}}),
        () => this.live(gen, epoch),
        rows => this.preview?.(rows),
        receive
      )
    const result = desktopOutput
      ? await pages()
          .catch(error => {
            if (!this.live(gen, epoch)) throw error
            this.preview?.([])
            return pages()
          })
          .finally(() => {
            if (this.live(gen, epoch)) this.preview?.([])
          })
      : await this.transport<Result>('playback_queue_read')
    if (gen !== this.generation || epoch !== accountEpoch() || this.epoch !== epoch) return null
    this.session = result.session
    this.stamp = result.stamp
    const old = legacy?.state
    let saved: StorageValue<Draft> | null = null
    if (result.document && result.checkpoint) {
      const state = {...(old && preferenceState(old)), ...applyDocument(result.document, result.checkpoint)}
      this.written = state.occurrences ?? {...result.document, sources: normalizeQueueSources(result.document.sources), current: result.checkpoint.current}
      this.index.remember(state, this.written)
      saved = {state, version: legacy?.version ?? 2}
    } else if (this.epoch === 0 && old && Array.isArray(old.queue)) {
      const model = legacyQueue(old)
      const document = documentFor(old, model)
      const checkpoint = tick(old, model)
      const stamp = await this.transport<string>('playback_queue_commit', {session: result.session, change: {expected: null, document, checkpoint, legacy: clean(legacy)}})
      if (gen !== this.generation || epoch !== accountEpoch() || this.epoch !== epoch) return null
      this.stamp = stamp
      const state = {...preferenceState(old), ...applyDocument(document, checkpoint)}
      this.written = state.occurrences ?? model
      this.index.remember(state, model)
      saved = {state, version: legacy?.version}
    } else if (old) {
      saved = {state: {...preferenceState(old), current: null, queue: []}, version: legacy?.version}
    }
    if (gen !== this.generation || epoch !== accountEpoch() || this.epoch !== epoch) return null
    this.ready = true
    if (old) safePreferences(key, old, legacy?.version)
    return saved
  }
  private consume(key: string, saved: StorageValue<Draft> | null) {
    const pending = this.edited
    if (pending !== undefined) {
      this.edited = undefined
      this.write(key, pending)
      return null
    }
    return saved
  }
  private live(gen: number, epoch: number) {
    return gen === this.generation && epoch === accountEpoch() && this.epoch === epoch
  }
  async read(key: string, legacy: StorageValue<Draft> | null, retryOnce = false) {
    const epoch = accountEpoch()
    const retrying = this.failed && !this.ready && this.epoch === epoch
    const pending = retrying ? this.edited : undefined
    const baseline = retrying ? this.baseline : hasQueueSnapshot(legacy?.state)
    this.suspend()
    this.edited = pending
    this.baseline = baseline
    this.request = {key, legacy}
    const gen = this.generation
    this.epoch = epoch
    this.loading = true
    try {
      // Keep the immediate retry inside the same hydration generation. An edit
      // arriving meanwhile must not start a second, competing recovery read.
      const saved = await this.load(key, legacy, gen, epoch).catch(error => {
        if (!retryOnce || !this.live(gen, epoch)) throw error
        return this.load(key, legacy, gen, epoch)
      })
      if (gen !== this.generation) return null
      this.loading = false
      if (!this.live(gen, epoch)) return null
      this.failed = false
      this.retryDelay = 0
      return this.consume(key, saved)
    } catch (error) {
      if (gen === this.generation) {
        this.loading = false
        if (this.live(gen, epoch)) {
          this.failed = true
          this.scheduleRetry()
        }
      }
      throw error
    }
  }
  private retry() {
    if (this.ready || this.loading || !this.failed || !this.request || this.epoch !== accountEpoch()) return
    const {key, legacy} = this.request
    const gen = this.generation
    const epoch = this.epoch
    this.clearRetryTimer()
    this.loading = true
    const task = (async () => {
      try {
        await this.load(key, legacy, gen, epoch)
        if (gen !== this.generation) return
        this.loading = false
        if (epoch !== accountEpoch() || this.epoch !== epoch) return
        this.failed = false
        this.retryDelay = 0
        const pending = this.edited
        if (pending !== undefined) {
          this.edited = undefined
          this.write(key, pending)
          await this.chain
        }
      } catch (error) {
        if (gen !== this.generation) return
        this.loading = false
        if (epoch !== accountEpoch() || this.epoch !== epoch) return
        console.warn('BiliMusic: 重试读取本机播放队列失败', error)
        this.scheduleRetry()
      }
    })()
    this.retryTask = task
    void task.finally(() => {
      if (this.retryTask === task) this.retryTask = undefined
    })
  }
  private scheduleRetry() {
    if (this.retryTimer !== undefined || this.ready || this.loading || !this.failed || this.edited === undefined || this.epoch !== accountEpoch()) return
    const gen = this.generation
    this.retryDelay = Math.min(this.retryDelay ? this.retryDelay * 2 : 250, 10_000)
    const timer = setTimeout(() => {
      if (this.retryTimer !== timer) return
      this.retryTimer = undefined
      if (gen === this.generation) this.retry()
    }, this.retryDelay)
    const handle = timer as unknown as {unref?: () => void}
    handle.unref?.()
    this.retryTimer = timer
  }
  write(key: string, saved: StorageValue<Draft>) {
    if (this.epoch !== accountEpoch()) return
    if (!this.ready) {
      if (hasQueueSnapshot(saved.state) || this.edited !== undefined || this.baseline) this.edited = saved
      if (this.edited !== undefined && this.failed && !this.loading) this.retry()
      return
    }
    const {state, version} = saved
    const {session, generation} = this
    const model = this.index.read(state)
    const checkpoint = tick(state, model)
    const owner = this.nativeSession
    const revision = this.clockRevision
    this.chain = this.chain
      .then(async () => {
        if (generation !== this.generation || !session) return
        const change = {expected: this.stamp, checkpoint, document: this.written === model ? undefined : documentFor(state, model)}
        if (owner) checkpoint.nativeSession = owner
        const live = () => this.live(generation, this.epoch) && session === this.session
        const reconcile = (latest: Checkpoint) => {
          // A page may edit the order without owning the new playback clock.
          // Even the same owner can renew or seek while this edit waits.
          if (!desktopOutput && revision === this.clockRevision && owner && owner === this.nativeSession && checkpoint.current === latest.current && owner === latest.nativeSession) {
            this.authority = undefined
            return true
          }
          this.authority = latest
          if (!change.document) return false
          if (change.document.queueId !== this.written?.queueId) {
            this.authority = undefined
            return true
          }
          const current = latest.current
          if (current && !change.document.entries.some(row => row.queueEntryId === current)) {
            const detached = this.written?.entries.find(row => row.queueEntryId === current)?.track
            if (!detached) return false
            change.checkpoint = {...latest, current: undefined, detached}
            this.authority = change.checkpoint
          } else change.checkpoint = latest
          return true
        }
        const refresh = async () => {
          const latest = await this.transport<Result>('playback_queue_read')
          if (!live() || latest.session !== session || !latest.stamp || !latest.checkpoint) return false
          this.clockRevision++
          this.stamp = latest.stamp
          this.authority = latest.checkpoint
          if (latest.document?.queueId !== this.written?.queueId || latest.stamp.split(':')[0] !== change.expected?.split(':')[0]) {
            this.retiredQueue = this.written?.queueId
            return false
          }
          change.expected = latest.stamp
          return reconcile(latest.checkpoint)
        }
        if (!live() || this.retiredQueue === model.queueId) return
        if (desktopOutput && owner && !change.document) {
          if (owner === this.nativeSession) safePreferences(key, state, version)
          return
        }
        if (owner !== this.nativeSession) {
          if (!change.document || !(await refresh()) || !live()) return
        } else if (this.authority && !reconcile(this.authority)) return
        let stamp: string
        try {
          stamp = await this.transport<string>('playback_queue_commit', {session, change})
        } catch (error) {
          if (!live() || (error as {code?: string})?.code !== 'queue_conflict') throw error
          if (!(await refresh()) || !live() || !change.document) return
          stamp = await this.transport<string>('playback_queue_commit', {session, change})
        }
        if (!live()) return
        this.stamp = stamp
        this.written = model
        safePreferences(key, state, version)
        return undefined
      })
      .catch((error: unknown) => {
        console.warn('BiliMusic: 保存播放队列失败', error)
      })
  }
  async backgroundBindings(model: EntryQueue) {
    const {queueId} = model
    const {generation, session} = this
    if (!session) return
    await this.settled()
    const valid = () => generation === this.generation && this.epoch === accountEpoch() && this.session === session
    if (!valid()) return
    const structure = this.stamp?.split(':')[0]
    if (desktopOutput && structure) {
      const changes = await readBindingChanges(
        model,
        known => this.transport('desktop_audio', {request: {action: 'bindingChanges', session, queueId, structure, known, length: model.entries.length}}),
        () => valid() && this.stamp?.split(':')[0] === structure
      )
      if (changes) return changes.length ? {...model, entries: changes} : undefined
    }
    const result = desktopOutput
      ? await readQueuePages(
          offset => this.transport<Page>('desktop_audio', {request: {action: 'queuePage', offset}}),
          valid,
          () => {}
        )
      : await this.transport<Result>('playback_queue_read', {})
    if (generation !== this.generation || this.epoch !== accountEpoch() || result.session !== session || result.document?.queueId !== queueId) return
    return {...result.document, sources: normalizeQueueSources(result.document.sources)}
  }
  async resolve(queue: EntryQueue, row: Occurrence, signal: AbortSignal, prefetch: boolean) {
    const {generation, session} = this
    await this.settled()
    if (!session || generation !== this.generation || signal.aborted || this.epoch !== accountEpoch() || this.written?.queueId !== queue.queueId) return
    const ticket = requireRandomUuid()
    const target = {session, queueId: queue.queueId, entryId: row.queueEntryId, bindingVersion: row.bindingVersion, prefetch}
    const cancel = () => void this.transport('playback_queue_cancel', {ticket}).catch(() => undefined)
    signal.addEventListener('abort', cancel, {once: true})
    try {
      const result = await this.transport<Resolved>('playback_queue_resolve', {ticket, target})
      if (generation === this.generation && !signal.aborted && this.epoch === accountEpoch()) return result
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  async settled() {
    if (this.failed && !this.loading && this.edited !== undefined && this.epoch === accountEpoch()) this.retry()
    await this.retryTask
    await this.chain
  }
}

export async function restoreLegacyPlayer(key: string, original = false, transport: Transport = invoke) {
  const {session, document, checkpoint, legacy} = await transport<Result>('playback_queue_read', {backup: original})
  let saved = legacy
  if (!original && document && checkpoint) {
    const {queueBase, occurrences, queueId, ...state} = applyDocument(document, checkpoint)
    state.currentIndex = document.entries.filter(row => row.track && !row.hidden).findIndex(row => row.queueEntryId === checkpoint.current)
    const prefs = JSON.parse(localStorage.getItem(key) ?? '{}') as {state?: Draft}
    saved = {version: 2, state: {...(prefs.state && preferenceState(prefs.state)), ...state, ...packQueueBase(state.queue, queueBase ?? state.queue)}}
  }
  if (!saved || session !== (await transport<string>('account_session'))) return false
  localStorage.setItem(key, JSON.stringify(saved))
  Reflect.set(globalThis, 'biliMusicQueueRecoveryReady', true)
  return true
}
