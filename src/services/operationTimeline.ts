import {invoke, isTauri} from '@tauri-apps/api/core'
import {ERROR_CODES} from '../../packages/plugin-sdk/contract.mjs'
import {accountEpoch} from './accountScope'
import {requireRandomUuid} from '../shared/randomUuid'

export type TimelineClock = 'web' | 'native'
export type TimelineOutcome = 'started' | 'succeeded' | 'failed' | 'cancelled' | 'timeout' | 'unknown'
export type TimelineSubject = 'plugin' | 'page' | 'queue' | 'storage' | 'player' | 'content' | 'unknown'
export type TimelineEventName =
  | 'click'
  | 'dispatch'
  | 'queue'
  | 'activate'
  | 'execute'
  | 'capability'
  | 'host-call'
  | 'reply'
  | 'content'
  | 'interactive'
  | 'progress'
  | 'playback-progress'
  | 'skeleton'
  | 'callback'
  | 'page-created'
  | 'page-loaded'
  | 'page-painted'
  | 'page-visible'
  | 'page-presented'
  | 'page-reopened'
  | 'page-restored'
  | 'page-render'
  | 'page-destroy'
  | 'package-check'
  | 'cancel'
  | 'timeout'
  | 'deactivate'
  | 'exit'
  | 'cleanup'
  | 'bind'
  | 'state'
  | 'late'
  | 'storage'

export type TimelineEventInput = {
  event: TimelineEventName
  outcome?: TimelineOutcome
  code?: string
  subject?: TimelineSubject
  durationMs?: number
  parent?: string
  edge?: string
  missing?: string
  depth?: number
  peak?: number
  roundTrips?: number
  bytes?: number
  hit?: string
  unit?: string
  value?: number
  cancelled?: boolean
  pluginId?: string
  atMs?: number
  link?: string
}

export type TimelineEvent = {
  timeline: string
  id: string
  event: TimelineEventName
  clock: TimelineClock
  atMs: number
  durationMs?: number
  parent?: string
  edge?: string
  missing?: string
  subject?: TimelineSubject
  outcome?: TimelineOutcome
  code?: string
  depth?: number
  peak?: number
  roundTrips?: number
  bytes?: number
  hit?: string
  unit?: string
  value?: number
  cancelled?: boolean
  pluginId?: string
}

export type TimelineHandle = {
  readonly id: string
  readonly active: boolean
  record(input: TimelineEventInput): void
  recordLocal(input: TimelineEventInput): void
  recordOnce(input: TimelineEventInput): void
  link(key: string): void
  finish(outcome?: TimelineOutcome): void
}

export type TimelineSummary = {
  [key: string]: unknown
  id: string
  subject: TimelineSubject
  finished: boolean
  events: TimelineEvent[]
  summary: Record<string, unknown>
  missingEdges: string[]
}

const EVENTS = new Set<string>([
  'click',
  'dispatch',
  'queue',
  'activate',
  'execute',
  'capability',
  'host-call',
  'reply',
  'content',
  'interactive',
  'progress',
  'playback-progress',
  'skeleton',
  'callback',
  'page-created',
  'page-loaded',
  'page-painted',
  'page-visible',
  'page-presented',
  'page-reopened',
  'page-restored',
  'page-render',
  'page-destroy',
  'package-check',
  'cancel',
  'timeout',
  'deactivate',
  'exit',
  'cleanup',
  'bind',
  'state',
  'late',
  'storage'
])
const SUBJECTS = new Set(['plugin', 'page', 'queue', 'storage', 'player', 'content', 'unknown'])
const OUTCOMES = new Set(['started', 'succeeded', 'failed', 'cancelled', 'timeout', 'unknown'])
const HITS = new Set(['cache', 'memory', 'network', 'shared', 'local', 'miss', 'unknown'])
const UNITS = new Set(['ms', 'bytes', 'count', 'items', 'requests', 'round-trips'])
const CODES = new Set<string>([
  ...ERROR_CODES,
  'standard_runtime_hooks_owner',
  'standard_runtime_options',
  'standard_runtime_hooks_mixed',
  'standard_runtime_sentinel',
  'standard_runtime_contaminated',
  'entry_marker_invalid',
  'entry_marker_outside',
  'plugin_safe_mode',
  'plugin_cooldown',
  'disconnected',
  'invalid_state',
  'port_in_use',
  'storage_unavailable',
  'storage_unsupported',
  'unavailable',
  'worker_exit',
  'failed',
  'unknown'
])

