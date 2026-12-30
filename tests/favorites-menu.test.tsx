// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import type {Track} from '../src/domain/track'
import {advanceAccountEpoch} from '../src/services/accountScope'
import {accountQueryKey} from '../src/services/queryKeys'

vi.mock('../src/services/desktopApi', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/desktopApi')>()),
  listPlaylistTracks: vi.fn(async () => []),
  listDownloads: vi.fn(async () => []),
  removeTrackFromPlaylist: vi.fn(async () => {}),
  toggleStoredFavorite: vi.fn(async () => false)
}))

vi.stubGlobal('matchMedia', (media: string) => ({media, matches: false, addEventListener() {}, removeEventListener() {}}))
class Observer {
  observe() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', Observer)
vi.stubGlobal('IntersectionObserver', Observer)

const {FAVORITES_PLAYLIST, removeTrackFromPlaylist, toggleStoredFavorite} = await import('../src/services/desktopApi')
const {LibraryView} = await import('../src/features/library/LibraryView')
const {TrackActionsHost} = await import('../src/features/library/TrackActions')
const {useTrackActions} = await import('../src/features/library/trackActionStore')
const {usePlayerStore} = await import('../src/features/player/playerStore')

const track: Track = {
  id: 'bilibili:BV1234567890:1',
  title: '测试歌曲',
  artist: '歌手',
  liked: true,
  durationSeconds: 180,
  partCount: 1,
  source: {provider: 'bilibili', bvid: 'BV1234567890', cid: 1, page: 1}
}
const client = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity, gcTime: Infinity}}})

function mount(playlist = FAVORITES_PLAYLIST) {
  client.setQueryData(accountQueryKey('library', 'saved', playlist.id), [track])
  client.setQueryData(accountQueryKey('list-preferences'), {preferences: [], dates: {}})
  render(
    <QueryClientProvider client={client}>
      <LibraryView playlist={{...playlist, trackCount: 1}} />
      <TrackActionsHost />
    </QueryClientProvider>
  )
  return screen.getByRole('button', {name: '歌曲操作'})
}

afterEach(() => {
  cleanup()
  useTrackActions.setState({menu: null, adding: null})
  usePlayerStore.setState({current: null, queue: []})
  client.clear()
  vi.clearAllMocks()
})

test('我喜欢的更多操作可取消喜欢，刷新列表并保留正在播放的歌曲', async () => {
  usePlayerStore.setState({current: track, queue: [track]})
  fireEvent.click(mount())
  expect(screen.queryAllByRole('menuitem', {name: '移出歌单'})).toHaveLength(0)
  fireEvent.click(screen.getByRole('menuitem', {name: '取消喜欢'}))
  await screen.findByText('还没有喜欢的歌曲')
  expect(removeTrackFromPlaylist).toHaveBeenCalledExactlyOnceWith(FAVORITES_PLAYLIST.id, track.id)
  expect(toggleStoredFavorite).not.toHaveBeenCalled()
  expect(usePlayerStore.getState().current).toMatchObject({id: track.id, liked: false})
  expect(usePlayerStore.getState().queue.map(item => item.id)).toEqual([track.id])
})

test('我喜欢的右键菜单取消失败后恢复红心，允许重试', async () => {
  vi.mocked(removeTrackFromPlaylist).mockRejectedValueOnce(new Error('写入失败'))
  const more = mount()
  fireEvent.contextMenu(more)
  fireEvent.click(screen.getByRole('menuitem', {name: '取消喜欢'}))
  await screen.findByText(/收藏失败，已恢复原状态/)
  expect(screen.getByRole('button', {name: '取消喜欢'}).getAttribute('aria-busy')).toBe('false')
  fireEvent.click(more)
  fireEvent.click(screen.getByRole('menuitem', {name: '取消喜欢'}))
  await waitFor(() => expect(removeTrackFromPlaylist).toHaveBeenCalledTimes(2))
})

test('取消喜欢期间重复点击不会再次写入，切换账号后旧结果不会修改新账号的播放状态', async () => {
  let finish!: () => void
  const pending = new Promise<void>(resolve => {
    finish = resolve
  })
  vi.mocked(removeTrackFromPlaylist).mockReturnValueOnce(pending)
  const more = mount()
  fireEvent.click(more)
  fireEvent.click(screen.getByRole('menuitem', {name: '取消喜欢'}))
  fireEvent.click(screen.getByRole('button', {name: '添加喜欢'}))
  expect(removeTrackFromPlaylist).toHaveBeenCalledTimes(1)
  expect(toggleStoredFavorite).not.toHaveBeenCalled()
  await act(async () => {
    advanceAccountEpoch()
    usePlayerStore.setState({current: track, queue: [track]})
    finish()
    await pending
  })
  expect(usePlayerStore.getState().current?.liked).toBe(true)
  expect(usePlayerStore.getState().queue[0]?.liked).toBe(true)
})

test('同名自建歌单中的已喜欢歌曲仍提供移出歌单', () => {
  fireEvent.click(mount({...FAVORITES_PLAYLIST, id: 'custom', isSystem: false}))
  expect(screen.queryAllByRole('menuitem', {name: '取消喜欢'})).toHaveLength(0)
  expect(screen.queryAllByRole('menuitem', {name: '移出歌单'})).toHaveLength(1)
})
