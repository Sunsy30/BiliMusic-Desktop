// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import postcss, {type Declaration, type Root, type Rule} from 'postcss'
import {afterEach, describe, expect, test, vi} from 'vitest'

const mocks = vi.hoisted(() => ({
  changeCollection: vi.fn(async (..._args: unknown[]) => {}),
  listCollections: vi.fn(async (): Promise<{folders: unknown[]; items: unknown[]}> => ({folders: [], items: []})),
  progress: {data: undefined as {bvid: string; cid: number; positionMs: number} | undefined}
}))

vi.mock('../src/services/collections', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/collections')>()
  return {
    ...actual,
    changeCollection: mocks.changeCollection as unknown as typeof actual.changeCollection,
    listCollections: mocks.listCollections as unknown as typeof actual.listCollections
  }
})

vi.mock('../src/features/collections/useCollectionProgress', () => ({
  useCollectionProgress: () => ({data: mocks.progress.data}),
  useCollectionResumeRequest: () => undefined
}))

vi.mock('../src/features/library/VideoPartsList', () => ({VideoPartsList: () => null}))

vi.stubGlobal('matchMedia', (media: string) => ({
  media,
  matches: false,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false
}))
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  }
)
vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe() {}
    disconnect() {}
  }
)
vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
  callback(0)
  return 1
})
vi.stubGlobal('cancelAnimationFrame', () => {})
const storage = {
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  clear: vi.fn(),
  key: vi.fn(() => null),
  get length() {
    return 0
  }
}
Object.defineProperty(window, 'localStorage', {configurable: true, value: storage})
vi.stubGlobal('localStorage', storage)

const {CreatorPage, CreatorsView} = await import('../src/features/collections/CreatorsView')
const {accountQueryKey} = await import('../src/services/queryKeys')

const client = new QueryClient({defaultOptions: {queries: {staleTime: Infinity, retry: false, gcTime: Infinity}}})

afterEach(() => {
  cleanup()
  mocks.changeCollection.mockReset()
  mocks.changeCollection.mockResolvedValue(undefined)
  mocks.listCollections.mockReset()
  mocks.listCollections.mockResolvedValue({folders: [], items: []})
  mocks.progress.data = undefined
  client.clear()
})

function declarations(root: Root, selector: string): Record<string, string> {
  let found: Rule | undefined
  root.walkRules(rule => {
    if (rule.selectors.includes(selector)) found = rule
  })
  expect(found, `missing rule ${selector}`).toBeDefined()
  return Object.fromEntries(found!.nodes.filter((node): node is Declaration => node.type === 'decl').map(node => [node.prop, node.value] as const))
}

describe('R37 search and creator row contracts', () => {
  const creatorsCss = postcss.parse(readFileSync('src/styles/components/creators.css', 'utf8'))
  const searchCss = postcss.parse(readFileSync('src/features/search/search-results.css', 'utf8'))

  test('creator rows and UP detail share mobile row inset, tail slots and touch targets', () => {
    const view = declarations(creatorsCss, ':root[data-layout="mobile"] .creators-view:not(.creators-sidebar)')
    expect(view['padding-left']).toBe('0')
    expect(view['padding-right']).toBe('0')

    const row = declarations(creatorsCss, ':root[data-layout="mobile"] .creators-view:not(.creators-sidebar) .creator-entry')
    expect(row['padding-left']).toBe('var(--layout-row-inline,var(--space-md))')
    expect(row['padding-right']).toBe('var(--layout-row-inline,var(--space-md))')
    expect(declarations(creatorsCss, ':root[data-layout="mobile"] .creators-view .creator-entry > .playlist-card')['padding-left']).toBe('0')

    const trigger = declarations(creatorsCss, ':root[data-layout="mobile"] .creators-view:not(.creators-sidebar) .action-menu-trigger')
    expect(trigger.width).toBe('var(--layout-tail-size,var(--control-touch))')
    expect(trigger.height).toBe('var(--layout-tail-size,var(--control-touch))')

    const follow = declarations(creatorsCss, ':root[data-layout="mobile"] .creators-view .creator-entry > .collection-flat-button')
    expect(follow['min-height']).toBe('var(--layout-tail-size,var(--control-touch))')
    expect(follow['flex-shrink']).toBe('0')

    const toolbar = declarations(creatorsCss, ':root[data-layout="mobile"] .creators-view .creators-tools .library-action-rail')
    expect(toolbar['--rail-icon']).toBe('var(--control-touch)')
    const toolbarButton = declarations(creatorsCss, ':root[data-layout="mobile"] .creators-view .creators-tools .library-action-rail button')
    expect(toolbarButton.height).toBe('var(--rail-icon)')
    expect(toolbarButton['min-height']).toBe('var(--rail-icon)')

    const detailCard = declarations(creatorsCss, ':root[data-layout="mobile"] .creator-page .video-result-card')
    expect(detailCard['padding-left']).toBe('var(--layout-row-inline,var(--space-md))')
    expect(detailCard['padding-right']).toBe('var(--layout-row-inline,var(--space-md))')
    const detailAction = declarations(creatorsCss, ':root[data-layout="mobile"] .creator-page .video-result-actions button')
    expect(detailAction.width).toBe('var(--layout-tail-size,var(--control-touch))')
    expect(detailAction.height).toBe('var(--layout-tail-size,var(--control-touch))')
  })

  test('video search uses the same mobile rhythm and wraps long status text', () => {
    const toolbar = declarations(searchCss, ':root[data-layout="mobile"] .search-results-toolbar')
    expect(toolbar['min-height']).toBe('var(--layout-tail-size, var(--control-touch))')
    expect(toolbar['padding-left']).toBe('var(--layout-row-inline, var(--space-md))')
    expect(toolbar['padding-right']).toBe('var(--layout-row-inline, var(--space-md))')

    const card = declarations(searchCss, ':root[data-layout="mobile"] .search-results .video-result-card')
    expect(card['padding-left']).toBe('var(--layout-row-inline, var(--space-md))')
    expect(card['padding-right']).toBe('var(--layout-row-inline, var(--space-md))')

    const actions = declarations(searchCss, ':root[data-layout="mobile"] .search-results .video-result-actions > button')
    expect(actions.width).toBe('var(--layout-tail-size, var(--control-touch))')
    expect(actions.height).toBe('var(--layout-tail-size, var(--control-touch))')
    expect(declarations(searchCss, '.search-results-toolbar > span')['overflow-wrap']).toBe('anywhere')
    expect(declarations(searchCss, ':root[data-layout="mobile"] .search-empty p')['overflow-wrap']).toBe('anywhere')
  })
})