export function pluginTimelineCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  if (code === 'user_cancelled') return 'cancelled'
  if (code === 'plugin_worker_exit') return 'worker_exit'
  return typeof code === 'string' && CODES.has(code) ? code : 'failed'
}

export function pluginTimelineOutcome(error: unknown): TimelineOutcome {
  const code = pluginTimelineCode(error)
  if (code === 'cancelled' || code === 'timeout') return code
  return 'failed'
}

const MAX_AGE_MS = 5 * 60 * 1000
const MAX_TIME_MS = 24 * 60 * 60 * 1000
const MAX_TIMELINES = 48
const MAX_EVENTS_PER_TIMELINE = 256
const MAX_TOTAL_EVENTS = 2048
const MAX_LINKS = 128
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const TOKEN = /^[a-z0-9._-]{1,64}$/

type StoredTimeline = {
  id: string
  subject: TimelineSubject
  pluginId?: string
  epoch: number
  updatedAt: number
  finished: boolean
  events: TimelineEvent[]
}

type NativeTimelineView = {
  timeline: string
  events: TimelineEvent[]
  summary?: Record<string, unknown>
  missingEdges?: string[]
}

function hasTauri() {
  return typeof invoke === 'function' && typeof isTauri === 'function' && isTauri()
}

const devBuild = (() => {
  try {
    return import.meta.env.DEV === true
  } catch {
    return false
  }
})()

let enabled = false
let sequence = 0
const timelines = new Map<string, StoredTimeline>()
const links = new Map<string, {timeline: string; at: number}>()

function now() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

function validNumber(value: unknown, max = MAX_TIME_MS): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max
}

function sanitizeLinks(event: TimelineEvent, input: TimelineEventInput) {
  if (typeof input.parent === 'string' && TOKEN.test(input.parent)) event.parent = input.parent
  if (typeof input.edge === 'string' && TOKEN.test(input.edge)) event.edge = input.edge
  if (typeof input.missing === 'string' && TOKEN.test(input.missing)) event.missing = input.missing
}

function sanitizeLabels(event: TimelineEvent, input: TimelineEventInput) {
  if (input.subject && SUBJECTS.has(input.subject)) event.subject = input.subject
  if (input.outcome && OUTCOMES.has(input.outcome)) event.outcome = input.outcome
  if (typeof input.code === 'string' && CODES.has(input.code)) event.code = input.code
  if (typeof input.hit === 'string' && HITS.has(input.hit)) event.hit = input.hit
  if (typeof input.unit === 'string' && UNITS.has(input.unit)) event.unit = input.unit
}

function sanitizeNumbers(event: TimelineEvent, input: TimelineEventInput) {
  if (validNumber(input.durationMs)) event.durationMs = input.durationMs
  if (typeof input.depth === 'number' && Number.isInteger(input.depth) && input.depth >= 0 && input.depth <= 10_000) event.depth = input.depth
  if (typeof input.peak === 'number' && Number.isInteger(input.peak) && input.peak >= 0 && input.peak <= 10_000) event.peak = input.peak
  if (typeof input.roundTrips === 'number' && Number.isInteger(input.roundTrips) && input.roundTrips >= 0 && input.roundTrips <= 10_000) event.roundTrips = input.roundTrips
  if (typeof input.bytes === 'number' && Number.isInteger(input.bytes) && input.bytes >= 0 && input.bytes <= 1_000_000_000_000) event.bytes = input.bytes
  if (validNumber(input.value, 1_000_000_000_000)) event.value = input.value
}

function sanitizeMisc(event: TimelineEvent, input: TimelineEventInput) {
  if (typeof input.cancelled === 'boolean') event.cancelled = input.cancelled
  if (typeof input.pluginId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(input.pluginId)) event.pluginId = input.pluginId
}

