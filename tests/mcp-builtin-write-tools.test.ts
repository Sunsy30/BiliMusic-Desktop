import {expect, test, vi} from 'vitest'
import type {BiliVideoParts} from '../src/domain/bilibili'
import type {Playlist} from '../src/domain/library'
import type {Track} from '../src/domain/track'

vi.mock('../src/features/plugins/context', () => ({
  failure(code: string, message: string): never {
    throw Object.assign(new Error(message), {code})
  },
  record(input: unknown): Record<string, unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('缺少有效的请求数据'), {code: 'invalid_argument'})
    return input as Record<string, unknown>
  },
  string(input: unknown, max = 512): string {
    if (typeof input !== 'string' || !input.length || input.length > max) throw Object.assign(new Error('请求文字无效'), {code: 'invalid_argument'})
    return input
  }
}))

const {dispatchMcpRequest, plainTrack, prepareMcpRequest} = await import('../src/features/mcp/dispatch')
type McpPorts = import('../src/features/mcp/dispatch').McpPorts
type McpRequest = import('../src/features/mcp/dispatch').McpRequest
type McpPlayerResult = import('../src/features/mcp/dispatch').McpPlayerResult
type McpPlayerRequest = import('../src/features/mcp/dispatch').McpPlayerRequest
type McpPlaylistWrite = import('../src/features/mcp/dispatch').McpPlaylistWrite

const signal = new AbortController().signal
const BVID = 'BV1xx411c7mD'
const BVID2 = 'BV1yy411c7mE'
const LOCAL_BVID = 'BV1zz411c7mF'

type Call = [string, unknown?, unknown?]

type PlaylistItemResult = {id: string; name: string; kind: string; favorite: boolean; readonly: boolean; trackCount: number}
type PlaylistsResult = {kind: string; items: PlaylistItemResult[]; next?: string}
type TracksResult = {kind: string; playlist: PlaylistItemResult; items: Array<{wholeVideo?: boolean; source: Record<string, unknown>}>; next?: string}
type PlaybackResult = {action: string; track: {id: string; source: Record<string, unknown>}; queue: {effect: string; previousLength: number; length: number; revision: string}}
type AddResult = {added: boolean; alreadyPresent: boolean; playlist: {id: string; kind: string; favorite?: boolean}; track: {id?: string; source?: Record<string, unknown>; bvid?: string; wholeVideo?: boolean}}

function video(bvid: string, title: string, parts: Array<{cid: number; page: number; title: string}>): BiliVideoParts {
  return {
    bvid,
    aid: 1,
    title,
    coverUrl: 'https://example.com/cover.jpg',
    uploaderName: 'UP',
    uploaderId: 2,
    parts: parts.map((part, index) => ({cid: part.cid, page: part.page, title: part.title, durationSeconds: 100 + index, coverUrl: ''}))
  }
}

function biliTrack(bvid: string, cid: number, page: number, title: string, extra: Partial<Track> = {}): Track {
  return {
    id: `bilibili:${bvid}:${cid}`,
    source: {provider: 'bilibili', bvid, cid, page},
    title,
    durationSeconds: 120,
    liked: false,
    ...extra
  }
}

function playlist(overrides: Partial<Playlist> & {id: string; name: string}): Playlist {
  return {description: '', trackCount: 0, isSystem: false, ...overrides}
}

function snapshot(track: Track | null, overrides: Partial<McpPlayerResult> = {}): McpPlayerResult {
  return {
    track,
    status: 'playing',
    mode: 'ordered',
    positionMs: 1000,
    durationMs: 200_000,
    speed: 1,
    volume: 0.8,
    muted: false,
    queueLength: 1,
    queueRevision: 'rev-1',
    previousQueueLength: 1,
    ...overrides
  }
}

