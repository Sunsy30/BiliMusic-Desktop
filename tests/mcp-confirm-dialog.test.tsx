// @vitest-environment jsdom
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, expect, test, vi} from 'vitest'

const mock = vi.hoisted(() => {
  const state = {
    invocations: [] as Array<{command: string; args?: Record<string, unknown>}>
  }
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    state.invocations.push({command, args})
    return true
  })
  return {state, invoke}
})

vi.mock('@tauri-apps/api/core', () => ({invoke: mock.invoke, isTauri: () => false}))
vi.mock('@tauri-apps/api/event', () => ({listen: vi.fn(async () => () => undefined)}))

const {McpConfirmDialog} = await import('../src/features/mcp/McpConfirmDialog')
const ARGUMENT_LIMIT = 2000
const {useMcpConfirmStore} = await import('../src/features/mcp/confirmBridge')
type McpConfirmRequest = import('../src/features/mcp/confirmBridge').McpConfirmRequest

function mediaQuery(query: string) {
  return {
    media: query,
    matches: false,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false
  }
}

function request(overrides: Partial<McpConfirmRequest> = {}): McpConfirmRequest {
  return {
    id: 1,
    tool: 'sunsy30.know.write',
    title: '写入歌单',
    description: '把曲目加入歌单',
    risk: 'write',
    owner: 'sunsy30.know',
    arguments: {playlist: '稍后听'},
    ...overrides
  }
}

beforeEach(() => {
  mock.state.invocations.length = 0
  mock.invoke.mockClear()
  useMcpConfirmStore.setState({pending: []})
  Object.defineProperty(window, 'matchMedia', {configurable: true, value: vi.fn(mediaQuery)})
})

afterEach(() => {
  cleanup()
  useMcpConfirmStore.setState({pending: []})
})

test('shows the oldest prompt with reject focused and settles deny/allow once', () => {
  useMcpConfirmStore.setState({pending: [request(), request({id: 2, tool: 'sunsy30.know.delete', risk: 'destructive'})]})
  render(<McpConfirmDialog />)
  expect(screen.getByRole('dialog', {name: 'MCP 客户端请求调用工具'})).toBeTruthy()
  expect(screen.getByText('sunsy30.know.write')).toBeTruthy()
  expect(screen.getByText('写入')).toBeTruthy()
  expect(screen.getByText('写入歌单：把曲目加入歌单')).toBeTruthy()
  const reject = screen.getByRole('button', {name: '拒绝'})
  expect(document.activeElement === reject).toBe(true)

  fireEvent.click(reject)
  expect(mock.state.invocations).toEqual([{command: 'mcp_confirm', args: {id: 1, approved: false}}])
  expect(useMcpConfirmStore.getState().pending.map(item => item.id)).toEqual([2])
  // The next prompt replaces the old one and starts collapsed with reject focused again.
  expect(screen.getByText('sunsy30.know.delete')).toBeTruthy()
  const nextReject = screen.getByRole('button', {name: '拒绝'})
  expect(document.activeElement === nextReject).toBe(true)
  const allow = screen.getByRole('button', {name: '允许'})
  expect(allow.className).toContain('ui-btn-danger')
  fireEvent.click(allow)
  expect(mock.state.invocations).toEqual([
    {command: 'mcp_confirm', args: {id: 1, approved: false}},
    {command: 'mcp_confirm', args: {id: 2, approved: true}}
  ])
  expect(useMcpConfirmStore.getState().pending).toEqual([])
})

