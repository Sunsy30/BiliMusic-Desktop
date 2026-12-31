import {afterEach, beforeEach, expect, test, vi} from 'vitest'

const mock = vi.hoisted(() => {
  const state = {
    listeners: new Map<string, (event: {payload: unknown}) => void>(),
    invocations: [] as Array<{command: string; args?: Record<string, unknown>}>,
    dispatchCalls: [] as Array<{request: unknown; signal: AbortSignal}>,
    prepareCalls: [] as Array<{request: unknown; signal: AbortSignal}>,
    checkpoint: null as null | (() => Promise<void>),
    accountSession: 'account-a:login-1',
    dispatch: null as null | ((request: unknown, signal: AbortSignal) => Promise<unknown>)
  }
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    state.invocations.push({command, args})
    if (command === 'account_session') return state.accountSession
    if (command === 'mcp_complete') return true
    throw new Error(`unexpected command ${command}`)
  })
  return {state, invoke}
})

vi.mock('@tauri-apps/api/core', () => ({invoke: mock.invoke, isTauri: () => true}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, callback: (event: {payload: unknown}) => void) => {
    mock.state.listeners.set(name, callback)
    return () => {
      if (mock.state.listeners.get(name) === callback) mock.state.listeners.delete(name)
    }
  }
}))
vi.mock('../src/features/player/playerStore', () => ({usePlayerStore: {getState: () => ({})}}))
vi.mock('../src/features/player/entryPlayer', () => ({visibleRows: () => []}))
vi.mock('../src/features/plugins/music', () => ({queueRevision: () => 0}))
vi.mock('../src/features/plugins/context', () => ({
  page: (items: unknown[]) => ({items}),
  failure(code: string, message: string): never {
    throw Object.assign(new Error(message), {code})
  }
}))
vi.mock('../src/domain/lrc', () => ({candidateLines: () => []}))
vi.mock('../src/services/desktopApi', () => ({
  listRecentTracks: vi.fn(async () => []),
  listLibraryTracks: vi.fn(async () => []),
  searchLyrics: vi.fn(),
  searchMetadataCatalog: vi.fn()
}))
vi.mock('../src/services/playlistImport', () => ({searchReplacementVideos: vi.fn()}))
vi.mock('../src/features/mcp/dispatch', () => ({
  dispatchMcpRequest: (_ports: unknown, request: unknown, signal: AbortSignal, checkpoint?: () => Promise<void>) => {
    mock.state.dispatchCalls.push({request, signal})
    mock.state.checkpoint = checkpoint ?? null
    if (!mock.state.dispatch) throw new Error('dispatch mock not configured')
    return mock.state.dispatch(request, signal)
  },
  prepareMcpRequest: (_ports: unknown, request: unknown, signal: AbortSignal, checkpoint?: () => Promise<void>) => {
    mock.state.prepareCalls.push({request, signal})
    mock.state.checkpoint = checkpoint ?? null
    if (!mock.state.dispatch) throw new Error('dispatch mock not configured')
    return mock.state.dispatch(request, signal)
  },
  plainTrack: (track: unknown) => track
}))

const {MCP_REQUEST_EVENT, installMcpHostBridge} = await import('../src/features/mcp/hostBridge')
const {advanceAccountEpoch} = await import('../src/services/accountScope')

function deferred<T>() {
  let settleResolve!: (value: T) => void
  let settleReject!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    settleResolve = resolve
    settleReject = reject
  })
  return {promise, resolve: settleResolve, reject: settleReject}
}

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  throw new Error('condition was not met')
}

function completions() {
  return mock.state.invocations.filter(entry => entry.command === 'mcp_complete').map(entry => entry.args)
}

function emitRequest(request: string, expectedAccountSession = mock.state.accountSession) {
  mock.state.listeners.get(MCP_REQUEST_EVENT)?.({payload: {request, tool: 'bm.library_read', arguments: {kind: 'recent'}, expectedAccountSession}})
}

let stopBridge: (() => void) | undefined

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', {value: new EventTarget(), configurable: true})
  mock.state.listeners.clear()
  mock.state.invocations.length = 0
  mock.state.dispatchCalls.length = 0
  mock.state.prepareCalls.length = 0
  mock.state.checkpoint = null
  mock.state.accountSession = 'account-a:login-1'
  mock.state.dispatch = null
  stopBridge = installMcpHostBridge()
})

afterEach(() => {
  stopBridge?.()
  stopBridge = undefined
})

