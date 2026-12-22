// @vitest-environment jsdom
import {afterEach, expect, test, vi} from 'vitest'
import {cleanup, fireEvent, render, screen, waitFor, act} from '@testing-library/react'
import {onlineManager, QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {McpSettings} from '../src/features/settings/McpSettings'

const host = vi.hoisted(() => ({
  running: false,
  start: vi.fn(async () => {
    host.running = true
    return {token: 'start-fixture'}
  }),
  rotate: vi.fn(async () => 'rotate-fixture'),
  stop: vi.fn(async () => {
    host.running = false
  })
}))
vi.mock('../src/services/bindings.gen', () => ({
  commands: {
    mcpStatus: async () => ({state: host.running ? 'listening' : 'disabled'}),
    mcpStart: host.start,
    mcpRotateToken: host.rotate,
    mcpStop: host.stop
  }
}))
vi.mock('../src/services/desktopApi', () => ({inDesktopShell: true, commandErrorMessage: String}))
vi.mock('../src/services/platform', () => ({isMobile: false}))
vi.mock('../src/services/settings', () => ({settingsFile: 'test'}))
vi.mock('@tauri-apps/plugin-store', () => ({load: async () => ({get: vi.fn(), set: vi.fn(), save: vi.fn()})}))
vi.mock('../src/shared/Select', () => ({Select: () => null}))
vi.mock('../src/shared/icons', () => ({Copy: () => null, Link2: () => null, LoaderCircle: () => null, RotateCw: () => null, ChevronDown: () => null}))
vi.mock('../src/shared/copyText', () => ({copyText: vi.fn()}))
const client = new QueryClient()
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
