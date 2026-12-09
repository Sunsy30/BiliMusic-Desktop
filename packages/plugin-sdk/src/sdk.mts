import {EVENTS, METHODS, PluginError, validateArgs} from './contract.mjs'
import type {PermissionName} from '../permissions.mjs'

export {HOST_API_VERSION, PluginError} from './contract.mjs'

export type Json = null | boolean | number | string | Json[] | {[key: string]: Json}
export type SdkValue = null | boolean | number | string | Uint8Array | SdkValue[] | {[key: string]: SdkValue | undefined}
export type Handle = string
export type Revision = string
export type Cursor = string
export type Platform = 'macos' | 'windows' | 'linux' | 'ios' | 'android' | 'car' | 'harmony'
export type ErrorCode = 'invalid_argument' | 'unsupported' | 'not_found' | 'permission_denied' | 'user_cancelled' | 'cancelled' | 'stale_context' | 'conflict' | 'read_only' | 'auth_required' | 'verification_required' | 'offline' | 'upstream_error' | 'rate_limited' | 'busy' | 'limit_exceeded' | 'timeout' | 'internal'
export type CapabilityReason = 'platform_excluded' | 'implementation_missing' | 'webview_incompatible' | 'permission_required' | 'system_permission_required' | 'device_missing' | 'session_required'
export type {PermissionName}

export interface CallOptions {
  signal: AbortSignal
}
export type Cleanup = () => void
export type Async<Args extends unknown[], Value> = (...args: [...Args, options?: CallOptions]) => Promise<Value>
export type Event<T> = {sequence: number; atMs: number; value: T}
export type EventSubscriber<Events> = <Name extends Extract<keyof Events, string>>(name: Name, handler: (event: Event<Events[Name]>) => void | Promise<void>) => Cleanup
export type Page<T> = {items: T[]; next?: Cursor; revision?: Revision}
export type ActivationContext = {reason: 'command' | 'view' | 'slot' | 'task' | 'provider' | 'event'; event?: string}
export type DeactivationContext = {
  reason: 'disabled' | 'updated' | 'revoked' | 'permissionChanged' | 'accountChanged' | 'safeMode' | 'shutdown'
  deadlineMs: number
}
export type CommandContext = {trigger: 'menu' | 'shortcut' | 'view' | 'schedule' | 'extension' | 'programmatic'; selection?: Handle}
export type Activate = (sdk: Sdk, context: ActivationContext) => void | Promise<void>
export type MigrationContext = Readonly<{previousVersion: string | null; version: string}>
export type SettingValue = boolean | number | string
export type SettingField = {key: string; label: string; scope: 'device' | 'account'} & ({type: 'boolean'; default: boolean} | {type: 'enum'; values: string[]; default: string} | {type: 'integer'; min: number; max: number; default: number} | {type: 'string'; maxLength: number; default: string})
export type PluginConfiguration = {settingsVersion: number; fields: SettingField[]}
export type SettingsSnapshot = {version: number; revision: Revision; values: Readonly<Record<string, SettingValue>>}
export type SettingsUpdate = {expectedRevision: Revision; patch: Record<string, SettingValue>}
export type SettingsMigration = (input: Readonly<{from: number; to: number; values: Readonly<Record<string, SettingValue>>}>) => Record<string, SettingValue> | Promise<Record<string, SettingValue>>
export type StorageMigration = (sdk: Readonly<{storage: StorageApi<'device' | 'account'>}>, context: MigrationContext) => void | Promise<void>
export type SourceId = {provider: string; videoId?: string; partId?: string; part?: number}
export type CollectionId = {provider: string; kind: 'season' | 'series'; creatorId: string; collectionId: string}
export type TrackRef = Handle
export type PlaylistRef = Handle
export type CollectionRef = Handle
export type ArtworkRef = Handle
export type Track = {ref: TrackRef; title: string; artist?: string; album?: string; artwork?: ArtworkRef; durationMs?: number; source: SourceId}
export type Collection = {ref: CollectionRef; source: CollectionId; title: string; itemCount?: number; artwork?: ArtworkRef}
export type Playlist = {ref: PlaylistRef; name: string; itemCount: number; kind: 'local' | 'favorite' | 'linked'; revision: Revision}
export type SongIdentity = {title: string; artists: string[]; album?: string; durationMs?: number}
export type Chapter = {startMs: number; title: string}
export type ChapterSnapshot = {track: Track; origin: 'official' | 'custom' | 'none'; entries: Chapter[]; editToken?: Handle; limits: {maxCount: number; maxTitleLength: number; durationMs?: number}}
export type LyricWord = {startMs: number; endMs: number; text: string}
export type LyricLine = {startMs: number; endMs?: number; text: string; translation?: string; romanization?: string; words?: LyricWord[]}
export type PlayerMode = 'ordered' | 'repeat' | 'single' | 'shuffle'
export type PlayerState = {track: Track | null; status: 'idle' | 'loading' | 'playing' | 'paused' | 'error'; positionMs: number; durationMs?: number; speed: number; volume: number; queueRevision: Revision; mode: PlayerMode}
export type QueueItem = {entryId: Handle; track: Track; isCurrent: boolean}
export type EnrichTrack = {track: TrackRef; revision: Revision; evidence: Handle; fields: ('metadata' | 'lyrics')[]}
export type PlayAction =
  | {kind: 'play'; tracks: TrackRef[]; startAt?: number; collection?: CollectionRef; enrich?: EnrichTrack[]}
  | {kind: 'resume' | 'pause'}
  | {kind: 'seek'; positionMs: number}
  | {kind: 'skip'; direction: 'previous' | 'next'}
  | {kind: 'setVolume'; volume: number}
  | {kind: 'setSpeed'; speed: number}
  | {kind: 'setMode'; mode: PlayerMode}
