// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {isLocalTrack, type Track} from '../src/domain/track'
import {advanceAccountEpoch} from '../src/services/accountScope'
import {readLocalTracks} from '../src/services/localMusic'
import {LocalMusicView} from '../src/features/library/LocalMusicView'
import {LocalMusicDialogs} from '../src/features/library/LocalMusicDialogs'
import {importMusic, useLocalMusic} from '../src/features/library/localMusicState'
import {chooseTrackPlaylist, useTrackActions} from '../src/features/library/trackActionStore'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  stop: vi.fn(),
  play: vi.fn(),
  listen: vi.fn(),
  current: null as Track | null
}))
vi.mock('@tauri-apps/api/core', async importOriginal => ({...(await importOriginal<typeof import('@tauri-apps/api/core')>()), invoke: mocks.invoke}))
vi.mock('@tauri-apps/api/event', () => ({listen: mocks.listen}))
vi.mock('../src/features/player/playerStore', () => ({
  logicalPlaybackIdentity: () => 1,
  playbackIntent: () => 1,
  usePlayerStore: Object.assign((select: (s: {current: Track | null}) => unknown) => select(mocks), {getState: () => ({current: mocks.current, queue: [], playFromList: mocks.play})})
}))
function row(i: number) {
  const id = 'local:music:12345678-0000-0000-0000-' + String(i).padStart(12, '0')
  return {id, bvid: id, cid: 1, page: 1, title: '音乐 ' + i, artist: '歌手', durationSeconds: 180, liked: false}
}
let size = 3
const playlist = {id: 'mix', name: '通勤', count: 2}
const request = (command: string, args: Record<string, unknown>) => {
  if (command === 'account_session') return 'session'
  if (command === 'local_music_summary') return {total: size, playlists: [playlist]}
  if (command === 'local_music_tracks') {
    const offset = Number(args.offset)
    return Array.from({length: Math.min(Number(args.limit), (args.playlistId ? 2 : size) - offset)}, (_, i) => row(offset + i))
  }
  if (command === 'local_music_import') return {cancelled: false, imported: 3, duplicates: 1, failed: 2}
  return null
}
beforeEach(() => {
  size = 3
  mocks.invoke.mockImplementation(request)
  mocks.listen.mockResolvedValue(mocks.stop)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    }
  )
  vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}))
  vi.stubGlobal('scrollTo', vi.fn())
})
afterEach(() => {
  cleanup()
  useLocalMusic.setState({revision: 0, action: undefined, importing: false, notice: ''})
  mocks.current = null
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
function show(large = false) {
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}}})
  return render(
    <QueryClientProvider client={client}>
      <LocalMusicView large={large} />
      <LocalMusicDialogs lyrics={() => null} />
    </QueryClientProvider>
  )
}
async function click(id: string) {
  const button = await waitFor(() => {
    const node = document.querySelector<HTMLButtonElement>('[data-focus="local-' + id + '"]')
    if (!node || node.disabled) throw new Error('Unavailable ' + id)
    return node
  })
  fireEvent.click(button)
}
function deferImport() {
  let finish!: (result: unknown) => void
  const pending = new Promise(resolve => {
    finish = resolve
  })
  mocks.invoke.mockImplementation((cmd, args) => (cmd === 'local_music_import' ? pending : request(cmd, args)))
  return finish
}
test('loads beyond 10k with bounded IPC calls, early rows and logarithmic snapshots', async () => {
  size = 12021
  const pages: number[] = []
  const tracks = await readLocalTracks(null, new AbortController().signal, rows => pages.push(rows.length))
  expect(tracks.length).toBe(size)
  expect(tracks.at(-1)?.id).toBe(row(size - 1).id)
  expect(tracks.every(isLocalTrack)).toBe(true)
  expect(pages[0]).toBe(80)
  expect(pages.length).toBeLessThan(10)
  for (const [cmd, args] of mocks.invoke.mock.calls)
    if (cmd === 'local_music_tracks') {
      expect(args.expectedAccountSession).toBe('session')
      expect(args.limit).toBeLessThanOrEqual(500)
    }
})
test('a stale session stops paging and cannot publish a previous picker result', async () => {
  size = 1000
  const preview = vi.fn(() => advanceAccountEpoch())
  await expect(readLocalTracks(null, new AbortController().signal, preview)).rejects.toThrow('ACCOUNT_SESSION_EXPIRED')
  expect(preview).toHaveBeenCalledTimes(1)
  show()
  const finish = deferImport()
  const onImported = vi.fn()
  await act(async () => {
    const pending = importMusic(true, onImported)
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('local_music_import', expect.anything(), undefined))
    advanceAccountEpoch()
    finish({imported: 999})
    await pending
  })
  expect(onImported).not.toHaveBeenCalled()
  expect(useLocalMusic.getState().notice).toBe('')
  expect(mocks.stop).toHaveBeenCalledTimes(1)
})
test.each([false, true])('multi-file and directory imports use the system picker with no app selection limit, folder=%s', async directory => {
  show(directory)
  await click('lists')
  await click('list-mix')
  await click('import')
  await click(directory ? 'directory' : 'files')
  await screen.findByText('已导入 3 首 · 跳过重复 1 首 · 失败 2 首')
  expect(screen.getByLabelText('切换本地歌单').textContent).toBe('全部歌曲')
  expect(useLocalMusic.getState().revision).toBe(1)
  expect(mocks.invoke).toHaveBeenCalledWith('local_music_import', {expectedAccountSession: 'session', directory}, undefined)
  expect(mocks.stop).toHaveBeenCalledTimes(1)
})

