import {invoke, isTauri} from '@tauri-apps/api/core'
import {listen} from '../../shared/documentEvents'
import {usePlayerStore} from '../player/playerStore'
import {visibleRows} from '../player/entryPlayer'
import {queueRevision} from '../plugins/music'
import {failure, page} from '../plugins/context'
import {candidateLines} from '../../domain/lrc'
import * as library from '../../services/desktopApi'
import {searchLyrics, searchMetadataCatalog} from '../../services/desktopApi'
import {searchReplacementVideos} from '../../services/playlistImport'
import {accountEpoch} from '../../services/accountScope'
import {isUnavailableBiliVideo} from '../../services/biliRequestStatus'
import {favoriteVideoTrack} from '../../services/mediaSources'
import type {BiliVideoParts} from '../../domain/bilibili'
import type {Playlist} from '../../domain/library'
import {dispatchMcpRequest, plainTrack, prepareMcpRequest, type McpPlaylistWrite, type McpPlayerMode, type McpPlayerRequest, type McpPorts, type McpRequest} from './dispatch'

/** Host → window request for a built-in `bm.*` tool call. */
export const MCP_REQUEST_EVENT = 'bilimusic-mcp-request'
/** Host → window cancellation for one request. */
export const MCP_CANCELLED_EVENT = 'bilimusic-mcp-request-cancelled'

function playbackMode(): McpPlayerMode {
  const state = usePlayerStore.getState()
  if (state.shuffled) return 'shuffle'
  if (state.repeatMode === 'one') return 'single'
  return state.repeatMode === 'all' ? 'repeat' : 'ordered'
}

function playerState() {
  const state = usePlayerStore.getState()
  return {
    track: state.current ? plainTrack(state.current) : null,
    mode: playbackMode(),
    status: state.status === 'resolving' || state.status === 'buffering' ? 'loading' : state.status,
    positionMs: Math.round(state.progressSeconds * 1000),
    durationMs: Math.round(state.durationSeconds * 1000),
    speed: state.rate,
    volume: state.muted ? 0 : state.volume,
    muted: state.muted,
    queueRevision: queueRevision()
  }
}

function queue(cursor?: string) {
  const state = usePlayerStore.getState()
  if (state.occurrences) {
    const current = state.occurrences.current
    const slice = page(
      visibleRows(state.occurrences).filter(row => row.track),
      cursor
    )
    return {
      ...slice,
      items: slice.items.map(row => ({entryId: row.queueEntryId, track: plainTrack(row.track!), isCurrent: row.queueEntryId === current}))
    }
  }
  const slice = page(state.queue, cursor)
  return {...slice, items: slice.items.map(track => ({entryId: track.id, track: plainTrack(track), isCurrent: state.current?.id === track.id}))}
}

function checkAborted(signal?: AbortSignal) {
  if (signal?.aborted) failure('cancelled', 'MCP 调用已取消')
}

