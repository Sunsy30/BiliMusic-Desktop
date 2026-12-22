import {beforeEach, expect, test, vi} from 'vitest'

const state = vi.hoisted(() => ({
  prefs: new Map<string, unknown>(),
  start: vi.fn()
}))

vi.mock('@tauri-apps/plugin-store', () => ({
  load: async () => ({
    get: async (key: string) => state.prefs.get(key),
    set: async (key: string, value: unknown) => {
      state.prefs.set(key, value)
    },
    save: async () => undefined
  })
}))

vi.mock('../src/services/bindings.gen', () => ({
  commands: {mcpStart: (...args: unknown[]) => state.start(...args)}
}))

vi.mock('../src/services/platform', () => ({isMobile: false}))
vi.mock('../src/services/settings', () => ({settingsFile: 'settings.json'}))

const mcp = await import('../src/services/mcp')

beforeEach(() => {
  mcp.clearMcpRestoreState()
  state.prefs.clear()
  state.start.mockReset()
})

test('disabled preferences leave the service stopped without reporting a restore', async () => {
  state.prefs.set('mcpEnabled', false)
  await mcp.restoreMcpService()
  expect(state.start).not.toHaveBeenCalled()
  expect(mcp.getMcpRestoreState()).toEqual({status: 'idle'})
})

test('restoring enabled preferences discards the one-time token and marks it hidden', async () => {
  state.prefs.set('mcpEnabled', true)
  state.prefs.set('mcpPort', 8765)
  const token = 'one-time-restore-token'
  state.start.mockResolvedValue({state: 'listening', token})
  const listener = vi.fn()
  const unsubscribe = mcp.subscribeMcpRestoreState(listener)
  await mcp.restoreMcpService()
  unsubscribe()
  expect(state.start).toHaveBeenCalledWith(8765)
  expect(mcp.getMcpRestoreState()).toEqual({status: 'restored', tokenHidden: true})
  expect(JSON.stringify(mcp.getMcpRestoreState())).not.toContain(token)
  expect(state.prefs.get('mcpEnabled')).toBe(true)
  expect(listener).toHaveBeenCalled()
})

test('restoring without a returned token does not claim a hidden token', async () => {
  state.prefs.set('mcpEnabled', true)
  state.start.mockResolvedValue({state: 'listening'})
  await mcp.restoreMcpService()
  expect(mcp.getMcpRestoreState()).toEqual({status: 'restored', tokenHidden: false})
})

test('restore failure disables future retries and keeps the reason for the settings page', async () => {
  state.prefs.set('mcpEnabled', true)
  state.prefs.set('mcpPort', 8123)
  const failure = Object.assign(new Error('端口被占用'), {code: 'port_in_use'})
  state.start.mockRejectedValue(failure)
  await mcp.restoreMcpService()
  expect(state.prefs.get('mcpEnabled')).toBe(false)
  expect(state.prefs.get('mcpPort')).toBe(8123)
  const snapshot = mcp.getMcpRestoreState()
  expect(snapshot.status).toBe('failed')
  if (snapshot.status === 'failed') expect(snapshot.error).toBe(failure)
})

test('startup restore runs once even after a page reload re-imports modules', async () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, String(value))
    },
    removeItem: (key: string) => {
      storage.delete(key)
    }
  })
  state.prefs.set('mcpEnabled', true)
  state.start.mockResolvedValue({state: 'listening', token: 'restore-once'})
  try {
    mcp.installMcpServiceRestore()
    mcp.installMcpServiceRestore()
    await vi.waitFor(() => expect(mcp.getMcpRestoreState()).toEqual({status: 'restored', tokenHidden: true}))
    expect(state.start).toHaveBeenCalledTimes(1)
    vi.resetModules()
    const reloaded = await import('../src/services/mcp')
    reloaded.installMcpServiceRestore()
    await Promise.resolve()
    expect(state.start).toHaveBeenCalledTimes(1)
    expect(reloaded.getMcpRestoreState()).toEqual({status: 'idle'})
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})