test('keeps completing a library read while the account session is unchanged', async () => {
  const pending = deferred<unknown>()
  mock.state.dispatch = () => pending.promise
  emitRequest('request-ok')
  await until(() => mock.state.dispatchCalls.length === 1)
  pending.resolve({items: [{title: 'ok'}]})
  await until(() => completions().length === 1)
  expect(completions()[0]).toEqual({request: 'request-ok', result: {items: [{title: 'ok'}]}})
})

test.each([
  ['switching accounts', 'account-b:login-1'],
  ['logging out', 'guest:connection-2']
])('%s discards an in-flight library read', async (_label, nextSession) => {
  const pending = deferred<unknown>()
  mock.state.dispatch = () => pending.promise
  emitRequest('request-stale')
  await until(() => mock.state.dispatchCalls.length === 1)
  const signal = mock.state.dispatchCalls[0].signal
  expect(signal.aborted).toBe(false)

  mock.state.accountSession = nextSession
  advanceAccountEpoch()
  pending.resolve({items: [{title: '账号 A 的最近播放'}]})
  await until(() => completions().length === 1)
  await new Promise(resolve => setTimeout(resolve, 0))

  expect(signal.aborted).toBe(true)
  expect(completions()).toEqual([{request: 'request-stale', error: {code: 'stale_context', message: '账号会话已切换，结果已丢弃'}}])
  expect(JSON.stringify(completions())).not.toContain('账号 A 的最近播放')
})

test('same-account re-login discards an in-flight library read', async () => {
  const pending = deferred<unknown>()
  mock.state.dispatch = () => pending.promise
  emitRequest('request-relogin')
  await until(() => mock.state.dispatchCalls.length === 1)

  // The same account id logs in again and gets a new account session.
  mock.state.accountSession = 'account-a:login-2'
  advanceAccountEpoch()
  pending.resolve({items: [{title: '上次登录的最近播放'}]})
  await until(() => completions().length === 1)
  await new Promise(resolve => setTimeout(resolve, 0))

  expect(completions()).toEqual([{request: 'request-relogin', error: {code: 'stale_context', message: '账号会话已切换，结果已丢弃'}}])
})

test('session changes without an account epoch event are still discarded', async () => {
  const pending = deferred<unknown>()
  mock.state.dispatch = () => pending.promise
  emitRequest('request-late')
  await until(() => mock.state.dispatchCalls.length === 1)

  mock.state.accountSession = 'account-b:login-1'
  pending.resolve({items: [{title: '账号 B 的最近播放'}]})
  await until(() => completions().length === 1)
  await new Promise(resolve => setTimeout(resolve, 0))

  expect(completions()).toEqual([{request: 'request-late', error: {code: 'stale_context', message: '账号会话已切换，结果已丢弃'}}])
})

test('a stale request payload is rejected before dispatch', async () => {
  mock.state.accountSession = 'account-b:login-1'
  emitRequest('request-old', 'account-a:login-1')
  await until(() => completions().length === 1)
  expect(mock.state.dispatchCalls).toEqual([])
  expect(completions()[0]).toEqual({
    request: 'request-old',
    error: {code: 'stale_context', message: '账号会话已切换，结果已丢弃'}
  })
})

test('prepare requests use the preview path', async () => {
  mock.state.dispatch = async () => ({title: '预览', details: [{label: '音量', value: '50%'}]})
  mock.state.listeners.get(MCP_REQUEST_EVENT)?.({payload: {request: 'request-prepare', tool: 'bm.playback_control', arguments: {action: 'set_volume', volume: 0.5}, expectedAccountSession: mock.state.accountSession, prepare: true}})
  await until(() => completions().length === 1)
  expect(mock.state.dispatchCalls).toEqual([])
  expect(mock.state.prepareCalls).toHaveLength(1)
  expect(completions()[0]).toEqual({request: 'request-prepare', result: {title: '预览', details: [{label: '音量', value: '50%'}]}})
})

test('the write checkpoint rejects when the account session changed', async () => {
  const pending = deferred<unknown>()
  mock.state.dispatch = () => pending.promise
  emitRequest('request-checkpoint')
  await until(() => mock.state.checkpoint !== null)
  await expect(mock.state.checkpoint?.()).resolves.toBeUndefined()
  mock.state.accountSession = 'account-b:login-1'
  await expect(mock.state.checkpoint?.()).rejects.toMatchObject({code: 'stale_context'})
  pending.resolve({})
  await until(() => completions().length === 1)
  expect(completions()).toEqual([{request: 'request-checkpoint', error: {code: 'stale_context', message: '账号会话已切换，结果已丢弃'}}])
})
