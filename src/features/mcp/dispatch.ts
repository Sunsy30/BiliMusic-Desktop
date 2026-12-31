import {failure, record, string} from '../plugins/context'
import {isLocalTrack, type Track} from '../../domain/track'
import {withTrackTitle} from '../../domain/sourceTitle'
import {FAVORITES_PLAYLIST_ID, type Playlist} from '../../domain/library'
import type {BiliVideoParts} from '../../domain/bilibili'
import {toTrack} from '../../services/collectionTrack'

/** One request the host sends for a built-in `bm.*` tool call. */
export type McpRequest = {
  request: string
  tool: string
  arguments?: unknown
  /** Account session captured by the host when the call was authorized. */
  expectedAccountSession: string
  /** Resolves a target preview for the confirmation prompt; no side effects. */
  prepare?: boolean
}

export type McpPlayerMode = 'ordered' | 'repeat' | 'single' | 'shuffle'

export type McpPlayerSnapshot = {
  track: Track | null
  status: string
  mode: McpPlayerMode
  positionMs: number
  durationMs: number
  speed: number
  volume: number
  muted: boolean
  queueLength: number
  queueRevision: string
}

export type McpPlayerResult = McpPlayerSnapshot & {previousQueueLength: number}

export type McpPlayerRequest =
  | {action: 'play'; track: Track}
  | {action: 'pause' | 'resume'}
  | {action: 'seek'; positionMs: number}
  | {action: 'skip'; direction: 'next' | 'previous'}
  | {action: 'set_volume'; volume: number}
  | {action: 'set_speed'; speed: number}
  | {action: 'set_mode'; mode: McpPlayerMode}

export type McpPlaylistWrite =
  | {kind: 'local'; playlistId: string; track: Track; expectedAccountSession: string}
  | {kind: 'linked'; folderId: number; bvid: string; expectedAccountSession: string}

export type McpPreview = {title?: string; details: Array<{label: string; value: string}>}

/** What the bridge needs from the app; tests supply fakes. */
export type McpPorts = {
  playerState(): Record<string, unknown>
  queue(cursor?: string): Record<string, unknown>
  catalog(input: {kind: 'video' | 'recording' | 'lyrics'; query?: string; title?: string; artists?: string[]; cursor?: string}, signal: AbortSignal): Promise<Record<string, unknown>>
  library(input: {kind: 'all' | 'favorites' | 'saved' | 'recent'; cursor?: string}, signal?: AbortSignal): Promise<Record<string, unknown>>
  playlists(signal?: AbortSignal): Promise<Playlist[]>
  playlistTracks(playlist: Playlist, signal?: AbortSignal): Promise<Track[]>
  videoParts(bvid: string, signal: AbortSignal): Promise<BiliVideoParts>
  player(input: McpPlayerRequest, signal: AbortSignal): Promise<McpPlayerResult>
  playlistAdd(input: McpPlaylistWrite, signal: AbortSignal): Promise<void>
}

/** Re-checks cancellation and the account session before an async step. */
export type McpCheckpoint = () => Promise<void> | void

const CATALOG_KINDS = ['video', 'recording', 'lyrics'] as const
const LIBRARY_KINDS = ['all', 'favorites', 'saved', 'recent'] as const
const PLAYBACK_ACTIONS = ['play', 'pause', 'resume', 'seek', 'skip', 'set_volume', 'set_speed', 'set_mode'] as const
const PLAYBACK_MODES = ['ordered', 'repeat', 'single', 'shuffle'] as const
const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const
const OFFSET_CURSOR_PATTERN = /^(?:0|[1-9]\d{0,8})$/
const VIDEO_CURSOR_PATTERN = /^[1-9]\d{0,3}$/
const BVID_PATTERN = /^BV[0-9A-Za-z]{10}$/
const CID_PATTERN = /^[1-9]\d{0,15}$/
const TRACK_ID_PATTERN = /^bilibili:(BV[0-9A-Za-z]{10}):([1-9]\d{0,15})$/
const PLAYLIST_CURSOR_PATTERN = /^v1\.([0-9a-z]{1,7})\.([1-9][0-9a-z]{0,7})$/

