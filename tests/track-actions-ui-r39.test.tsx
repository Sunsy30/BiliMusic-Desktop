// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import type {ReactNode} from 'react'
import type {DownloadRecord} from '../src/domain/downloads'
import type {BiliVideoParts} from '../src/domain/bilibili'
import type {Track} from '../src/domain/track'
import {accountQueryKey} from '../src/services/queryKeys'
import {advanceAccountEpoch} from '../src/services/accountScope'

const mocks = vi.hoisted(() => ({
  downloads: [] as DownloadRecord[],
  listDownloads: vi.fn(async () => mocks.downloads),
  removeTrackFromPlaylist: vi.fn(async () => {}),
  removeDownloads: vi.fn(async () => ({failed: []})),
  chooseDownload: vi.fn(),
  cancelDownload: vi.fn(async () => {}),
  removeQueuedTrack: vi.fn(),
  play: vi.fn(async () => {}),
  playFromList: vi.fn(async () => {}),
  playNext: vi.fn(),
  updateTrack: vi.fn(),
  removeFromQueue: vi.fn(),
  executeExtension: vi.fn(async () => {}),
  prepareDownloadSelection: vi.fn(async (tracks: Track[]) => ({tracks, failed: 0})),
  saveVisibility: vi.fn(async () => {}),
  saveLibraryTrack: vi.fn(async (track: Track) => track),
  prepareEditableTrack: vi.fn(async (track: Track) => track),
  autoMatchRun: vi.fn(async () => undefined),
  getVideoParts: vi.fn(async (bvid: string): Promise<BiliVideoParts> => ({
    bvid,
    aid: 1,
    title: '测试视频',
    coverUrl: '',
    uploaderName: 'UP 主',
    uploaderId: 1,
    parts: [
      {cid: 11, page: 1, title: '测试歌曲', durationSeconds: 200, coverUrl: ''},
      {cid: 12, page: 2, title: '第二 P', durationSeconds: 200, coverUrl: ''}
    ]
  })),
  visibility: {rules: [] as {scope: string; target: string; hidden: boolean}[]}
}))

vi.mock('../src/services/desktopApi', () => ({
  commandErrorMessage: (value: unknown, fallback = '请求失败，请稍后重试') => {
    if (value instanceof Error) return value.message
    if (typeof value === 'string') return value
    return fallback
  },
  FAVORITES_PLAYLIST_ID: 'system:favorites',
  listDownloads: mocks.listDownloads,
  removeDownloads: mocks.removeDownloads,
  removeTrackFromPlaylist: mocks.removeTrackFromPlaylist,
  saveLibraryTrack: mocks.saveLibraryTrack,
  getVideoParts: mocks.getVideoParts,
  listPlaylists: vi.fn(async () => []),
  addTrackToPlaylist: vi.fn(async () => {}),
  changeLinkedVideo: vi.fn(async () => {})
}))

vi.mock('../src/features/player/playerStore', () => ({
  usePlayerStore: {
    getState: () => ({
      play: mocks.play,
      playFromList: mocks.playFromList,
      playNext: mocks.playNext,
      updateTrack: mocks.updateTrack,
      removeFromQueue: mocks.removeFromQueue
    })
  }
}))

vi.mock('../src/features/player/offlinePlayback', async () => {
  const {create} = await import('zustand')
  const useOfflinePlayback = create<{offline: boolean; library: unknown}>(() => ({offline: false, library: null}))
  return {
    useOfflinePlayback,
    offlineUnavailable(track: Track, state = useOfflinePlayback.getState()) {
      if (!state.offline) return false
      const library = state.library as {byId?: Map<string, Track>; byVideo?: Map<string, Track[]>} | null
      return !library?.byId?.has(track.id) && !library?.byVideo?.has(track.source.bvid)
    }
  }
})

vi.mock('../src/features/downloads/downloadBatch', async () => {
  const {create} = await import('zustand')
  const useDownloadBatch = create(() => ({busy: false, queued: [] as {id: string; track: Track; options: unknown}[], active: null, pausedId: null, controlling: false, batch: null}))
  return {
    useDownloadBatch,
    visibleDownloadQueue(records: DownloadRecord[], queued: {id: string; track: Track}[], active: {id: string; track: Track} | null) {
      const pending = active ? [active, ...queued] : queued
      const ids = new Set(pending.map(item => item.id))
      return [
        ...pending.map(item => ({
          id: item.id,
          trackId: item.track.id,
          track: item.track,
          targetPath: '',
          status: 'queued' as const,
          receivedBytes: 0
        })),
        ...records.filter(record => !ids.has(record.id))
      ]
    },
    cancelDownload: mocks.cancelDownload,
    removeQueuedTrack: mocks.removeQueuedTrack
  }
})