function makePorts(
  options: {
    playlists?: Playlist[]
    tracks?: Record<string, Track[]>
    videos?: Record<string, BiliVideoParts>
    current?: Track | null
    player?: (input: McpPlayerRequest, signal: AbortSignal) => Promise<McpPlayerResult>
  } = {}
) {
  const calls: Call[] = []
  const playlists = options.playlists ?? []
  const tracks = options.tracks ?? {}
  const videos = options.videos ?? {
    [BVID]: video(BVID, '视频标题', [
      {cid: 11, page: 1, title: '第一部分'},
      {cid: 12, page: 2, title: '第二部分'}
    ])
  }
  const writes: McpPlaylistWrite[] = []
  const value: McpPorts = {
    playerState() {
      calls.push(['playerState'])
      return {track: options.current ? plainTrack(options.current) : null}
    },
    queue() {
      return {items: []}
    },
    async catalog() {
      return {items: []}
    },
    async library() {
      return {items: []}
    },
    async playlists() {
      calls.push(['playlists'])
      return playlists
    },
    async playlistTracks(item) {
      calls.push(['playlistTracks', item.id])
      return tracks[item.id] ?? []
    },
    async videoParts(bvid) {
      calls.push(['videoParts', bvid])
      const detail = videos[bvid]
      if (!detail) throw Object.assign(new Error('视频不存在'), {code: 'not_found'})
      return detail
    },
    async player(input, innerSignal) {
      calls.push(['player', input, innerSignal === signal])
      if (options.player) return options.player(input, innerSignal)
      if (input.action === 'play') return snapshot(input.track, {previousQueueLength: 3, queueLength: 1, queueRevision: 'rev-2'})
      if (['pause', 'resume', 'seek', 'skip'].includes(input.action) && !options.current) throw Object.assign(new Error('当前没有可控制的曲目'), {code: 'invalid_state'})
      return snapshot(options.current ?? null, {previousQueueLength: 2, queueLength: 2})
    },
    async playlistAdd(input) {
      calls.push(['playlistAdd', input])
      writes.push(input)
    }
  }
  return {value, calls, writes}
}

function request(tool: string, args?: unknown): McpRequest {
  return {request: 'r', tool, arguments: args, expectedAccountSession: 'account-a:login-1'}
}

const playback = (args: unknown, extra: Partial<McpRequest> = {}) => ({...request('bm.playback_control', args), ...extra})
const addTrack = (args: unknown) => request('bm.playlist_add_track', args)
const readPlaylists = (args?: unknown) => request('bm.playlist_read', args)