const PLAYBACK_LABELS: Record<(typeof PLAYBACK_ACTIONS)[number], string> = {
  play: '播放曲目',
  pause: '暂停播放',
  resume: '恢复播放',
  seek: '跳转进度',
  skip: '切换曲目',
  set_volume: '调整音量',
  set_speed: '调整倍速',
  set_mode: '切换播放模式'
}

const MODE_LABELS: Record<McpPlayerMode, string> = {
  ordered: '顺序播放',
  repeat: '列表循环',
  single: '单曲循环',
  shuffle: '随机播放'
}

type PlaybackAction = (typeof PLAYBACK_ACTIONS)[number]

type ParsedPlayback =
  | {action: 'play'; target: McpTarget}
  | {action: 'pause' | 'resume'}
  | {action: 'seek'; positionMs: number}
  | {action: 'skip'; direction: 'next' | 'previous'}
  | {action: 'set_volume'; volume: number}
  | {action: 'set_speed'; speed: number}
  | {action: 'set_mode'; mode: McpPlayerMode}

type McpTarget = {bvid: string; cid?: number; page?: number}

type ResolvedTarget = {detail: BiliVideoParts; part: BiliVideoParts['parts'][number]; track: Track}

type PlaylistKind = 'favorite' | 'local' | 'linked'

type AddPlan =
  | {kind: 'linked'; playlist: Playlist; detail: BiliVideoParts; bvid: string; duplicate: boolean}
  | {kind: 'local'; playlist: Playlist; detail: BiliVideoParts; part: BiliVideoParts['parts'][number]; track: Track; duplicate: boolean}

/** Rejects unknown fields so a typo cannot silently change the call. */
function strict(input: unknown, allowed: readonly string[]) {
  const args = input === undefined || input === null ? {} : record(input)
  for (const key of Object.keys(args)) if (!allowed.includes(key)) failure('invalid_argument', `不支持的参数：${key}`)
  return args
}

function offsetCursor(input: Record<string, unknown>) {
  if (input.cursor === undefined || input.cursor === null) return undefined
  const value = string(input.cursor, 12)
  if (!OFFSET_CURSOR_PATTERN.test(value)) failure('invalid_argument', '分页游标无效')
  return value
}

function videoCursor(input: Record<string, unknown>) {
  if (input.cursor === undefined || input.cursor === null) return undefined
  const value = string(input.cursor, 12)
  if (!VIDEO_CURSOR_PATTERN.test(value) || Number(value) > 1000) failure('invalid_argument', '分页游标无效')
  return value
}

function kind<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !allowed.includes(value as T)) failure('invalid_argument', '类型无效')
  return value as T
}

function positiveInteger(value: unknown, field: string, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) failure('invalid_argument', `${field} 须为正整数`)
  return value
}

function nonNegativeInteger(value: unknown, field: string) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) failure('invalid_argument', `${field} 须为非负整数`)
  return value
}

function boundedNumber(value: unknown, field: string, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) failure('invalid_argument', `${field} 须介于 ${min} 和 ${max}`)
  return value
}

async function active(signal: AbortSignal, check: McpCheckpoint) {
  if (signal.aborted) failure('cancelled', 'MCP 调用已取消')
  await check()
  if (signal.aborted) failure('cancelled', 'MCP 调用已取消')
}

function parseCid(value: unknown) {
  const text = string(value, 16)
  if (!CID_PATTERN.test(text)) failure('invalid_argument', 'partId 无效')
  const cid = Number(text)
  if (!Number.isSafeInteger(cid)) failure('invalid_argument', 'partId 无效')
  return cid
}

function parseSourceObject(value: unknown): McpTarget {
  const source = strict(value, ['provider', 'videoId', 'partId', 'part'])
  if (source.provider !== 'bilibili') failure('invalid_argument', '仅支持 Bilibili 曲目来源')
  const videoId = string(source.videoId, 32)
  if (!BVID_PATTERN.test(videoId)) failure('invalid_argument', 'videoId 须为 BV 号')
  const cid = source.partId === undefined ? undefined : parseCid(source.partId)
  const page = source.part === undefined ? undefined : positiveInteger(source.part, 'part', 100_000)
  return {bvid: videoId, ...(cid !== undefined && {cid}), ...(page !== undefined && {page})}
}

