// @vitest-environment jsdom
import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {cleanup, fireEvent, render, screen, waitFor, act} from '@testing-library/react'
import {onlineManager, QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {McpSettings} from '../src/features/settings/McpSettings'
import {clearMcpRestoreState, restoreMcpService} from '../src/services/mcp'

const host = vi.hoisted(() => ({
  running: false,
  tokenState: undefined as string | undefined,
  prefs: new Map<string, unknown>(),
  start: vi.fn(async () => {
    host.running = true
    host.tokenState = 'active'
    return {token: 'start-fixture'}
  }),
  rotate: vi.fn(async () => {
    host.tokenState = 'active'
    return 'rotate-fixture'
  }),
  stop: vi.fn(async () => {
    host.running = false
    host.tokenState = undefined
  })
}))
vi.mock('../src/services/bindings.gen', () => ({
  commands: {
    mcpStatus: async () => ({state: host.running ? 'listening' : 'disabled', ...(host.running && host.tokenState ? {tokenState: host.tokenState} : {})}),
    mcpStart: host.start,
    mcpRotateToken: host.rotate,
    mcpStop: host.stop
  }
}))
vi.mock('../src/services/desktopApi', () => ({inDesktopShell: true, commandErrorMessage: String}))
vi.mock('../src/services/platform', () => ({isMobile: false}))
vi.mock('../src/services/settings', () => ({settingsFile: 'test'}))
vi.mock('@tauri-apps/plugin-store', () => ({
  load: async () => ({
    get: async (key: string) => host.prefs.get(key),
    set: async (key: string, value: unknown) => {
      host.prefs.set(key, value)
    },
    save: async () => undefined
  })
}))
vi.mock('../src/shared/Select', () => ({
  Select: ({label, value, options, onChange, disabled}: {label: string; value: string; options: readonly {value: string; label: string}[]; onChange: (value: string) => void; disabled?: boolean}) => (
    <select aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
      {options.map(option => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  )
}))
vi.mock('../src/shared/icons', () => ({Copy: () => null, Link2: () => null, LoaderCircle: () => null, RotateCw: () => null, ChevronDown: () => null}))
vi.mock('../src/shared/copyText', () => ({copyText: vi.fn()}))
const client = new QueryClient()
beforeEach(() => {
  host.running = false
  host.tokenState = undefined
  host.prefs.clear()
  host.start.mockClear()
  host.rotate.mockClear()
  host.stop.mockClear()
  clearMcpRestoreState()
  onlineManager.setOnline(true)
})
afterEach(() => {
  cleanup()
  client.clear()
  onlineManager.setOnline(true)
})
test('local MCP controls work offline and never retain one-time credentials in query or mutation results', async () => {
  onlineManager.setOnline(false)
  render(
    <QueryClientProvider client={client}>
      <McpSettings />
    </QueryClientProvider>
  )
  const details = screen.getByText('MCP 服务').closest('details')!
  fireEvent.click(details.querySelector('summary')!)
  const toggle = await screen.findByRole('switch')
  const ready = async (active: boolean) =>
    waitFor(() => {
      expect(toggle.hasAttribute('disabled')).toBe(false)
      expect(toggle.getAttribute('aria-checked')).toBe(String(active))
    })
  await ready(false)
  fireEvent.click(toggle)
  await ready(true)
  expect(screen.getByText('start-fixture')).toBeTruthy()
  fireEvent.click(screen.getByText('隐藏'))
  expect(screen.queryByText('start-fixture')).toBeNull()
  const rotate = screen.getByText('轮换令牌')
  fireEvent.click(rotate)
  await ready(true)
  expect(screen.getByText('rotate-fixture')).toBeTruthy()
  const results = [...client.getMutationCache().getAll(), ...client.getQueryCache().getAll()].map(item => item.state.data)
  expect(JSON.stringify(results)).not.toContain('-fixture')
  let resolve!: (value: string) => void
  host.rotate.mockImplementationOnce(
    () =>
      new Promise<string>(done => {
        resolve = done
      })
  )
  fireEvent.click(rotate)
  fireEvent.click(details.querySelector('summary')!)
  await waitFor(() => expect(details.open).toBe(false))
  await act(async () => {
    resolve('late-fixture')
  })
  fireEvent.click(details.querySelector('summary')!)
  await ready(true)
  expect(screen.queryByText(/-fixture/)).toBeNull()
  fireEvent.click(toggle)
  await ready(false)
  expect(host.stop).toHaveBeenCalledOnce()
})

test('invalid fixed port shows one alert and clears it after a valid edit', async () => {
  render(
    <QueryClientProvider client={client}>
      <McpSettings />
    </QueryClientProvider>
  )
  const details = screen.getByText('MCP 服务').closest('details')!
  fireEvent.click(details.querySelector('summary')!)
  const toggle = await screen.findByRole('switch')
  await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false))
  fireEvent.change(screen.getByLabelText('端口模式'), {target: {value: 'fixed'}})
  const input = screen.getByLabelText('固定端口')
  fireEvent.change(input, {target: {value: '80'}})
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  expect(screen.getByRole('alert').textContent).toBe('端口需在 1024–65535 之间')
  fireEvent.click(toggle)
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  expect(screen.getByRole('alert').textContent).toBe('端口需在 1024–65535 之间')
  expect(host.start).not.toHaveBeenCalled()
  fireEvent.change(input, {target: {value: '8080'}})
  expect(screen.queryByRole('alert')).toBeNull()
})

test('restore failure immediately shows stopped state before the status poll settles', async () => {
  host.prefs.set('mcpEnabled', true)
  host.prefs.set('mcpPort', 8123)
  host.start.mockRejectedValueOnce(new Error('端口 8123 已被占用'))
  await restoreMcpService()
  render(
    <QueryClientProvider client={client}>
      <McpSettings />
    </QueryClientProvider>
  )
  const details = screen.getByText('MCP 服务').closest('details')!
  fireEvent.click(details.querySelector('summary')!)
  const toggle = await screen.findByRole('switch')
  await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false))
  expect(screen.getByText('状态').nextElementSibling?.textContent).toBe('已停止')
  expect(details.querySelector('summary small')?.textContent).toBe('已停止')
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  expect(screen.getByRole('alert').textContent).toContain('自动恢复失败')
})

test('account switch invalidation displays clear alert and hides stale one-time token (D-08)', async () => {
  render(
    <QueryClientProvider client={client}>
      <McpSettings />
    </QueryClientProvider>
  )
  const details = screen.getByText('MCP 服务').closest('details')!
  fireEvent.click(details.querySelector('summary')!)
  const toggle = await screen.findByRole('switch')
  await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false))
  fireEvent.click(toggle)
  await waitFor(() => expect(screen.getByText('start-fixture')).toBeTruthy())

  host.tokenState = 'account_changed'
  act(() => {
    window.dispatchEvent(new Event('bilimusic-account-changed'))
  })

  await waitFor(() => {
    expect(screen.queryByText('start-fixture')).toBeNull()
    expect(screen.getByText('状态').nextElementSibling?.textContent).toContain('令牌已失效')
    expect(screen.getByRole('alert').textContent).toContain('轮换令牌')
  })
})