vi.mock('../src/features/downloads/downloadRequest', () => ({chooseDownload: mocks.chooseDownload}))
vi.mock('../src/features/downloads/downloadSelection', () => ({prepareDownloadSelection: mocks.prepareDownloadSelection, downloadSelectionMessage: () => ''}))
vi.mock('../src/services/contentVisibility', async () => {
  const {create} = await import('zustand')
  const useContentVisibility = create(() => ({session: '', rules: [] as {scope: string; target: string; hidden: boolean}[]}))
  return {
    useVisibilityRules: () => useContentVisibility(state => state.rules),
    useContentVisibility,
    saveVisibility: mocks.saveVisibility
  }
})
vi.mock('../src/features/plugins/host', async () => {
  const {create} = await import('zustand')
  const useDesktopExtensions = create(() => ({extensions: [] as unknown[], slots: {}, errors: {}}))
  return {hasExtensionHost: true, useDesktopExtensions, executeExtension: mocks.executeExtension}
})
vi.mock('../src/features/plugins/Contributions', () => ({ContributionIcon: () => null}))
vi.mock('../src/features/downloads/DownloadDialog', () => ({DownloadDialogHost: () => null}))
vi.mock('../src/features/library/editableTrack', () => ({prepareEditableTrack: mocks.prepareEditableTrack}))
vi.mock('../src/features/library/useTrackAutoMatch', () => ({useTrackAutoMatch: () => ({run: mocks.autoMatchRun, matching: new Set<string>(), notice: undefined, dismiss() {}})}))
vi.mock('../src/features/library/PlaylistPicker', () => ({PlaylistPicker: () => null}))
vi.mock('../src/features/library/HistoryDeleteDialog', () => ({HistoryDeleteDialog: () => null}))
vi.mock('../src/features/lyrics/TrackLyricsDialog', () => ({TrackLyricsDialog: () => null}))
vi.mock('../src/large-screen/LyricSearch', () => ({LargeLyricSearch: () => null}))
vi.mock('../src/features/library/MetadataDialog', async () => {
  const {createElement} = await import('react')
  return {
    MetadataDialog: (props: {track: Track; onAutoMatch?: () => void; autoMatchDisabled?: boolean}) => createElement('div', {role: 'dialog', 'aria-label': '编辑歌曲信息'}, createElement('button', {type: 'button', disabled: !props.onAutoMatch || props.autoMatchDisabled, onClick: props.onAutoMatch}, '自动匹配'))
  }
})
vi.mock('../src/shared/ConfirmRemovalDialog', async () => {
  const {createElement} = await import('react')
  return {
    ConfirmRemovalDialog: (props: {title: string; confirmLabel: string; onClose: () => void; onConfirm: (current: () => boolean) => void | Promise<void>; children?: unknown}) => {
      const confirm = async () => {
        try {
          await props.onConfirm(() => true)
          props.onClose()
        } catch {
          // The real dialog keeps the confirmation open and shows the error inline.
        }
      }
      return createElement('div', {role: 'dialog', 'aria-label': props.title}, createElement('p', null, props.children as never), createElement('button', {type: 'button', onClick: () => props.onClose()}, '取消'), createElement('button', {type: 'button', onClick: () => void confirm()}, props.confirmLabel))
    }
  }
})
vi.mock('../src/large-screen/LargeDialog', async () => {
  const {createElement} = await import('react')
  return {
    LargeDialog: (props: {title: string; onClose: () => void; children?: unknown}) => createElement('div', {role: 'dialog', 'aria-label': props.title}, createElement('button', {type: 'button', 'aria-label': `关闭${props.title}`, onClick: props.onClose}, '关闭'), props.children as never)
  }
})

const {TrackActionsHost, TrackMenuButton} = await import('../src/features/library/TrackActions')
const {LargeTrackActions} = await import('../src/large-screen/TrackActions')
const {useTrackActions} = await import('../src/features/library/trackActionStore')
const {useOfflinePlayback} = await import('../src/features/player/offlinePlayback')
const {useDownloadBatch} = await import('../src/features/downloads/downloadBatch')
const {useDesktopExtensions} = await import('../src/features/plugins/host')
const {useContentVisibility} = await import('../src/services/contentVisibility')

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: 'bilibili:BV1test:11',
    source: {provider: 'bilibili', bvid: 'BV1test', cid: 11, page: 1},
    title: '测试歌曲',
    durationSeconds: 200,
    liked: false,
    partCount: 1,
    ...overrides
  }
}

function makeRecord(overrides: Partial<DownloadRecord> = {}): DownloadRecord {
  return {id: 'download-1', trackId: 'bilibili:BV1test:11', targetPath: '/music/song.m4a', status: 'completed', receivedBytes: 50, totalBytes: 100, ...overrides}
}

