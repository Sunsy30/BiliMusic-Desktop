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

const {dispatchMcpRequest} = await import('../src/features/mcp/dispatch')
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
