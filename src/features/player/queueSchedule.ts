import {samePluginBinding, type EntryQueue, type Occurrence, type PluginSourceBinding} from '../../domain/playbackQueue'
import type {Track} from '../../domain/track'
import type {ContentEntry} from '../../../packages/plugin-sdk/sdk.mjs'
import {ShuffleDeck, type ShuffleState} from '../../domain/shuffle'
import {orderedQueueTarget} from '../../domain/contentVisibility'
import {nextRequestedId} from '../../domain/playNext'

export type State = {occurrences?: EntryQueue; shuffled: boolean; shuffleState?: ShuffleState; repeatMode: 'off' | 'all' | 'one'}
export type Resolved = {track?: Track; content?: ContentEntry; ref?: string}
export type ResolveTask = (queue: EntryQueue, row: Occurrence, signal: AbortSignal, prefetch: boolean) => Promise<Resolved | undefined>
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

type Step = {id: string; shuffle?: ShuffleState}
export class OrderWindow {
  private steps: Step[] = []
  private current?: string
  private queueId?: string
  private shuffled?: boolean
  private mode?: string
  reset() {
    this.steps = []
  }
  peek(state: State) {
    const q = state.occurrences
    if (!q?.current || state.repeatMode === 'one') return []
    if (this.queueId === q.queueId && this.current === q.current && state.shuffled === this.shuffled && state.repeatMode === this.mode && this.steps.length) return this.steps
    this.queueId = q.queueId
    this.current = q.current
    this.shuffled = state.shuffled
    this.mode = state.repeatMode
    const deck = new ShuffleDeck(Math.random, state.shuffleState)
    let occurrences = q
    this.steps = []
    for (let n = 0; n < 2; n++) {
      const id = targetEntry({...state, occurrences}, 1, true, deck)
      if (!id || id === q.current || this.steps.some(step => step.id === id)) break
      this.steps.push({id, shuffle: state.shuffled ? deck.snapshot() : undefined})
      occurrences = {...q, current: id, requested: occurrences.requested?.filter(key => key !== id)}
    }
    return this.steps
  }
  choose(state: State, direction: 1 | -1, ended: boolean): Step | undefined {
    if (direction === 1) {
      const step = this.peek(state)[0]
      if (step) return step
    }
    const deck = new ShuffleDeck(Math.random, state.shuffleState)
    const id = targetEntry(state, direction, ended, deck)
    if (id) return {id, shuffle: state.shuffled ? deck.snapshot() : undefined}
  }
}

