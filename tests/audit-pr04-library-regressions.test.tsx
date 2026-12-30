// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import type {BiliVideoParts} from '../src/domain/bilibili'
import type {DownloadRecord} from '../src/domain/downloads'
import {seasonVideoRow} from '../src/domain/videoMetadata'
import type {Collection, CollectionFolder} from '../src/services/collections'
import type {ListPreference} from '../src/services/listOrdering'
import {accountQueryKey} from '../src/services/queryKeys'

const mocks = vi.hoisted(() => ({
  preferences: [] as ListPreference[],
  dates: {} as Record<string, number>,
  playCounts: {} as Record<string, number>,
  collections: {folders: [] as CollectionFolder[], items: [] as Collection[]},
  downloads: [] as DownloadRecord[],
  chooseDownload: vi.fn(),
  getVideoParts: vi.fn(async (bvid: string): Promise<BiliVideoParts> => ({
    bvid,
    aid: 100,
    title: '多 P 合集视频',
    coverUrl: '',
    uploaderId: 7,
    uploaderName: 'UP 主',
    parts: [
      {cid: 101, page: 1, title: '第一 P', durationSeconds: 120, coverUrl: ''},
      {cid: 102, page: 2, title: '第二 P', durationSeconds: 130, coverUrl: ''},
      {cid: 103, page: 3, title: '第三 P', durationSeconds: 140, coverUrl: ''}
    ]
  }))
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => {
    if (command === 'account_session') return 'session-pr04'
    if (command === 'list_preferences') return {preferences: mocks.preferences, dates: mocks.dates, playCounts: mocks.playCounts}
    if (command === 'list_collections') return mocks.collections
    if (command === 'list_downloads') return mocks.downloads
    if (command === 'content_visibility_list') return []
    return []
  }),
  isTauri: () => true,
  Channel: class {
    onmessage = null
  }
}))

vi.mock('../src/services/desktopApi', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/desktopApi')>()
  return {
    ...actual,
    inDesktopShell: true,
    getVideoParts: mocks.getVideoParts,
    listDownloads: vi.fn(async () => mocks.downloads),
    listPlaylists: vi.fn(async () => [])
  }
})

vi.mock('../src/services/collections', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/collections')>()
  return {
    ...actual,
    listCollections: vi.fn(async () => mocks.collections)
  }
})

vi.mock('../src/features/downloads/downloadRequest', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/features/downloads/downloadRequest')>()
  return {
    ...actual,
    chooseDownload: mocks.chooseDownload
  }
})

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

const {prepareDownloadSelection} = await import('../src/features/downloads/downloadSelection')
const {useContentVisibility} = await import('../src/services/contentVisibility')
const {VideoPartsList} = await import('../src/features/library/VideoPartsList')
const {TrackActionsHost} = await import('../src/features/library/TrackActions')
const {useTrackActions} = await import('../src/features/library/trackActionStore')
const {LargeLibrary} = await import('../src/large-screen/Library')
const {toTrack} = await import('../src/services/collectionTrack')

beforeEach(() => {
  mocks.preferences = []
  mocks.dates = {}
  mocks.playCounts = {}
  mocks.collections = {folders: [], items: []}
  mocks.downloads = []
  mocks.chooseDownload.mockClear()
  mocks.getVideoParts.mockClear()
  useTrackActions.setState({menu: null, adding: null})
  useContentVisibility.setState({session: 'session-pr04', rules: []})
})

afterEach(() => {
  cleanup()
  useTrackActions.setState({menu: null, adding: null})
})

