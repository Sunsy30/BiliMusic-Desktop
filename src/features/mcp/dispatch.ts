import {failure, record, string} from '../plugins/context'
import {isLocalTrack, type Track} from '../../domain/track'
import {withTrackTitle} from '../../domain/sourceTitle'

/** One request the host sends for a built-in `bm.*` tool call. */
export type McpRequest = {
  request: string
  tool: string
  arguments?: unknown
  /** Account session captured by the host when the call was authorized. */
  expectedAccountSession: string
}

/** What the bridge needs from the app; tests supply fakes. */
export type McpPorts = {
  playerState(): Record<string, unknown>
  queue(cursor?: string): Record<string, unknown>
  catalog(input: {kind: 'video' | 'recording' | 'lyrics'; query?: string; title?: string; artists?: string[]; cursor?: string}, signal: AbortSignal): Promise<Record<string, unknown>>
  library(input: {kind: 'all' | 'favorites' | 'saved' | 'recent'; cursor?: string}, signal?: AbortSignal): Promise<Record<string, unknown>>
}

const CATALOG_KINDS = ['video', 'recording', 'lyrics'] as const
const LIBRARY_KINDS = ['all', 'favorites', 'saved', 'recent'] as const
const OFFSET_CURSOR_PATTERN = /^(?:0|[1-9]\d{0,8})$/
const VIDEO_CURSOR_PATTERN = /^[1-9]\d{0,3}$/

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

/** Executes one built-in tool call against the app's own player, queue,
 *  catalog and library logic. Only the first read-only batch is routed here;
 *  anything else is rejected before touching the app. */
export async function dispatchMcpRequest(ports: McpPorts, request: McpRequest, signal: AbortSignal) {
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