export type QueueEdit = {kind: 'add'; tracks: TrackRef[]; where?: 'next' | 'last' | number; enrich?: EnrichTrack[]} | {kind: 'remove' | 'reorder'; entryIds: Handle[]} | {kind: 'clear'}
export type VideoCandidate = {candidate: Handle; source: SourceId; title: string; uploader?: string; artwork?: ArtworkRef; durationMs?: number; playCount?: number}
export type RecordingCandidate = {candidate: Handle; song: SongIdentity; artwork?: ArtworkRef}
export type LyricsCandidate = {candidate: Handle; song: SongIdentity; lines: LyricLine[]; instrumental?: boolean}
export type SongMatch = {decision: 'matched' | 'review' | 'missing'; candidates: {track: Track; score: number; evidence: string[]}[]; chosen?: TrackRef; enrichmentEvidence?: Handle; revision?: Revision}
export type SearchKind = 'video' | 'recording' | 'lyrics'
export type SearchInput<K extends SearchKind = SearchKind> = K extends SearchKind ? {kind: K; query: K extends 'video' ? string : SongIdentity; cursor?: Cursor; provider?: string} : never
export type SearchCandidate<K extends SearchKind> = K extends 'video' ? VideoCandidate : K extends 'recording' ? RecordingCandidate : LyricsCandidate
export type LibraryScope = 'saved' | 'favorites' | 'recent' | 'playlist'
export type MetadataPatch = {title?: string | null; artist?: string | null; album?: string | null; artwork?: ArtworkRef | null}
export type LyricChange = {kind: 'select'; candidate: Handle} | {kind: 'replace'; lines: LyricLine[]} | {kind: 'offset'; offsetMs: number} | {kind: 'clear'}
export type LibraryAction =
  | {kind: 'playlist.create'; name: string; mode: 'local' | 'linked'; tracks?: TrackRef[]}
  | {kind: 'playlist.rename'; playlist: PlaylistRef; revision: Revision; name: string}
  | {kind: 'playlist.delete'; playlist: PlaylistRef; revision: Revision}
  | {kind: 'playlist.add'; playlist: PlaylistRef; revision: Revision; tracks: TrackRef[]; position?: number}
  | {kind: 'playlist.remove' | 'playlist.reorder'; playlist: PlaylistRef; revision: Revision; tracks: TrackRef[]}
  | {kind: 'collection.bookmark'; target: CollectionRef | SourceId; enabled: boolean}
  | {kind: 'track.favorite'; track: TrackRef; revision?: Revision; enabled: boolean}
  | {kind: 'history.remove'; track: TrackRef; revision?: Revision}
  | {kind: 'track.metadata'; track: TrackRef; revision: Revision; patch: MetadataPatch}
  | {kind: 'track.lyrics'; track: TrackRef; revision: Revision; change: LyricChange}
  | ({kind: 'track.enrich'; skipIfChanged?: boolean} & EnrichTrack)