export const PREFETCH_WAIT_MS = 50
type Pending = {
  id: string
  version: number
  controller: AbortController
  result: Promise<Resolved | undefined>
  run: (signal: AbortSignal) => Promise<Resolved | undefined>
  binding?: PluginSourceBinding
  prefetch: boolean
  started: boolean
  settled: boolean
  timer?: ReturnType<typeof setTimeout>
  resolveResult: (value: Resolved | undefined) => void
  rejectResult: (error: unknown) => void
}
export class Matches {
  private running = new Map<string, Pending>()
  private used = new Set<string>()
  private clearTimer(task: Pending) {
    if (task.timer === undefined) return
    clearTimeout(task.timer)
    task.timer = undefined
  }
  private settle(task: Pending, ok: boolean, value: unknown) {
    if (task.settled) return
    task.settled = true
    this.clearTimer(task)
    if (this.running.get(task.id) === task) this.running.delete(task.id)
    if (ok) task.resolveResult(value as Resolved | undefined)
    else task.rejectResult(value)
  }
  private abort(task: Pending) {
    task.controller.abort()
    this.settle(task, true, undefined)
  }
  private release(task: Pending) {
    if (!task.binding) return
    for (const pending of this.running.values()) {
      if (!pending.started && samePluginBinding(pending.binding, task.binding)) this.start(pending)
    }
  }
  private finish(task: Pending, ok: boolean, value: unknown) {
    this.settle(task, ok, value)
    this.release(task)
  }
  private start(task: Pending) {
    if (task.started || task.settled) return
    task.started = true
    this.clearTimer(task)
    void this.execute(task)
  }
  private async execute(task: Pending) {
    try {
      const answer = await task.run(task.controller.signal)
      if (!task.settled) this.finish(task, true, answer)
    } catch (error) {
      if (!task.settled) this.finish(task, false, error)
    }
  }
  private create(row: Occurrence, run: Pending['run'], binding?: PluginSourceBinding, deferred = false, prefetch = false): Pending {
    let resolveResult!: (value: Resolved | undefined) => void
    let rejectResult!: (error: unknown) => void
    const result = new Promise<Resolved | undefined>((resolve, reject) => {
      resolveResult = resolve
      rejectResult = reject
    })
    const task: Pending = {
      id: row.queueEntryId,
      version: row.bindingVersion,
      controller: new AbortController(),
      result,
      run,
      binding,
      prefetch,
      started: false,
      settled: false,
      resolveResult,
      rejectResult
    }
    this.running.set(task.id, task)
    if (deferred) {
      task.timer = setTimeout(() => {
        task.timer = undefined
        this.start(task)
      }, PREFETCH_WAIT_MS)
    } else {
      this.start(task)
    }
    return task
  }
  retain(ids: string[]) {
    const keep = new Set(ids)
    for (const [id, task] of [...this.running]) if (!keep.has(id)) this.abort(task)
    this.used = new Set([...this.used].filter(id => keep.has(id)))
  }
  cancel(id: string) {
    const task = this.running.get(id)
    if (task) this.abort(task)
    this.used.delete(id)
  }
  get(row: Occurrence, run: (signal: AbortSignal) => Promise<Resolved | undefined>, binding?: PluginSourceBinding, reuse = true) {
    const id = row.queueEntryId
    const previous = this.running.get(id)
    if (previous?.version === row.bindingVersion) {
      if (previous.started && (reuse || !previous.prefetch)) return previous
      this.abort(previous)
      return this.create(row, run, binding)
    }
    if (previous) this.abort(previous)
    this.used.delete(id)
    return this.create(row, run, binding)
  }
  private cancelStale(rows: Occurrence[]) {
    for (const row of rows) {
      const task = this.running.get(row.queueEntryId)
      if (!task || task.version === row.bindingVersion) continue
      this.abort(task)
      this.used.delete(row.queueEntryId)
    }
  }
  private collectActive(rows: Occurrence[], bindingFor: (row: Occurrence) => PluginSourceBinding | undefined) {
    const active: {row: Occurrence; binding?: PluginSourceBinding}[] = []
    for (const row of rows) {
      if (row.track || row.status === 'unavailable') continue
      if (!this.running.has(row.queueEntryId) && this.used.has(row.queueEntryId)) continue
      active.push({row, binding: bindingFor(row)})
    }
    return active
  }
  private dispatchActive(active: {row: Occurrence; binding?: PluginSourceBinding}[], run: (row: Occurrence, signal: AbortSignal) => Promise<Resolved | undefined>, save: (row: Occurrence, answer: Resolved) => void) {
    for (let index = 0; index < active.length; index++) {
      const {row, binding} = active[index]
      const existing = this.running.get(row.queueEntryId)
      if (existing) {
        if (index === 0 && !existing.started) this.start(existing)
        continue
      }
      const deferred = index === 1 && samePluginBinding(active[0].binding, binding)
      const task = this.create(row, signal => run(row, signal), binding, deferred, true)
      this.used.add(row.queueEntryId)
      void task.result
        .then(answer => {
          if (answer?.track && !task.controller.signal.aborted) save(row, answer)
          return undefined
        })
        .catch(() => undefined)
    }
  }
  schedule(rows: Occurrence[], run: (row: Occurrence, signal: AbortSignal) => Promise<Resolved | undefined>, save: (row: Occurrence, answer: Resolved) => void, bindingFor: (row: Occurrence) => PluginSourceBinding | undefined = () => undefined) {
    this.retain(rows.map(rowKey))
    this.cancelStale(rows)
    this.dispatchActive(this.collectActive(rows, bindingFor), run, save)
  }
}
