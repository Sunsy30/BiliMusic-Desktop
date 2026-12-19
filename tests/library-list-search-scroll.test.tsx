// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {cleanup, fireEvent, render, within, type RenderResult} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import type {Playlist} from '../src/domain/library'
import type {Track} from '../src/domain/track'
import {advanceAccountEpoch} from '../src/services/accountScope'
import {accountQueryKey} from '../src/services/queryKeys'

type VirtualizerRange = {startIndex: number; endIndex: number}
type VirtualizerOptions = {count: number; estimateSize: () => number; getItemKey: (index: number) => string; scrollMargin?: number}

vi.mock('@tanstack/react-virtual', () => ({
  defaultRangeExtractor: (range: VirtualizerRange) => Array.from({length: range.endIndex - range.startIndex + 1}, (_, index) => range.startIndex + index),
  useVirtualizer: (options: VirtualizerOptions) => {
    const count = options.count
    const size = options.estimateSize()
    const margin = options.scrollMargin ?? 0
    const items = Array.from({length: count}, (_, index) => {
      const start = margin + index * size
      return {index, key: options.getItemKey(index), start, end: start + size, size}
    })
    return {
      getVirtualItems: () => items,
      getTotalSize: () => margin + count * size,
      measurementsCache: items,
      range: {startIndex: 0, endIndex: Math.max(0, count - 1)},
      scrollToIndex: () => {},
      measureElement: () => {},
      getVirtualItemForOffset: (offset: number) => items[Math.max(0, Math.min(items.length - 1, Math.floor((offset - margin) / size)))] || undefined,
      shouldAdjustScrollPositionOnItemSizeChange: undefined
    }
  }
}))

const mediaQuery = (media: string): MediaQueryList => ({
  media,
  matches: media === '(prefers-reduced-motion: reduce)',
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false
})
vi.stubGlobal('matchMedia', mediaQuery)
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe(_target: Element): void {}
    disconnect(): void {}
  }
)
vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe(_target: Element): void {}
    disconnect(): void {}
  }
)

const {LibraryView} = await import('../src/features/library/LibraryView')

const client = new QueryClient({defaultOptions: {queries: {staleTime: Infinity, retry: false, gcTime: Infinity}}})
const tracks: Track[] = Array.from({length: 80}, (_, index) => ({
  id: `row-${index}`,
  title: ['一路向北', '晴天', '夜曲', '稻香'][index % 4] + ' · ' + (index + 1),
  artist: '周杰伦',
  durationSeconds: 190,
  liked: false,
  partCount: 1,
  source: {provider: 'bilibili', bvid: 'BV' + String(index).padStart(10, '0'), cid: index + 1, page: 1}
}))

function mount(playlist: Playlist, rows: Track[] = tracks) {
  client.setQueryData(accountQueryKey('library', 'saved', playlist.id), rows)
  client.setQueryData(accountQueryKey('list-preferences'), {preferences: [], dates: {}})
  const scroller = document.body.appendChild(document.createElement('main'))
  scroller.className = 'stage-scroll'
  scroller.style.overflowY = 'auto'
  Object.defineProperty(scroller, 'scrollTop', {configurable: true, writable: true, value: 0})
  const view = render(
    <QueryClientProvider client={client}>
      <LibraryView playlist={playlist} />
    </QueryClientProvider>,
    {container: scroller}
  )
  return {view, scroller}
}

function scrollTo(scroller: HTMLElement, top: number) {
  scroller.scrollTop = top
  fireEvent.scroll(scroller)
}

function settle(): Promise<void> {
  return new Promise(resolve => window.requestAnimationFrame(() => resolve()))
}

function toolbar(view: RenderResult): HTMLElement {
  const element = view.container.querySelector<HTMLElement>('.playlist-sticky-toolbar')
  if (!element) throw new Error('missing playlist sticky toolbar')
  return element
}

function openSearch(view: RenderResult): HTMLElement {
  fireEvent.click(within(toolbar(view)).getByRole('button', {name: '搜索列表中的音乐'}))
  return view.getByRole('searchbox')
}

function rows(view: RenderResult): NodeListOf<Element> {
  return view.container.querySelectorAll('article.library-track')
}

afterEach(async () => {
  await settle()
  cleanup()
  client.clear()
  for (const node of document.querySelectorAll('main.stage-scroll')) node.remove()
})