function parseTrackId(value: unknown): McpTarget {
  const text = string(value, 512)
  const match = TRACK_ID_PATTERN.exec(text)
  if (!match) failure('invalid_argument', '仅支持 Bilibili 曲目标识（bilibili:<BV 号>:<cid>）')
  const cid = Number(match[2])
  if (!Number.isSafeInteger(cid)) failure('invalid_argument', 'partId 无效')
  return {bvid: match[1], cid}
}

function parseSingleReference(args: Record<string, unknown>): McpTarget {
  const hasTrack = args.trackId !== undefined
  const hasSource = args.source !== undefined
  if (hasTrack === hasSource) failure('invalid_argument', 'trackId 与 source 必须且只能提供一个')
  return hasTrack ? parseTrackId(args.trackId) : parseSourceObject(args.source)
}

function parsePlayback(input: unknown): ParsedPlayback {
  const args = strict(input, ['action', 'trackId', 'source', 'positionMs', 'direction', 'volume', 'speed', 'mode'])
  if (typeof args.action !== 'string' || !PLAYBACK_ACTIONS.includes(args.action as PlaybackAction)) failure('invalid_argument', '播放动作无效')
  const action = args.action as PlaybackAction
  const forbid = (allowed: readonly string[]) => {
    for (const key of Object.keys(args)) if (key !== 'action' && !allowed.includes(key)) failure('invalid_argument', `动作 ${action} 不支持参数：${key}`)
  }
  switch (action) {
    case 'play':
      forbid(['trackId', 'source'])
      return {action, target: parseSingleReference(args)}
    case 'pause':
    case 'resume':
      forbid([])
      return {action}
    case 'seek':
      forbid(['positionMs'])
      if (args.positionMs === undefined) failure('invalid_argument', 'seek 需要 positionMs')
      return {action, positionMs: nonNegativeInteger(args.positionMs, 'positionMs')}
    case 'skip':
      forbid(['direction'])
      if (args.direction !== 'next' && args.direction !== 'previous') failure('invalid_argument', 'direction 须为 next 或 previous')
      return {action, direction: args.direction}
    case 'set_volume':
      forbid(['volume'])
      if (args.volume === undefined) failure('invalid_argument', 'set_volume 需要 volume')
      return {action, volume: boundedNumber(args.volume, 'volume', 0, 1)}
    case 'set_speed':
      forbid(['speed'])
      if (typeof args.speed !== 'number' || !PLAYBACK_SPEEDS.some(rate => rate === args.speed)) failure('invalid_argument', 'speed 仅支持 0.75、1、1.25、1.5、1.75、2')
      return {action, speed: args.speed}
    case 'set_mode':
      forbid(['mode'])
      if (typeof args.mode !== 'string' || !PLAYBACK_MODES.includes(args.mode as McpPlayerMode)) failure('invalid_argument', '播放模式无效')
      return {action, mode: args.mode as McpPlayerMode}
  }
}

function parseAdd(input: unknown): {playlistId: string; target: McpTarget} {
  const args = strict(input, ['playlistId', 'trackId', 'source'])
  const playlistId = string(args.playlistId, 512)
  if (!playlistId.trim()) failure('invalid_argument', 'playlistId 无效')
  return {playlistId, target: parseSingleReference(args)}
}

function playlistKind(playlist: Playlist): PlaylistKind {
  if (playlist.biliFolderId) return 'linked'
  return playlist.id === FAVORITES_PLAYLIST_ID ? 'favorite' : 'local'
}

function playlistLabel(kind: PlaylistKind) {
  if (kind === 'favorite') return '收藏夹'
  if (kind === 'linked') return 'B 站关联收藏夹'
  return '本地歌单'
}

function playlistItem(playlist: Playlist) {
  const kind = playlistKind(playlist)
  return {
    id: playlist.id,
    name: playlist.name,
    kind,
    favorite: kind === 'favorite',
    readonly: Boolean(playlist.biliReadOnly),
    trackCount: playlist.trackCount
  }
}