function sanitize(input: TimelineEventInput, timeline: string, id: string): {event: TimelineEvent; link?: string} | undefined {
  if (!input || typeof input !== 'object' || !EVENTS.has(input.event)) return undefined
  const event: TimelineEvent = {
    timeline,
    id,
    event: input.event,
    clock: 'web',
    atMs: validNumber(input.atMs) ? input.atMs : now()
  }
  sanitizeLinks(event, input)
  sanitizeLabels(event, input)
  sanitizeNumbers(event, input)
  sanitizeMisc(event, input)
  const link = typeof input.link === 'string' && UUID_V4.test(input.link) ? input.link : undefined
  return {event, link}
}

function pruneLinks(cutoff: number) {
  for (const [key, value] of links) if (value.at < cutoff) links.delete(key)
  while (links.size > MAX_LINKS) {
    const first = links.keys().next().value
    if (first === undefined) break
    links.delete(first)
  }
}

function oldestTimeline() {
  return [...timelines.values()].sort((left, right) => left.updatedAt - right.updatedAt)[0]
}

function trimTimelineEvents() {
  let total = 0
  for (const timeline of timelines.values()) total += timeline.events.length
  while (total > MAX_TOTAL_EVENTS) {
    const oldest = oldestTimeline()
    if (!oldest) break
    if (oldest.events.length) {
      oldest.events.shift()
      total--
    } else {
      timelines.delete(oldest.id)
    }
  }
}

function trimTimelineCount() {
  while (timelines.size > MAX_TIMELINES) {
    const oldest = oldestTimeline()
    if (!oldest) break
    timelines.delete(oldest.id)
  }
}

function prune() {
  const cutoff = now() - MAX_AGE_MS
  pruneLinks(cutoff)
  const epoch = accountEpoch()
  for (const [key, timeline] of timelines) {
    if (timeline.epoch !== epoch || timeline.updatedAt < cutoff) timelines.delete(key)
  }
  trimTimelineEvents()
  trimTimelineCount()
}

function mirror(event: TimelineEvent, link?: string) {
  if (!enabled || !hasTauri()) return
  const wire = Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'clock'))
  void invoke('operation_timeline_record', {event: {...wire, ...(link && {link})}}).catch(() => undefined)
}

function createHandle(timeline: StoredTimeline): TimelineHandle {
  const active = () => enabled && !timeline.finished && timeline.epoch === accountEpoch() && timelines.get(timeline.id) === timeline
  const append = (input: TimelineEventInput, mirrorEvent: boolean, once = false) => {
    if (!active()) return
    if (once && timeline.events.some(event => event.event === input.event && event.subject === input.subject)) return
    const sanitized = sanitize(input, timeline.id, `w${++sequence}`)
    if (!sanitized) return
    timeline.events.push(sanitized.event)
    if (timeline.events.length > MAX_EVENTS_PER_TIMELINE) timeline.events.splice(0, timeline.events.length - MAX_EVENTS_PER_TIMELINE)
    timeline.updatedAt = now()
    if (sanitized.link) {
      links.set(sanitized.link, {timeline: timeline.id, at: timeline.updatedAt})
      links.set(`request:${sanitized.link}`, {timeline: timeline.id, at: timeline.updatedAt})
    }
    if (mirrorEvent) mirror(sanitized.event, sanitized.link)
    prune()
  }
  const handle: TimelineHandle = {
    id: timeline.id,
    get active() {
      return active()
    },
    record(input) {
      append(input, true)
    },
    recordLocal(input) {
      append(input, false)
    },
    recordOnce(input) {
      append(input, false, true)
    },
    link(key) {
      if (!active() || !key) return
      links.set(key, {timeline: timeline.id, at: now()})
      const id = key.replace(/^[a-z]+:/, '')
      if (UUID_V4.test(id)) handle.record({event: 'bind', subject: timeline.subject, link: id})
      prune()
    },
    finish(_outcome = 'succeeded') {
      if (!enabled || timeline.finished) return
      timeline.finished = true
      timeline.updatedAt = now()
      if (hasTauri()) void invoke('operation_timeline_finish', {id: timeline.id}).catch(() => undefined)
    }
  }
  return handle
}