test('playlist search clears, cancels and closes by restoring the unfiltered scroll anchor', async () => {
  const playlist: Playlist = {id: 'local', name: '通勤歌单', description: '', trackCount: 80, isSystem: false}
  const {view, scroller} = mount(playlist)
  expect(rows(view).length).toBe(80)
  scrollTo(scroller, 2297)

  let search = openSearch(view)
  expect(scroller.scrollTop).toBe(2297)
  fireEvent.keyDown(search, {key: 'Escape'})
  await settle()
  expect(view.queryByRole('searchbox')).toBeNull()
  expect(scroller.scrollTop).toBe(2297)

  search = openSearch(view)
  fireEvent.change(search, {target: {value: '一路'}})
  expect(rows(view).length).toBe(20)
  expect(scroller.scrollTop).toBe(0)
  scrollTo(scroller, 351)
  fireEvent.keyDown(search, {key: 'Escape'})
  await settle()
  expect(view.queryByRole('searchbox')).toBeNull()
  expect(rows(view).length).toBe(80)
  expect(scroller.scrollTop).toBe(2297)

  scrollTo(scroller, 1800)
  search = openSearch(view)
  fireEvent.change(search, {target: {value: '一路'}})
  expect(scroller.scrollTop).toBe(0)
  scrollTo(scroller, 351)
  fireEvent.change(search, {target: {value: ''}})
  expect(view.getByRole('searchbox')).toBe(search)
  expect(rows(view).length).toBe(80)
  expect(scroller.scrollTop).toBe(1800)

  scrollTo(scroller, 2000)
  fireEvent.change(search, {target: {value: '一路'}})
  expect(scroller.scrollTop).toBe(0)
  scrollTo(scroller, 351)
  fireEvent.click(view.getByRole('button', {name: '关闭列表搜索'}))
  await settle()
  expect(view.queryByRole('searchbox')).toBeNull()
  expect(scroller.scrollTop).toBe(2000)
})

test('liked search restore does not override later scroll, multi-select, list switch or account switch', async () => {
  const playlist: Playlist = {id: 'system:favorites', name: '我喜欢', description: '', isSystem: true, trackCount: 80}
  const {view, scroller} = mount(playlist)
  scrollTo(scroller, 2518)
  const search = openSearch(view)
  fireEvent.change(search, {target: {value: '一路'}})
  expect(scroller.scrollTop).toBe(0)
  scrollTo(scroller, 580)
  fireEvent.keyDown(search, {key: 'Escape'})
  await settle()
  expect(scroller.scrollTop).toBe(2518)

  scrollTo(scroller, 1200)
  const toolbarRegion = within(toolbar(view))
  fireEvent.click(toolbarRegion.getByRole('button', {name: '多选'}))
  expect(toolbarRegion.getByRole('button', {name: '完成'})).toBeTruthy()
  fireEvent.click(toolbarRegion.getByRole('button', {name: '完成'}))
  expect(scroller.scrollTop).toBe(1200)

  scrollTo(scroller, 2297)
  let activeSearch = openSearch(view)
  fireEvent.change(activeSearch, {target: {value: '一路'}})
  expect(scroller.scrollTop).toBe(0)
  scrollTo(scroller, 351)
  const other: Playlist = {id: 'other-list', name: '另一个歌单', description: '', trackCount: 80, isSystem: false}
  const otherTracks = tracks.map(track => ({...track, id: `other-${track.id}`}))
  client.setQueryData(accountQueryKey('library', 'saved', other.id), otherTracks)
  view.rerender(
    <QueryClientProvider client={client}>
      <LibraryView playlist={other} />
    </QueryClientProvider>
  )
  expect(view.queryByRole('searchbox')).toBeNull()
  expect(rows(view).length).toBe(80)
  expect(scroller.scrollTop).toBe(351)
  expect(view.container.querySelector('article[data-row-id]')?.getAttribute('data-row-id')).toBe('other-row-0')

  scrollTo(scroller, 1800)
  activeSearch = openSearch(view)
  fireEvent.change(activeSearch, {target: {value: '一路'}})
  expect(scroller.scrollTop).toBe(0)
  scrollTo(scroller, 580)
  advanceAccountEpoch()
  const accountTracks = tracks.map(track => ({...track, id: `account-${track.id}`}))
  client.setQueryData(accountQueryKey('library', 'saved', other.id), accountTracks)
  client.setQueryData(accountQueryKey('list-preferences'), {preferences: [], dates: {}})
  view.rerender(
    <QueryClientProvider client={client}>
      <LibraryView playlist={other} />
    </QueryClientProvider>
  )
  expect(view.queryByRole('searchbox')).toBeNull()
  expect(rows(view).length).toBe(80)
  expect(scroller.scrollTop).toBe(580)
  expect(view.container.querySelector('article[data-row-id]')?.getAttribute('data-row-id')).toBe('account-row-0')
})
