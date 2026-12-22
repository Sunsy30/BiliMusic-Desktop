import {lyricAt} from '../../domain/lyricTimeline'
import type {LyricLine} from '../../domain/lyrics'
import type {VisualComposition} from '../visual/composition'
import {resolveVisualEffectiveAppearance} from '../visual/optionBindings'
import {emptyVisualIntents, type VisualEffectiveEntry, type VisualExtension, type VisualSelectionSnapshot, type VisualSource} from '../visual/rules'
import {buildFloatingLayoutRequest, floatingWindowComposition, floatingWindowSnapshot, validateFloatingLayoutPayload, type FloatingLayoutRequest, type FloatingLyricsLayout} from './floatingLyricsLayout'
import type {LyricPlaybackSnapshot, ResolvedLyricTimeline} from './lyricPresentation'
import {resolveLyricStage, type LyricStageResolution} from './lyricStageRuntime'

const STAGE_TARGET = /^region:(?:player\.lyrics|lyrics\.[a-z][a-z0-9_-]{0,63})$/
const LOCAL_ID = /^[a-z][a-z0-9_-]{0,63}$/
const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/
const PLATFORM = /^[a-z][a-z0-9_-]{0,31}$/
const DESKTOP_PLATFORMS = new Set(['macos', 'windows', 'linux'])
const SOURCES = new Set<VisualSource>(['region', 'device', 'global', 'preset', 'builtin'])
const MAX_ENTRIES = 16
const MAX_EXTENSIONS = 16
const MAX_PARAMS = 64
const MAX_STAGE_BYTES = 512 * 1024

type VisualParamScalar = number | boolean | string

export type PluginWindowStageRequestEntry = {
  readonly target: string
  readonly source: VisualSource
  readonly reference: string
  readonly plugin: string
  readonly category: 'effects'
  readonly id: string
  readonly digest: string
  readonly title?: string
}

export type PluginWindowStageRequest = {
  readonly revision: number
  readonly platform: string
  readonly device: string
  readonly reducedMotion: boolean
  readonly entries: readonly PluginWindowStageRequestEntry[]
  readonly params?: Readonly<Record<string, VisualParamScalar>>
  readonly resolvedParams?: Readonly<Record<string, Readonly<Record<string, VisualParamScalar>>>>
  readonly layout?: FloatingLayoutRequest
}

export type PluginWindowStagePayload = {
  readonly revision: number
  readonly platform: string
  readonly device: string
  readonly reducedMotion: boolean
  readonly entries: readonly VisualEffectiveEntry[]
  readonly extensions: readonly (VisualExtension & {readonly digest: string})[]
  readonly params?: Readonly<Record<string, VisualParamScalar>>
  readonly resolvedParams?: Readonly<Record<string, Readonly<Record<string, VisualParamScalar>>>>
  readonly layout?: FloatingLyricsLayout
}

export type PluginWindowClock = {
  readonly id: string
  readonly session: string
  readonly sequence: number
  readonly position: number
  readonly playing: boolean
  readonly rate: number
  readonly capturedAt: number
  readonly durationSeconds: number
}

export type PluginWindowStage = {
  readonly snapshot: VisualSelectionSnapshot
  readonly extensions: ReadonlyMap<string, VisualExtension & {readonly digest: string}>
  readonly selection: LyricStageResolution
  readonly layout?: FloatingLyricsLayout
}

type PlayerClockSource = {
  readonly id: string
  readonly session: string
  readonly position: number
  readonly playing: boolean
  readonly rate: number
  readonly capturedAt: number
  readonly durationSeconds: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[]) {
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) if (!allowed.has(key)) return false
  return required.every(key => Object.hasOwn(value, key))
}

function boundedString(value: unknown, max: number, min = 1): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max && !value.includes('\0')
}

function finiteNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function hasControlCharacter(value: string) {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function validParamText(value: string) {
  return value.length <= 160 && !hasControlCharacter(value) && !value.includes('://') && !value.includes('..') && !/[\\/:<>{}]/.test(value)
}

function normalizedParams(value: unknown): Record<string, VisualParamScalar> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || Object.keys(value).length > MAX_PARAMS) return undefined
  const result: Record<string, VisualParamScalar> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!LOCAL_ID.test(key)) return undefined
    if (typeof entry === 'number' && Number.isFinite(entry)) result[key] = entry
    else if (typeof entry === 'boolean') result[key] = entry
    else if (boundedString(entry, 160, 0) && validParamText(entry)) result[key] = entry
    else return undefined
  }
  return result
}

export function isPluginWindowStageTarget(value: unknown): value is string {
  return typeof value === 'string' && STAGE_TARGET.test(value)
}

/** Select only the R30 lyric-stage effects from an R27 snapshot; derivation stays in the window. */
function stageRequestEntry(entry: VisualSelectionSnapshot['entries'][number]): PluginWindowStageRequestEntry | null {
  if (entry.kind !== 'plugin' || entry.category !== 'effects' || !isPluginWindowStageTarget(entry.target)) return null
  if (!entry.plugin || !entry.id || !entry.digest || !entry.reference || !SOURCES.has(entry.source)) return null
  if (!PLUGIN_ID.test(entry.plugin) || !LOCAL_ID.test(entry.id) || !boundedString(entry.digest, 128)) return null
  return Object.freeze({
    target: entry.target,
    source: entry.source,
    reference: entry.reference,
    plugin: entry.plugin,
    category: 'effects' as const,
    id: entry.id,
    digest: entry.digest,
    ...(entry.title ? {title: entry.title.slice(0, 200)} : {})
  })
}

export function buildHostStageRequest(snapshot: VisualSelectionSnapshot, composition?: VisualComposition): PluginWindowStageRequest {
  const contextSnapshot = floatingWindowSnapshot(snapshot) ?? snapshot
  const effectiveComposition = floatingWindowComposition(composition) ?? {version: 1 as const, params: {}, layouts: {}}
  const entries: PluginWindowStageRequestEntry[] = []
  if (!snapshot.reducedMotion) {
    for (const entry of contextSnapshot.entries) {
      const candidate = stageRequestEntry(entry)
      if (!candidate || entries.length >= MAX_ENTRIES || entries.some(item => item.target === candidate.target)) continue
      entries.push(candidate)
    }
  }
  const layout = buildFloatingLayoutRequest(contextSnapshot, effectiveComposition)
  const appearance = resolveVisualEffectiveAppearance(contextSnapshot, effectiveComposition)
  const params = normalizedParams(appearance.params)
  const resolvedParams: Record<string, Record<string, VisualParamScalar>> = {}
  for (const entry of entries) {
    const resolved = normalizedParams(appearance.entryParams[entry.target])
    if (resolved && Object.entries(resolved).some(([key, value]) => !params || !Object.hasOwn(params, key) || params[key] !== value)) resolvedParams[entry.target] = resolved
  }
  return Object.freeze({
    revision: snapshot.revision,
    platform: snapshot.platform,
    device: snapshot.device,
    reducedMotion: snapshot.reducedMotion,
    entries: Object.freeze(entries),
    ...(params ? {params: Object.freeze(params)} : {}),
    ...(Object.keys(resolvedParams).length ? {resolvedParams: Object.freeze(Object.fromEntries(Object.entries(resolvedParams).map(([key, value]) => [key, Object.freeze(value)])))} : {}),
    ...(layout ? {layout: Object.freeze(layout)} : {})
  })
}

/** Build the minimal cross-window playback anchor. The window interpolates it locally. */
export function buildHostClock(source: PlayerClockSource, sequence: number): PluginWindowClock | null {
  if (!boundedString(source.id, 256, 0) || !boundedString(source.session, 256, 0)) return null
  if (!finiteNumber(source.position, 0, 86_400) || !finiteNumber(source.rate, 0.25, 4)) return null
  if (!finiteNumber(source.capturedAt, 0, 9_007_199_254_740_991) || !finiteNumber(source.durationSeconds, 0, 86_400)) return null
  if (!nonNegativeInteger(sequence) || sequence < 1) return null
  return Object.freeze({
    id: source.id,
    session: source.session,
    sequence,
    position: source.position,
    playing: Boolean(source.playing),
    rate: source.rate,
    capturedAt: Math.floor(source.capturedAt),
    durationSeconds: source.durationSeconds
  })
}

