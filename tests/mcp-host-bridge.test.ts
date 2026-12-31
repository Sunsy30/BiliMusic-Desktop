import {expect, test, vi} from 'vitest'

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

vi.mock('../src/domain/sourceTitle', () => ({withTrackTitle: (track: unknown) => track}))

const {dispatchMcpRequest, plainTrack} = await import('../src/features/mcp/dispatch')
type McpPorts = import('../src/features/mcp/dispatch').McpPorts
type McpRequest = import('../src/features/mcp/dispatch').McpRequest

const signal = new AbortController().signal

type Call = [string, unknown?]

function ports(overrides: Partial<McpPorts> = {}) {
  const calls: Call[] = []
  const value: McpPorts = {
    playerState() {
      calls.push(['player'])
      return {status: 'playing'}
    },
    queue(cursor) {
      calls.push(['queue', cursor])
      return {items: [], cursor}
    },
    async catalog(input) {
      calls.push(['catalog', input])
      return {items: []}
    },
    async library(input) {
      calls.push(['library', input])
      return {items: []}
    },
    async playlists() {
      return []
    },
    async playlistTracks() {
      return []
    },
    async videoParts() {
      throw Object.assign(new Error('unexpected video lookup'), {code: 'not_found'})
    },
    async player() {
      throw Object.assign(new Error('unexpected player call'), {code: 'invalid_state'})
    },
    async playlistAdd() {
      throw new Error('unexpected playlist write')
    },
    ...overrides
  }
  return {calls, value}
}

function request(tool: string, args?: unknown): McpRequest {
  return {request: 'r', tool, arguments: args, expectedAccountSession: 'account-a'}
}

test('player state rejects arguments', async () => {
  const {value, calls} = ports()
  await expect(dispatchMcpRequest(value, request('bm.player_state', {cursor: '1'}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  expect(calls).toEqual([])
  expect(await dispatchMcpRequest(value, request('bm.player_state'), signal)).toEqual({status: 'playing'})
})

test('queue read forwards the cursor', async () => {
  const {value, calls} = ports()
  expect(await dispatchMcpRequest(value, request('bm.queue_read', {cursor: '50'}), signal)).toEqual({items: [], cursor: '50'})
  expect(calls).toEqual([['queue', '50']])
})

test('catalog search routes by kind and validates its own fields', async () => {
  const {value, calls} = ports()
  await dispatchMcpRequest(value, request('bm.catalog_search', {query: '周杰伦'}), signal)
  expect(calls.at(-1)).toEqual(['catalog', {kind: 'video', query: '周杰伦', cursor: undefined}])
  await dispatchMcpRequest(value, request('bm.catalog_search', {kind: 'recording', title: '晴天', artists: ['周杰伦']}), signal)
  expect(calls.at(-1)).toEqual(['catalog', {kind: 'recording', title: '晴天', artists: ['周杰伦'], cursor: undefined}])
  await expect(dispatchMcpRequest(value, request('bm.catalog_search', {kind: 'recording', query: 'x'}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  await expect(dispatchMcpRequest(value, request('bm.catalog_search', {kind: 'video'}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  await expect(dispatchMcpRequest(value, request('bm.catalog_search', {kind: 'video', query: 'x', title: 'y'}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
})

test('library read defaults to the whole library', async () => {
  const {value, calls} = ports()
  await dispatchMcpRequest(value, request('bm.library_read'), signal)
  expect(calls.at(-1)).toEqual(['library', {kind: 'all', cursor: undefined}])
  await dispatchMcpRequest(value, request('bm.library_read', {kind: 'favorites', cursor: '100'}), signal)
  expect(calls.at(-1)).toEqual(['library', {kind: 'favorites', cursor: '100'}])
  await expect(dispatchMcpRequest(value, request('bm.library_read', {kind: 'playlist'}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
})

test('unknown tools and fields are rejected before touching the app', async () => {
  const {value, calls} = ports()
  await expect(dispatchMcpRequest(value, request('bm.player_pause'), signal)).rejects.toMatchObject({code: 'not_found'})
  await expect(dispatchMcpRequest(value, request('bm.queue_read', {cursor: '1', limit: 5}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  expect(calls).toEqual([])
})

test('plainTrack reports local provider for local music tracks and bilibili for video tracks (L-20)', () => {
  const localId = 'local:music:12345678-1234-1234-1234-123456789abc'
  const local = plainTrack({
    id: localId,
    source: {provider: 'local', bvid: localId, cid: 1, page: 1},
    title: 'Local Song',
    artist: 'Local Artist',
    durationSeconds: 185,
    liked: true
  })
  expect(local.source).toEqual({provider: 'local'})
  expect(local.durationMs).toBe(185000)

  const bili = plainTrack({
    id: 'bilibili:BV1xx411c7mD:99',
    source: {provider: 'bilibili', bvid: 'BV1xx411c7mD', cid: 99, page: 2},
    title: 'Bili Song',
    durationSeconds: 200,
    liked: false
  })
  expect(bili.source).toEqual({provider: 'bilibili', videoId: 'BV1xx411c7mD', partId: '99', part: 2})
})

test('video search cursor strictly validates 1..=1000 and rejects malformed cursors (L-20)', async () => {
  const {value, calls} = ports()
  await dispatchMcpRequest(value, request('bm.catalog_search', {kind: 'video', query: '晴天', cursor: '1'}), signal)
  await dispatchMcpRequest(value, request('bm.catalog_search', {kind: 'video', query: '晴天', cursor: '1000'}), signal)
  expect(calls).toHaveLength(2)

  for (const bad of ['0', '-1', '01', '1001', 'abc', '1.5', '']) {
    await expect(dispatchMcpRequest(value, request('bm.catalog_search', {kind: 'video', query: '晴天', cursor: bad}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  }
  for (const bad of ['-1', '01', 'abc', '']) {
    await expect(dispatchMcpRequest(value, request('bm.queue_read', {cursor: bad}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
    await expect(dispatchMcpRequest(value, request('bm.library_read', {cursor: bad}), signal)).rejects.toMatchObject({code: 'invalid_argument'})
  }
})

test('cancellation aborts dispatch immediately and propagates AbortSignal to ports (L-20)', async () => {
  const seenSignals: (AbortSignal | undefined)[] = []
  const {value, calls} = ports({
    async catalog(input, s) {
      calls.push(['catalog', input])
      seenSignals.push(s)
      return {items: []}
    },
    async library(input, s) {
      calls.push(['library', input])
      seenSignals.push(s)
      return {items: []}
    }
  })

  const live = new AbortController()
  await dispatchMcpRequest(value, request('bm.catalog_search', {kind: 'video', query: 'q'}), live.signal)
  await dispatchMcpRequest(value, request('bm.library_read', {kind: 'all'}), live.signal)
  expect(seenSignals).toEqual([live.signal, live.signal])

  const aborted = new AbortController()
  aborted.abort()
  await expect(dispatchMcpRequest(value, request('bm.library_read', {kind: 'all'}), aborted.signal)).rejects.toMatchObject({code: 'cancelled'})
  expect(calls).toHaveLength(2)
})