export function timelineNow() {
  return now()
}

export function operationTimelineEnabled() {
  return enabled
}

export function operationTimelineForId(id: string | undefined): TimelineHandle | undefined {
  if (!enabled || !id || !UUID_V4.test(id)) return undefined
  prune()
  const timeline = timelines.get(id)
  if (!timeline || timeline.finished || timeline.epoch !== accountEpoch()) return undefined
  return createHandle(timeline)
}

export function operationTimelineForLocal(key: string | undefined): TimelineHandle | undefined {
  if (!enabled || !key) return undefined
  prune()
  const reference = links.get(key)
  if (!reference) return undefined
  const timeline = timelines.get(reference.timeline)
  if (!timeline || timeline.finished || timeline.epoch !== accountEpoch()) return undefined
  return createHandle(timeline)
}

function timelineForContextData(data: Record<string, unknown>) {
  if (typeof data.traceId === 'string') {
    const trace = operationTimelineForId(data.traceId)
    if (trace) return trace
  }
  if (typeof data.view === 'string') {
    const view = operationTimelineForLocal(`view:${data.view}`)
    if (view) return view
  }
  if (typeof data.actionAt === 'number') return operationTimelineForLocal(`action:${data.actionAt}`)
  return undefined
}

export function operationTimelineForContext(context: unknown, request?: string): TimelineHandle | undefined {
  if (!enabled) return undefined
  if (context && typeof context === 'object') {
    const timeline = timelineForContextData(context as Record<string, unknown>)
    if (timeline) return timeline
  }
  return operationTimelineForLocal(request ? `request:${request}` : undefined)
}

export function operationTimelineHasView(id: string) {
  if (!enabled) return false
  prune()
  const timeline = timelines.get(id)
  if (!timeline || timeline.finished) return false
  for (const [key, link] of links) if (key.startsWith('view:') && link.timeline === id) return true
  return false
}

export function setOperationTimelineEnabled(value: boolean): boolean {
  if (value && !devBuild) return false
  if (value === enabled) return enabled
  enabled = value
  if (!enabled) {
    timelines.clear()
    links.clear()
  }
  if (hasTauri()) {
    void invoke('operation_timeline_set_enabled', {enabled: value}).catch(() => undefined)
  }
  return enabled
}

export function beginOperationTimeline(subject: TimelineSubject, details: {pluginId?: string; actionAt?: number; click?: boolean} = {}): TimelineHandle | undefined {
  if (!enabled) return undefined
  prune()
  const id = requireRandomUuid()
  const timeline: StoredTimeline = {
    id,
    subject,
    ...(details.pluginId && {pluginId: details.pluginId}),
    epoch: accountEpoch(),
    updatedAt: now(),
    finished: false,
    events: []
  }
  timelines.set(id, timeline)
  if (typeof details.actionAt === 'number' && Number.isFinite(details.actionAt)) {
    links.set(`action:${details.actionAt}`, {timeline: id, at: now()})
  }
  const handle = createHandle(timeline)
  if (details.click !== false) handle.record({event: 'click', subject, outcome: 'started', ...(details.pluginId && {pluginId: details.pluginId})})
  prune()
  return handle
}

export function clearOperationTimelines() {
  if (!enabled) return
  timelines.clear()
  links.clear()
  if (hasTauri()) void invoke('operation_timeline_clear').catch(() => undefined)
}

export function finishOperationTimeline(id: string, outcome: TimelineOutcome = 'succeeded') {
  if (!enabled) return
  const timeline = timelines.get(id)
  if (timeline) createHandle(timeline).finish(outcome)
}

export function observePageContent(view: string | undefined, pluginId?: string) {
  if (!enabled || !view) return
  operationTimelineForLocal(`view:${view}`)?.recordOnce({event: 'content', subject: 'page', outcome: 'succeeded', ...(pluginId && {pluginId})})
}

export function observePageInteractive(view: string | undefined, pluginId?: string) {
  if (!enabled || !view) return
  operationTimelineForLocal(`view:${view}`)?.recordOnce({event: 'interactive', subject: 'page', outcome: 'succeeded', ...(pluginId && {pluginId})})
}