const emptyImports = [
  {name: 'cancel folder', directory: true, inPlaylist: true, cancelled: true, duplicates: 0, failed: 0, notice: ''},
  {name: 'cancel files', directory: false, inPlaylist: false, cancelled: true, duplicates: 0, failed: 0, notice: ''},
  {name: 'duplicates only', directory: false, inPlaylist: true, cancelled: false, duplicates: 2, failed: 0, notice: '已导入 0 首 · 跳过重复 2 首'},
  {name: 'empty folder', directory: true, inPlaylist: true, cancelled: false, duplicates: 0, failed: 0, notice: '已导入 0 首'},
  {name: 'all failed', directory: true, inPlaylist: true, cancelled: false, duplicates: 0, failed: 2, notice: '已导入 0 首 · 失败 2 首'}
]
test.each(emptyImports.flatMap(item => [false, true].map(large => ({...item, large}))))('$name keeps the playlist, filter and selection (large=$large)', async ({large, directory, inPlaylist, cancelled, duplicates, failed, notice}) => {
  show(large)
  if (inPlaylist) {
    await click('lists')
    await click('list-mix')
  }
  await click('search')
  fireEvent.change(screen.getByRole('searchbox'), {target: {value: '音乐 1'}})
  await click('select')
  await click('track-' + row(1).id)
  const reads = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'local_music_tracks').length
  const before = reads()
  const finish = deferImport()
  await click('import')
  await click(directory ? 'directory' : 'files')
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('local_music_import', {expectedAccountSession: 'session', directory}, undefined))
  expect(screen.getByLabelText('切换本地歌单').textContent).toBe(inPlaylist ? playlist.name : '全部歌曲')
  await act(async () => finish({cancelled, imported: 0, duplicates, failed}))
  expect(mocks.stop).toHaveBeenCalledTimes(1)
  expect(useLocalMusic.getState()).toMatchObject({importing: false, notice})
  expect(screen.getByLabelText('切换本地歌单').textContent).toBe(inPlaylist ? playlist.name : '全部歌曲')
  expect(document.querySelector('.local-row[data-selected] strong')?.textContent).toBe('音乐 1')
  expect(reads()).toBe(before)
  await click('exit')
  expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('音乐 1')
})

test('finishing an import respects a newer playlist choice', async () => {
  show()
  const finish = deferImport()
  await click('import')
  await click('directory')
  await click('lists')
  await click('list-mix')
  await act(async () => finish({cancelled: false, imported: 1, duplicates: 0, failed: 0}))
  await screen.findByText('已导入 1 首')
  expect(screen.getByLabelText('切换本地歌单').textContent).toBe(playlist.name)
  expect(useLocalMusic.getState().revision).toBe(1)
})