describe('creator list and UP detail wiring', () => {
  test('following from a search row saves without opening the creator page and reports long failures inline', async () => {
    const longError = '保存关注时遇到很长很长的错误说明，用来确认状态文本不会挤出尾部操作或者横向滚动。'.repeat(4)
    mocks.changeCollection.mockRejectedValueOnce(new Error(longError))
    const query = '英语'
    client.setQueryData(accountQueryKey('collections'), {folders: [], items: []})
    client.setQueryData(['creator-search', query], {
      pages: [
        {
          page: 1,
          data: {
            numResults: 1,
            result: [
              {
                mid: 7,
                uname: '英语学习频道 · 超长 UP 主名称用来验证尾线对齐与关注按钮',
                upic: '',
                fans: 12000
              }
            ]
          }
        }
      ],
      pageParams: [1]
    })
    const open = vi.fn()
    const {container} = render(
      <QueryClientProvider client={client}>
        <CreatorsView query={query} onOpen={open} />
      </QueryClientProvider>
    )
    const entry = container.querySelector('.creator-entry')
    expect(entry).toBeTruthy()
    const follow = screen.getByRole('button', {name: '关注 UP 主'})
    fireEvent.click(follow)
    await waitFor(() => expect(mocks.changeCollection).toHaveBeenCalledWith('save', 'up:7', '', expect.objectContaining({bvid: 'up:7'})))
    expect(open).not.toHaveBeenCalled()
    const alert = await screen.findByRole('alert')
    expect(alert.className).toContain('creator-error')
    expect(alert.textContent).toBe(longError)
    fireEvent.click(entry!.querySelector('.playlist-card')!)
    expect(open).toHaveBeenCalledTimes(1)
  })

  test('UP detail orders tail actions resume, refresh, then more', async () => {
    const item = {bvid: 'up:42', folderId: '', title: '测试 UP 主', coverUrl: '', uploaderName: '测试 UP 主', followers: 1200}
    mocks.progress.data = {bvid: 'BV1searchcreators', cid: 3, positionMs: 181500}
    mocks.listCollections.mockResolvedValue({folders: [], items: [item]})
    client.setQueryData(accountQueryKey('collections'), {folders: [], items: [item]})
    client.setQueryData(['creator-profile', 'up:42'], {data: {follower: 1200, card: {name: '测试 UP 主', face: '', fans: 1200}}})
    const catalogKey = accountQueryKey('creator-catalog', 42, 'videos', '', 'pubdate')
    client.setQueryData(catalogKey, {
      pages: [
        {
          page: 1,
          data: {
            page: {count: 1},
            list: {vlist: [{bvid: 'BV1searchcreators', aid: 1, title: '测试投稿', pic: '', length: '03:01', pubdate: 1700000000}]}
          }
        }
      ],
      pageParams: [1]
    })
    const {container} = render(
      <QueryClientProvider client={client}>
        <CreatorPage item={item} />
      </QueryClientProvider>
    )
    const actions = container.querySelector('.creator-header-actions')
    expect(actions).toBeTruthy()
    const buttons = [...actions!.querySelectorAll('button')]
    expect(buttons.map(button => button.className || button.getAttribute('aria-label'))).toEqual(['creator-resume', 'collection-icon', 'action-menu-trigger'])
    expect(buttons[0].textContent).toContain('继续播放')
    expect(buttons[1].getAttribute('aria-label')).toBe('刷新投稿')
    expect(buttons[2].getAttribute('aria-label')).toBe('UP 主操作')
  })
})