const track = makeTrack()

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  mocks.listDownloads.mockImplementation(async () => mocks.downloads)
  mocks.removeDownloads.mockImplementation(async () => ({failed: []}))
  mocks.cancelDownload.mockImplementation(async () => {})
  mocks.play.mockImplementation(async () => {})
  mocks.playFromList.mockImplementation(async () => {})
  mocks.executeExtension.mockImplementation(async () => {})
  mocks.prepareDownloadSelection.mockImplementation(async (tracks: Track[]) => ({tracks, failed: 0}))
  mocks.saveVisibility.mockImplementation(async () => {})
  mocks.saveLibraryTrack.mockImplementation(async (track: Track) => track)
  mocks.prepareEditableTrack.mockImplementation(async (track: Track) => track)
  mocks.autoMatchRun.mockImplementation(async () => undefined)
  mocks.getVideoParts.mockImplementation(async (bvid: string): Promise<BiliVideoParts> => ({
    bvid,
    aid: 1,
    title: '测试视频',
    coverUrl: '',
    uploaderName: 'UP 主',
    uploaderId: 1,
    parts: [
      {cid: 11, page: 1, title: '测试歌曲', durationSeconds: 200, coverUrl: ''},
      {cid: 12, page: 2, title: '第二 P', durationSeconds: 200, coverUrl: ''}
    ]
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useTrackActions.setState({menu: null, adding: null})
  useOfflinePlayback.setState({offline: false, library: null})
  useDownloadBatch.setState({busy: false, queued: [], active: null, pausedId: null, controlling: false, batch: null})
  useDesktopExtensions.setState({extensions: [], slots: {}, errors: {}})
  useContentVisibility.setState({session: '', rules: []})
  mocks.downloads = []
  for (const spy of [
    mocks.listDownloads,
    mocks.removeTrackFromPlaylist,
    mocks.updateTrack,
    mocks.removeDownloads,
    mocks.chooseDownload,
    mocks.cancelDownload,
    mocks.removeQueuedTrack,
    mocks.play,
    mocks.playFromList,
    mocks.playNext,
    mocks.executeExtension,
    mocks.prepareDownloadSelection,
    mocks.saveVisibility,
    mocks.saveLibraryTrack,
    mocks.prepareEditableTrack,
    mocks.autoMatchRun,
    mocks.getVideoParts
  ])
    spy.mockClear()
})

function mount(node: ReactNode) {
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
  return {client, view: render(<QueryClientProvider client={client}>{node}</QueryClientProvider>)}
}

function menuActions() {
  return within(screen.getByRole('menu', {name: '歌曲操作'})).getAllByRole('menuitem')
}

describe('R39 普通版菜单消费', () => {
  test('行主操作播放时省去播放，进入详情时保留播放并触发回调；迁移入口不再出现', async () => {
    const play = vi.fn()
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, tracks: [track], rowPrimary: 'play'}}))
    mount(<TrackActionsHost />)
    const labels = menuActions().map(button => button.textContent)
    expect(labels).toContain('下一首播放')
    expect(labels).toContain('收藏到歌单…')
    expect(labels).toContain('下载歌曲')
    expect(labels).toContain('编辑歌曲信息')
    expect(labels).not.toContain('播放')
    expect(labels).not.toContain('查看简介')
    expect(labels).not.toContain('跳过片头片尾')
    expect(labels).not.toContain('自动匹配')
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, tracks: [track], rowPrimary: 'detail', play}}))
    fireEvent.click(within(screen.getByRole('menu', {name: '歌曲操作'})).getByRole('menuitem', {name: '播放'}))
    expect(play).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu', {name: '歌曲操作'})).toBeNull()
  })

  test('行点击不播放也不进入详情时保留播放动作', () => {
    const play = vi.fn()
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, rowPrimary: 'none', play}}))
    mount(<TrackActionsHost />)
    fireEvent.click(within(screen.getByRole('menu', {name: '歌曲操作'})).getByRole('menuitem', {name: '播放'}))
    expect(play).toHaveBeenCalledTimes(1)
  })

  test('歌曲信息承载自动匹配，离线不可用时禁用，关联多 P 与失效来源不提供编辑入口', async () => {
    const onRemove = vi.fn()
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, rowPrimary: 'play'}}))
    const normal = mount(<TrackActionsHost />)
    fireEvent.click(screen.getByRole('menuitem', {name: '编辑歌曲信息'}))
    const editor = await screen.findByRole('dialog', {name: '编辑歌曲信息'})
    const auto = within(editor).getByRole('button', {name: '自动匹配'})
    expect((auto as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(auto)
    await waitFor(() => expect(mocks.autoMatchRun).toHaveBeenCalledWith(expect.objectContaining({id: track.id})))
    normal.view.unmount()
    normal.client.clear()

    act(() => useOfflinePlayback.setState({offline: true, library: {byId: new Map(), byVideo: new Map()}}))
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, rowPrimary: 'play'}}))
    const offline = mount(<TrackActionsHost />)
    fireEvent.click(screen.getByRole('menuitem', {name: '编辑歌曲信息'}))
    const offlineEditor = await screen.findByRole('dialog', {name: '编辑歌曲信息'})
    expect((within(offlineEditor).getByRole('button', {name: '自动匹配'}) as HTMLButtonElement).disabled).toBe(true)
    offline.view.unmount()
    offline.client.clear()
    act(() => useOfflinePlayback.setState({offline: false, library: null}))

    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, rowPrimary: 'play', linkedVideo: {onRemove, multipart: true}, editLyrics: true}}))
    const linked = mount(<TrackActionsHost />)
    expect(screen.queryByRole('menuitem', {name: '编辑歌曲信息'})).toBeNull()
    expect(screen.queryByRole('menuitem', {name: '匹配或更换歌词'})).toBeNull()
    linked.view.unmount()
    linked.client.clear()

    act(() => useTrackActions.setState({menu: {track: {...track, sourceExpired: true}, x: 12, y: 12, rowPrimary: 'play'}}))
    const expired = mount(<TrackActionsHost />)
    expect((screen.getByRole('menuitem', {name: '编辑歌曲信息'}) as HTMLButtonElement).disabled).toBe(true)
    expired.view.unmount()
    expired.client.clear()
  })

  test('已完成下载匹配真实身份，隐藏下载、显示下载管理与置底的删除文件，确认后删除', async () => {
    mocks.downloads = [makeRecord()]
    const linked = makeTrack({id: 'linked:display-id'})
    act(() => useTrackActions.setState({menu: {track: linked, x: 12, y: 12, rowPrimary: 'play'}}))
    mount(<TrackActionsHost onOpenDownloads={() => {}} />)
    await waitFor(() => expect(screen.getByRole('menuitem', {name: '删除文件'})).toBeTruthy())
    const labels = menuActions().map(button => button.textContent)
    expect(labels).not.toContain('下载歌曲')
    expect(labels).toContain('下载管理')
    const remove = screen.getByRole('menuitem', {name: '删除文件'})
    expect(remove.className).toContain('action-danger')
    expect(menuActions().at(-1)).toBe(remove)
    fireEvent.click(remove)
    const dialog = screen.getByRole('dialog', {name: '删除文件'})
    expect(dialog.textContent).toContain('测试歌曲')
    fireEvent.click(within(dialog).getByRole('button', {name: '删除'}))
    await waitFor(() => expect(mocks.removeDownloads).toHaveBeenCalledWith(['download-1']))
  })

  test('下载中显示进度与取消且不提供下载或删除；文件失效提供重新下载', async () => {
    mocks.downloads = [makeRecord({status: 'downloading'})]
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12}}))
    const first = mount(<TrackActionsHost />)
    await waitFor(() => expect(screen.getByRole('menuitem', {name: '下载中 50%'})).toBeTruthy())
    expect((screen.getByRole('menuitem', {name: '下载中 50%'}) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('menuitem', {name: '下载歌曲'})).toBeNull()
    expect(screen.queryByRole('menuitem', {name: '删除文件'})).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', {name: '取消下载'}))
    await waitFor(() => expect(mocks.cancelDownload).toHaveBeenCalledTimes(1))
    first.view.unmount()
    first.client.clear()

    mocks.downloads = [makeRecord({status: 'missing'})]
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12}}))
    const second = mount(<TrackActionsHost />)
    await waitFor(() => expect(screen.getByRole('menuitem', {name: '重新下载'})).toBeTruthy())
    expect(screen.queryByRole('menuitem', {name: '下载歌曲'})).toBeNull()
    expect(screen.queryByRole('menuitem', {name: '删除文件'})).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', {name: '重新下载'}))
    expect(mocks.chooseDownload).toHaveBeenCalledWith([track], undefined, undefined)
    second.client.clear()
  })

  test('扩展命令按标题分组渲染，点击后携带当前条目与命令执行', async () => {
    useDesktopExtensions.setState({
      extensions: [
        {
          manifest: {
            id: 'alpha',
            contributes: {
              commands: [
                {id: 'export', title: '导出听歌笔记', placements: ['track.context']},
                {id: 'second', title: '第二条命令', placements: ['track.context']}
              ]
            }
          }
        },
        {manifest: {id: 'beta', contributes: {commands: [{id: 'note', title: '写入笔记', placements: ['track.context']}]}}}
      ] as never,
      slots: {},
      errors: {}
    })
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, recentHistory: true, rowPrimary: 'play'}}))
    mount(<TrackActionsHost />)
    expect(within(screen.getByRole('menu', {name: '歌曲操作'})).getByText('扩展命令')).toBeTruthy()
    const extension = screen.getByRole('menuitem', {name: '导出听歌笔记'})
    expect(extension.closest('.track-context-menu')).toBeTruthy()
    fireEvent.click(extension)
    await waitFor(() => expect(mocks.executeExtension).toHaveBeenCalledWith('alpha', {command: 'export'}, {tracks: [track]}))
    expect(screen.queryByRole('menu', {name: '歌曲操作'})).toBeNull()
  })

  test('菜单令牌严格校验：关闭或替换菜单后的旧点击不执行，也不作用到新条目', async () => {
    const playA = vi.fn()
    const playB = vi.fn()
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, rowPrimary: 'detail', play: playA, token: 1}}))
    mount(<TrackActionsHost />)
    const buttonA = screen.getByRole('menuitem', {name: '播放'})
    const swap = () => useTrackActions.setState({menu: {track: makeTrack({id: 'bilibili:BV2test:12', source: {provider: 'bilibili', bvid: 'BV2test', cid: 12, page: 1}, title: '另一首'}), x: 12, y: 12, rowPrimary: 'detail', play: playB, token: 2}})
    document.addEventListener('click', swap, {once: true, capture: true})
    fireEvent.click(buttonA)
    expect(playA).not.toHaveBeenCalled()
    expect(playB).not.toHaveBeenCalled()
    expect(screen.getByRole('menu', {name: '歌曲操作'}).textContent).toContain('另一首')

    const buttonB = screen.getByRole('menuitem', {name: '播放'})
    const close = () => useTrackActions.setState({menu: null})
    document.addEventListener('click', close, {once: true, capture: true})
    fireEvent.click(buttonB)
    expect(playB).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu', {name: '歌曲操作'})).toBeNull()
  })

  test('旧菜单的异步隐藏完成后不会关闭新打开的菜单', async () => {
    let finishHide: (() => void) | undefined
    mocks.saveVisibility.mockImplementationOnce(() => new Promise<void>(resolve => (finishHide = resolve)))
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, rowPrimary: 'detail', visibilityScope: 'video:BV1test', token: 1}}))
    mount(<TrackActionsHost />)
    fireEvent.click(screen.getByRole('menuitem', {name: '隐藏此分 P'}))
    expect(screen.queryByRole('menu', {name: '歌曲操作'})).toBeNull()
    act(() => useTrackActions.setState({menu: {track: makeTrack({title: '新菜单'}), x: 12, y: 12, rowPrimary: 'detail', token: 2}}))
    expect(screen.getByRole('menu', {name: '歌曲操作'}).textContent).toContain('新菜单')
    await act(async () => {
      finishHide?.()
    })
    expect(screen.getByRole('menu', {name: '歌曲操作'}).textContent).toContain('新菜单')
  })

  test('已下载行只操作当前文件，旁边还有排队版本时也不能取消另一个任务', async () => {
    const downloadRecord = makeRecord()
    const removeDownload = vi.fn()
    mocks.downloads = [downloadRecord, makeRecord({id: 'other', status: 'queued'})]
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, downloadRecord, removeDownload}}))
    mount(<TrackActionsHost />)
    const button = await screen.findByRole('menuitem', {name: '删除文件'})
    expect(screen.queryAllByRole('menuitem', {name: '移除下载任务'})).toHaveLength(0)
    fireEvent.click(button)
    expect(removeDownload).toHaveBeenCalledTimes(1)
    expect(mocks.removeQueuedTrack).not.toHaveBeenCalled()
  })

  test('菜单打开期间下载查询更新会刷新显示而不只读取打开时状态', async () => {
    mocks.downloads = []
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, rowPrimary: 'play'}}))
    const view = mount(<TrackActionsHost onOpenDownloads={() => {}} />)
    await waitFor(() => expect(screen.getByRole('menuitem', {name: '下载歌曲'})).toBeTruthy())
    mocks.downloads = [makeRecord()]
    await act(async () => {
      await view.client.invalidateQueries({queryKey: accountQueryKey('downloads')})
    })
    await waitFor(() => expect(screen.getByRole('menuitem', {name: '删除文件'})).toBeTruthy())
    expect(screen.queryByRole('menuitem', {name: '下载歌曲'})).toBeNull()
    view.view.unmount()
    view.client.clear()
  })

  test('菜单打开时订阅离线、扩展、批量下载与可见性变化，执行前读取最新状态', async () => {
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, rowPrimary: 'detail', visibilityScope: 'video:BV1test'}}))
    mount(<TrackActionsHost />)
    const download = () => screen.getByRole('menuitem', {name: '下载歌曲'}) as HTMLButtonElement
    expect(download().disabled).toBe(false)
    act(() => useDownloadBatch.setState({busy: true}))
    expect(download().disabled).toBe(true)
    act(() => useDownloadBatch.setState({busy: false}))
    act(() => useOfflinePlayback.setState({offline: true, library: null}))
    expect(download().disabled).toBe(true)
    expect((screen.getByRole('menuitem', {name: '下一首播放'}) as HTMLButtonElement).disabled).toBe(true)
    act(() => useOfflinePlayback.setState({offline: false, library: null}))
    expect(screen.queryByRole('menuitem', {name: '导出听歌笔记'})).toBeNull()
    act(() =>
      useDesktopExtensions.setState({
        extensions: [{manifest: {id: 'alpha', contributes: {commands: [{id: 'export', title: '导出听歌笔记', placements: ['track.context']}]}}} as never],
        slots: {},
        errors: {}
      })
    )
    expect(screen.getByRole('menuitem', {name: '导出听歌笔记'})).toBeTruthy()
    act(() => useDesktopExtensions.setState({extensions: [], slots: {}, errors: {}}))
    expect(screen.queryByRole('menuitem', {name: '导出听歌笔记'})).toBeNull()
    expect(screen.getByRole('menuitem', {name: '隐藏此分 P'})).toBeTruthy()
    act(() => useContentVisibility.setState({session: 'test', rules: [{scope: 'video:BV1test', target: 'cid:11', hidden: true}]}))
    expect(screen.getByRole('menuitem', {name: '恢复显示'})).toBeTruthy()

    const clickWith = (button: HTMLElement, listener: () => void) => {
      document.addEventListener('click', listener, {once: true, capture: true})
      fireEvent.click(button)
    }
    const currentDownload = screen.getByRole('menuitem', {name: '下载歌曲'})
    clickWith(currentDownload, () => useOfflinePlayback.setState({offline: true, library: null}))
    expect(mocks.chooseDownload).not.toHaveBeenCalled()
    act(() => useOfflinePlayback.setState({offline: false, library: null}))
    const currentDownloadAgain = screen.getByRole('menuitem', {name: '下载歌曲'})
    clickWith(currentDownloadAgain, () => useDownloadBatch.setState({busy: true}))
    expect(mocks.chooseDownload).not.toHaveBeenCalled()
    act(() => useDownloadBatch.setState({busy: false}))
    act(() =>
      useDesktopExtensions.setState({
        extensions: [{manifest: {id: 'alpha', contributes: {commands: [{id: 'export', title: '导出听歌笔记', placements: ['track.context']}]}}} as never],
        slots: {},
        errors: {}
      })
    )
    const extension = screen.getByRole('menuitem', {name: '导出听歌笔记'})
    clickWith(extension, () => useDesktopExtensions.setState({extensions: [], slots: {}, errors: {}}))
    await waitFor(() => expect(mocks.executeExtension).not.toHaveBeenCalled())
  })

  test('确认删除文件时记录变化、音质变化或账号切换均安全拒绝并刷新', async () => {
    mocks.downloads = [makeRecord({options: {directory: '/music', audioId: 1, exportFormat: 'original', skipExisting: false}})]
    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, rowPrimary: 'play'}}))
    const view = mount(<TrackActionsHost onOpenDownloads={() => {}} />)
    await waitFor(() => expect(screen.getByRole('menuitem', {name: '删除文件'})).toBeTruthy())
    fireEvent.click(screen.getByRole('menuitem', {name: '删除文件'}))
    const dialog = screen.getByRole('dialog', {name: '删除文件'})
    mocks.downloads = [makeRecord({targetPath: '/music/other.flac', options: {directory: '/music', audioId: 2, exportFormat: 'flac', skipExisting: false}})]
    fireEvent.click(within(dialog).getByRole('button', {name: '删除'}))
    await waitFor(() => expect(screen.queryByRole('dialog', {name: '删除文件'})).toBeNull())
    expect(mocks.removeDownloads).not.toHaveBeenCalled()
    expect(screen.getByRole('button', {name: '下载记录已变化，已刷新，请重新确认'})).toBeTruthy()
    expect(view.client.getQueryState(accountQueryKey('downloads'))?.isInvalidated).toBe(true)

    act(() => useTrackActions.setState({menu: {track, x: 12, y: 12, rowPrimary: 'play'}}))
    await waitFor(() => expect(screen.getByRole('menuitem', {name: '删除文件'})).toBeTruthy())
    fireEvent.click(screen.getByRole('menuitem', {name: '删除文件'}))
    act(() => advanceAccountEpoch())
    await waitFor(() => expect(screen.queryByRole('dialog', {name: '删除文件'})).toBeNull())
    expect(mocks.removeDownloads).not.toHaveBeenCalled()
    view.view.unmount()
    view.client.clear()
  })
})