function unknown() {
  return {unknown: true}
}

function known(value: unknown, unit?: string) {
  return {value, ...(unit && {unit})}
}

function unionDuration(events: TimelineEvent[], clock: TimelineClock, predicate: (event: TimelineEvent) => boolean) {
  const intervals = events
    .filter(event => event.clock === clock && predicate(event) && event.durationMs !== undefined && event.durationMs > 0)
    .map(event => [Math.max(0, event.atMs - (event.durationMs ?? 0)), event.atMs] as const)
    .sort((left, right) => left[0] - right[0])
  if (!intervals.length) return undefined
  let total = 0
  let [start, end] = intervals[0]
  for (const [nextStart, nextEnd] of intervals.slice(1)) {
    if (nextStart <= end) end = Math.max(end, nextEnd)
    else {
      total += end - start
      start = nextStart
      end = nextEnd
    }
  }
  return total + end - start
}

function unionSummary(events: TimelineEvent[], predicate: (event: TimelineEvent) => boolean) {
  const result: Record<string, unknown> = {}
  for (const clock of ['web', 'native'] as const) {
    const value = unionDuration(events, clock, predicate)
    if (value !== undefined) result[clock] = known(value, 'ms')
  }
  return result
}

function maxValue(events: TimelineEvent[], field: 'depth' | 'peak', initial?: number) {
  return events.reduce<number | undefined>((max, event) => {
    const value = event[field]
    return value !== undefined && (max === undefined || value > max) ? value : max
  }, initial)
}

function hitValue(events: TimelineEvent[]) {
  const hits = [...new Set(events.map(event => event.hit).filter((hit): hit is string => Boolean(hit && hit !== 'unknown')))]
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) return 'mixed'
  return undefined
}

function interactiveValue(click: TimelineEvent | undefined, interactive: TimelineEvent | undefined) {
  if (!click || !interactive || click.clock !== interactive.clock || interactive.atMs < click.atMs) return undefined
  return interactive.atMs - click.atMs
}

function eventPoint(event: TimelineEvent | undefined) {
  return event ? known({clock: event.clock, atMs: event.atMs}) : unknown()
}

function eventCount(events: TimelineEvent[], name: TimelineEventName) {
  const count = events.filter(event => event.event === name).length
  return count ? known(count, 'count') : unknown()
}

function eventTotal(events: TimelineEvent[], field: 'roundTrips' | 'bytes') {
  if (!events.some(event => event[field] !== undefined)) return unknown()
  const total = events.reduce((sum, event) => sum + (event[field] ?? 0), 0)
  return known(total, field === 'roundTrips' ? 'round-trips' : 'bytes')
}

function contentPoint(event: TimelineEvent | undefined) {
  return event && (event.outcome === 'succeeded' || !event.outcome) ? known({clock: event.clock, atMs: event.atMs}) : unknown()
}

function storageValue(event: TimelineEvent | undefined) {
  return event ? known({outcome: event.outcome, bytes: event.bytes, hit: event.hit}) : unknown()
}

