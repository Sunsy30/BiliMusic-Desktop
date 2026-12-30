// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import {StageContent} from '../src/shared/StageContent'
import {stageVisit} from '../src/shared/stageRestore'
import {accountQueryKey} from '../src/services/queryKeys'
import type {Track} from '../src/domain/track'
const api = vi.hoisted(() => ({reorderPlaylist: vi.fn(), getVideoParts: vi.fn(), chooseDownload: vi.fn()}))
vi.mock('../src/services/desktopApi', async original => ({...(await original<typeof import('../src/services/desktopApi')>()), ...api, inDesktopShell: true}))
vi.mock('../src/features/downloads/downloadRequest', () => ({chooseDownload: api.chooseDownload}))
vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}))
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
    unobserve() {}
  }
)
vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe() {}
    disconnect() {}
    unobserve() {}
  }
)
const {LibraryView} = await import('../src/features/library/LibraryView')
const {BatchTrackActions} = await import('../src/features/library/useTrackSelection')
const {LinkedSelectionActions} = await import('../src/features/library/LinkedSelectionActions')
const {CollectionDetail} = await import('../src/features/collections/CollectionDetail')
const {SearchView} = await import('../src/features/search/SearchView')
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return {promise, resolve}
}
const tracks: Track[] = ['a', 'b'].map(id => ({id, title: id, artist: 'artist', durationSeconds: 12, liked: false, source: {provider: 'bilibili', bvid: id, page: 1, cid: 1}}))
const client = new QueryClient({defaultOptions: {queries: {staleTime: Infinity, retry: false, gcTime: Infinity}}})
const tree = (active: boolean, children: React.ReactNode) => (
  <QueryClientProvider client={client}>
    <main data-virtual-scroll="">
      <StageContent active={active}>{children}</StageContent>
    </main>
  </QueryClientProvider>
)
afterEach(() => {
  cleanup()
  client.clear()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})
test('playlist draft survives lyrics cover, can cancel and can save once on return', async () => {
  HTMLElement.prototype.scrollIntoView = vi.fn()
  const playlist = {id: 'local', name: 'songs', description: '', trackCount: 2, isSystem: false}
  client.setQueryData(accountQueryKey('library', 'saved', playlist.id), tracks)
  client.setQueryData(accountQueryKey('list-preferences'), {preferences: [], dates: {}})
  const page = (active: boolean) => tree(active, <LibraryView playlist={playlist} />)
  const v = render(page(true))
  const order = () => [...v.container.querySelectorAll<HTMLElement>('[data-order-row]')].map(row => row.dataset.orderRow)
  function move() {
    fireEvent.click(v.getByLabelText('整理曲目'))
    expect(order()).toEqual(['a', 'b'])
    fireEvent.keyDown(v.container.querySelector('.order-drag-handle')!, {key: 'ArrowDown'})
    expect(order()).toEqual(['b', 'a'])
    v.rerender(page(false))
    v.rerender(page(true))
    expect(order()).toEqual(['b', 'a'])
    expect(api.reorderPlaylist).not.toHaveBeenCalled()
  }
  move()
  fireEvent.click(v.getByLabelText('取消整理'))
  move()
  await act(async () => fireEvent.click(v.getByLabelText('完成整理')))
  expect(api.reorderPlaylist).toHaveBeenCalledExactlyOnceWith('local', ['a', 'b'], ['b', 'a'])
})
for (const linked of [true, false])
  for (const late of [true, false])
    test('batch hidden, linked=' + linked + ', late=' + late, async () => {
      const choose = vi.fn()
      const pending = deferred()
      const next = deferred()
      const detail = {bvid: 'a', title: 'a', parts: [{cid: 1, page: 1, title: 'part', durationSeconds: 12}]}
      const resolve = vi
        .fn()
        .mockImplementationOnce(async () => {
          await pending.promise
          return {tracks, failed: 0}
        })
        .mockImplementationOnce(async () => {
          await next.promise
          return {tracks, failed: 0}
        })
      if (linked)
        api.getVideoParts
          .mockImplementationOnce(async () => {
            await pending.promise
            return detail
          })
          .mockImplementationOnce(async () => {
            await next.promise
            return detail
          })
      const selection = {selecting: true, selected: [{...tracks[0], resolveParts: true}], all: vi.fn(), exit: vi.fn(), forget: vi.fn()}
      const page = (active: boolean) => tree(active, linked ? <LinkedSelectionActions folderId={1} selection={selection} total={1} onFolderChanged={vi.fn()} onChoosePlaylist={choose} /> : <BatchTrackActions total={1} selection={selection} resolveTracks={resolve} onChoosePlaylist={choose} />)
      const v = render(page(true))
      const start = () => fireEvent.click(document.querySelector('[aria-label="加入歌单"]')!)
      const disabled = () => v.container.querySelector<HTMLButtonElement>('.track-selection-done')!.disabled
      start()
      expect(disabled()).toBe(true)
      v.rerender(page(false))
      if (!late) await act(async () => pending.resolve())
      v.rerender(page(true))
      expect(disabled()).toBe(false)
      start()
      if (late) await act(async () => pending.resolve())
      expect(choose).not.toHaveBeenCalled()
      expect(disabled()).toBe(true)
      await act(async () => next.resolve())
      expect(choose).toHaveBeenCalledTimes(1)
      expect(disabled()).toBe(false)
    })