describe('R39 大屏版菜单消费', () => {
  test('详情行保留播放，已完成下载显示删除与分组扩展命令，危险操作置底', async () => {
    mocks.downloads = [makeRecord()]
    useDesktopExtensions.setState({
      extensions: [
        {
          manifest: {
            id: 'alpha',
            contributes: {
              commands: [
                {id: 'export', title: '导出听歌笔记', placements: ['track.context']},
                {id: 'note', title: '写入笔记', placements: ['track.context']}
              ]
            }
          }
        }
      ] as never,
      slots: {},
      errors: {}
    })
    const onClose = vi.fn()
    const onFavorite = vi.fn(async () => {})
    const largeTrack = makeTrack({partCount: undefined})
    const view = mount(<LargeTrackActions track={largeTrack} playlistId="custom" rowPrimary="detail" onClose={onClose} onFavorite={onFavorite} onOpenDownloads={() => {}} visibilityScope="season:1:2" linked={{folderId: 42, openParts: vi.fn(), remove: vi.fn()}} />)
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(within(dialog).getByRole('button', {name: '删除文件'})).toBeTruthy())
    await waitFor(() => expect(within(dialog).getByRole('button', {name: '查看分 P'})).toBeTruthy())
    const labels = within(dialog)
      .getAllByRole('button')
      .map(button => button.textContent)
    expect(labels).toContain('播放')
    expect(labels).toContain('下一首播放')
    expect(labels).toContain('喜欢')
    expect(labels).toContain('查看分 P')
    expect(labels).toContain('下载管理')
    expect(labels).not.toContain('下载歌曲')
    expect(labels).not.toContain('查看简介')
    expect(labels).not.toContain('自动匹配')
    expect(within(dialog).getByText('扩展命令')).toBeTruthy()
    const actions = within(dialog)
      .getAllByRole('button')
      .filter(button => button.closest('.large-action-list'))
    expect(actions.at(-1)?.textContent).toBe('删除文件')
    expect(actions.at(-1)?.className).toContain('action-danger')
    fireEvent.click(within(dialog).getByRole('button', {name: '播放'}))
    expect(mocks.playFromList).toHaveBeenCalledWith([largeTrack], largeTrack.id)
    expect(onClose).toHaveBeenCalled()
    view.client.clear()
  })

  test('大屏歌曲信息可自动匹配，关联多 P 不提供编辑入口', async () => {
    const onClose = vi.fn()
    const onFavorite = vi.fn(async () => {})
    const view = mount(<LargeTrackActions track={track} onClose={onClose} onFavorite={onFavorite} />)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', {name: '编辑歌曲信息'}))
    const editor = await screen.findByRole('dialog', {name: '编辑歌曲信息'})
    const auto = within(editor).getByRole('button', {name: '自动匹配'})
    expect((auto as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(auto)
    await waitFor(() => expect(mocks.autoMatchRun).toHaveBeenCalledWith(expect.objectContaining({id: track.id})))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    view.view.unmount()
    view.client.clear()

    const multipart = mount(<LargeTrackActions track={makeTrack({partCount: 2, resolveParts: true})} onClose={vi.fn()} onFavorite={onFavorite} linked={{folderId: 42, openParts: vi.fn(), remove: vi.fn()}} />)
    const multipartDialog = await screen.findByRole('dialog')
    expect(within(multipartDialog).queryByRole('button', {name: '编辑歌曲信息'})).toBeNull()
    expect(within(multipartDialog).queryByRole('button', {name: '匹配或更换歌词'})).toBeNull()
    multipart.view.unmount()
    multipart.client.clear()
  })

  test('大屏关联视频按实际分 P 决定行主操作，单 P 不重复播放，多 P 保留详情入口', async () => {
    const linked = {folderId: 42, openParts: vi.fn(), remove: vi.fn()}
    const single = makeTrack({id: 'bilibili:BV1single:0', source: {provider: 'bilibili', bvid: 'BV1single', cid: 0, page: 1}, partCount: undefined, resolveParts: true})
    mocks.getVideoParts.mockResolvedValueOnce({
      bvid: 'BV1single',
      aid: 1,
      title: '单 P 视频',
      coverUrl: '',
      uploaderName: 'UP 主',
      uploaderId: 1,
      parts: [{cid: 31, page: 1, title: '正片', durationSeconds: 200, coverUrl: ''}]
    })
    const first = mount(<LargeTrackActions track={single} onClose={vi.fn()} onFavorite={vi.fn(async () => {})} linked={linked} />)
    const firstDialog = await screen.findByRole('dialog')
    await waitFor(() => expect(within(firstDialog).queryByRole('button', {name: '播放'})).toBeNull())
    expect(within(firstDialog).queryByRole('button', {name: '查看分 P'})).toBeNull()
    first.view.unmount()
    first.client.clear()

    const multi = makeTrack({id: 'bilibili:BV1multi:0', source: {provider: 'bilibili', bvid: 'BV1multi', cid: 0, page: 1}, partCount: undefined, resolveParts: true})
    mocks.getVideoParts.mockResolvedValueOnce({
      bvid: 'BV1multi',
      aid: 2,
      title: '多 P 视频',
      coverUrl: '',
      uploaderName: 'UP 主',
      uploaderId: 1,
      parts: [
        {cid: 41, page: 1, title: '第一 P', durationSeconds: 200, coverUrl: ''},
        {cid: 42, page: 2, title: '第二 P', durationSeconds: 200, coverUrl: ''}
      ]
    })
    const second = mount(<LargeTrackActions track={multi} onClose={vi.fn()} onFavorite={vi.fn(async () => {})} linked={linked} />)
    const secondDialog = await screen.findByRole('dialog')
    await waitFor(() => expect(within(secondDialog).getByRole('button', {name: '播放'})).toBeTruthy())
    expect(within(secondDialog).getByRole('button', {name: '查看分 P'})).toBeTruthy()
    second.view.unmount()
    second.client.clear()
  })

  test('大屏菜单打开时订阅离线、扩展与批量下载变化，执行前读取最新扩展状态', async () => {
    const onClose = vi.fn()
    const view = mount(<LargeTrackActions track={makeTrack({partCount: 1})} rowPrimary="detail" visibilityScope="season:1:2" onClose={onClose} onFavorite={vi.fn(async () => {})} onOpenDownloads={() => {}} />)
    const dialog = await screen.findByRole('dialog')
    const download = () => within(dialog).getByRole('button', {name: '下载歌曲'}) as HTMLButtonElement
    expect(download().disabled).toBe(false)
    act(() => useDownloadBatch.setState({busy: true}))
    expect(download().disabled).toBe(true)
    act(() => useDownloadBatch.setState({busy: false}))
    act(() => useOfflinePlayback.setState({offline: true, library: null}))
    expect(download().disabled).toBe(true)
    act(() => useOfflinePlayback.setState({offline: false, library: null}))
    expect(within(dialog).queryByRole('button', {name: '导出听歌笔记'})).toBeNull()
    act(() =>
      useDesktopExtensions.setState({
        extensions: [{manifest: {id: 'alpha', contributes: {commands: [{id: 'export', title: '导出听歌笔记', placements: ['track.context']}]}}} as never],
        slots: {},
        errors: {}
      })
    )
    const extension = within(dialog).getByRole('button', {name: '导出听歌笔记'})
    document.addEventListener('click', () => useDesktopExtensions.setState({extensions: [], slots: {}, errors: {}}), {once: true, capture: true})
    fireEvent.click(extension)
    await waitFor(() => expect(mocks.executeExtension).not.toHaveBeenCalled())
    expect(onClose).not.toHaveBeenCalled()
    expect(within(dialog).getByRole('button', {name: '在此合集中隐藏'})).toBeTruthy()
    act(() => useContentVisibility.setState({session: 'test', rules: [{scope: 'season:1:2', target: track.source.bvid, hidden: true}]}))
    expect(within(dialog).getByRole('button', {name: '恢复显示'})).toBeTruthy()
    view.view.unmount()
    view.client.clear()
  })

  test('大屏同一条目切换歌单上下文时清除旧确认状态', async () => {
    const onClose = vi.fn()
    const onFavorite = vi.fn(async () => {})
    const view = mount(<LargeTrackActions track={makeTrack({partCount: 1})} playlistId="custom-a" rowPrimary="detail" onClose={onClose} onFavorite={onFavorite} />)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', {name: '移出歌单'}))
    expect(screen.getByRole('dialog', {name: '移出歌单'})).toBeTruthy()
    view.view.rerender(
      <QueryClientProvider client={view.client}>
        <LargeTrackActions track={makeTrack({partCount: 1})} playlistId="custom-b" rowPrimary="detail" onClose={onClose} onFavorite={onFavorite} />
      </QueryClientProvider>
    )
    expect(screen.queryByRole('dialog', {name: '移出歌单'})).toBeNull()
    expect(within(screen.getByRole('dialog')).getByRole('button', {name: '移出歌单'})).toBeTruthy()
    view.view.unmount()
    view.client.clear()
  })

  test('大屏确认删除文件时记录变化或账号切换安全拒绝并刷新', async () => {
    mocks.downloads = [makeRecord()]
    const onClose = vi.fn()
    const view = mount(<LargeTrackActions track={makeTrack({partCount: 1})} rowPrimary="play" onClose={onClose} onFavorite={vi.fn(async () => {})} onOpenDownloads={() => {}} />)
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(within(dialog).getByRole('button', {name: '删除文件'})).toBeTruthy())
    fireEvent.click(within(dialog).getByRole('button', {name: '删除文件'}))
    const confirm = screen.getByRole('dialog', {name: '删除文件'})
    mocks.downloads = [makeRecord({status: 'missing'})]
    fireEvent.click(within(confirm).getByRole('button', {name: '删除'}))
    await waitFor(() => expect(within(dialog).getByText('下载记录已变化，已刷新，请重新确认')).toBeTruthy())
    expect(mocks.removeDownloads).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(view.client.getQueryData(accountQueryKey('downloads'))).toEqual(mocks.downloads)
    view.view.unmount()
    view.client.clear()

    mocks.downloads = [makeRecord()]
    mocks.removeDownloads.mockClear()
    const onCloseSecond = vi.fn()
    const second = mount(<LargeTrackActions track={makeTrack({partCount: 1})} rowPrimary="play" onClose={onCloseSecond} onFavorite={vi.fn(async () => {})} onOpenDownloads={() => {}} />)
    const secondDialog = await screen.findByRole('dialog')
    await waitFor(() => expect(within(secondDialog).getByRole('button', {name: '删除文件'})).toBeTruthy())
    fireEvent.click(within(secondDialog).getByRole('button', {name: '删除文件'}))
    act(() => advanceAccountEpoch())
    await waitFor(() => expect(screen.queryByRole('dialog', {name: '删除文件'})).toBeNull())
    expect(mocks.removeDownloads).not.toHaveBeenCalled()
    expect(onCloseSecond).toHaveBeenCalled()
    second.client.clear()
  })

  test('大屏我喜欢菜单可直接取消喜欢，不显示移出歌单', async () => {
    const close = vi.fn()
    const favorite = vi.fn()
    mount(<LargeTrackActions track={{...track, liked: true}} playlistId="system:favorites" onFavorite={favorite} onClose={close} />)
    expect(screen.queryAllByRole('button', {name: '移出歌单'})).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', {name: '取消喜欢'}))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(mocks.removeTrackFromPlaylist).toHaveBeenCalledWith('system:favorites', track.id)
    expect(mocks.updateTrack).toHaveBeenCalledWith(expect.objectContaining({id: track.id, liked: false}))
    expect(favorite).not.toHaveBeenCalled()
  })

  test('大屏取消喜欢写入失败时保留菜单和播放状态', async () => {
    mocks.removeTrackFromPlaylist.mockRejectedValueOnce(new Error('写入失败'))
    const close = vi.fn()
    mount(<LargeTrackActions track={{...track, liked: true}} playlistId="system:favorites" onFavorite={vi.fn()} onClose={close} />)
    fireEvent.click(screen.getByRole('button', {name: '取消喜欢'}))
    await screen.findByText('写入失败')
    expect(mocks.updateTrack).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByRole('button', {name: '取消喜欢'}).hasAttribute('disabled')).toBe(false)
  })

  test('大屏异步动作在条目替换后不再关闭新菜单', async () => {
    let finishFavorite: (() => void) | undefined
    const onClose = vi.fn()
    const onFavorite = vi.fn(() => new Promise<void>(resolve => (finishFavorite = resolve)))
    const view = mount(<LargeTrackActions track={makeTrack({partCount: 1})} rowPrimary="detail" onClose={onClose} onFavorite={onFavorite} onOpenDownloads={() => {}} />)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', {name: '喜欢'}))
    await waitFor(() => expect(onFavorite).toHaveBeenCalledTimes(1))
    const replaced = makeTrack({id: 'bilibili:BV2test:12', source: {provider: 'bilibili', bvid: 'BV2test', cid: 12, page: 1}, title: '替换后的条目'})
    view.view.rerender(
      <QueryClientProvider client={view.client}>
        <LargeTrackActions track={replaced} rowPrimary="detail" onClose={onClose} onFavorite={onFavorite} onOpenDownloads={() => {}} />
      </QueryClientProvider>
    )
    await act(async () => {
      finishFavorite?.()
    })
    expect(onClose).not.toHaveBeenCalled()
    view.view.unmount()
    view.client.clear()
  })
})

