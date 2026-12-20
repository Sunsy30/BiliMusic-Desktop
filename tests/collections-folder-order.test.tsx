// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act, cleanup, fireEvent, render, waitFor, within, type RenderResult} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import type {Collection, CollectionFolder} from '../src/services/collections'

type MockPreference = {entity: string; displayRank?: string | null; sortRule?: string | null}

const mocks = vi.hoisted(() => {
  const control = {
    preferences: [] as MockPreference[],
    dates: {} as Record<string, number>,
    playCounts: {} as Record<string, number>,
    collections: {folders: [] as CollectionFolder[], items: [] as Collection[]} as {folders: CollectionFolder[]; items: Collection[]},
    writes: [] as {changes: MockPreference[]; failed: boolean}[],
    failSaves: 0,
    holdSave: false,
    pendingSave: undefined as
      | {
          expectedAccountSession: unknown
          changes: MockPreference[]
          resolve: (apply?: boolean) => void
          reject: (error: unknown) => void
        }
      | undefined,
    session: 'session-A',
    applyChanges(changes: MockPreference[]) {
      for (const change of changes) {
        const index = control.preferences.findIndex(row => row.entity === change.entity)
        const next = {...(index >= 0 ? control.preferences[index] : {}), ...change}
        if (index >= 0) control.preferences[index] = next
        else control.preferences.push(next)
      }
    }
  }
  const invoke = vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === 'account_session') return control.session
    if (command === 'list_preferences') return {preferences: JSON.parse(JSON.stringify(control.preferences)), dates: {...control.dates}, playCounts: {...control.playCounts}}
    if (command === 'list_preferences_save') {
      const changes = JSON.parse(JSON.stringify(args.changes || [])) as MockPreference[]
      if (control.holdSave) {
        control.holdSave = false
        return await new Promise(resolve => {
          control.pendingSave = {
            expectedAccountSession: args.expectedAccountSession,
            changes,
            resolve: (apply = true) => {
              if (apply) control.applyChanges(changes)
              control.writes.push({changes, failed: false})
              resolve(null)
            },
            reject: error => {
              control.writes.push({changes, failed: true})
              // Keep the rejection observable by the caller.
              control.pendingSave = undefined
              Promise.reject(error).catch(() => undefined)
              resolve(null)
            }
          }
        })
      }
      if (control.failSaves > 0) {
        control.failSaves -= 1
        control.writes.push({changes, failed: true})
        throw new Error('模拟保存失败')
      }
      control.writes.push({changes, failed: false})
      control.applyChanges(changes)
      return null
    }
    return null
  })
  return {control, invoke}
})

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
  isTauri: () => true,
  Channel: class {
    onmessage = null
  }
}))
vi.mock('../src/services/collections', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/collections')>()
  return {
    ...actual,
    listCollections: vi.fn(async () => JSON.parse(JSON.stringify(mocks.control.collections))),
    changeCollection: vi.fn(async (action: string, id = '', name = '') => {
      if (action === 'move') {
        const item = mocks.control.collections.items.find(row => row.bvid === id)
        if (item) item.folderId = name
      }
    })
  }
})

const media = (media: string): MediaQueryList => ({
  media,
  matches: false,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false
})
vi.stubGlobal('matchMedia', media)
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)
vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)
vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
  callback(0)
  return 1
})
vi.stubGlobal('cancelAnimationFrame', () => {})
const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, String(value)),
  removeItem: (key: string) => storage.delete(key),
  clear: () => storage.clear(),
  key: () => null,
  get length() {
    return storage.size
  }
})
vi.stubGlobal('HTMLElement', globalThis.HTMLElement)
Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {configurable: true, value: vi.fn()})

const {advanceAccountEpoch, accountEpoch} = await import('../src/services/accountScope')
const {accountKeyAt, accountQueryKey} = await import('../src/services/queryKeys')
const {CollectionsView} = await import('../src/features/collections/CollectionsView')

const pad = (n: number) => BigInt(n).toString().padStart(20, '0')