export function validateWindowClock(value: unknown): PluginWindowClock | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['id', 'session', 'sequence', 'position', 'playing', 'rate', 'capturedAt', 'durationSeconds'], [])) return null
  if (!boundedString(value.id, 256, 0) || !boundedString(value.session, 256, 0)) return null
  if (!nonNegativeInteger(value.sequence) || value.sequence < 1 || !finiteNumber(value.position, 0, 86_400)) return null
  if (typeof value.playing !== 'boolean' || !finiteNumber(value.rate, 0.25, 4)) return null
  if (!finiteNumber(value.capturedAt, 0, 9_007_199_254_740_991) || !finiteNumber(value.durationSeconds, 0, 86_400)) return null
  return Object.freeze({
    id: value.id,
    session: value.session,
    sequence: value.sequence,
    position: value.position,
    playing: value.playing,
    rate: value.rate,
    capturedAt: Math.floor(value.capturedAt),
    durationSeconds: value.durationSeconds
  })
}

function validEntry(value: unknown, seen: Set<string>): VisualEffectiveEntry | null {
  if (!isRecord(value)) return null
  if (!hasOnlyKeys(value, ['target', 'kind', 'source', 'reference', 'plugin', 'category', 'id', 'digest', 'document'], ['title'])) return null
  if (value.kind !== 'plugin' || value.category !== 'effects') return null
  if (!isPluginWindowStageTarget(value.target) || seen.has(value.target)) return null
  if (typeof value.source !== 'string' || !SOURCES.has(value.source as VisualSource)) return null
  if (!boundedString(value.reference, 256) || !boundedString(value.plugin, 128) || !boundedString(value.id, 64) || !boundedString(value.digest, 128)) return null
  if (!PLUGIN_ID.test(value.plugin) || !LOCAL_ID.test(value.id)) return null
  if (value.reference !== `${value.plugin}/effects/${value.id}`) return null
  if (!isRecord(value.document)) return null
  if (value.title !== undefined && !boundedString(value.title, 200, 0)) return null
  seen.add(value.target)
  return Object.freeze({
    target: value.target,
    kind: 'plugin' as const,
    source: value.source as VisualSource,
    reference: value.reference,
    plugin: value.plugin,
    category: 'effects' as const,
    id: value.id,
    digest: value.digest,
    document: value.document,
    ...(value.title === undefined ? {} : {title: value.title})
  })
}

function validExtensionManifest(value: unknown): VisualExtension['manifest'] | null {
  if (!isRecord(value)) return null
  const manifest = value
  if (!boundedString(manifest.id, 128) || !PLUGIN_ID.test(manifest.id) || !boundedString(manifest.version, 64)) return null
  if (manifest.platforms !== undefined && (!Array.isArray(manifest.platforms) || manifest.platforms.length > 8 || manifest.platforms.some(item => typeof item !== 'string'))) return null
  if (manifest.contributes !== undefined && !isRecord(manifest.contributes)) return null
  if (manifest.permissions !== undefined && !Array.isArray(manifest.permissions)) return null
  if (manifest.dependencies !== undefined && !Array.isArray(manifest.dependencies)) return null
  return manifest as unknown as VisualExtension['manifest']
}

function validGrants(value: unknown): VisualExtension['grants'] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 64) return null
  for (const grant of value) {
    if (!isRecord(grant) || !boundedString(grant.name, 128)) return null
    if (grant.scope !== undefined && typeof grant.scope !== 'object') return null
  }
  return value as VisualExtension['grants']
}

function validExtension(value: unknown): (VisualExtension & {readonly digest: string}) | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['manifest', 'digest'], ['grants'])) return null
  if (!boundedString(value.digest, 128)) return null
  const manifest = validExtensionManifest(value.manifest)
  const grants = validGrants(value.grants)
  if (!manifest || grants === null) return null
  return Object.freeze({
    manifest,
    digest: value.digest,
    ...(grants === undefined ? {} : {grants})
  })
}