export function summarizeTimeline(events: TimelineEvent[], storedPeak?: number) {
  const first = (name: TimelineEventName) => events.find(event => event.event === name)
  const latest = (name: TimelineEventName) => [...events].reverse().find(event => event.event === name)
  const click = first('click')
  const interactiveMs = interactiveValue(click, first('interactive'))
  const depth = latest('queue')?.depth ?? maxValue(events, 'depth')
  const peak = maxValue(events, 'peak', storedPeak)
  const hit = hitValue(events)
  const progress = latest('playback-progress')
  const waitUnion = unionSummary(events, event => event.event === 'queue')
  const durationUnion = unionSummary(events, event => event.durationMs !== undefined)
  const parent = events.find(event => event.event === 'dispatch' && event.durationMs !== undefined) ?? events.find(event => event.durationMs !== undefined)
  const cancelled = events.some(event => event.cancelled === true || event.outcome === 'cancelled')
  return {
    click: eventPoint(click),
    queue: depth === undefined ? unknown() : known(depth, 'requests'),
    peak: peak === undefined ? unknown() : known(peak, 'requests'),
    activate: eventPoint(first('activate')),
    hostCalls: eventCount(events, 'host-call'),
    replies: eventCount(events, 'reply'),
    content: contentPoint(latest('content')),
    skeleton: eventPoint(first('skeleton')),
    callback: eventPoint(first('callback')),
    storage: storageValue(latest('storage')),
    interactive: interactiveMs === undefined ? unknown() : known(interactiveMs, 'ms'),
    progress: progress?.value === undefined ? unknown() : known(progress.value, progress.unit),
    roundTrips: eventTotal(events, 'roundTrips'),
    bytes: eventTotal(events, 'bytes'),
    hit: hit ? known(hit) : unknown(),
    cancelled: known(cancelled),
    waitUnion: Object.keys(waitUnion).length ? waitUnion : unknown(),
    durationUnion: Object.keys(durationUnion).length ? durationUnion : unknown(),
    parentRoundTrip: parent ? known({clock: parent.clock, durationMs: parent.durationMs, includesChild: true}, 'ms') : unknown(),
    clockDomains: [...new Set(events.map(event => event.clock))].sort((left, right) => left.localeCompare(right))
  }
}

export function localOperationTimeline(id?: string): TimelineSummary[] {
  if (!enabled) return []
  prune()
  const selected = id ? [timelines.get(id)].filter((timeline): timeline is StoredTimeline => Boolean(timeline)) : [...timelines.values()].slice(-16).reverse()
  return selected.map(timeline => ({
    id: timeline.id,
    subject: timeline.subject,
    finished: timeline.finished,
    events: timeline.events.slice(),
    summary: summarizeTimeline(timeline.events),
    missingEdges: [...new Set(timeline.events.map(event => event.missing).filter((missing): missing is string => Boolean(missing)))].sort((left, right) => left.localeCompare(right))
  }))
}

function mergeEvents(local: readonly TimelineEvent[], native: readonly TimelineEvent[]) {
  const byId = new Map<string, TimelineEvent>()
  for (const event of local) byId.set(event.id, event)
  for (const event of native) if (!byId.has(event.id)) byId.set(event.id, event)
  return [...byId.values()].sort((left, right) => {
    if (left.clock !== right.clock) return left.clock === 'web' ? -1 : 1
    return left.atMs - right.atMs
  })
}

function mergeTimeline(local: TimelineSummary | undefined, native: NativeTimelineView): TimelineSummary {
  const events = mergeEvents(local?.events ?? [], Array.isArray(native.events) ? native.events : [])
  const subject = local?.subject ?? events.find(event => event.subject)?.subject ?? 'unknown'
  const missingEdges = [...new Set([...(local?.missingEdges ?? []), ...(native.missingEdges ?? []), ...events.map(event => event.missing).filter((missing): missing is string => Boolean(missing))])].sort((left, right) => left.localeCompare(right))
  return {
    id: local?.id ?? native.timeline,
    subject,
    finished: local?.finished ?? false,
    events,
    summary: summarizeTimeline(events),
    missingEdges
  }
}

export async function operationTimelineSnapshot(id?: string): Promise<TimelineSummary[]> {
  if (!enabled) return []
  const local = localOperationTimeline(id)
  if (!hasTauri()) return local
  let native: NativeTimelineView[] = []
  try {
    native = await invoke<NativeTimelineView[]>('operation_timeline_snapshot', {id: id ?? null})
  } catch {
    return local
  }
  if (!Array.isArray(native) || !native.length) return local
  const merged = new Map<string, TimelineSummary>()
  for (const item of local) merged.set(item.id, item)
  for (const view of native) {
    if (!view || typeof view.timeline !== 'string' || !UUID_V4.test(view.timeline)) continue
    merged.set(view.timeline, mergeTimeline(merged.get(view.timeline), view))
  }
  const ordered = [...merged.values()]
  if (!id) {
    // Keep the same bounded recent window as local/native snapshots.
    return ordered.slice(0, 16)
  }
  return ordered
}