function resetFixture() {
  const control = mocks.control
  control.preferences = []
  control.dates = {a1: 100, a2: 200, a3: 300, b1: 150, b2: 250, r1: 50, r2: 60}
  control.playCounts = {a1: 10, a2: 30, a3: 20, b1: 5, b2: 7, r1: 1, r2: 2}
  control.collections = {
    folders: [
      {id: 'A', name: 'Folder A', scope: 'collections'},
      {id: 'B', name: 'Folder B', scope: 'collections'}
    ],
    items: [
      {bvid: 'a1', folderId: 'A', title: 'Alpha', coverUrl: '', uploaderName: ''},
      {bvid: 'a2', folderId: 'A', title: 'Beta', coverUrl: '', uploaderName: ''},
      {bvid: 'a3', folderId: 'A', title: 'Gamma', coverUrl: '', uploaderName: ''},
      {bvid: 'b1', folderId: 'B', title: 'One', coverUrl: '', uploaderName: ''},
      {bvid: 'b2', folderId: 'B', title: 'Two', coverUrl: '', uploaderName: ''},
      {bvid: 'r1', folderId: '', title: 'Root 1', coverUrl: '', uploaderName: ''},
      {bvid: 'r2', folderId: '', title: 'Root 2', coverUrl: '', uploaderName: ''}
    ]
  }
  control.writes = []
  control.failSaves = 0
  control.holdSave = false
  control.pendingSave = undefined
  control.session = 'session-A'
  storage.clear()
}

function queryClient() {
  return new QueryClient({defaultOptions: {queries: {staleTime: Infinity, retry: false, gcTime: Infinity}}})
}

function mount(folderId?: string, client = queryClient()) {
  client.setQueryData(accountQueryKey('collections'), JSON.parse(JSON.stringify(mocks.control.collections)))
  client.setQueryData(accountQueryKey('list-preferences'), {
    preferences: JSON.parse(JSON.stringify(mocks.control.preferences)),
    dates: {...mocks.control.dates},
    playCounts: {...mocks.control.playCounts}
  })
  const show = (nextFolder?: string) => (
    <QueryClientProvider client={client}>
      <CollectionsView folderId={nextFolder} onOpenFolder={() => {}} onOpenLinked={() => {}} onLinkedRemoved={() => {}} onSelect={() => {}} />
    </QueryClientProvider>
  )
  const view = render(show(folderId))
  return {view, client, switchTo: (nextFolder?: string) => view.rerender(show(nextFolder))}
}

function mountInHeader(folderId: string, onSearchAll?: () => void) {
  const host = document.createElement('div')
  host.className = 'mobile-page-heading-slot'
  document.body.appendChild(host)
  const client = queryClient()
  client.setQueryData(accountQueryKey('collections'), JSON.parse(JSON.stringify(mocks.control.collections)))
  client.setQueryData(accountQueryKey('list-preferences'), {
    preferences: JSON.parse(JSON.stringify(mocks.control.preferences)),
    dates: {...mocks.control.dates},
    playCounts: {...mocks.control.playCounts}
  })
  const view = render(
    <QueryClientProvider client={client}>
      <CollectionsView folderId={folderId} headingHost={host} onSearchAll={onSearchAll} onOpenFolder={() => {}} onOpenLinked={() => {}} onLinkedRemoved={() => {}} onSelect={() => {}} />
    </QueryClientProvider>
  )
  return {
    view,
    host,
    unmount: () => {
      view.unmount()
      host.remove()
    }
  }
}

function titles(view: RenderResult) {
  return [...view.container.querySelectorAll('.collection-entries .library-entry-copy strong')].map(element => element.textContent?.trim() || '')
}

function handles(view: RenderResult) {
  return [...view.container.querySelectorAll<HTMLButtonElement>('.collection-entries button.order-drag-handle')]
}

async function startOrganizer(view: RenderResult) {
  fireEvent.click(view.getByRole('button', {name: '整理收藏'}))
  await waitFor(() => expect(handles(view).length).toBeGreaterThan(0))
}

async function finishOrganizer(view: RenderResult) {
  fireEvent.click(view.getByRole('button', {name: '完成整理'}))
  await waitFor(() => expect(handles(view)).toHaveLength(0))
}