export type CommitResult = {
  operationId: string
  applied: {index: number; ref?: Handle; revision?: Revision; items?: {videoId: string; code?: ErrorCode}[]}[]
  rejected: {index: number; code: ErrorCode}[]
  revision?: Revision
}
export type SlotAction = {command: string; args?: Json}
export type SlotStatus = 'loading' | 'ready' | 'empty' | 'stale' | 'error'
export type CardModel = {title: string; description?: string; label?: string; artwork?: ArtworkRef; status?: SlotStatus; action?: SlotAction}
export type RankedListModel = {
  status: SlotStatus
  message?: string
  rows: {
    id: string
    title: string
    subtitle?: string
    artwork?: ArtworkRef
    badge?: {kind: 'hot' | 'new' | 'rising' | 'info'; label?: string}
    action?: SlotAction
  }[]
  layout?: {maxColumns?: 1 | 2; initialVisibleRows?: number; span?: 'auto' | 'full'}
  retry?: SlotAction
  more?: SlotAction
}
export interface Appearance {
  theme: string
  mode: 'light' | 'dark'
  reducedMotion: boolean
  variables: Record<string, string>
}
export type OpenTarget = {kind: 'search'; query: string} | {kind: 'track'; track: TrackRef} | {kind: 'video'; source: SourceId} | {kind: 'playlist'; playlist: PlaylistRef} | {kind: 'collection'; collection: CollectionRef} | {kind: 'settings'; section: 'account'} | {kind: 'external'; url: string}
export type WorkspaceAction = 'open' | 'openCollection' | 'play' | 'queue' | 'playlist' | 'bookmark' | 'download'
export type CommandHandler = (args: Json, context: CommandContext) => Json | void | Promise<Json | void>
export type ViewHandler<Payload extends SdkValue = SdkValue> = (payload: Payload, window: Handle) => SdkValue | void | Promise<SdkValue | void>
export type DownloadStatus = 'pending' | 'downloading' | 'completed' | 'failed' | 'missing'
export type Download = {ref: Handle; track: Track | null; status: DownloadStatus; downloadedBytes: number; totalBytes?: number; error?: ErrorCode; removed?: true}
export type StatisticsDimension = 'summary' | 'day' | 'track' | 'artist'
export type StatisticsRow = {id: string; label?: string; plays: number | null; durationMs: number}
export type StatisticsPage = Page<StatisticsRow> & {coverage: {timezone: 'Asia/Shanghai'; precision: 'day'; startMs: number; endMs: number}}
export type AudioSampleRequest = {source: 'microphone'; durationMs: number} | {source: 'current'; durationMs: number; startMs?: number} | {source: 'file'; file: Handle; durationMs: number; startMs?: number}
export type AudioSample = {bytes: Uint8Array; encoding: 'pcm-s16le'; sampleRate: number; channels: number; durationMs: number}
export type FileSelection = {file: Handle; name: string; size?: number; mime?: string}
export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'
export type HttpResponseType = 'json' | 'text' | 'bytes'
export type HttpResponse<T extends HttpResponseType> = {status: number; headers: Record<string, string>; data: T extends 'bytes' ? Uint8Array : T extends 'text' ? string : Json}
export type Connection = {ref: Handle; provider: string; label: string; state: 'connected' | 'auth_required' | 'verification_required' | 'unavailable'}
export type StoragePartition = 'device' | 'account' | {connection: Handle}
type StorageApi<Partition extends StoragePartition> = {
  get: Async<[keys: string[], options?: {partition?: Partition}], StorageItem[]>
  scan: Async<[input: {prefix?: string; cursor?: Cursor; partition?: Partition}], Page<StorageItem>>
  commit: Async<[input: {partition?: Partition; set?: Record<string, Json>; delete?: string[]; expected?: Record<string, Revision | null>}], Revision>
}
export type StorageItem = {key: string; value: Json; revision: Revision}
export type Task = {id: string; command: string; args?: Json; atMs: number; repeatMs?: number}
export type Provider = {provider: string; contract: string; version: number; id?: string; title?: string}
export type LyricsSearchInput = {title: string; artist: string; durationMs?: number}
export type LyricsSearchMatch = {id: number; title: string; artist: string; album?: string; durationMs?: number; plain?: string; synced?: string; translation?: string; romanization?: string}
export type ProviderDeclaration = {id: string; title: string; contract: string; version: number}
export type Severity = 'info' | 'warning' | 'error' | 'success'
export type LogLevel = 'debug' | Exclude<Severity, 'success'>
export type LogEntry = {level: LogLevel; event: string; fields?: Record<string, Json>; atMs: number}

