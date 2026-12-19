// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {cleanup, fireEvent, render, waitFor, within} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {ComponentProps} from 'react'
import type {Playlist} from '../src/domain/library'

const mocks = vi.hoisted(() => ({
  listDownloads: vi.fn<() => Promise<unknown[]>>(),
  runDownload: vi.fn(),
  saveLibraryTrack: vi.fn(),
  playFromList: vi.fn(),
  menuItems: [] as {track: unknown; actions?: {rowPrimary?: string; play?: () => void; removeDownload?: () => void}}[]
}))

vi.mock('../src/services/desktopApi', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/desktopApi')>()
  return {
    ...actual,
    listDownloads: mocks.listDownloads,
    runDownload: mocks.runDownload,
    saveLibraryTrack: mocks.saveLibraryTrack
  }
})

vi.mock('../src/features/player/playerStore', () => ({
  usePlayerStore: {
    getState: () => ({applyListPlayback: vi.fn(), playFromList: mocks.playFromList})
  }
}))

vi.mock('../src/features/library/TrackMenuButton', () => ({
  TrackMenuButton: (props: {track: unknown; actions?: {rowPrimary?: string; play?: () => void; removeDownload?: () => void}}) => {
    mocks.menuItems.push(props)
    return null
  }
}))
vi.mock('../src/features/settings/DiagnosticsSettings', () => ({DiagnosticsViewer: () => null}))
vi.mock('../src/features/collections/CreatorsView', () => ({CreatorsView: () => null}))
vi.mock('../src/features/collections/CollectionsView', () => ({CollectionsView: () => null}))
vi.mock('../src/features/library/PlaylistEntry', () => ({
  PlaylistEntry: ({playlist}: {readonly playlist: Playlist}) => <button type="button">{playlist.name}</button>
}))
vi.mock('../src/features/library/ImportFavorites', () => ({ImportPlaylistButton: () => null}))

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

const {DownloadsView} = await import('../src/features/downloads/DownloadsView')
const {PlaylistsView} = await import('../src/features/library/PlaylistsView')
const {useDownloadRequest} = await import('../src/features/downloads/downloadRequest')

function queryClient() {
  return new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
}

afterEach(() => {
  cleanup()
  mocks.listDownloads.mockReset()
  mocks.runDownload.mockReset()
  mocks.saveLibraryTrack.mockReset()
  mocks.playFromList.mockReset()
  mocks.menuItems.length = 0
  useDownloadRequest.setState({request: null})
})