async function chooseSort(view: RenderResult, label: string) {
  const trigger = view.getByRole('button', {name: '列表排序'})
  expect(trigger.querySelectorAll('svg')).toHaveLength(1)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(trigger)
  const menu = await waitFor(() => {
    const element = document.querySelector<HTMLElement>('[role="menu"]')
    expect(element).toBeTruthy()
    return element!
  })
  const writesBefore = mocks.control.writes.length
  const option = within(menu)
    .getAllByRole('menuitemradio')
    .find(button => button.textContent?.includes(label))
  expect(option).toBeTruthy()
  fireEvent.click(option!)
  await waitFor(() => expect(mocks.control.writes.length).toBeGreaterThan(writesBefore))
}

beforeEach(() => resetFixture())
afterEach(() => {
  cleanup()
  mocks.invoke.mockClear()
})

describe('R38 collection directory ordering', () => {
  test('folder organizer writes only current directory, keeps keyboard focus, and restores after restart', async () => {
    const first = mount('A')
    expect(titles(first.view)).toEqual(['Alpha', 'Beta', 'Gamma'])
    await startOrganizer(first.view)
    const handle = handles(first.view)[0]
    handle.focus()
    fireEvent.keyDown(handle, {key: 'ArrowDown'})
    await waitFor(() => expect(titles(first.view)).toEqual(['Beta', 'Alpha', 'Gamma']))
    expect(document.activeElement?.getAttribute('aria-label')).toBe('调整 Alpha 的顺序')
    await finishOrganizer(first.view)

    expect(mocks.control.writes).toHaveLength(1)
    const changed = mocks.control.writes[0].changes.map(change => change.entity).sort()
    expect(changed).toEqual(['collection:a1', 'collection:a2', 'collection:a3'])
    expect(mocks.control.writes[0].changes.every(change => change.sortRule === undefined && /^\d{20}$/.test(change.displayRank || ''))).toBe(true)
    expect(mocks.control.preferences.some(row => row.entity.startsWith('collectionFolder:'))).toBe(false)
    first.view.unmount()

    const other = mount('B')
    expect(titles(other.view)).toEqual(['One', 'Two'])
    other.view.unmount()
    const root = mount()
    expect(titles(root.view)).toEqual(['Folder A', 'Folder B', 'Root 1', 'Root 2'])
    root.view.unmount()

    const restarted = mount('A')
    expect(titles(restarted.view)).toEqual(['Beta', 'Alpha', 'Gamma'])
    expect(mocks.control.writes).toHaveLength(1)
  })

  test.each(['source:desc', 'name:asc', 'date:desc', 'plays:asc'])('manual ordering from %s persists as displayed in one write', async sortRule => {
    const folder = 'collectionFolder:A'
    mocks.control.preferences = [
      {entity: folder, sortRule},
      {entity: 'collectionFolder:B', sortRule: 'name:desc'}
    ]
    const {view} = mount('A')
    const [a, b, c] = titles(view)
    await startOrganizer(view)
    fireEvent.keyDown(handles(view)[0], {key: 'ArrowDown'})
    await waitFor(() => expect(titles(view)).toEqual([b, a, c]))
    await finishOrganizer(view)
    expect(mocks.control.writes).toHaveLength(1)
    expect(mocks.control.writes[0].changes).toContainEqual({entity: folder, sortRule: 'source:asc'})
    expect(titles(view)).toEqual([b, a, c])
    view.unmount()
    expect(titles(mount('A').view)).toEqual([b, a, c])
    expect(mocks.control.preferences).toContainEqual({entity: 'collectionFolder:B', sortRule: 'name:desc'})
  })

  test('sorting rules stay pure and switching back to the source rule returns to manual order', async () => {
    mocks.control.preferences = [
      {entity: 'collectionFolder:A', sortRule: 'source:asc'},
      {entity: 'collection:a1', displayRank: pad(30)},
      {entity: 'collection:a2', displayRank: pad(10)},
      {entity: 'collection:a3', displayRank: pad(20)}
    ]
    const {view} = mount('A')
    expect(titles(view)).toEqual(['Beta', 'Gamma', 'Alpha'])

    await chooseSort(view, '名称顺序')
    await waitFor(() => expect(titles(view)).toEqual(['Alpha', 'Beta', 'Gamma']))
    expect(mocks.control.writes.at(-1)?.changes).toEqual([{entity: 'collectionFolder:A', sortRule: 'name:asc'}])

    await chooseSort(view, '名称顺序')
    await waitFor(() => expect(titles(view)).toEqual(['Gamma', 'Beta', 'Alpha']))
    expect(mocks.control.writes.at(-1)?.changes).toEqual([{entity: 'collectionFolder:A', sortRule: 'name:desc'}])

    await chooseSort(view, '默认顺序')
    await waitFor(() => expect(titles(view)).toEqual(['Beta', 'Gamma', 'Alpha']))
    expect(mocks.control.writes.at(-1)?.changes).toEqual([{entity: 'collectionFolder:A', sortRule: 'source:asc'}])
    expect(mocks.control.preferences.filter(row => row.entity.startsWith('collection:a'))).toEqual([
      {entity: 'collection:a1', displayRank: pad(30)},
      {entity: 'collection:a2', displayRank: pad(10)},
      {entity: 'collection:a3', displayRank: pad(20)}
    ])
  })

  test('filtering disables organizer and clearing search restores the complete manual order without writes', async () => {
    mocks.control.preferences = [
      {entity: 'collection:a1', displayRank: pad(30)},
      {entity: 'collection:a2', displayRank: pad(10)},
      {entity: 'collection:a3', displayRank: pad(20)}
    ]
    const {view} = mount('A')
    expect(titles(view)).toEqual(['Beta', 'Gamma', 'Alpha'])
    fireEvent.click(view.getByRole('button', {name: '搜索收藏合集'}))
    const input = view.container.querySelector<HTMLInputElement>('input[aria-label="搜索收藏合集"]')!
    fireEvent.change(input, {target: {value: 'Alpha'}})
    await waitFor(() => expect(titles(view)).toEqual(['Alpha']))
    expect(view.getByRole('button', {name: '整理收藏'}).hasAttribute('disabled')).toBe(true)
    expect(mocks.control.writes).toHaveLength(0)
    fireEvent.click(view.getByRole('button', {name: '关闭合集搜索'}))
    await waitFor(() => expect(titles(view)).toEqual(['Beta', 'Gamma', 'Alpha']))
    expect(mocks.control.writes).toHaveLength(0)
  })

  test('failed save keeps the edit with an alert, and cancel rolls back to the persisted order', async () => {
    const {view} = mount('A')
    await startOrganizer(view)
    fireEvent.keyDown(handles(view)[0], {key: 'ArrowDown'})
    await waitFor(() => expect(titles(view)).toEqual(['Beta', 'Alpha', 'Gamma']))
    mocks.control.failSaves = 1
    fireEvent.click(view.getByRole('button', {name: '完成整理'}))
    const alert = await view.findByRole('alert')
    expect(alert.textContent).toContain('模拟保存失败')
    expect(handles(view)).toHaveLength(3)
    expect(mocks.control.preferences).toEqual([])
    expect(mocks.control.writes).toEqual([{changes: expect.any(Array), failed: true}])
    fireEvent.click(view.getByRole('button', {name: '取消整理'}))
    await waitFor(() => expect(handles(view)).toHaveLength(0))
    expect(titles(view)).toEqual(['Alpha', 'Beta', 'Gamma'])
    expect(mocks.control.preferences).toEqual([])
  })

  test('folder header shows the current name with edit, search, sort and more controls in one toolbar row', async () => {
    const longName = '英语播客与学习收藏 · 这是一个用于验证超长文件夹名称不会挤出工具栏操作的目录名称'
    mocks.control.collections.folders[0].name = longName
    const {view} = mount('A')
    const header = view.container.querySelector<HTMLElement>('.collections-heading.collections-directory-heading')
    expect(header).toBeTruthy()
    expect(view.container.querySelectorAll('.collections-heading')).toHaveLength(1)
    const title = header!.querySelector<HTMLHeadingElement>('h3')
    expect(title?.textContent).toBe(longName)
    expect(title?.getAttribute('title')).toBe(longName)
    const actionLabels = () =>
      within(header!)
        .getAllByRole('button')
        .map(button => button.getAttribute('aria-label'))
    expect(actionLabels()).toEqual(['整理收藏', '搜索收藏合集', '列表排序', `收藏夹操作：${longName}`])
    expect(view.container.querySelector('.playlist-sticky-toolbar .collections-directory-heading')).toBe(header)

    await startOrganizer(view)
    expect(actionLabels()).toEqual(['取消整理', '完成整理', '搜索收藏合集', '列表排序', `收藏夹操作：${longName}`])
    expect((view.getByRole('button', {name: '搜索收藏合集'}) as HTMLButtonElement).disabled).toBe(true)
    expect((view.getByRole('button', {name: '列表排序'}) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(view.getByRole('button', {name: '取消整理'}))
    await waitFor(() => expect(handles(view)).toHaveLength(0))
    expect(actionLabels()).toEqual(['整理收藏', '搜索收藏合集', '列表排序', `收藏夹操作：${longName}`])
    expect(titles(view)).toEqual(['Alpha', 'Beta', 'Gamma'])
  })

  test('folder search opens in the sticky toolbar and Escape cancels back to its trigger', async () => {
    const {view} = mount('A')
    const trigger = view.getByRole('button', {name: '搜索收藏合集'})
    fireEvent.click(trigger)
    const input = await view.findByRole('textbox', {name: '搜索收藏合集'})
    await waitFor(() => expect(document.activeElement).toBe(input))
    fireEvent.change(input, {target: {value: 'Beta'}})
    await waitFor(() => expect(titles(view)).toEqual(['Beta']))
    fireEvent.keyDown(input, {key: 'Escape'})
    await waitFor(() => expect(view.queryByRole('textbox', {name: '搜索收藏合集'})).toBeNull())
    expect(titles(view)).toEqual(['Alpha', 'Beta', 'Gamma'])
    expect(view.container.querySelector('.playlist-sticky-toolbar .collections-directory-heading')).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    expect(mocks.control.writes).toHaveLength(0)
  })

  test('compact page header portals one title and toolbar into the topbar, with organizer and global search in the more menu', async () => {
    const longName = '英语播客与学习收藏 · 这是一个用于验证超长文件夹名称不会挤出工具栏操作的目录名称'
    mocks.control.collections.folders[0].name = longName
    const onSearchAll = vi.fn()
    const {view, host, unmount} = mountInHeader('A', onSearchAll)
    try {
      expect(view.container.querySelector('.collections-heading')).toBeNull()
      expect(view.container.querySelector('h3')).toBeNull()
      expect(host.querySelectorAll('[data-collections-title]')).toHaveLength(1)
      const title = host.querySelector<HTMLElement>('[data-collections-title]')!
      expect(title.textContent).toBe(longName)
      expect(title.getAttribute('title')).toBe(longName)
      const labels = () =>
        within(host)
          .getAllByRole('button')
          .map(button => button.getAttribute('aria-label'))
      expect(labels()).toEqual(['搜索收藏合集', '列表排序', `收藏夹操作：${longName}`])

      fireEvent.click(within(host).getByRole('button', {name: `收藏夹操作：${longName}`}))
      const menu = await waitFor(() => {
        const element = document.querySelector<HTMLElement>('[role="menu"]')
        expect(element).toBeTruthy()
        return element!
      })
      expect(within(menu).getByRole('menuitem', {name: '整理收藏'})).toBeTruthy()
      expect(within(menu).getByRole('menuitem', {name: '搜索全部歌曲'})).toBeTruthy()
      fireEvent.click(within(menu).getByRole('menuitem', {name: '搜索全部歌曲'}))
      expect(onSearchAll).toHaveBeenCalledTimes(1)

      fireEvent.click(within(host).getByRole('button', {name: `收藏夹操作：${longName}`}))
      const organizeMenu = await waitFor(() => {
        const element = document.querySelector<HTMLElement>('[role="menu"]')
        expect(element).toBeTruthy()
        return element!
      })
      fireEvent.click(within(organizeMenu).getByRole('menuitem', {name: '整理收藏'}))
      await waitFor(() => expect(handles(view).length).toBeGreaterThan(0))
      expect(labels()).toEqual(['取消整理', '完成整理'])
      fireEvent.click(within(host).getByRole('button', {name: '取消整理'}))
      await waitFor(() => expect(handles(view)).toHaveLength(0))
      expect(labels()).toEqual(['搜索收藏合集', '列表排序', `收藏夹操作：${longName}`])
    } finally {
      unmount()
    }
  })

  test('compact header search occupies the row, clears the filter and cancels back to its trigger', async () => {
    const {view, host, unmount} = mountInHeader('A')
    try {
      const trigger = within(host).getByRole('button', {name: '搜索收藏合集'})
      fireEvent.click(trigger)
      const input = await within(host).findByRole('textbox', {name: '搜索收藏合集'})
      await waitFor(() => expect(document.activeElement).toBe(input))
      expect(host.querySelector('[data-collections-title]')).toBeNull()
      fireEvent.change(input, {target: {value: 'Beta'}})
      await waitFor(() => expect(titles(view)).toEqual(['Beta']))
      fireEvent.click(within(host).getByRole('button', {name: '清空合集搜索'}))
      await waitFor(() => expect(titles(view)).toEqual(['Alpha', 'Beta', 'Gamma']))
      expect((within(host).getByRole('textbox', {name: '搜索收藏合集'}) as HTMLInputElement).value).toBe('')
      await waitFor(() => expect(document.activeElement).toBe(within(host).getByRole('textbox', {name: '搜索收藏合集'})))
      fireEvent.change(input, {target: {value: 'Beta'}})
      await waitFor(() => expect(titles(view)).toEqual(['Beta']))
      fireEvent.keyDown(input, {key: 'Enter'})
      expect(titles(view)).toEqual(['Beta'])
      fireEvent.keyDown(input, {key: 'Escape'})
      await waitFor(() => expect(within(host).queryByRole('textbox', {name: '搜索收藏合集'})).toBeNull())
      expect(titles(view)).toEqual(['Alpha', 'Beta', 'Gamma'])
      expect(host.querySelectorAll('[data-collections-title]')).toHaveLength(1)
      await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('搜索收藏合集'))
      expect(document.activeElement).toBe(within(host).getByRole('button', {name: '搜索收藏合集'}))
      expect(mocks.control.writes).toHaveLength(0)
    } finally {
      unmount()
    }
  })

  test('root toolbar keeps folder creation and per-folder menus while wiring root sorting', async () => {
    const {view} = mount()
    expect(view.getByRole('button', {name: '整理收藏'})).toBeTruthy()
    expect(view.getByRole('button', {name: '新建收藏夹'})).toBeTruthy()
    expect(view.getByRole('button', {name: '搜索收藏合集'})).toBeTruthy()
    expect(view.getByRole('button', {name: '列表排序'})).toBeTruthy()
    expect(view.getByRole('button', {name: '收藏夹操作：Folder A'})).toBeTruthy()
    expect(view.getByRole('button', {name: '收藏夹操作：Folder B'})).toBeTruthy()

    await chooseSort(view, '名称顺序')
    expect(mocks.control.writes.at(-1)?.changes).toEqual([{entity: 'collectionFolder:', sortRule: 'name:asc'}])
    await chooseSort(view, '名称顺序')
    expect(mocks.control.writes.at(-1)?.changes).toEqual([{entity: 'collectionFolder:', sortRule: 'name:desc'}])
    await waitFor(() => expect(titles(view)).toEqual(['Folder A', 'Folder B', 'Root 2', 'Root 1']))
    expect(mocks.control.writes.at(-1)?.changes[0]?.entity).toBe('collectionFolder:')

    fireEvent.click(view.getByRole('button', {name: '新建收藏夹'}))
    const dialog = await view.findByRole('dialog')
    expect(within(dialog).getByRole('textbox', {name: '收藏夹名称'})).toBeTruthy()
  })

  test('title toolbar layout and mobile page heading portal are wired without a duplicate title or request', () => {
    const collectionsCss = readFileSync('src/styles/collections.css', 'utf8')
    const toolbarCss = readFileSync('src/styles/list-toolbar.css', 'utf8')
    const controlsCss = readFileSync('src/styles/controls.css', 'utf8')
    const app = readFileSync('src/app/App.tsx', 'utf8')
    expect(collectionsCss).toContain('.collections-directory-heading>h3{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.4;}')
    expect(collectionsCss).toContain('.collections-directory-heading .collections-heading-actions button { width:var(--control-touch);min-width:var(--control-touch);height:var(--control-touch);min-height:var(--control-touch);padding:0; }')
    expect(collectionsCss).toContain('.collections-header-search-row .collections-search button{flex:0 0 var(--control-touch);width:var(--control-touch);height:var(--control-touch);padding:0}')
    expect(collectionsCss).toContain(':root[data-layout="mobile"] .mobile-page-heading-slot .collections-heading-actions button')
    expect(toolbarCss).toMatch(/\.playlist-sticky-toolbar \.collections-directory-heading \{[^}]*min-height:38px/)
    expect(toolbarCss).toMatch(/\.playlist-sticky-toolbar \.collections-directory-heading \{[^}]*min-height:var\(--control-touch\)/)
    expect(controlsCss).toContain(':root[data-layout="mobile"] .listening-library .library-action-rail .list-sort-control > .action-menu-trigger')
    expect(app).not.toContain("queryKey: accountQueryKey('collections')")
    expect(app).not.toContain('activeCollections')
    expect(app).toContain('className="mobile-page-heading-slot"')
    expect(app).toContain('headingHost={compact ? directoryHeadingHost : undefined}')
    expect(app).toContain('{!selectedCollection && activeFolder === undefined && (')
  })

  test('account switch invalidates an in-flight preference save before cache or state commit', async () => {
    const oldAccount = accountEpoch()
    const {view, client} = mount('A')
    const oldPreferences = client.getQueryData(accountKeyAt(oldAccount, 'list-preferences'))
    await startOrganizer(view)
    fireEvent.keyDown(handles(view)[0], {key: 'ArrowDown'})
    await waitFor(() => expect(titles(view)).toEqual(['Beta', 'Alpha', 'Gamma']))
    mocks.control.holdSave = true
    fireEvent.click(view.getByRole('button', {name: '完成整理'}))
    await waitFor(() => expect(mocks.control.pendingSave).toBeTruthy())
    expect(mocks.control.pendingSave?.expectedAccountSession).toBe('session-A')

    mocks.control.session = 'session-B'
    mocks.control.preferences = [{entity: 'collectionFolder:A', sortRule: 'name:desc'}]
    act(() => {
      advanceAccountEpoch()
    })
    await waitFor(() => expect(handles(view)).toHaveLength(0))
    const newAccount = accountEpoch()
    await waitFor(() => expect(client.getQueryData(accountKeyAt(newAccount, 'list-preferences'))).toEqual({preferences: [{entity: 'collectionFolder:A', sortRule: 'name:desc'}], dates: mocks.control.dates, playCounts: mocks.control.playCounts}))
    act(() => {
      mocks.control.pendingSave?.resolve(false)
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(client.getQueryData(accountKeyAt(oldAccount, 'list-preferences'))).toEqual(oldPreferences)
    expect(client.getQueryData(accountKeyAt(newAccount, 'list-preferences'))).toEqual({preferences: [{entity: 'collectionFolder:A', sortRule: 'name:desc'}], dates: mocks.control.dates, playCounts: mocks.control.playCounts})
    expect(mocks.control.preferences).toEqual([{entity: 'collectionFolder:A', sortRule: 'name:desc'}])
    expect(view.queryByRole('alert')).toBeNull()
  })

  test('directory switch cancels the draft and never applies an old directory commit to the new list', async () => {
    const {view, switchTo} = mount('A')
    await startOrganizer(view)
    fireEvent.keyDown(handles(view)[0], {key: 'ArrowDown'})
    await waitFor(() => expect(titles(view)).toEqual(['Beta', 'Alpha', 'Gamma']))
    mocks.control.holdSave = true
    fireEvent.click(view.getByRole('button', {name: '完成整理'}))
    await waitFor(() => expect(mocks.control.pendingSave).toBeTruthy())
    act(() => {
      switchTo('B')
    })
    await waitFor(() => expect(titles(view)).toEqual(['One', 'Two']))
    expect(handles(view)).toHaveLength(0)
    await act(async () => {
      mocks.control.pendingSave?.resolve()
      await Promise.resolve()
    })
    expect(titles(view)).toEqual(['One', 'Two'])
    expect(view.queryByRole('alert')).toBeNull()
    act(() => {
      switchTo('A')
    })
    await waitFor(() => expect(titles(view)).toEqual(['Beta', 'Alpha', 'Gamma']))
  })

  test('root rule sorts root items while folder order and folder rules stay independent', async () => {
    mocks.control.preferences = [
      {entity: 'collectionFolder:', sortRule: 'name:desc'},
      {entity: 'collectionFolder:A', displayRank: pad(20), sortRule: 'name:asc'},
      {entity: 'collectionFolder:B', displayRank: pad(10), sortRule: 'name:desc'},
      {entity: 'collection:a1', displayRank: pad(20)},
      {entity: 'collection:a2', displayRank: pad(10)}
    ]
    const {view} = mount()
    expect(titles(view)).toEqual(['Folder B', 'Folder A', 'Root 2', 'Root 1'])
    expect(mocks.control.writes).toHaveLength(0)
    view.unmount()
    const folder = mount('A')
    expect(titles(folder.view)).toEqual(['Alpha', 'Beta', 'Gamma'])
  })

  test('moving a collection in and out keeps every directory stable without rewriting unrelated preferences', async () => {
    mocks.control.preferences = [
      {entity: 'collectionFolder:A', displayRank: pad(10)},
      {entity: 'collectionFolder:B', displayRank: pad(20)},
      {entity: 'collection:a1', displayRank: pad(30)},
      {entity: 'collection:a2', displayRank: pad(10)},
      {entity: 'collection:a3', displayRank: pad(20)},
      {entity: 'collection:b1', displayRank: pad(20)},
      {entity: 'collection:b2', displayRank: pad(10)},
      {entity: 'collection:r1', displayRank: pad(20)},
      {entity: 'collection:r2', displayRank: pad(10)}
    ]
    const preferences = JSON.parse(JSON.stringify(mocks.control.preferences))
    const root = mount()
    expect(titles(root.view)).toEqual(['Folder A', 'Folder B', 'Root 2', 'Root 1'])
    fireEvent.click(root.view.getByRole('button', {name: '合集操作：Root 2'}))
    const menu = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[role="menu"]')
      expect(element).toBeTruthy()
      return element!
    })
    fireEvent.click(within(menu).getByRole('menuitem', {name: /收藏到文件夹/}))
    const dialog = await root.view.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', {name: /Folder B/}))
    await waitFor(() => expect(titles(root.view)).toEqual(['Folder A', 'Folder B', 'Root 1']))
    expect(mocks.control.preferences).toEqual(preferences)
    root.view.unmount()

    const folderA = mount('A')
    expect(titles(folderA.view)).toEqual(['Beta', 'Gamma', 'Alpha'])
    folderA.view.unmount()
    const folderB = mount('B')
    expect(titles(folderB.view)).toContain('Root 2')
    expect(titles(folderB.view).filter(title => title !== 'Root 2')).toEqual(['Two', 'One'])
    fireEvent.click(folderB.view.getByRole('button', {name: '合集操作：Root 2'}))
    const folderMenu = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[role="menu"]')
      expect(element).toBeTruthy()
      return element!
    })
    fireEvent.click(within(folderMenu).getByRole('menuitem', {name: /收藏到文件夹/}))
    const folderDialog = await folderB.view.findByRole('dialog')
    fireEvent.click(within(folderDialog).getByRole('button', {name: /默认收藏夹/}))
    await waitFor(() => expect(titles(folderB.view)).toEqual(['Two', 'One']))
    expect(mocks.control.preferences).toEqual(preferences)
    folderB.view.unmount()

    const finalRoot = mount()
    expect(titles(finalRoot.view)).toEqual(['Folder A', 'Folder B', 'Root 2', 'Root 1'])
    finalRoot.view.unmount()
    const finalA = mount('A')
    expect(titles(finalA.view)).toEqual(['Beta', 'Gamma', 'Alpha'])
    expect(mocks.control.writes).toHaveLength(0)
  })
})