export interface Sdk {
  readonly host: {
    getInfo: Async<[], {platform: Platform; appVersion: string; hostApiVersion: number; locale: string; capabilities: Partial<Record<PermissionName, {granted: boolean; available: boolean; reason?: CapabilityReason}>>; limits: Record<string, number>}>
    requestPermission: Async<[name: PermissionName], 'granted' | 'denied'>
    on: EventSubscriber<{permissionChanged: {name: PermissionName; granted: boolean; available: boolean; reason?: CapabilityReason}}>
  }
  readonly commands: {
    bind(id: string, handler: CommandHandler): Cleanup
    execute: Async<[id: string, args?: Json], Json>
  }
  readonly views: {
    open: Async<[id: string, initialState?: Json], Handle>
    close: Async<[instance: Handle], void>
    handle<Actions extends Record<string, SdkValue>>(id: string, handlers: {[Action in keyof Actions]: ViewHandler<Actions[Action]>}): Cleanup
    post: Async<[instance: Handle, event: string, payload: Json], void>
    createArtwork: Async<[input: {bytes: Uint8Array; mime: 'image/png' | 'image/jpeg' | 'image/webp'}], ArtworkRef>
    referenceArtwork: Async<[input: {url: string}], ArtworkRef>
    publishSlot: Async<[id: string, model: CardModel | RankedListModel | null], void>
    on: EventSubscriber<{opened: {id: string; instance: Handle}; closed: {id: string; instance: Handle}; slotVisibilityChanged: {id: string; visible: boolean}}>
  }
  readonly workspace: {
    open: Async<[target: OpenTarget], void>
    showActions: Async<[input: {target: OpenTarget; actions?: WorkspaceAction[]}], {action: WorkspaceAction; result?: Json}>
    notify: Async<[input: {severity: Severity; message: string; command?: string}], void>
    prompt: Async<[input: {kind: 'confirm' | 'select' | 'input' | 'progress'; title: string; detail: string; options?: Record<string, Json>}], Json>
    updateProgress: Async<[handle: Handle, state: {completed?: number; total?: number; message?: string; done?: boolean}], void>
    getAppearance: Async<[], Appearance>
    on: EventSubscriber<{appearanceChanged: Appearance; visibilityChanged: {visible: boolean}}>
  }
  readonly notifications: {
    send: Async<[input: {title: string; body?: string}], void>
  }
  readonly settings: {
    read: Async<[], SettingsSnapshot>
    update: Async<[input: SettingsUpdate], SettingsSnapshot>
    on: EventSubscriber<{changed: SettingsSnapshot}>
    onChanged(handler: (snapshot: SettingsSnapshot) => void | Promise<void>): Cleanup
  }
  readonly diagnostics: {
    log: Async<[level: LogLevel, event: string, fields?: Record<string, Json>], void>
    readOwn: Async<[cursor?: Cursor], Page<LogEntry>>
  }
  readonly player: {
    getState: Async<[], PlayerState>
    getQueue: Async<[cursor?: Cursor], Page<QueueItem>>
    run: Async<[action: PlayAction], void>
    editQueue: Async<[input: {revision: Revision; edit: QueueEdit}], Revision>
    on: EventSubscriber<{trackChanged: Track | null; stateChanged: PlayerState; positionChanged: {positionMs: number; durationMs?: number}; queueChanged: {revision: Revision}}>
  }
  readonly catalog: {
    search<K extends SearchKind>(input: SearchInput<K>, options?: CallOptions): Promise<Page<SearchCandidate<K>>>
    resolve: Async<[input: {candidate: Handle} | {url: string} | {source: SourceId}], {tracks: Track[]; collection?: Collection}>
    readCollection: Async<[input: CollectionRef | CollectionId, cursor?: Cursor], {collection: Collection; tracks: Page<Track>}>
    matchExternal: Async<[identity: SongIdentity, options?: {origin?: {provider: string; recordId: string; connection?: Handle}; candidate?: TrackRef}], SongMatch>
  }
  readonly library: {
    listPlaylists: Async<[cursor?: Cursor], Page<Playlist>>
    listTracks: Async<[query: {kind: LibraryScope; playlist?: PlaylistRef; cursor?: Cursor}], Page<Track>>
    resolveSelection: Async<[selection: Handle], {tracks: Track[]; playlist?: Playlist}>
    choosePlaylist: Async<[options?: {mode?: 'local' | 'linked'; title?: string; allowCreate?: boolean}], Playlist>
    commit: Async<[request: {operationId: string; actions: LibraryAction[]}], CommitResult>
    on: EventSubscriber<{changed: {domain: 'tracks' | 'playlists' | 'history' | 'collections'; refs: Handle[]}}>
  }
  readonly metadata: {read: Async<[track: TrackRef], {track: Track; original: SongIdentity; manual: string[]; revision: Revision}>}
  readonly lyrics: {read: Async<[track: TrackRef], {selection: Handle | null; lines: LyricLine[]; offsetMs: number; instrumental?: boolean; revision: Revision} | null>}
  readonly chapters: {
    readCurrent: Async<[], ChapterSnapshot>
    commit: Async<[input: {editToken: Handle; entries: Chapter[] | null}], ChapterSnapshot>
    on: EventSubscriber<{changed: {track: TrackRef; revision: Revision}}>
  }
  readonly statistics: {query: Async<[input: {startMs: number; endMs: number; dimension: StatisticsDimension; cursor?: Cursor}], StatisticsPage>}
  readonly downloads: {
    list: Async<[input?: {cursor?: Cursor; status?: DownloadStatus}], Page<Download>>
    request: Async<[input: {target: {tracks: TrackRef[]} | {video: SourceId}}], {items: Handle[]; unavailable: TrackRef[]}>
    manage: Async<[input: {action: 'retry' | 'remove'; items: Handle[]}], {ref: Handle; error?: ErrorCode}[]>
    on: EventSubscriber<{changed: Download}>
  }
  readonly files: {
    pick: Async<[input: {mode: 'open' | 'save'; types?: string[]; multiple?: boolean; suggestedName?: string}], FileSelection[]>
    read: Async<[file: Handle, input?: {offset?: number; length?: number}], Uint8Array>
    write: Async<[file: Handle, bytes: Uint8Array, input?: {offset?: number; commit?: boolean}], {size: number; committed: boolean}>
    release: Async<[file: Handle], void>
  }
  readonly clipboard: {
    read<T extends 'text' | 'image'>(input: {type: T}, options?: CallOptions): Promise<T extends 'text' ? string : Uint8Array>
    write: Async<[input: {type: 'text'; value: string} | {type: 'image'; value: Uint8Array}], void>
  }
  readonly audio: {
    probe: Async<[input: {file: Handle}], {durationMs?: number; sampleRate?: number; channels?: number}>
    sample: Async<[request: AudioSampleRequest], AudioSample>
  }
  readonly http: {
    request<T extends HttpResponseType>(request: {url: string; method: HttpMethod; headers?: Record<string, string>; body?: Json | Uint8Array; responseType: T}, options?: CallOptions): Promise<HttpResponse<T>>
  }
  readonly accounts: {
    list: Async<[provider: string], Connection[]>
    connect: Async<[provider: string], Connection>
    disconnect: Async<[connection: Handle], void>
    request: Async<[input: {route: string; connection?: Handle; params?: Record<string, Json>; query?: Record<string, Json>; body?: Json}], {status: number; data: Json; retryAtMs?: number}>
    on: EventSubscriber<{connectionChanged: Connection; sessionChanged: {generation: string}}>
  }
  readonly storage: StorageApi<StoragePartition>
  readonly tasks: {
    schedule: Async<[task: Task], Handle>
    list: Async<[], Task[]>
    cancel: Async<[id: string], void>
    on: EventSubscriber<{changed: Task & {status: 'scheduled' | 'running' | 'cancelled' | 'completed' | 'failed'}}>
  }
  readonly extensions: {
    provide(descriptor: {id?: string; contract: string; version: number}, handler: (request: {method: string; input: Json}) => Json | Promise<Json>): Cleanup
    list: Async<[contract: string], Provider[]>
    call: Async<[input: Omit<Provider, 'title'> & {method: string; input: Json}], Json>
    on: EventSubscriber<{providersChanged: {contract: string; providers: Provider[]}}>
  }
}