describe('歌单查看 UP 主', () => {
  const menu = {track, playlistId: 'playlist', x: 12, y: 12}
  const entry = () => screen.getByRole('menuitem', {name: '查看 UP 主'})

  test('直接打开所选歌曲的投稿人主页，无需播放或查询视频详情', async () => {
    const open = vi.fn()
    const selected = makeTrack({artist: '演唱者', source: {...track.source, uploaderId: 42, uploaderName: '投稿人'}})
    mount(
      <>
        <TrackMenuButton track={selected} playlistId="playlist" />
        <TrackActionsHost onOpenUploader={open} />
      </>
    )
    fireEvent.click(screen.getByTitle('更多操作'))
    fireEvent.click(entry())
    await waitFor(() => expect(open).toHaveBeenCalledWith({bvid: 'up:42', title: '投稿人', uploaderName: '投稿人', folderId: '', coverUrl: ''}))
    expect(useTrackActions.getState().menu).toBeNull()
    expect(mocks.getVideoParts).not.toHaveBeenCalled()
    expect(mocks.play).not.toHaveBeenCalled()
    expect(mocks.playFromList).not.toHaveBeenCalled()
    expect(mocks.playNext).not.toHaveBeenCalled()
  })

  test('关联收藏夹多 P 视频只在点击时补查投稿人', async () => {
    const open = vi.fn()
    useTrackActions.setState({menu: {track, x: 12, y: 12, linkedVideo: {multipart: true, onRemove: vi.fn()}}})
    mount(<TrackActionsHost onOpenUploader={open} />)
    expect(mocks.getVideoParts).not.toHaveBeenCalled()
    fireEvent.click(entry())
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({bvid: 'up:1', title: 'UP 主'})))
    expect(mocks.getVideoParts).toHaveBeenCalledWith(track.source.bvid)
    expect(mocks.playFromList).not.toHaveBeenCalled()
  })

  test.each(['重新打开菜单', '切换账号', '切换离线'])('查询期间%s后丢弃旧结果', async change => {
    const open = vi.fn()
    useTrackActions.setState({menu})
    mount(<TrackActionsHost onOpenUploader={open} />)
    await act(async () => {
      fireEvent.click(entry())
      if (change === '切换账号') advanceAccountEpoch()
      else if (change === '切换离线') useOfflinePlayback.setState({offline: true})
      else useTrackActions.setState({menu: {...menu, token: 2}})
    })
    expect(mocks.getVideoParts).toHaveBeenCalledTimes(1)
    expect(open).not.toHaveBeenCalled()
    if (change === '重新打开菜单') expect(useTrackActions.getState().menu?.token).toBe(2)
  })

  test('离线禁用，恢复联网后无有效 UID 时提示且不跳转', async () => {
    const open = vi.fn()
    const detail = await mocks.getVideoParts(track.source.bvid)
    mocks.getVideoParts.mockClear().mockResolvedValueOnce({...detail, uploaderId: 0})
    useOfflinePlayback.setState({offline: true})
    useTrackActions.setState({menu})
    mount(<TrackActionsHost onOpenUploader={open} />)
    expect((entry() as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(entry())
    expect(mocks.getVideoParts).not.toHaveBeenCalled()
    act(() => useOfflinePlayback.setState({offline: false}))
    fireEvent.click(entry())
    await screen.findByText('未找到该视频的 UP 主')
    expect(open).not.toHaveBeenCalled()
  })

  test('补查中防止重复点击，关闭后忽略迟到的网络错误', async () => {
    const open = vi.fn()
    let reject!: (error: Error) => void
    mocks.getVideoParts.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail
      })
    )
    useTrackActions.setState({menu})
    mount(<TrackActionsHost onOpenUploader={open} />)
    fireEvent.click(entry())
    const pending = screen.getByRole('menuitem', {name: '正在读取 UP 主…'})
    expect((pending as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(pending)
    expect(mocks.getVideoParts).toHaveBeenCalledTimes(1)
    act(() => useTrackActions.setState({menu: null}))
    await act(async () => reject(new Error('查询失败')))
    expect(screen.queryByText('查询失败')).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })

  test('大屏关闭菜单后不再打开延迟返回的投稿人主页', async () => {
    const open = vi.fn()
    const close = vi.fn()
    mount(<LargeTrackActions track={track} playlistId="playlist" onFavorite={vi.fn()} onClose={close} onOpenUploader={open} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {name: '查看 UP 主'}))
      fireEvent.click(screen.getByRole('button', {name: '关闭测试歌曲'}))
    })
    expect(close).toHaveBeenCalledTimes(1)
    expect(open).not.toHaveBeenCalled()
  })

  test('大屏我喜欢菜单打开站内主页并关闭弹窗', async () => {
    const open = vi.fn()
    const close = vi.fn()
    mount(<LargeTrackActions track={track} playlistId="system:favorites" onFavorite={vi.fn()} onClose={close} onOpenUploader={open} />)
    fireEvent.click(screen.getByRole('button', {name: '查看 UP 主'}))
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({bvid: 'up:1'})))
    expect(close).toHaveBeenCalledTimes(1)
    expect(mocks.playFromList).not.toHaveBeenCalled()
  })
})