test('closing the dialog denies the call and built-in owner is labelled', async () => {
  useMcpConfirmStore.setState({pending: [request({owner: 'builtin'})]})
  render(<McpConfirmDialog />)
  expect(screen.getByText('BiliMusic 内置')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', {name: '关闭'}))
  await waitFor(() => {
    expect(mock.state.invocations).toEqual([{command: 'mcp_confirm', args: {id: 1, approved: false}}])
  })
})

test('long arguments show explicit truncation with total length and expand to the full text', () => {
  const text = '0123456789'.repeat(260)
  const full = JSON.stringify({text}, null, 2)
  useMcpConfirmStore.setState({pending: [request({arguments: {text}})]})
  render(<McpConfirmDialog />)
  const pre = screen.getByText((_content, element) => element?.tagName === 'PRE')
  expect(pre.textContent?.endsWith('\n…')).toBe(true)
  expect(pre.textContent?.length).toBe(ARGUMENT_LIMIT + 2)
  expect(pre.textContent).not.toContain(text)
  expect(screen.getByText(`参数共 ${full.length} 字符，当前显示前 ${ARGUMENT_LIMIT} 字符`)).toBeTruthy()
  const expand = screen.getByRole('button', {name: '展开完整参数'})
  expect(expand.getAttribute('aria-expanded')).toBe('false')

  fireEvent.click(expand)
  expect(pre.textContent).toBe(full)
  expect(screen.getByText(`参数共 ${full.length} 字符，已显示完整内容`)).toBeTruthy()
  const collapse = screen.getByRole('button', {name: '收起完整参数'})
  expect(collapse.getAttribute('aria-expanded')).toBe('true')

  fireEvent.click(collapse)
  expect(pre.textContent?.endsWith('\n…')).toBe(true)
  expect(screen.getByRole('button', {name: '展开完整参数'}).getAttribute('aria-expanded')).toBe('false')
})

test('short or missing arguments render without truncation controls', () => {
  useMcpConfirmStore.setState({pending: [request()]})
  const view = render(<McpConfirmDialog />)
  expect(document.querySelector('.mcp-confirm-arguments')?.textContent).toBe(JSON.stringify({playlist: '稍后听'}, null, 2))
  expect(screen.queryByRole('button', {name: '展开完整参数'})).toBeNull()
  view.unmount()
  useMcpConfirmStore.setState({pending: [request({arguments: null})]})
  render(<McpConfirmDialog />)
  expect(screen.queryByRole('button', {name: '展开完整参数'})).toBeNull()
  expect(screen.getByText('sunsy30.know.write')).toBeTruthy()
})

test('approval cannot carry focus into a queued confirmation and prompts stay trusted', () => {
  useMcpConfirmStore.setState({pending: [request(), request({id: 2, risk: 'destructive'})]})
  render(<McpConfirmDialog />)
  const allow = screen.getByRole('button', {name: '允许'})
  allow.focus()
  fireEvent.click(allow)
  expect(allow.isConnected).toBe(false)
  expect(document.activeElement === screen.getByRole('button', {name: '拒绝'})).toBe(true)
  expect(screen.getByRole('dialog').hasAttribute('data-host-trusted')).toBe(true)
  expect(mock.state.invocations).toHaveLength(1)
})

test('shows the resolved target summary beside the raw arguments', () => {
  useMcpConfirmStore.setState({
    pending: [
      request({
        owner: 'builtin',
        tool: 'bm.playlist_add_track',
        title: '添加曲目到歌单',
        description: '把曲目加入歌单',
        resolved: {
          title: '添加曲目到歌单：稍后听',
          details: [
            {label: '歌单', value: '稍后听'},
            {label: '类型', value: '本地歌单'},
            {label: '只读', value: '否'},
            {label: '曲目', value: '晴天'},
            {label: '分 P', value: '2/3 · 现场版'},
            {label: '结果', value: '将加入歌单'}
          ]
        }
      })
    ]
  })
  render(<McpConfirmDialog />)
  const section = screen.getByRole('region', {name: '解析后的目标'})
  expect(section.textContent).toContain('解析后的目标')
  expect(section.textContent).toContain('添加曲目到歌单：稍后听')
  expect(screen.getByText('稍后听')).toBeTruthy()
  expect(screen.getByText('本地歌单')).toBeTruthy()
  expect(screen.getByText('2/3 · 现场版')).toBeTruthy()
  expect(document.querySelector('.mcp-confirm-arguments')?.textContent).toBe(JSON.stringify({playlist: '稍后听'}, null, 2))
  expect(screen.getByText(/参数与解析后的目标只在本机显示/)).toBeTruthy()
})