export type MethodName = {[N in keyof Sdk]: `${N}.${Exclude<Extract<keyof Sdk[N], string>, 'on' | 'onChanged'>}`}[keyof Sdk]
export type Placement = 'commandPalette' | 'player.toolbar' | 'track.context' | 'playlist.context' | 'plugin.tools'
export type ActivationEvent = 'player.trackChanged' | 'library.changed' | 'accounts.connectionChanged' | 'workspace.visibilityChanged'
export type PermissionRequest = {name: PermissionName; required?: boolean; platforms?: Platform[]; scope?: Record<string, Json>}
export type PluginDependency = {id: string; range: string; optional?: boolean; platforms?: Platform[]}
export interface PluginManifest {
  format: 'bmplugin/1'
  id: string
  version: string
  hostApiVersion: 1 | 2
  minAppVersion: string
  platforms: Platform[]
  minWebView?: Partial<Record<Platform, string>>
  entry: string | null
  permissions: PermissionRequest[]
  dependencies?: PluginDependency[]
  contributes?: {
    commands?: {id: string; title: string; description?: string; icon?: string; shortcut?: string; placements?: Placement[]}[]
    views?: {id: string; title: string; entry: string; presentation: 'page' | 'panel' | 'dialog'}[]
    slots?: ({id: string; title: string; command?: string} & ({placement: 'explore.cards'; template: 'card'} | {placement: 'explore.rankings'; template: 'rankedList'; tabLabel?: string}))[]
    settings?: {id: string; title: string; type: 'boolean' | 'number' | 'string' | 'enum'; default: Json; description?: string; min?: number; max?: number; maxLength?: number; options?: string[]}[]
    configuration?: PluginConfiguration
    deviceLayout?: {safeArea: {title: string}}
    providers?: ProviderDeclaration[]
    iconThemes?: {id: string; title: string; entry: string}[]
    themes?: {id: string; title: string; entry: string}[]
    activationEvents?: ActivationEvent[]
  }
}

