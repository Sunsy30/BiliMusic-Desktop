import {afterEach, beforeEach, expect, test, vi} from 'vitest'

const mock = vi.hoisted(() => {
  const state = {
    listeners: new Map<string, (event: {payload: unknown}) => void>(),
    invocations: [] as Array<{command: string; args?: Record<string, unknown>}>
  }
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    state.invocations.push({command, args})
    return true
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

const {MCP_CONFIRM_CANCELLED_EVENT, MCP_CONFIRM_EVENT, installMcpConfirmBridge, useMcpConfirmStore} = await import('../src/features/mcp/confirmBridge')
type McpConfirmRequest = import('../src/features/mcp/confirmBridge').McpConfirmRequest

function request(id: number, tool = 'sunsy30.know.write'): McpConfirmRequest {
  return {
    id,
    tool,
    title: '写入歌单',
    description: '测试确认',
    risk: 'write',
    owner: 'sunsy30.know',
    arguments: {playlist: 'later'}
  }
}

function emit(name: string, payload: unknown) {
  mock.state.listeners.get(name)?.({payload})
}

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  throw new Error('condition was not met')
}

let stopBridge: (() => void) | undefined

beforeEach(() => {
  mock.state.listeners.clear()
  mock.state.invocations.length = 0
  mock.invoke.mockClear()
  useMcpConfirmStore.setState({pending: []})
})

afterEach(() => {
  stopBridge?.()
  stopBridge = undefined
  useMcpConfirmStore.setState({pending: []})
})

test('enqueues prompts once and ignores malformed payloads', () => {
  stopBridge = installMcpConfirmBridge()
  emit(MCP_CONFIRM_EVENT, request(1))
  emit(MCP_CONFIRM_EVENT, request(1))
  emit(MCP_CONFIRM_EVENT, request(2, 'sunsy30.know.destructive'))
  emit(MCP_CONFIRM_EVENT, {id: 'bad', tool: 'x'})
  emit(MCP_CONFIRM_EVENT, null)
  expect(useMcpConfirmStore.getState().pending.map(item => item.id)).toEqual([1, 2])
})

test('settle removes one prompt and answers once', () => {
  stopBridge = installMcpConfirmBridge()
  emit(MCP_CONFIRM_EVENT, request(1))
  emit(MCP_CONFIRM_EVENT, request(2))
  useMcpConfirmStore.getState().settle(1, true)
  expect(useMcpConfirmStore.getState().pending.map(item => item.id)).toEqual([2])
  expect(mock.state.invocations).toEqual([{command: 'mcp_confirm', args: {id: 1, approved: true}}])
  useMcpConfirmStore.getState().settle(1, false)
  useMcpConfirmStore.getState().settle(99, false)
  expect(mock.state.invocations).toHaveLength(1)
})

test('cancelled or expired events dismiss the stale prompt without answering', () => {
  stopBridge = installMcpConfirmBridge()
  emit(MCP_CONFIRM_EVENT, request(1))
  emit(MCP_CONFIRM_EVENT, request(2))
  emit(MCP_CONFIRM_CANCELLED_EVENT, {id: 1, reason: 'expired'})
  expect(useMcpConfirmStore.getState().pending.map(item => item.id)).toEqual([2])
  emit(MCP_CONFIRM_CANCELLED_EVENT, {id: 2, reason: 'cancelled'})
  emit(MCP_CONFIRM_CANCELLED_EVENT, {id: 'bad'})
  expect(useMcpConfirmStore.getState().pending).toEqual([])
  expect(mock.state.invocations).toEqual([])
})

test('clear denies every pending prompt', () => {
  stopBridge = installMcpConfirmBridge()
  emit(MCP_CONFIRM_EVENT, request(1))
  emit(MCP_CONFIRM_EVENT, request(2))
  useMcpConfirmStore.getState().clear()
  expect(useMcpConfirmStore.getState().pending).toEqual([])
  expect(mock.state.invocations).toEqual([
    {command: 'mcp_confirm', args: {id: 1, approved: false}},
    {command: 'mcp_confirm', args: {id: 2, approved: false}}
  ])
})

test('uninstall clears pending prompts and unsubscribes both listeners', async () => {
  stopBridge = installMcpConfirmBridge()
  emit(MCP_CONFIRM_EVENT, request(1))
  stopBridge()
  stopBridge = undefined
  expect(useMcpConfirmStore.getState().pending).toEqual([])
  expect(mock.state.invocations).toEqual([{command: 'mcp_confirm', args: {id: 1, approved: false}}])
  await until(() => mock.state.listeners.size === 0)
  expect(mock.state.listeners.has(MCP_CONFIRM_EVENT)).toBe(false)
  expect(mock.state.listeners.has(MCP_CONFIRM_CANCELLED_EVENT)).toBe(false)
})