test('creator visit restores seasons, focus, position and non-default video sort after unmount', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(5200)
  const item = {bvid: 'up:42', folderId: '', title: 'Creator', coverUrl: '', uploaderName: 'Creator'}
  client.setQueryData(['creator-profile', item.bvid], {data: {}})
  client.setQueryData(accountQueryKey('collections'), {items: [], folders: []})
  for (const sort of ['pubdate', 'click']) client.setQueryData(accountQueryKey('creator-catalog', 42, 'videos', '', sort), {pages: [{page: 1, data: {list: {vlist: []}}}], pageParams: [1]})
  client.setQueryData(accountQueryKey('creator-catalog', 42, 'seasons'), {pages: [{page: 1, data: {items_lists: {seasons_list: Array.from({length: 50}, (_, i) => ({meta: {season_id: i, name: 'Season ' + i, total: 2}}))}}}], pageParams: [1]})
  const visit = stageVisit()
  const open = vi.fn()
  const page = () => tree(true, <CollectionDetail item={item} visit={visit} onBack={vi.fn()} onOpenCollection={open} />)
  const v = render(page())
  fireEvent.click(v.getByLabelText('投稿排序').querySelector('[data-focus="creator-sort-click"]')!)
  fireEvent.click(v.getByText('合集'))
  const scroll = v.container.querySelector('main')!
  scroll.scrollTop = 1040
  fireEvent.scroll(scroll)
  const target = v.getByText('Season 11').closest('button')!
  target.focus()
  fireEvent.click(target)
  expect(open).toHaveBeenCalledTimes(1)
  visit.save({focus: target.dataset.focus})
  v.rerender(<div />)
  v.rerender(page())
  await waitFor(() => expect(document.activeElement?.textContent).toContain('Season 11'))
  expect(v.container.querySelector('main')!.scrollTop).toBe(1040)
  expect(visit.seasonPosition?.anchor?.key).toBe('10')
  fireEvent.click(v.getByText('全部投稿'))
  expect(v.getByText('最多播放').getAttribute('aria-pressed')).toBe('true')
})
test('search re-enables download and discards hidden request', async () => {
  const pending = deferred()
  api.getVideoParts.mockImplementationOnce(async () => {
    await pending.promise
    return {bvid: 'a', title: 'A', parts: [{cid: 1, page: 1, title: 'P', durationSeconds: 12}]}
  })
  client.setQueryData(accountQueryKey('bilibili-search', 'A'), {pages: [{items: [{bvid: 'a', title: 'A'}]}], pageParams: [1]})
  client.setQueryData(accountQueryKey('collections'), {items: [], folders: []})
  const page = (active: boolean) => tree(active, <SearchView query="A" active />)
  const v = render(page(true))
  const menu = () => {
    fireEvent.contextMenu(v.container.querySelector('.video-result-card')!)
    return v.getByText(/下载音频|下载全部分/).closest('button')!
  }
  fireEvent.click(menu())
  expect(api.getVideoParts).toHaveBeenCalledTimes(1)
  v.rerender(page(false))
  v.rerender(page(true))
  expect(menu().disabled).toBe(false)
  await act(async () => pending.resolve())
  expect(api.chooseDownload).not.toHaveBeenCalled()
})