export interface SdkTransport {
  request(method: string, args: Json[], options?: {signal?: AbortSignal; programmatic?: true}): Promise<Json | undefined> | Json | undefined
  subscribe?(event: string): Cleanup | void
  register?(kind: 'extension', id: string, descriptor: {contract: string; version: number}): Cleanup | void
}

export type SdkDispatch = (method: 'command' | 'view' | 'event' | 'extension', args: Json) => Promise<Json>

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const own = (value: unknown, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)

function encodeBytes(bytes: Uint8Array): string {
  const chunks: string[] = []
  let chunk = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const value = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0)
    chunk += alphabet[(value >>> 18) & 63] + alphabet[(value >>> 12) & 63] + (i + 1 < bytes.length ? alphabet[(value >>> 6) & 63] : '=') + (i + 2 < bytes.length ? alphabet[value & 63] : '=')
    if (chunk.length === 8192) {
      chunks.push(chunk)
      chunk = ''
    }
  }
  chunks.push(chunk)
  return chunks.join('')
}

function decodeBytes(encoded: unknown): Uint8Array {
  if (typeof encoded !== 'string' || encoded.length % 4 !== 0 || encoded.length > 24 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new PluginError('invalid_argument', 'Invalid SDK byte payload')
  }
  let padding = 0
  if (encoded.endsWith('==')) padding = 2
  else if (encoded.endsWith('=')) padding = 1
  const bytes = new Uint8Array((encoded.length / 4) * 3 - padding)
  for (let i = 0, j = 0; i < encoded.length; i += 4, j += 3) {
    const value = (alphabet.indexOf(encoded[i]) << 18) | (alphabet.indexOf(encoded[i + 1]) << 12) | (Math.max(0, alphabet.indexOf(encoded[i + 2])) << 6) | Math.max(0, alphabet.indexOf(encoded[i + 3]))
    bytes[j] = value >>> 16
    if (j + 1 < bytes.length) bytes[j + 1] = value >>> 8
    if (j + 2 < bytes.length) bytes[j + 2] = value
  }
  return bytes
}

const reservedMessageKeys = new Set(['__proto__', 'constructor', 'prototype', '$bytes'])

function convertBytes(value: Uint8Array): {$bytes: string} {
  if (value.byteLength > 16 * 1024 * 1024) throw new PluginError('limit_exceeded', 'SDK byte payload is too large')
  return {$bytes: encodeBytes(value)}
}

type ConvertMode = 'encode' | 'decode'

function convertArray(value: readonly unknown[], mode: ConvertMode, depth: number): unknown[] {
  if (value.length > 10_000) throw new PluginError('limit_exceeded', 'SDK array is too large')
  return Array.from(value, item => convert(item, mode, depth + 1))
}

function convertObject(value: object, mode: ConvertMode, depth: number): unknown {
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== null && prototype !== Object.prototype) throw new PluginError('invalid_argument', 'SDK message must use plain objects')
  const source = value as Record<string, unknown>
  const keys = Object.keys(value)
  if (mode === 'decode' && keys.length === 1 && own(value, '$bytes')) return decodeBytes(source.$bytes)
  const result: Record<string, unknown> = {}
  for (const key of keys) {
    if (reservedMessageKeys.has(key)) throw new PluginError('invalid_argument', 'SDK message contains a reserved key')
    if (source[key] !== undefined) result[key] = convert(source[key], mode, depth + 1)
  }
  return result
}