test('an import error still refreshes songs committed by earlier batches', async () => {
  show()
  await screen.findByText('音乐 0')
  mocks.invoke.mockImplementation((cmd, args) => {
    if (cmd !== 'local_music_import') return request(cmd, args)
    size++
    throw new Error('import interrupted')
  })
  await click('import')
  await click('files')
  await screen.findByText('音乐 3')
  expect(useLocalMusic.getState().importing).toBe(false)
  expect(useLocalMusic.getState().notice).not.toBe('')
})

test('multi-select creates a local playlist atomically and does not touch cloud playlists', async () => {
  show()
  await click('select')
  await click('all')
  await click('to-list')
  await click('new')
  fireEvent.change(await screen.findByLabelText('歌单名称'), {target: {value: '  出发  '}})
  await click('confirm')
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('local_music_create_playlist', {expectedAccountSession: 'session', name: '出发', trackIds: [0, 1, 2].map(i => row(i).id)}, undefined))
  expect(useTrackActions.getState().adding).toBeNull()
})
test('playlist playback uses all rows and removal only unlinks the membership', async () => {
  show(true)
  await click('lists')
  await click('list-mix')
  await click('play')
  expect(mocks.play.mock.calls[0]?.[0]?.length).toBe(2)
  expect(mocks.play.mock.calls[0]?.[2]).toEqual({kind: 'playlist', title: '通勤'})
  await click('more-' + row(0).id)
  await click('remove')
  expect(screen.getByText(/全部歌曲和其他歌单不受影响/)).toBeTruthy()
  await click('confirm')
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('local_music_remove_tracks', {expectedAccountSession: 'session', playlistId: 'mix', trackIds: [row(0).id]}, undefined))
})
test('adding from the player routes local tracks exclusively to local lists and rejects mixed input', async () => {
  const [track] = await readLocalTracks(null, new AbortController().signal, () => {})
  chooseTrackPlaylist([track, {...track, id: 'online', source: {...track.source, provider: 'bilibili'}}])
  expect(useLocalMusic.getState().action).toBeUndefined()
  expect(useTrackActions.getState().adding).toBeNull()
  chooseTrackPlaylist([track])
  expect(useLocalMusic.getState().action).toEqual({kind: 'add', ids: [track.id]})
  expect(useTrackActions.getState().adding).toBeNull()
})

test('local rows preserve desktop text double-click, direct cover activation and keyboard playback', async () => {
  show()
  const title = await screen.findByText('音乐 0')
  fireEvent.click(title, {detail: 1})
  expect(mocks.play).not.toHaveBeenCalled()
  fireEvent.click(title, {detail: 2})
  fireEvent.click(document.querySelector('.local-song .artwork')!, {detail: 1})
  await click('track-' + row(1).id)
  expect(mocks.play.mock.calls.map(call => call[1])).toEqual([row(0).id, row(0).id, row(1).id])
})
test('removing the current track from the root explains the effect and blocks file removal', async () => {
  const [track] = await readLocalTracks(null, new AbortController().signal, () => {})
  mocks.current = track
  show()
  await click('more-' + track.id)
  await click('remove')
  expect(screen.getByText(/原文件会保留/)).toBeTruthy()
  await click('confirm')
  await screen.findByText(/请先切换到其他歌曲/)
  expect(mocks.invoke.mock.calls.some(([name]) => name === 'local_music_remove_tracks')).toBe(false)
})
test('background artwork enrichment updates the row while retaining the selection', async () => {
  const [track] = await readLocalTracks(null, new AbortController().signal, () => {})
  show()
  await click('select')
  await click('track-' + track.id)
  act(() => {
    window.dispatchEvent(new CustomEvent('bilimusic-local-music-updated', {detail: {...track, coverUrl: 'https://example.com/cover.jpg'}}))
  })
  await waitFor(() => expect(document.querySelector('.local-row[data-selected] img')?.getAttribute('src')).toBe('https://example.com/cover.jpg'))
  expect(document.querySelector('[data-focus="local-to-list"]')?.hasAttribute('disabled')).toBe(false)
})