function validStageEntries(value: unknown): VisualEffectiveEntry[] | null {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return null
  const entries: VisualEffectiveEntry[] = []
  const targets = new Set<string>()
  for (const item of value) {
    const entry = validEntry(item, targets)
    if (!entry) return null
    entries.push(entry)
  }
  return entries
}

function validStageExtensions(value: unknown): Map<string, VisualExtension & {readonly digest: string}> | null {
  if (!Array.isArray(value) || value.length > MAX_EXTENSIONS) return null
  const extensionByPlugin = new Map<string, VisualExtension & {readonly digest: string}>()
  for (const item of value) {
    const extension = validExtension(item)
    if (!extension || extensionByPlugin.has(extension.manifest.id)) return null
    extensionByPlugin.set(extension.manifest.id, extension)
  }
  return extensionByPlugin
}

function entriesMatchExtensions(entries: readonly VisualEffectiveEntry[], extensions: ReadonlyMap<string, VisualExtension & {readonly digest: string}>, platform: string) {
  return entries.every(entry => {
    const extension = extensions.get(entry.plugin!)
    if (!extension || extension.digest !== entry.digest) return false
    return !extension.manifest.platforms?.length || extension.manifest.platforms.includes(platform)
  })
}

type StageHeader = {
  readonly revision: number
  readonly platform: string
  readonly device: string
  readonly reducedMotion: boolean
}

function validResolvedParams(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length > MAX_ENTRIES) return false
  for (const [target, params] of Object.entries(value)) {
    if (!isPluginWindowStageTarget(target) || normalizedParams(params) === undefined) return false
  }
  return true
}

function parseStageHeader(value: Record<string, unknown>): StageHeader | null {
  if (!hasOnlyKeys(value, ['revision', 'platform', 'device', 'reducedMotion', 'entries', 'extensions'], ['params', 'resolvedParams', 'layout'])) return null
  if (!nonNegativeInteger(value.revision) || !boundedString(value.platform, 32) || !PLATFORM.test(value.platform) || !DESKTOP_PLATFORMS.has(value.platform)) return null
  if (!boundedString(value.device, 32) || !PLATFORM.test(value.device) || typeof value.reducedMotion !== 'boolean') return null
  if (value.params !== undefined && normalizedParams(value.params) === undefined) return null
  if (value.resolvedParams !== undefined && !validResolvedParams(value.resolvedParams)) return null
  return {revision: value.revision, platform: value.platform, device: value.device, reducedMotion: value.reducedMotion}
}

function validResolvedParamTargets(value: unknown, entries: readonly {readonly target: string}[]): boolean {
  if (!isRecord(value)) return false
  const targets = new Set(entries.map(entry => entry.target))
  for (const target of Object.keys(value)) if (!targets.has(target)) return false
  return true
}

function resolvedParamPayload(value: unknown): Readonly<Record<string, Readonly<Record<string, VisualParamScalar>>>> | undefined {
  if (!isRecord(value)) return undefined
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([target, params]) => [target, Object.freeze(normalizedParams(params) as Record<string, VisualParamScalar>)])))
}

export function validateWindowStagePayload(value: unknown): PluginWindowStagePayload | null {
  if (!isRecord(value)) return null
  const header = parseStageHeader(value)
  if (!header) return null
  const entries = validStageEntries(value.entries)
  const extensionMap = validStageExtensions(value.extensions)
  if (!entries || !extensionMap || !entriesMatchExtensions(entries, extensionMap, header.platform)) return null
  if (value.resolvedParams !== undefined && !validResolvedParamTargets(value.resolvedParams, entries)) return null
  const layout = value.layout === undefined ? undefined : validateFloatingLayoutPayload(value.layout)
  if (value.layout !== undefined && !layout) return null
  if (JSON.stringify(value).length > MAX_STAGE_BYTES) return null
  const extensions: (VisualExtension & {readonly digest: string})[] = []
  for (const extension of extensionMap.values()) extensions.push(extension)
  const params = normalizedParams(value.params)
  const resolvedParams = resolvedParamPayload(value.resolvedParams)
  return Object.freeze({
    revision: header.revision,
    platform: header.platform,
    device: header.device,
    reducedMotion: header.reducedMotion,
    entries: Object.freeze(entries),
    extensions: Object.freeze(extensions),
    ...(params ? {params: Object.freeze(params)} : {}),
    ...(resolvedParams ? {resolvedParams} : {}),
    ...(layout ? {layout} : {})
  })
}