async function catalog(input: {kind: 'video' | 'recording' | 'lyrics'; query?: string; title?: string; artists?: string[]; cursor?: string}, signal: AbortSignal) {
  checkAborted(signal)
  if (input.kind === 'video') {
    const current = input.cursor ? Number(input.cursor) : 1
    if (!Number.isInteger(current) || current < 1 || current > 1000) failure('invalid_argument', '分页游标无效')
    let results: Awaited<ReturnType<typeof searchReplacementVideos>>
    try {
      results = await searchReplacementVideos(input.query!, current, signal)
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) failure('cancelled', 'MCP 调用已取消')
      throw error
    }
    checkAborted(signal)
    return {
      items: results.items.map(item => ({
        source: {provider: 'bilibili', videoId: item.bvid},
        title: item.title,
        uploader: item.uploaderName,
        durationMs: Math.round(item.durationSeconds * 1000),
        playCount: item.playCount,
        artwork: /^https:\/\//i.test(item.coverUrl ?? '') ? item.coverUrl : undefined
      })),
      ...(results.items.length && current * results.pageSize < results.total && {next: String(current + 1)})
    }
  }
  const artist = (input.artists ?? []).join(' / ')
  if (input.kind === 'recording') {
    const candidates = await searchMetadataCatalog(input.title!, artist)
    checkAborted(signal)
    return page(
      candidates.map(item => ({song: {title: item.trackName, artists: [item.artistName], album: item.collectionName}, artwork: /^https:\/\//i.test(item.artworkUrl ?? '') ? item.artworkUrl : undefined})),
      input.cursor
    )
  }
  const {candidates} = await searchLyrics(input.title!, artist)
  checkAborted(signal)
  return page(
    candidates.map(item => ({
      song: {title: item.trackName, artists: [item.artistName], album: item.albumName},
      instrumental: item.instrumental,
      lines: candidateLines(item).map(line => ({startMs: line.timeMs, endMs: line.endTimeMs, text: line.text, translation: line.translation}))
    })),
    input.cursor
  )
}

async function libraryPage(input: {kind: 'all' | 'favorites' | 'saved' | 'recent'; cursor?: string}, signal?: AbortSignal) {
  checkAborted(signal)
  const tracks = input.kind === 'recent' ? await library.listRecentTracks() : await library.listLibraryTracks(input.kind === 'favorites', input.kind === 'saved')
  checkAborted(signal)
  const slice = page(tracks, input.cursor)
  return {...slice, items: slice.items.map(plainTrack)}
}

function playerSnapshot() {
  const state = usePlayerStore.getState()
  const queueLength = state.occurrences ? visibleRows(state.occurrences).filter(row => row.track).length : state.queue.length
  return {
    track: state.current,
    status: state.status === 'resolving' || state.status === 'buffering' ? 'loading' : state.status,
    mode: playbackMode(),
    positionMs: Math.round(state.progressSeconds * 1000),
    durationMs: Math.round(state.durationSeconds * 1000),
    speed: state.rate,
    volume: state.muted ? 0 : state.volume,
    muted: state.muted,
    queueLength,
    queueRevision: queueRevision()
  }
}

async function player(input: McpPlayerRequest, signal: AbortSignal) {
  checkAborted(signal)
  const before = playerSnapshot()
  const state = usePlayerStore.getState()
  const requireCurrent = () => {
    if (!state.current) failure('invalid_state', '当前没有可控制的曲目')
  }
  switch (input.action) {
    case 'play':
      await state.playFromList([input.track], input.track.id)
      break
    case 'pause':
      requireCurrent()
      if (['playing', 'resolving', 'buffering'].includes(state.status)) await state.toggle()
      break
    case 'resume':
      requireCurrent()
      if (state.status === 'paused' || state.status === 'error') await state.toggle()
      break
    case 'seek':
      requireCurrent()
      state.seek(input.positionMs / 1000)
      break
    case 'skip':
      requireCurrent()
      await (input.direction === 'next' ? state.next() : state.previous())
      break
    case 'set_volume':
      state.setVolume(input.volume)
      break
    case 'set_speed':
      await state.setRate(input.speed)
      break
    case 'set_mode':
      for (let index = 0; index < 4 && playbackMode() !== input.mode; index++) state.cyclePlaybackMode()
      break
  }
  return {...playerSnapshot(), previousQueueLength: before.queueLength}
}

async function playlists(signal?: AbortSignal) {
  checkAborted(signal)
  const lists = await library.listPlaylists()
  checkAborted(signal)
  return lists
}

async function playlistTracks(playlist: Playlist, signal?: AbortSignal) {
  checkAborted(signal)
  const tracks = playlist.biliFolderId
    ? (await library.getLinkedFolder(playlist.biliFolderId))?.videos.map(favoriteVideoTrack) ?? []
    : await library.listPlaylistTracks(playlist.id)
  checkAborted(signal)
  return tracks
}

async function videoParts(bvid: string, signal: AbortSignal): Promise<BiliVideoParts> {
  checkAborted(signal)
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(Object.assign(new Error('MCP 调用已取消'), {code: 'cancelled'}))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, {once: true})
  })
  try {
    const detail = await Promise.race([library.getVideoParts(bvid), aborted])
    checkAborted(signal)
    return detail
  } catch (error) {
    checkAborted(signal)
    if (isUnavailableBiliVideo(error)) failure('not_found', '这个视频已失效')
    throw error
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

async function playlistAdd(input: McpPlaylistWrite, signal: AbortSignal) {
  checkAborted(signal)
  if (input.kind === 'linked') {
    await library.changeLinkedVideoForSession(input.folderId, input.bvid, true, input.expectedAccountSession)
    return
  }
  const saved = await library.saveLibraryTrackForSession(input.track, input.expectedAccountSession)
  checkAborted(signal)
  await library.addTracksToPlaylistForSession(input.playlistId, [saved.id], input.expectedAccountSession)
  if (input.playlistId === library.FAVORITES_PLAYLIST_ID) usePlayerStore.getState().updateTrack({...saved, liked: true})
}

const ports: McpPorts = {playerState, queue, catalog, library: libraryPage, playlists, playlistTracks, videoParts, player, playlistAdd}

let epoch = 0

const STALE_CONTEXT = {code: 'stale_context', message: '账号会话已切换，结果已丢弃'}

/** Installs the host bridge in the main window. Returns an uninstaller. */
export function installMcpHostBridge() {
  if (!isTauri()) return () => undefined
  const current = ++epoch
  const inFlight = new Map<string, AbortController>()
  const complete = (request: string, result?: unknown, error?: {code: string; message: string}) => invoke('mcp_complete', error ? {request, error} : {request, result}).catch(() => undefined)
  const discard = (request: string) => complete(request, undefined, STALE_CONTEXT)
  const stillCurrent = async (startedEpoch: number, expected: string) => {
    if (accountEpoch() !== startedEpoch) return false
    try {
      return (await invoke<string>('account_session')) === expected
    } catch {
      return false
    }
  }
  const accountChanging = () => {
    for (const [request, controller] of inFlight) {
      if (controller.signal.aborted) continue
      controller.abort()
      inFlight.delete(request)
      void discard(request)
    }
  }
  window.addEventListener('bilimusic-account-changing', accountChanging)
  const listeners = Promise.all([
    listen<McpRequest>(MCP_REQUEST_EVENT, ({payload}) => {
      const controller = new AbortController()
      inFlight.set(payload.request, controller)
      const startedEpoch = accountEpoch()
      const checkpoint = async () => {
        if (controller.signal.aborted) failure('cancelled', 'MCP 调用已取消')
        if (!(await stillCurrent(startedEpoch, payload.expectedAccountSession))) failure('stale_context', '账号会话已切换，请重新发起 MCP 调用')
      }
      void (async () => {
        if (!(await stillCurrent(startedEpoch, payload.expectedAccountSession))) {
          if (controller.signal.aborted) return
          inFlight.delete(payload.request)
          await discard(payload.request)
          return
        }
        const result = await (payload.prepare === true ? prepareMcpRequest : dispatchMcpRequest)(ports, payload, controller.signal, checkpoint)
        if (controller.signal.aborted) return
        if (!(await stillCurrent(startedEpoch, payload.expectedAccountSession))) {
          if (controller.signal.aborted) return
          inFlight.delete(payload.request)
          await discard(payload.request)
          return
        }
        if (controller.signal.aborted) return
        inFlight.delete(payload.request)
        await complete(payload.request, result)
      })().catch(async (error: unknown) => {
        if (controller.signal.aborted) return
        if (!(await stillCurrent(startedEpoch, payload.expectedAccountSession))) {
          if (controller.signal.aborted) return
          inFlight.delete(payload.request)
          await discard(payload.request)
          return
        }
        if (controller.signal.aborted) return
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'internal'
        const message = error instanceof Error && error.message ? error.message : '内置工具执行失败'
        inFlight.delete(payload.request)
        await complete(payload.request, undefined, {code, message})
      })
    }),
    listen<{request: string}>(MCP_CANCELLED_EVENT, ({payload}) => {
      inFlight.get(payload.request)?.abort()
      inFlight.delete(payload.request)
    })
  ])
  return () => {
    if (current !== epoch) return
    window.removeEventListener('bilimusic-account-changing', accountChanging)
    for (const controller of inFlight.values()) controller.abort()
    inFlight.clear()
    void listeners.then(stops => stops.forEach(stop => stop()))
  }
}