test('playlist_read lists sorted playlists with opaque cursors and cross-scope validation', async () => {
  const lists = [playlist({id: 'p:b', name: 'B 列表', trackCount: 4}), playlist({id: 'system:favorites', name: '我喜欢', isSystem: true, trackCount: 2}), playlist({id: 'p:a', name: 'A 列表', trackCount: 1}), playlist({id: 'linked:1', name: '收藏夹', biliFolderId: 7, biliReadOnly: true, trackCount: 3})]
  const {value, calls} = makePorts({playlists: lists})
  const first = (await dispatchMcpRequest(value, readPlaylists({limit: 2}), signal)) as PlaylistsResult
  expect(first.kind).toBe('playlists')
  expect(first.items.map((item: {id: string}) => item.id)).toEqual(['system:favorites', 'p:a'])
  expect(first.items[0]).toMatchObject({kind: 'favorite', favorite: true, readonly: false})
  expect(first.next).toBeTypeOf('string')
  expect(first.next).not.toBe('2')
  const second = (await dispatchMcpRequest(value, readPlaylists({limit: 2, cursor: first.next}), signal)) as PlaylistsResult
  expect(second.items.map((item: {id: string}) => item.id)).toEqual(['p:b', 'linked:1'])
  expect(second.items[1]).toMatchObject({kind: 'linked', favorite: false, readonly: true})
  expect(second.next).toBeUndefined()
  expect(calls.filter(call => call[0] === 'playlists')).toHaveLength(2)

  await expect(dispatchMcpRequest(value, readPlaylists({limit: 0}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  await expect(dispatchMcpRequest(value, readPlaylists({limit: 51}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  await expect(dispatchMcpRequest(value, readPlaylists({limit: 1.5}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  await expect(dispatchMcpRequest(value, readPlaylists({cursor: '1'}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  await expect(dispatchMcpRequest(value, readPlaylists({cursor: first.next, limit: 2}), signal)).resolves.toBeTruthy()
  // A playlists cursor cannot be replayed against a track listing.
  await expect(dispatchMcpRequest(value, readPlaylists({playlistId: 'p:a', cursor: first.next}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  await expect(dispatchMcpRequest(value, readPlaylists({playlistId: 'missing'}), signal)).rejects.toMatchObject({code: 'not_found'})
})

test('playlist_read reads playlist tracks in order and marks linked whole videos', async () => {
  const whole = biliTrack(BVID, 0, 1, '整部视频', {resolveParts: true})
  const part = biliTrack(BVID, 11, 1, '第一部分')
  const {value} = makePorts({
    playlists: [playlist({id: 'linked:1', name: '收藏夹', biliFolderId: 7})],
    tracks: {'linked:1': [whole, part]}
  })
  const result = (await dispatchMcpRequest(value, readPlaylists({playlistId: 'linked:1'}), signal)) as TracksResult
  expect(result.kind).toBe('tracks')
  expect(result.playlist).toMatchObject({id: 'linked:1', kind: 'linked'})
  expect(result.items).toHaveLength(2)
  expect(result.items[0].wholeVideo).toBe(true)
  expect(result.items[0].source).toEqual({provider: 'bilibili', videoId: BVID})
  expect('partId' in result.items[0].source).toBe(false)
  expect(result.items[1].wholeVideo).toBeUndefined()
  expect(result.items[1].source).toEqual({provider: 'bilibili', videoId: BVID, partId: '11', part: 1})
  // The opaque track cursor stays bound to this playlist and scope.
  const page1 = (await dispatchMcpRequest(value, readPlaylists({playlistId: 'linked:1', limit: 1}), signal)) as TracksResult
  expect(page1.items).toHaveLength(1)
  expect(page1.next).toBeTypeOf('string')
  const page2 = (await dispatchMcpRequest(value, readPlaylists({playlistId: 'linked:1', limit: 1, cursor: page1.next}), signal)) as TracksResult
  expect(page2.items[0].source.partId).toBe('11')
  await expect(dispatchMcpRequest(value, readPlaylists({playlistId: 'linked:1', cursor: 'v1.abc.1'}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
})

test('playback play resolves the target, replaces the queue and reports the actual part', async () => {
  const {value, calls} = makePorts()
  const multi = (await dispatchMcpRequest(value, playback({action: 'play', source: {provider: 'bilibili', videoId: BVID}}), signal)) as PlaybackResult
  expect(multi.action).toBe('play')
  expect(multi.track.source).toEqual({provider: 'bilibili', videoId: BVID, partId: '11', part: 1})
  expect(multi.queue).toEqual({effect: 'replace', previousLength: 3, length: 1, revision: 'rev-2'})
  const playCall = calls.find(call => call[0] === 'player')?.[1] as Extract<McpPlayerRequest, {action: 'play'}>
  expect(playCall.track.id).toBe(`bilibili:${BVID}:11`)

  const explicit = (await dispatchMcpRequest(value, playback({action: 'play', source: {provider: 'bilibili', videoId: BVID, part: 2}}), signal)) as PlaybackResult
  expect(explicit.track.source.partId).toBe('12')
  const byId = (await dispatchMcpRequest(value, playback({action: 'play', trackId: `bilibili:${BVID}:12`}), signal)) as PlaybackResult
  expect(byId.track.source).toEqual({provider: 'bilibili', videoId: BVID, partId: '12', part: 2})
  await expect(dispatchMcpRequest(value, playback({action: 'play', source: {provider: 'bilibili', videoId: BVID, part: 2, partId: '11'}}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  await expect(dispatchMcpRequest(value, playback({action: 'play', source: {provider: 'bilibili', videoId: BVID, part: 9}}), signal)).rejects.toMatchObject({code: 'not_found', message: expect.stringContaining('分 P')})
  await expect(dispatchMcpRequest(value, playback({action: 'play', source: {provider: 'bilibili', videoId: BVID, partId: '99'}}), signal)).rejects.toMatchObject({code: 'not_found'})
  await expect(dispatchMcpRequest(value, playback({action: 'play', source: {provider: 'bilibili', videoId: BVID2}}), signal)).rejects.toMatchObject({code: 'not_found'})
})

test('playback control validates strict arguments and forwards player actions', async () => {
  const current = biliTrack(BVID, 11, 1, '当前曲目')
  const {value, calls} = makePorts({current})
  for (const args of [{action: 'pause'}, {action: 'resume'}, {action: 'seek', positionMs: 1500}, {action: 'skip', direction: 'next'}, {action: 'skip', direction: 'previous'}, {action: 'set_volume', volume: 0.5}, {action: 'set_speed', speed: 1.25}, {action: 'set_mode', mode: 'shuffle'}]) {
    const result = (await dispatchMcpRequest(value, playback(args), signal)) as PlaybackResult
    expect(result.action).toBe(args.action)
    expect(result.queue.effect).toBe('unchanged')
    expect(result.track.id).toBe(current.id)
  }
  const sent = calls.filter(call => call[0] === 'player').map(call => call[1])
  expect(sent).toContainEqual({action: 'seek', positionMs: 1500})
  expect(sent).toContainEqual({action: 'set_volume', volume: 0.5})
  expect(sent).toContainEqual({action: 'set_speed', speed: 1.25})
  expect(sent).toContainEqual({action: 'set_mode', mode: 'shuffle'})
  expect(sent).toContainEqual({action: 'skip', direction: 'previous'})

  const before = calls.length
  for (const args of [
    {},
    {action: 'toggle'},
    {action: 'pause', volume: 0.5},
    {action: 'seek', positionMs: -1},
    {action: 'seek', positionMs: 1.5},
    {action: 'seek'},
    {action: 'skip', direction: 'back'},
    {action: 'set_volume', volume: 1.1},
    {action: 'set_volume', volume: -0.1},
    {action: 'set_speed', speed: 1.1},
    {action: 'set_mode', mode: 'random'},
    {action: 'play', trackId: `bilibili:${BVID}:11`, source: {provider: 'bilibili', videoId: BVID}},
    {action: 'play', trackId: 'local:music:12345678-1234-1234-1234-123456789abc'},
    {action: 'play', source: {provider: 'local', videoId: BVID}},
    {action: 'play', source: {provider: 'bilibili', videoId: 'not-bv'}},
    {action: 'play', source: {provider: 'bilibili', videoId: BVID, extra: true}}
  ]) {
    await expect(dispatchMcpRequest(value, playback(args), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  }
  expect(calls).toHaveLength(before)
})

test('playback controls without a current track return invalid_state and prepare rejects early', async () => {
  const {value, calls} = makePorts({current: null})
  for (const args of [{action: 'pause'}, {action: 'resume'}, {action: 'seek', positionMs: 10}, {action: 'skip', direction: 'next'}]) {
    await expect(dispatchMcpRequest(value, playback(args), signal)).rejects.toMatchObject({code: 'invalid_state'})
    await expect(prepareMcpRequest(value, playback(args), signal)).rejects.toMatchObject({code: 'invalid_state'})
  }
  expect(calls.filter(call => call[0] === 'player')).toHaveLength(4)
  // Volume, speed and mode do not need a current track.
  await expect(dispatchMcpRequest(value, playback({action: 'set_volume', volume: 0.2}), signal)).resolves.toMatchObject({action: 'set_volume'})
})

test('prepare returns the resolved target summary without side effects', async () => {
  const linked = playlist({id: 'linked:1', name: '稍后听', biliFolderId: 7})
  const local = playlist({id: 'p:1', name: '本地歌单', trackCount: 2})
  const {value, calls, writes} = makePorts({
    playlists: [linked, local],
    tracks: {'p:1': [biliTrack(BVID, 11, 1, '已有曲目')], 'linked:1': [biliTrack(BVID, 0, 1, '整部视频', {resolveParts: true})]}
  })
  const playPreview = await prepareMcpRequest(value, playback({action: 'play', source: {provider: 'bilibili', videoId: BVID, part: 2}}), signal)
  expect(playPreview?.details).toEqual(
    expect.arrayContaining([
      {label: 'BV 号', value: BVID},
      {label: '分 P', value: expect.stringContaining('2/2')},
      {label: '队列', value: '替换当前队列为该单曲并开始播放'}
    ])
  )

  const addPreview = await prepareMcpRequest(value, addTrack({playlistId: 'p:1', source: {provider: 'bilibili', videoId: BVID, part: 1}}), signal)
  expect(addPreview?.details).toEqual(
    expect.arrayContaining([
      {label: '歌单', value: '本地歌单'},
      {label: '类型', value: '本地歌单'},
      {label: '只读', value: '否'},
      {label: 'BV 号', value: BVID},
      {label: '分 P', value: expect.stringContaining('1/2')},
      {label: '结果', value: '歌单中已存在，不会写入'}
    ])
  )

  const linkedPreview = await prepareMcpRequest(value, addTrack({playlistId: 'linked:1', source: {provider: 'bilibili', videoId: BVID}}), signal)
  expect(linkedPreview?.details).toEqual(
    expect.arrayContaining([
      {label: '类型', value: 'B 站关联收藏夹'},
      {label: '分 P', value: '整个视频（B 站关联收藏夹按视频加入）'},
      {label: '结果', value: '歌单中已存在，不会写入'}
    ])
  )

  // Target resolution failures reject directly and never write or play.
  await expect(prepareMcpRequest(value, addTrack({playlistId: 'p:1', source: {provider: 'bilibili', videoId: BVID2}}), signal)).rejects.toMatchObject({code: 'not_found'})
  await expect(prepareMcpRequest(value, addTrack({playlistId: 'missing', source: {provider: 'bilibili', videoId: BVID}}), signal)).rejects.toMatchObject({code: 'not_found'})
  expect(calls.filter(call => call[0] === 'player' || call[0] === 'playlistAdd')).toHaveLength(0)
  expect(writes).toEqual([])
  await expect(prepareMcpRequest(value, request('bm.player_state'), signal)).resolves.toBeNull()
  await expect(prepareMcpRequest(value, request('bm.unknown'), signal)).rejects.toMatchObject({code: 'not_found'})
})

test('playlist_add_track enforces local multi-part rules, skips duplicates and passes the expected session', async () => {
  const local = playlist({id: 'p:1', name: '本地歌单', trackCount: 1})
  const existing = biliTrack(BVID, 12, 2, '第二部分')
  const {value, calls, writes} = makePorts({playlists: [local], tracks: {'p:1': [existing]}})

  // Multi-part video needs an explicit part for local playlists.
  await expect(dispatchMcpRequest(value, addTrack({playlistId: 'p:1', source: {provider: 'bilibili', videoId: BVID}}), signal)).rejects.toMatchObject({code: 'invalid_argument', message: expect.stringContaining('partId')})
  expect(writes).toEqual([])

  // Existing part is detected before writing.
  const duplicate = (await dispatchMcpRequest(value, addTrack({playlistId: 'p:1', trackId: `bilibili:${BVID}:12`}), signal)) as AddResult
  expect(duplicate.added).toBe(false)
  expect(duplicate.alreadyPresent).toBe(true)
  expect(duplicate.playlist).toMatchObject({id: 'p:1', kind: 'local'})
  expect(writes).toEqual([])

  // A different part is added once with the authorized account session.
  const added = (await dispatchMcpRequest(value, addTrack({playlistId: 'p:1', source: {provider: 'bilibili', videoId: BVID, partId: '11'}}), signal)) as AddResult
  expect(added).toMatchObject({added: true, alreadyPresent: false})
  expect(added.track.source).toEqual({provider: 'bilibili', videoId: BVID, partId: '11', part: 1})
  expect(writes).toEqual([{kind: 'local', playlistId: 'p:1', expectedAccountSession: 'account-a:login-1', track: expect.objectContaining({id: `bilibili:${BVID}:11`})}])
  expect(calls.filter(call => call[0] === 'playlistAdd')).toHaveLength(1)

  await expect(dispatchMcpRequest(value, addTrack({playlistId: 'p:1', trackId: `bilibili:${BVID}:11`, source: {provider: 'bilibili', videoId: BVID}}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  await expect(dispatchMcpRequest(value, addTrack({playlistId: 'p:1'}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  await expect(dispatchMcpRequest(value, addTrack({playlistId: '', trackId: `bilibili:${BVID}:11`}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
})

test('playlist_add_track supports single-part defaults, favorites and rejects read-only playlists', async () => {
  const single = video(LOCAL_BVID, '单 P 视频', [{cid: 21, page: 1, title: '正片'}])
  const favorite = playlist({id: 'system:favorites', name: '我喜欢', isSystem: true})
  const readonly = playlist({id: 'linked:1', name: '只读收藏夹', biliFolderId: 7, biliReadOnly: true})
  const linked = playlist({id: 'linked:2', name: '同步收藏夹', biliFolderId: 8})
  const {value, writes} = makePorts({
    playlists: [favorite, readonly, linked],
    videos: {
      [LOCAL_BVID]: single,
      [BVID]: video(BVID, '视频标题', [
        {cid: 11, page: 1, title: '第一部分'},
        {cid: 12, page: 2, title: '第二部分'}
      ])
    },
    tracks: {'linked:2': [biliTrack(BVID, 0, 1, '整部视频', {resolveParts: true})]}
  })

  const fav = (await dispatchMcpRequest(value, addTrack({playlistId: 'system:favorites', source: {provider: 'bilibili', videoId: LOCAL_BVID}}), signal)) as AddResult
  expect(fav).toMatchObject({added: true, alreadyPresent: false, playlist: {kind: 'favorite', favorite: true}})
  expect(writes[0]).toMatchObject({kind: 'local', playlistId: 'system:favorites', track: {id: `bilibili:${LOCAL_BVID}:21`}})

  await expect(dispatchMcpRequest(value, addTrack({playlistId: 'linked:1', source: {provider: 'bilibili', videoId: BVID}}), signal)).rejects.toMatchObject({code: 'read_only'})
  await expect(prepareMcpRequest(value, addTrack({playlistId: 'linked:1', source: {provider: 'bilibili', videoId: BVID}}), signal)).rejects.toMatchObject({code: 'read_only'})

  const linkedDuplicate = (await dispatchMcpRequest(value, addTrack({playlistId: 'linked:2', source: {provider: 'bilibili', videoId: BVID, part: 2}}), signal)) as AddResult
  expect(linkedDuplicate).toMatchObject({added: false, alreadyPresent: true, playlist: {kind: 'linked'}})
  expect(linkedDuplicate.track).toMatchObject({bvid: BVID, wholeVideo: true})
  expect(writes).toHaveLength(1)
})

test('linked playlist adds a whole video by bvid and ignores the selected part', async () => {
  const linked = playlist({id: 'linked:2', name: '同步收藏夹', biliFolderId: 8})
  const {value, writes} = makePorts({playlists: [linked], tracks: {'linked:2': []}})
  const added = (await dispatchMcpRequest(value, addTrack({playlistId: 'linked:2', source: {provider: 'bilibili', videoId: BVID, part: 2}}), signal)) as AddResult
  expect(added).toMatchObject({added: true, alreadyPresent: false, track: {bvid: BVID, wholeVideo: true}})
  expect(writes).toEqual([{kind: 'linked', folderId: 8, bvid: BVID, expectedAccountSession: 'account-a:login-1'}])
  await expect(dispatchMcpRequest(value, addTrack({playlistId: 'linked:2', source: {provider: 'bilibili', videoId: BVID2}}), signal)).rejects.toMatchObject({code: 'not_found'})
})

test('checkpoint failures stop side effects and cancellation aborts before resolving', async () => {
  const local = playlist({id: 'p:1', name: '本地歌单'})
  const {value, calls, writes} = makePorts({playlists: [local], tracks: {'p:1': []}})
  const stale = async () => {
    throw Object.assign(new Error('账号会话已切换'), {code: 'stale_context'})
  }
  await expect(dispatchMcpRequest(value, playback({action: 'pause'}), signal, stale)).rejects.toMatchObject({code: 'stale_context'})
  await expect(dispatchMcpRequest(value, playback({action: 'set_volume', volume: 0.3}), signal, stale)).rejects.toMatchObject({code: 'stale_context'})
  await expect(dispatchMcpRequest(value, addTrack({playlistId: 'p:1', source: {provider: 'bilibili', videoId: BVID, part: 1}}), signal, stale)).rejects.toMatchObject({code: 'stale_context'})
  await expect(prepareMcpRequest(value, playback({action: 'set_volume', volume: 0.3}), signal, stale)).rejects.toMatchObject({code: 'stale_context'})
  expect(calls.filter(call => call[0] === 'player' || call[0] === 'playlistAdd')).toHaveLength(0)
  expect(writes).toEqual([])

  const aborted = new AbortController()
  aborted.abort()
  await expect(dispatchMcpRequest(value, playback({action: 'set_volume', volume: 0.3}), aborted.signal)).rejects.toMatchObject({code: 'cancelled'})
  await expect(prepareMcpRequest(value, playback({action: 'set_volume', volume: 0.3}), aborted.signal)).rejects.toMatchObject({code: 'cancelled'})
})