describe('R37 list states', () => {
  test('download read failure offers a list-only retry without queueing a download', async () => {
    mocks.listDownloads.mockRejectedValueOnce(new Error('下载列表读取失败，请稍后重试'))
    mocks.listDownloads.mockResolvedValueOnce([])
    const client = queryClient()
    const view = render(
      <QueryClientProvider client={client}>
        <DownloadsView />
      </QueryClientProvider>
    )
    const alert = await view.findByRole('alert')
    expect(alert.textContent).toContain('下载列表读取失败')
    const retry = within(alert).getByRole('button', {name: '重试'})
    expect(retry.className).toContain('ui-btn')
    await waitFor(() => expect(mocks.listDownloads).toHaveBeenCalledTimes(1))
    expect(client.getQueryCache().getAll()[0]?.queryKey[1]).toEqual({accountSession: 0})
    fireEvent.click(retry)
    await waitFor(() => expect(mocks.listDownloads).toHaveBeenCalledTimes(2))
    await view.findByText('还没有下载')
    expect(view.queryByRole('alert')).toBeNull()
    expect(useDownloadRequest.getState().request).toBeNull()
    expect(mocks.runDownload).not.toHaveBeenCalled()
    expect(mocks.saveLibraryTrack).not.toHaveBeenCalled()
    expect(mocks.playFromList).not.toHaveBeenCalled()
    client.clear()
  })

  test('completed download menus keep play because the row itself does not play', async () => {
    const track = {
      id: 'bilibili:BV1test:11',
      source: {provider: 'bilibili', bvid: 'BV1test', cid: 11, page: 1},
      title: '测试歌曲',
      durationSeconds: 200,
      liked: false
    }
    mocks.listDownloads.mockResolvedValueOnce([{id: 'download-1', trackId: track.id, track, status: 'completed', receivedBytes: 100, totalBytes: 100, targetPath: '/music/song.m4a'}])
    const client = queryClient()
    const view = render(
      <QueryClientProvider client={client}>
        <DownloadsView />
      </QueryClientProvider>
    )
    await waitFor(() => expect(mocks.menuItems.length).toBeGreaterThan(0))
    const item = mocks.menuItems.at(-1)!
    expect(item.actions?.rowPrimary).toBe('none')
    expect(typeof item.actions?.play).toBe('function')
    expect(typeof item.actions?.removeDownload).toBe('function')
    view.unmount()
    client.clear()
  })

  test('playlist loading, empty, populated and error states render distinct feedback', async () => {
    const base = {
      onOpen: vi.fn(),
      onRemoved: vi.fn(),
      onCreate: vi.fn(),
      onImport: vi.fn(),
      onCollectionOpen: vi.fn(),
      onOpenFolder: vi.fn(),
      onOpenCreatorFolder: vi.fn(),
      onSectionChange: vi.fn()
    }
    const load = (props: Partial<ComponentProps<typeof PlaylistsView>>) => {
      const client = queryClient()
      const rendered = render(
        <QueryClientProvider client={client}>
          <PlaylistsView playlists={[]} loading={false} section="playlists" {...base} {...props} />
        </QueryClientProvider>
      )
      return {...rendered, client}
    }

    const loading = load({loading: true})
    expect(loading.getByRole('status', {name: '正在读取歌单'})).toBeTruthy()
    expect(loading.container.querySelector('.collection-empty')).toBeNull()
    loading.unmount()
    loading.client.clear()

    const empty = load({playlists: []})
    expect(empty.getByText('还没有歌单，点击右上角新建或导入。')).toBeTruthy()
    expect(empty.container.querySelector('.collection-empty')).toBeTruthy()
    expect(empty.queryByRole('alert')).toBeNull()
    empty.unmount()
    empty.client.clear()

    const populated = load({playlists: [{id: 'local', name: '通勤歌单', description: '', trackCount: 2, isSystem: false}]})
    expect(populated.getByRole('button', {name: '通勤歌单'})).toBeTruthy()
    expect(populated.container.querySelector('.collection-empty')).toBeNull()
    populated.unmount()
    populated.client.clear()

    const retry = vi.fn()
    const failed = load({playlists: [], error: new Error('歌单读取失败，请稍后重试'), retrying: true, onRetry: retry})
    const alert = failed.getByRole('alert')
    expect(alert.textContent).toContain('歌单读取失败')
    expect(failed.container.querySelector('.collection-empty')).toBeNull()
    const retryButton = within(alert).getByRole('button', {name: '正在重试…'})
    expect((retryButton as HTMLButtonElement).disabled).toBe(true)
    failed.unmount()
    failed.client.clear()

    const failedReady = load({playlists: [], error: new Error('歌单读取失败，请稍后重试'), onRetry: retry})
    fireEvent.click(within(failedReady.getByRole('alert')).getByRole('button', {name: '重试'}))
    expect(retry).toHaveBeenCalledTimes(1)
    failedReady.unmount()
    failedReady.client.clear()
  })

  test('hub wiring passes playlist query failure and retry, and download retry stays account-scoped', () => {
    const app = readFileSync('src/app/App.tsx', 'utf8')
    const downloadsView = readFileSync('src/features/downloads/DownloadsView.tsx', 'utf8')
    expect(app).toContain('playlists={playlists.data ?? []}')
    expect(app).toContain('error={playlists.error}')
    expect(app).toContain('onRetry={() => void playlists.refetch()}')
    expect(downloadsView).toContain('epoch !== accountEpoch()')
    expect(downloadsView).toContain('void downloads.refetch()')
    expect(downloadsView).not.toContain('${detail ? `')
  })
})