describe('PR-04 R-BUG-5 & R-BUG-16 端到端回归', () => {
  test('seasonVideoRow 多 P 卡片经 prepareDownloadSelection 展开全部分 P 并过滤隐藏分 P', async () => {
    const row = seasonVideoRow(
      {
        bvid: 'BV1multi001',
        aid: 100,
        cid: 101,
        title: '多 P 合集视频',
        coverUrl: '',
        durationSeconds: 120,
        parts: [
          {cid: 101, page: 1, title: '第一 P', durationSeconds: 120, coverUrl: ''},
          {cid: 102, page: 2, title: '第二 P', durationSeconds: 130, coverUrl: ''},
          {cid: 103, page: 3, title: '第三 P', durationSeconds: 140, coverUrl: ''}
        ]
      },
      {id: 2, uploaderId: 7, uploaderName: 'UP 主', title: '测试合集', coverUrl: ''}
    )
    expect(row.partCount).toBe(3)
    expect(row.resolveParts).toBe(true)

    useContentVisibility.setState({
      session: 'session-pr04',
      rules: [{scope: 'video:BV1multi001', target: 'cid:101', hidden: true}]
    })

    const result = await prepareDownloadSelection([row], 'season:7:2')
    expect(result?.failed).toBe(0)
    expect(result?.tracks.map(track => track.source.cid)).toEqual([102, 103])
  })

  test('VideoPartsList 多 P 合集卡片隐藏编辑入口、不误匹配 P1 下载记录，下载展开全部未隐藏分 P', async () => {
    const detail = await mocks.getVideoParts('BV1multi002')
    mocks.getVideoParts.mockClear()
    const expanded = detail.parts.map(part => toTrack(detail, part))
    const card = seasonVideoRow(
      {
        bvid: 'BV1multi002',
        aid: 100,
        cid: 101,
        title: '多 P 合集视频',
        coverUrl: '',
        durationSeconds: 120,
        parts: detail.parts
      },
      {id: 2, uploaderId: 7, uploaderName: 'UP 主', title: '测试合集', coverUrl: ''}
    )
    mocks.downloads = [
      {
        id: 'dl-part-1',
        trackId: expanded[0].id,
        targetPath: '/tmp/part1.m4a',
        status: 'completed',
        receivedBytes: 100,
        totalBytes: 100,
        track: expanded[0]
      }
    ]
    useContentVisibility.setState({
      session: 'session-pr04',
      rules: [{scope: 'video:BV1multi002', target: 'cid:102', hidden: true}]
    })

    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
    client.setQueryData(accountQueryKey('collections'), {folders: [], items: [{bvid: 'season:7:2', folderId: '', title: '测试合集', coverUrl: '', uploaderName: 'UP 主'}]})
    render(
      <QueryClientProvider client={client}>
        <VideoPartsList videoCollection tracks={[card]} playbackTracks={expanded} queueSource={{kind: 'season', title: '测试合集', collectionRef: 'season:7:2'}} probeVideoPages={false} />
        <TrackActionsHost />
      </QueryClientProvider>
    )

    fireEvent.click(screen.getByTitle('更多操作'))
    const menu = await screen.findByRole('menu', {name: '歌曲操作'})
    expect(within(menu).queryByRole('menuitem', {name: '编辑歌曲信息'})).toBeNull()
    expect(within(menu).queryByRole('menuitem', {name: '删除文件'})).toBeNull()
    fireEvent.click(within(menu).getByRole('menuitem', {name: '下载歌曲'}))

    await waitFor(() => expect(mocks.chooseDownload).toHaveBeenCalledTimes(1))
    expect(mocks.chooseDownload.mock.calls[0][0].map((item: {source: {cid: number}}) => item.source.cid)).toEqual([101, 103])
    client.clear()
  })

  test('大屏 LargeLibrary 在根目录与子目录分别遵循 R38 目录独立排序规则 (R-BUG-16)', async () => {
    mocks.collections = {
      folders: [{id: 'folder-a', name: '目录 A', scope: 'collections'}],
      items: [
        {bvid: 'BV1rootA', folderId: '', title: 'Alpha 根合集', coverUrl: '', uploaderName: 'UP'},
        {bvid: 'BV1rootB', folderId: '', title: 'Zulu 根合集', coverUrl: '', uploaderName: 'UP'},
        {bvid: 'BV1subA', folderId: 'folder-a', title: '子项低播放', coverUrl: '', uploaderName: 'UP'},
        {bvid: 'BV1subB', folderId: 'folder-a', title: '子项高播放', coverUrl: '', uploaderName: 'UP'}
      ]
    }
    mocks.preferences = [
      {entity: 'collectionFolder:', sortRule: 'name:desc'},
      {entity: 'collectionFolder:folder-a', sortRule: 'plays:desc'}
    ]
    mocks.playCounts = {BV1subA: 10, BV1subB: 999}

    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
    const rootView = render(
      <QueryClientProvider client={client}>
        <LargeLibrary tab="collections" setTab={vi.fn()} navigate={vi.fn()} />
      </QueryClientProvider>
    )

    await waitFor(() => expect(screen.getByText('Zulu 根合集')).toBeTruthy())
    const rootTitles = Array.from(rootView.container.querySelectorAll('.large-grid [data-focus^="collection-"] strong')).map(el => el.textContent)
    expect(rootTitles).toEqual(['Zulu 根合集', 'Alpha 根合集'])
    rootView.unmount()

    const folderView = render(
      <QueryClientProvider client={client}>
        <LargeLibrary tab="collections" setTab={vi.fn()} navigate={vi.fn()} folder={{kind: 'folder', id: 'folder-a', title: '目录 A', scope: 'collections'}} />
      </QueryClientProvider>
    )
    await waitFor(() => expect(screen.getByText('子项高播放')).toBeTruthy())
    const folderTitles = Array.from(folderView.container.querySelectorAll('.large-grid [data-focus^="collection-"] strong')).map(el => el.textContent)
    expect(folderTitles).toEqual(['子项高播放', '子项低播放'])
    client.clear()
  })
})