export function buildWindowStage(payload: PluginWindowStagePayload | null): PluginWindowStage | null {
  if (!payload) return null
  const byTarget = Object.freeze(Object.fromEntries(payload.entries.map(entry => [entry.target, entry])))
  const snapshot: VisualSelectionSnapshot = Object.freeze({
    revision: payload.revision,
    platform: payload.platform,
    device: payload.device,
    reducedMotion: payload.reducedMotion,
    intents: emptyVisualIntents(),
    entries: payload.entries,
    byTarget,
    ...(payload.params
      ? {
          preset: Object.freeze({
            reference: 'host/window',
            plugin: 'host',
            id: 'window',
            title: 'window',
            digest: 'host',
            params: payload.params,
            bindings: Object.freeze({})
          })
        }
      : {}),
    ...(payload.resolvedParams ? {resolvedParams: payload.resolvedParams} : {}),
    conflicts: Object.freeze([])
  })
  const extensions = new Map(payload.extensions.map(extension => [extension.manifest.id, extension]))
  return Object.freeze({snapshot, extensions, selection: resolveLyricStage(snapshot), ...(payload.layout ? {layout: payload.layout} : {})})
}

export function createWindowExtensionResolver(extensions: ReadonlyMap<string, VisualExtension & {readonly digest: string}>) {
  return (pluginId: string, digest?: string) => {
    const extension = extensions.get(pluginId)
    if (!extension) return undefined
    if (digest && extension.digest !== digest) return undefined
    return extension
  }
}

export function createPluginWindowTimeline(options: {
  readonly id: string
  readonly title: string
  readonly artist: string
  readonly lines: readonly LyricLine[]
  readonly biasMs: number
  readonly subtitles: boolean
  readonly getPlaying: () => boolean
  readonly getRate: () => number
  readonly getPositionSeconds: () => number
  readonly getDurationSeconds: () => number
}): ResolvedLyricTimeline {
  const timed = options.subtitles || options.lines.some((line, index) => line.timeMs > 0 || index > 0 || line.endTimeMs !== undefined || Boolean(line.words?.length))
  const holdUntilNext = !options.subtitles
  const timeMsAt = (positionSeconds?: number) => {
    const position = positionSeconds ?? options.getPositionSeconds()
    return (Number.isFinite(position) ? Math.max(0, position) : 0) * 1000 - options.biasMs
  }
  const playing = () => options.getPlaying()
  const rate = () => {
    const value = options.getRate()
    return Number.isFinite(value) && value > 0 ? value : 1
  }
  const playback = {
    trackId: options.id,
    playbackIdentity: `${options.id}:${options.subtitles ? 'subtitles' : 'lyrics'}`,
    title: options.title,
    artist: options.artist,
    get status() {
      return playing() ? 'playing' : 'paused'
    },
    get playing() {
      return playing()
    },
    get progressSeconds() {
      return Math.max(0, options.getPositionSeconds())
    },
    get durationSeconds() {
      return Math.max(0, options.getDurationSeconds())
    },
    get rate() {
      return rate()
    },
    clockSeconds: () => Math.max(0, options.getPositionSeconds())
  } as LyricPlaybackSnapshot
  return {
    source: options.subtitles ? 'subtitles' : 'lyrics',
    lines: options.lines,
    biasMs: options.biasMs,
    timed,
    holdUntilNext,
    title: options.title,
    artist: options.artist,
    activeChapterIndex: -1,
    playback,
    timeMsAt,
    lineIndexAt: positionSeconds => (timed ? lyricAt(options.lines, timeMsAt(positionSeconds), holdUntilNext) : -1)
  }
}