function convert(value: unknown, mode: ConvertMode, depth: number): unknown {
  if (depth > 32) throw new PluginError('invalid_argument', 'SDK message is nested too deeply')
  if (value === undefined || value === null) return null
  if (mode === 'encode' && value instanceof Uint8Array) return convertBytes(value)
  if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
  if (Array.isArray(value)) return convertArray(value, mode, depth)
  if (typeof value !== 'object') throw new PluginError('invalid_argument', 'SDK message contains an unsupported value')
  return convertObject(value, mode, depth)
}

export const encodeSdkValue = (value: unknown): Json => convert(value, 'encode', 0) as Json
export const decodeSdkValue = (value: unknown): unknown => convert(value, 'decode', 0)

export function sdkError(error: unknown): PluginError {
  if (error instanceof PluginError) return error
  if (error && typeof (error as {code?: unknown}).code === 'string' && typeof (error as {message?: unknown}).message === 'string') {
    return new PluginError((error as {code: string}).code as ErrorCode, (error as {message: string}).message, error as {field?: string; retryAtMs?: number})
  }
  return new PluginError('internal', 'Plugin SDK operation failed')
}

function bind<T>(registrations: Map<string, T>, id: string, value: T): Cleanup {
  if (registrations.has(id)) throw new PluginError('conflict', 'Plugin callback is already registered')
  registrations.set(id, value)
  return () => {
    if (registrations.get(id) === value) registrations.delete(id)
  }
}

type EventHandler = (payload: unknown) => void | Promise<void>
type EventRegistration = {handler: EventHandler}

function checkSubscription(listeners: Map<string, Set<EventRegistration>>, name: string, handler: unknown): Set<EventRegistration> {
  if (!own(EVENTS, name)) throw new PluginError('unsupported', 'Unknown plugin SDK event')
  if (typeof handler !== 'function') throw new PluginError('invalid_argument', 'SDK event handler must be a function')
  if (!listeners.has(name)) listeners.set(name, new Set())
  return listeners.get(name) as Set<EventRegistration>
}

type CallOptionsLike = {signal?: AbortSignal; programmatic?: true}

const isCallOptions = (value: unknown): value is CallOptions => {
  const signal = (value as CallOptions | undefined)?.signal
  return Boolean(signal && typeof signal.aborted === 'boolean' && typeof signal.addEventListener === 'function' && typeof signal.removeEventListener === 'function')
}

type CommandCallback = (data: unknown, context: unknown) => unknown
type ViewHandlers = Record<string, (payload: unknown, window: unknown) => unknown>
type ExtensionProvider = (request: unknown) => unknown

