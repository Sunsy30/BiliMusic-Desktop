// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import {advanceAccountEpoch} from '../src/services/accountScope'
vi.mock('../src/features/library/useLinkedFolderRefresh', () => ({useLinkedFolderRefresh: () => ({})}))
import {accountQueryKey} from '../src/services/queryKeys'
vi.mock('../src/shared/useVisibleVideoPages', () => ({useVisibleVideoPages: () => ({ref: {current: null}, pages: [{}, {}]})}))
vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}))
vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe() {}
    disconnect() {}
    unobserve() {}
  }
)
const {LinkedFolderView} = await import('../src/features/library/LinkedFolderView')
const {useTrackActions} = await import('../src/features/library/trackActionStore')
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useTrackActions.setState({adding: null})
})
test('linked video retains only its own part ids when the virtual row is recycled', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(7600)
  const client = new QueryClient({defaultOptions: {queries: {staleTime: Infinity, retry: false, gcTime: Infinity}}})
  const videos = Array.from({length: 100}, (_, i) => ({bvid: 'BV' + i, title: 'Video ' + i}))
  function seed() {
    client.setQueryData(accountQueryKey('linked-bili-folder', 1), {refreshedAt: Date.now(), videos})
    for (const video of videos.slice(0, 2)) client.setQueryData(accountQueryKey('collection-parts', video.bvid), {...video, parts: [1, 2].map(cid => ({cid, title: 'Part ' + cid, page: cid, durationSeconds: 10}))})
  }
  seed()
  const tree = () => (
    <QueryClientProvider client={client}>
      <main data-virtual-scroll="">
        <LinkedFolderView playlist={{id: 'a', name: 'A', description: '', isSystem: false, trackCount: 100, biliFolderId: 1}} onUnlink={() => {}} />
      </main>
    </QueryClientProvider>
  )
  const v = render(tree())
  const scroll = v.container.firstElementChild!
  const go = (top: number) => {
    scroll.scrollTop = top
    fireEvent.scroll(scroll)
  }
  const open = (n: number) => fireEvent.click(scroll.querySelectorAll('.result-main')[n])
  const checks = () => scroll.querySelectorAll<HTMLInputElement>('.parts-list .track-select')
  const select = () => fireEvent.click(scroll.querySelector('[data-focus="video-parts-multiselect"]')!)
  open(0)
  select()
  fireEvent.click(checks()[1])
  expect(checks()[1].checked).toBe(true)
  go(3600)
  expect(scroll.querySelectorAll('.result-main').length).toBeLessThan(32)
  expect(scroll.querySelectorAll('.parts-list').length).toBe(0)
  go(0)
  expect(checks()[1]?.checked).toBe(true)
  fireEvent.click(document.querySelector('[aria-label="加入歌单"]')!)
  await waitFor(() => expect(useTrackActions.getState().adding?.items.map(x => x.kind === 'track' && x.track.id)).toEqual(['bilibili:BV0:2']))
  open(1)
  expect(checks().length).toBe(0)
  select()
  expect([...checks()].some(x => x.checked)).toBe(false)
  fireEvent.click(checks()[0])
  advanceAccountEpoch()
  seed()
  v.rerender(tree())
  expect(checks().length).toBe(0)
})