const PLAYLIST_RANK: Record<PlaylistKind, number> = {favorite: 0, local: 1, linked: 2}

function compareText(left: string, right: string) {
  if (left === right) return 0
  return left < right ? -1 : 1
}

function sortedPlaylists(playlists: Playlist[]) {
  return [...playlists].sort((left, right) => {
    const rank = PLAYLIST_RANK[playlistKind(left)] - PLAYLIST_RANK[playlistKind(right)]
    if (rank) return rank
    return compareText(left.name, right.name) || compareText(left.id, right.id)
  })
}

function scopeHash(scope: string) {
  let hash = 0x811c9dc5
  for (let index = 0; index < scope.length; index++) {
    hash ^= scope.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return (hash >>> 0).toString(36)
}

function encodeCursor(scope: string, offset: number) {
  return `v1.${scopeHash(scope)}.${offset.toString(36)}`
}

function decodeCursor(value: unknown, scope: string) {
  if (value === undefined) return 0
  const text = string(value, 64)
  const match = PLAYLIST_CURSOR_PATTERN.exec(text)
  if (!match || match[1] !== scopeHash(scope)) failure('invalid_argument', '分页游标无效')
  const offset = parseInt(match[2], 36)
  if (!Number.isSafeInteger(offset) || offset <= 0) failure('invalid_argument', '分页游标无效')
  return offset
}

function slicePage<T>(items: T[], offset: number, limit: number, scope: string) {
  const pageItems = items.slice(offset, offset + limit)
  const end = offset + pageItems.length
  return {items: pageItems, ...(end < items.length && {next: encodeCursor(scope, end)})}
}

function sortedParts(detail: BiliVideoParts) {
  return detail.parts.filter(part => part && part.cid > 0).sort((left, right) => left.page - right.page || left.cid - right.cid)
}

function selectPart(detail: BiliVideoParts, target: McpTarget, mode: 'play' | 'add') {
  const parts = sortedParts(detail)
  if (!parts.length) failure('not_found', '视频没有可播放的分 P')
  if (target.cid !== undefined) {
    const part = parts.find(item => item.cid === target.cid)
    if (!part) failure('not_found', `未找到分 P（partId=${target.cid}）`)
    if (target.page !== undefined && part.page !== target.page) failure('invalid_argument', 'partId 与 part 不一致')
    return part
  }
  if (target.page !== undefined) {
    const part = parts.find(item => item.page === target.page)
    if (!part) failure('not_found', `未找到第 ${target.page} 个分 P`)
    return part
  }
  if (mode === 'play' || parts.length === 1) return parts[0]
  failure('invalid_argument', '多 P 视频必须提供 partId 或 part')
}

function partLabel(part: BiliVideoParts['parts'][number], detail: BiliVideoParts) {
  const base = `${part.page}/${detail.parts.length}`
  const title = part.title?.trim()
  return title ? `${base} · ${title}` : base
}

async function loadVideoParts(ports: McpPorts, bvid: string, signal: AbortSignal, check: McpCheckpoint) {
  await active(signal, check)
  const detail = await ports.videoParts(bvid, signal)
  await active(signal, check)
  if (!detail || typeof detail !== 'object' || !Array.isArray(detail.parts)) failure('not_found', '视频没有可播放的分 P')
  return detail
}

async function resolveLocalTarget(ports: McpPorts, target: McpTarget, mode: 'play' | 'add', signal: AbortSignal, check: McpCheckpoint): Promise<ResolvedTarget> {
  const detail = await loadVideoParts(ports, target.bvid, signal, check)
  const part = selectPart(detail, target, mode)
  return {detail, part, track: toTrack(detail, part)}
}

async function loadPlaylists(ports: McpPorts, signal: AbortSignal, check: McpCheckpoint) {
  await active(signal, check)
  const lists = await ports.playlists(signal)
  await active(signal, check)
  return Array.isArray(lists) ? lists.filter(item => item && typeof item.id === 'string') : []
}

async function findPlaylist(ports: McpPorts, playlistId: string, signal: AbortSignal, check: McpCheckpoint) {
  const playlists = await loadPlaylists(ports, signal, check)
  const playlist = playlists.find(item => item.id === playlistId)
  if (!playlist) failure('not_found', '歌单不存在')
  return playlist
}

async function loadPlaylistTracks(ports: McpPorts, playlist: Playlist, signal: AbortSignal, check: McpCheckpoint) {
  await active(signal, check)
  const tracks = await ports.playlistTracks(playlist, signal)
  await active(signal, check)
  return Array.isArray(tracks) ? tracks : []
}

function containsVideo(tracks: Track[], bvid: string) {
  return tracks.some(track => track.source?.bvid === bvid || track.id === `bilibili:${bvid}:0` || track.id.startsWith(`bilibili:${bvid}:0`))
}

async function planAdd(ports: McpPorts, parsed: {playlistId: string; target: McpTarget}, signal: AbortSignal, check: McpCheckpoint): Promise<AddPlan> {
  const playlist = await findPlaylist(ports, parsed.playlistId, signal, check)
  if (playlist.biliReadOnly) failure('read_only', '只读歌单无法添加曲目')
  if (playlistKind(playlist) === 'linked') {
    const detail = await loadVideoParts(ports, parsed.target.bvid, signal, check)
    const tracks = await loadPlaylistTracks(ports, playlist, signal, check)
    return {kind: 'linked', playlist, detail, bvid: detail.bvid || parsed.target.bvid, duplicate: containsVideo(tracks, parsed.target.bvid)}
  }
  const resolved = await resolveLocalTarget(ports, parsed.target, 'add', signal, check)
  const tracks = await loadPlaylistTracks(ports, playlist, signal, check)
  return {kind: 'local', playlist, detail: resolved.detail, part: resolved.part, track: resolved.track, duplicate: tracks.some(track => track.id === resolved.track.id)}
}

function playbackResult(action: PlaybackAction, snapshot: McpPlayerResult, selected?: Track) {
  const track = action === 'play' && selected ? selected : snapshot.track
  return {
    action,
    track: track ? plainTrack(track) : null,
    mode: snapshot.mode,
    status: snapshot.status,
    positionMs: snapshot.positionMs,
    durationMs: snapshot.durationMs,
    speed: snapshot.speed,
    volume: snapshot.volume,
    muted: snapshot.muted,
    queue: {
      effect: action === 'play' ? 'replace' : 'unchanged',
      previousLength: snapshot.previousQueueLength,
      length: snapshot.queueLength,
      revision: snapshot.queueRevision
    }
  }
}

async function executePlayback(ports: McpPorts, request: McpRequest, signal: AbortSignal, check: McpCheckpoint) {
  const parsed = parsePlayback(request.arguments)
  if (parsed.action === 'play') {
    const resolved = await resolveLocalTarget(ports, parsed.target, 'play', signal, check)
    await active(signal, check)
    const snapshot = await ports.player({action: 'play', track: resolved.track}, signal)
    return playbackResult('play', snapshot, resolved.track)
  }
  await active(signal, check)
  const snapshot = await ports.player(parsed, signal)
  return playbackResult(parsed.action, snapshot)
}

function currentTrackTitle(ports: McpPorts) {
  const state = ports.playerState()
  const track = state.track as {title?: unknown} | null | undefined
  if (!track || typeof track.title !== 'string' || !track.title) failure('invalid_state', '当前没有可控制的曲目')
  return track.title
}

async function preparePlayback(ports: McpPorts, request: McpRequest, signal: AbortSignal, check: McpCheckpoint): Promise<McpPreview> {
  const parsed = parsePlayback(request.arguments)
  await active(signal, check)
  const label = PLAYBACK_LABELS[parsed.action]
  if (parsed.action === 'play') {
    const resolved = await resolveLocalTarget(ports, parsed.target, 'play', signal, check)
    return {
      title: `${label}：${resolved.track.title}`,
      details: [
        {label: '操作', value: label},
        {label: '曲目', value: resolved.track.title},
        {label: '视频', value: resolved.detail.title},
        {label: 'BV 号', value: resolved.detail.bvid},
        {label: '分 P', value: partLabel(resolved.part, resolved.detail)},
        {label: '队列', value: '替换当前队列为该单曲并开始播放'}
      ]
    }
  }
  const details = [{label: '操作', value: label}]
  if (parsed.action === 'pause' || parsed.action === 'resume' || parsed.action === 'seek' || parsed.action === 'skip') {
    details.push({label: '当前曲目', value: currentTrackTitle(ports)})
  }
  switch (parsed.action) {
    case 'seek':
      details.push({label: '位置', value: `${parsed.positionMs} ms`})
      break
    case 'skip':
      details.push({label: '方向', value: parsed.direction === 'next' ? '下一首' : '上一首'})
      break
    case 'set_volume':
      details.push({label: '音量', value: `${Math.round(parsed.volume * 100)}%（${parsed.volume}）`})
      break
    case 'set_speed':
      details.push({label: '倍速', value: `${parsed.speed}x`})
      break
    case 'set_mode':
      details.push({label: '模式', value: MODE_LABELS[parsed.mode]})
      break
  }
  return {title: `${label}：${details.at(-1)?.value ?? label}`, details}
}

async function prepareAdd(ports: McpPorts, request: McpRequest, signal: AbortSignal, check: McpCheckpoint): Promise<McpPreview> {
  const parsed = parseAdd(request.arguments)
  const plan = await planAdd(ports, parsed, signal, check)
  const kind = playlistKind(plan.playlist)
  const title = plan.kind === 'linked' ? plan.detail.title : plan.track.title
  return {
    title: `添加曲目到歌单：${plan.playlist.name}`,
    details: [
      {label: '歌单', value: plan.playlist.name},
      {label: '类型', value: playlistLabel(kind)},
      {label: '只读', value: plan.playlist.biliReadOnly ? '是' : '否'},
      {label: '曲目', value: title},
      {label: 'BV 号', value: plan.detail.bvid},
      {label: '分 P', value: plan.kind === 'linked' ? '整个视频（B 站关联收藏夹按视频加入）' : partLabel(plan.part, plan.detail)},
      {label: '结果', value: plan.duplicate ? '歌单中已存在，不会写入' : '将加入歌单'}
    ]
  }
}

async function executeAdd(ports: McpPorts, request: McpRequest, signal: AbortSignal, check: McpCheckpoint) {
  const parsed = parseAdd(request.arguments)
  const plan = await planAdd(ports, parsed, signal, check)
  const playlist = playlistItem(plan.playlist)
  const track = plan.kind === 'linked'
    ? {bvid: plan.bvid, title: plan.detail.title, videoTitle: plan.detail.title, wholeVideo: true}
    : {...plainTrack(plan.track), videoTitle: plan.detail.title, partTitle: plan.part.title, partCount: plan.detail.parts.length}
  if (plan.duplicate) return {added: false, alreadyPresent: true, playlist, track}
  await active(signal, check)
  if (plan.kind === 'linked') {
    await ports.playlistAdd({kind: 'linked', folderId: plan.playlist.biliFolderId!, bvid: plan.bvid, expectedAccountSession: request.expectedAccountSession}, signal)
  } else {
    await ports.playlistAdd({kind: 'local', playlistId: plan.playlist.id, track: plan.track, expectedAccountSession: request.expectedAccountSession}, signal)
  }
  return {added: true, alreadyPresent: false, playlist, track}
}

function playlistReadTrack(track: Track) {
  if (track.source?.provider === 'bilibili' && track.source.cid === 0) {
    const base = plainTrack(track)
    return {...base, wholeVideo: true, source: {provider: 'bilibili', videoId: track.source.bvid}}
  }
  return plainTrack(track)
}

async function readPlaylists(ports: McpPorts, request: McpRequest, signal: AbortSignal, check: McpCheckpoint) {
  const args = strict(request.arguments, ['playlistId', 'cursor', 'limit'])
  const limit = args.limit === undefined ? 20 : positiveInteger(args.limit, 'limit', 50)
  if (args.playlistId === undefined) {
    const scope = 'playlists'
    const offset = decodeCursor(args.cursor, scope)
    const items = sortedPlaylists(await loadPlaylists(ports, signal, check)).map(playlistItem)
    return {kind: 'playlists', ...slicePage(items, offset, limit, scope)}
  }
  const playlistId = string(args.playlistId, 512)
  if (!playlistId.trim()) failure('invalid_argument', 'playlistId 无效')
  const scope = `tracks:${playlistId}`
  const offset = decodeCursor(args.cursor, scope)
  const playlist = await findPlaylist(ports, playlistId, signal, check)
  const tracks = await loadPlaylistTracks(ports, playlist, signal, check)
  return {kind: 'tracks', playlist: playlistItem(playlist), ...slicePage(tracks.map(playlistReadTrack), offset, limit, scope)}
}

/** Resolves the confirmation preview for a confirmed built-in write tool
 *  without side effects. Target failures reject before any prompt is shown. */
export async function prepareMcpRequest(ports: McpPorts, request: McpRequest, signal: AbortSignal, check: McpCheckpoint = () => undefined): Promise<McpPreview | null> {
  if (signal.aborted) failure('cancelled', 'MCP 调用已取消')
  switch (request.tool) {
    case 'bm.playback_control':
      return preparePlayback(ports, request, signal, check)
    case 'bm.playlist_add_track':
      return prepareAdd(ports, request, signal, check)
    case 'bm.player_state':
    case 'bm.queue_read':
    case 'bm.catalog_search':
    case 'bm.library_read':
    case 'bm.playlist_read':
      return null
    default:
      return failure('not_found', `未知的内置工具：${request.tool}`)
  }
}

/** Executes one built-in tool call against the app's own player, queue,
 *  catalog and library logic. Anything else is rejected before touching the app. */
export async function dispatchMcpRequest(ports: McpPorts, request: McpRequest, signal: AbortSignal, check: McpCheckpoint = () => undefined) {
  if (signal.aborted) failure('cancelled', 'MCP 调用已取消')
  switch (request.tool) {
    case 'bm.player_state': {
      strict(request.arguments, [])
      return ports.playerState()
    }
    case 'bm.queue_read': {
      const args = strict(request.arguments, ['cursor'])
      return ports.queue(offsetCursor(args))
    }
    case 'bm.catalog_search': {
      const args = strict(request.arguments, ['kind', 'query', 'title', 'artists', 'cursor'])
      const selected = kind(args.kind, CATALOG_KINDS, 'video')
      let artists: string[] | undefined
      if (args.artists !== undefined) {
        if (!Array.isArray(args.artists)) failure('invalid_argument', '歌手列表无效')
        artists = args.artists.map(item => string(item, 200))
      }
      if (selected === 'video') {
        if (args.title !== undefined) failure('invalid_argument', '视频搜索使用 query')
        return ports.catalog({kind: selected, query: string(args.query, 512), cursor: videoCursor(args)}, signal)
      }
      if (args.query !== undefined) failure('invalid_argument', '歌曲搜索使用 title')
      return ports.catalog({kind: selected, title: string(args.title, 512), artists, cursor: offsetCursor(args)}, signal)
    }
    case 'bm.library_read': {
      const args = strict(request.arguments, ['kind', 'cursor'])
      return ports.library({kind: kind(args.kind, LIBRARY_KINDS, 'all'), cursor: offsetCursor(args)}, signal)
    }
    case 'bm.playlist_read':
      return readPlaylists(ports, request, signal, check)
    case 'bm.playback_control':
      return executePlayback(ports, request, signal, check)
    case 'bm.playlist_add_track':
      return executeAdd(ports, request, signal, check)
    default:
      return failure('not_found', `未知的内置工具：${request.tool}`)
  }
}

/** Plain track shape shared by queue and library answers. */
export function plainTrack(track: Track) {
  return {
    id: track.id,
    title: withTrackTitle(track).displayTitle ?? track.title,
    artist: track.artist,
    album: track.album,
    artwork: /^https:\/\//i.test(track.coverUrl ?? '') ? track.coverUrl : undefined,
    durationMs: Math.round(track.durationSeconds * 1000),
    source: isLocalTrack(track) ? {provider: 'local'} : {provider: 'bilibili', videoId: track.source.bvid, partId: String(track.source.cid), part: track.source.page}
  }
}