export function createSdk(transport: SdkTransport): {sdk: Sdk; dispatch: SdkDispatch; dispose: Cleanup} {
  if (typeof transport?.request !== 'function') throw new TypeError('SDK transport requires a request function')
  const sdk: Record<string, Record<string, (...args: unknown[]) => unknown>> = Object.create(null)
  const commands = new Map<string, CommandCallback>()
  const views = new Map<string, ViewHandlers>()
  const extensions = new Map<string, ExtensionProvider>()
  const extensionCleanup = new Map<string, Cleanup>()
  const listeners = new Map<string, Set<EventRegistration>>()
  const unsubscribe = new Map<string, Cleanup | void>()
  let programmaticDepth = 0

  async function executeCommand(id: string, data: unknown): Promise<unknown> {
    const callback = commands.get(id)
    if (!callback) throw new PluginError('not_found', 'Command handler is not registered')
    programmaticDepth++
    try {
      return decodeSdkValue(encodeSdkValue(await callback(data ?? null, {trigger: 'programmatic'})))
    } finally {
      programmaticDepth--
    }
  }

  const local: Record<string, (...args: unknown[]) => unknown> = {
    'commands.bind': (id, callback) => bind(commands, id as string, callback as CommandCallback),
    'commands.execute': (id, data) => executeCommand(id as string, data),
    'views.handle': (id, handlers) => bind(views, id as string, Object.freeze({...(handlers as ViewHandlers)})),
    'extensions.provide': (descriptor, callback) => {
      const info = descriptor as {contract: string; version: number}
      const id = `${info.contract}@${info.version}`
      const release = bind(extensions, id, callback as ExtensionProvider)
      let deregister: Cleanup | void
      try {
        deregister = transport.register?.('extension', id, info)
      } catch (error) {
        release()
        throw sdkError(error)
      }
      const off = () => {
        if (extensionCleanup.get(id) !== off) return
        extensionCleanup.delete(id)
        release()
        if (typeof deregister === 'function') deregister()
      }
      extensionCleanup.set(id, off)
      return off
    }
  }

  function validateCall(method: string, args: unknown[]): CallOptions | undefined {
    const options = isCallOptions(args.at(-1)) ? (args.pop() as CallOptions) : undefined
    if (options?.signal.aborted) throw new PluginError('cancelled', 'Plugin SDK request was cancelled')
    while (args.length && args.at(-1) === undefined) args.pop()
    validateArgs(method, args)
    return options
  }

  async function request(method: string, args: unknown[]): Promise<unknown> {
    const options = validateCall(method, args)
    const canonicalOptions: CallOptionsLike | undefined = programmaticDepth > 0 ? {...options, programmatic: true} : options
    try {
      return decodeSdkValue(await transport.request(method, encodeSdkValue(args) as Json[], canonicalOptions))
    } catch (error) {
      throw sdkError(error)
    }
  }

  for (const [method, definition] of Object.entries(METHODS) as [string, {local: boolean}][]) {
    const [namespace, name] = method.split('.')
    sdk[namespace] ??= Object.create(null)
    sdk[namespace][name] = (...args: unknown[]) => {
      if (!definition.local) return request(method, args)
      if (method === 'commands.execute')
        return Promise.resolve().then(() => {
          validateCall(method, args)
          return executeCommand(...(args as Parameters<typeof executeCommand>))
        })
      validateArgs(method, args)
      return local[method](...args)
    }
  }
  for (const [namespace, api] of Object.entries(sdk)) {
    if (Object.keys(EVENTS).some(name => name.startsWith(`${namespace}.`))) {
      api.on = (event, handler) => {
        const name = `${namespace}.${event as string}`
        const group = checkSubscription(listeners, name, handler)
        const registration: EventRegistration = {handler: handler as EventHandler}
        if (!group.size) unsubscribe.set(name, transport.subscribe?.(name))
        group.add(registration)
        return () => {
          if (!group.delete(registration)) return
          if (group.size === 0) {
            const dispose = unsubscribe.get(name)
            unsubscribe.delete(name)
            listeners.delete(name)
            if (typeof dispose === 'function') dispose()
          }
        }
      }
    }
    if (namespace === 'settings') api.onChanged = handler => api.on('changed', (event: unknown) => (handler as (value: unknown) => unknown)((event as {value: unknown}).value))
    Object.freeze(api)
  }

  async function dispatch(method: 'command' | 'view' | 'event' | 'extension', args: Json): Promise<Json> {
    const message = decodeSdkValue(args) as Record<string, unknown>
    switch (method) {
      case 'command': {
        const callback = commands.get(message.id as string)
        if (!callback) throw new PluginError('not_found', 'Command handler is not registered')
        return encodeSdkValue(await callback(message.args, message.context))
      }
      case 'view': {
        const handlers = views.get(message.id as string)
        const action = message.action as string
        const callback = handlers && own(handlers, action) ? handlers[action] : undefined
        if (!callback) throw new PluginError('not_found', 'Plugin view handler is not registered')
        return encodeSdkValue(await callback(message.payload, message.window))
      }
      case 'extension': {
        const callback = extensions.get(`${message.contract}@${message.version}`)
        if (!callback) throw new PluginError('not_found', 'Plugin extension provider is not registered')
        return encodeSdkValue(await callback({method: message.method, input: message.input}))
      }
      case 'event': {
        const callbacks = listeners.get(message.event as string) ?? []
        await Promise.allSettled([...callbacks].map(({handler}) => Promise.resolve().then(() => handler(message.payload))))
        return null
      }
      default:
        throw new PluginError('unsupported', 'Unknown plugin SDK dispatch method')
    }
  }

  function dispose(): void {
    for (const release of unsubscribe.values()) if (typeof release === 'function') release()
    for (const release of extensionCleanup.values()) release()
    unsubscribe.clear()
    listeners.clear()
    commands.clear()
    views.clear()
    extensions.clear()
  }

  return {sdk: Object.freeze(sdk) as unknown as Sdk, dispatch, dispose}
}

export type {IconSlot, IconThemeDocument, IconThemeOptions, IconThemePaint, IconThemePath, IconThemeShape} from './theme.mjs'