describe('R-BUG-5 多 P 视频卡片菜单与下载边界', () => {
  test('普通端多 P 视频卡片隐藏单曲编辑/歌词/喜欢，下载按可见性展开全部分 P', async () => {
    const part1 = makeTrack({partCount: 3, resolveParts: false})
    const part2 = makeTrack({id: 'bilibili:BV1test:12', source: {...track.source, cid: 12, page: 2}, title: '第二 P', partCount: 3})
    mocks.prepareDownloadSelection.mockResolvedValueOnce({tracks: [part1, part2], failed: 0})
    act(() =>
      useTrackActions.setState({
        menu: {
          track: part1,
          x: 12,
          y: 12,
          visibilityScope: 'season:1:2',
          editLyrics: true,
          favorite: vi.fn(),
          videoCard: {multipart: true}
        }
      })
    )
    mount(<TrackActionsHost />)
    expect(screen.queryByRole('menuitem', {name: '编辑歌曲信息'})).toBeNull()
    expect(screen.queryByRole('menuitem', {name: '匹配或更换歌词'})).toBeNull()
    expect(screen.queryByRole('menuitem', {name: '喜欢'})).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', {name: '下载歌曲'}))
    await waitFor(() => expect(mocks.prepareDownloadSelection).toHaveBeenCalledWith([expect.objectContaining({id: part1.id, resolveParts: true})], 'season:1:2'))
    expect(mocks.chooseDownload).toHaveBeenCalledWith([part1, part2])
  })

  test('大屏 Season 多 P 视频卡片隐藏单曲编辑/歌词/喜欢并展开全部非隐藏分 P，单 P 分集仍保留单曲操作', async () => {
    const multiSeasonCard = makeTrack({partCount: 3, resolveParts: false})
    const part2 = makeTrack({id: 'bilibili:BV1test:12', source: {...track.source, cid: 12, page: 2}, title: '第二 P', partCount: 3})
    mocks.prepareDownloadSelection.mockResolvedValueOnce({tracks: [multiSeasonCard, part2], failed: 0})
    const seasonView = mount(<LargeTrackActions track={multiSeasonCard} rowPrimary="detail" visibilityScope="season:1:2" onClose={vi.fn()} onFavorite={vi.fn(async () => {})} />)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByRole('button', {name: '编辑歌曲信息'})).toBeNull()
    expect(within(dialog).queryByRole('button', {name: '匹配或更换歌词'})).toBeNull()
    expect(within(dialog).queryByRole('button', {name: '喜欢'})).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', {name: '下载歌曲'}))
    await waitFor(() => expect(mocks.prepareDownloadSelection).toHaveBeenCalledWith([expect.objectContaining({id: multiSeasonCard.id, resolveParts: true})], 'season:1:2'))
    expect(mocks.chooseDownload).toHaveBeenCalledWith([multiSeasonCard, part2])
    seasonView.view.unmount()
    seasonView.client.clear()

    // Individual part inside a video's parts page still allows editing, lyrics, favorite, and single-part download.
    mocks.prepareDownloadSelection.mockClear()
    const singlePartView = mount(<LargeTrackActions track={part2} rowPrimary="play" visibilityScope="video:BV1test" onClose={vi.fn()} onFavorite={vi.fn(async () => {})} />)
    const partDialog = await screen.findByRole('dialog')
    expect(within(partDialog).getByRole('button', {name: '编辑歌曲信息'})).toBeTruthy()
    expect(within(partDialog).getByRole('button', {name: '匹配或更换歌词'})).toBeTruthy()
    expect(within(partDialog).getByRole('button', {name: '喜欢'})).toBeTruthy()
    fireEvent.click(within(partDialog).getByRole('button', {name: '下载歌曲'}))
    await waitFor(() => expect(mocks.prepareDownloadSelection).toHaveBeenCalledWith([part2], 'video:BV1test'))
    expect(mocks.prepareDownloadSelection.mock.calls[0]?.[0]?.[0]?.resolveParts).toBeUndefined()
    singlePartView.view.unmount()
    singlePartView.client.clear()
  })
})
