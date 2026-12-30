// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import type {StorageOverview_Serialize as StorageOverview} from '../src/services/bindings.gen'

import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {installDirectionalFocus} from '../src/large-screen/focus'
import {advanceAccountEpoch} from '../src/services/accountScope'

const invoke = vi.hoisted(() => vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>())
vi.mock('@tauri-apps/api/core', async load => ({...(await load<typeof import('@tauri-apps/api/core')>()), isTauri: () => true, invoke}))
vi.mock('../src/features/player/playerStore', () => ({usePlayerStore: {getState: () => ({current: {id: 'song'}})}}))
vi.mock('../src/services/desktopApi', () => ({inDesktopShell: true, commandErrorMessage: (error: unknown) => `错误：${String(error)}`}))

const {StorageOverviewContent} = await import('../src/features/settings/StorageOverviewContent')
const {StorageOverviewSettings} = await import('../src/features/settings/StorageOverviewSettings')

const GiB = 1024 ** 3
const MiB = 1024 ** 2

const normal: StorageOverview = {
  volumes: [{id: 'C:', totalBytes: 512 * GiB, availableBytes: 180 * GiB, state: 'ok', errorKind: null}],
  totalBytes: 27_304_126_464,
  consumers: [
    {id: 'playback_cache', bytes: 1 * GiB, limitBytes: 1 * GiB, reclaimable: true, volumeIds: ['C:'], errorKind: null},
    {id: 'plugin_artwork', bytes: 648 * 1024, limitBytes: 100 * MiB, reclaimable: true, volumeIds: ['C:'], errorKind: null},
    {id: 'downloads', bytes: 24 * GiB, limitBytes: null, reclaimable: false, volumeIds: ['C:'], errorKind: null},
    {id: 'updates', bytes: 200 * MiB, limitBytes: null, reclaimable: true, volumeIds: ['C:'], errorKind: null},
    {id: 'hot_search', bytes: 12 * MiB, limitBytes: null, reclaimable: true, volumeIds: ['C:'], errorKind: null}
  ]
}

beforeEach(() => {
  invoke.mockReset()
  invoke.mockImplementation(async cmd => (cmd === 'storage_overview' ? normal : undefined))
  vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('StorageOverviewContent', () => {
  test('keeps private audio imports out of cache cleanup', () => {
    const data = {...normal, consumers: [...normal.consumers, {...normal.consumers[2], id: 'local_music'}]}
    render(<StorageOverviewContent data={data} onRefresh={vi.fn()} />)
    const items = within(screen.getByRole('list', {name: '其他应用占用'}))
    expect(items.getByText('本地音乐')).toBeTruthy()
    expect(items.getByText(/导入的音频副本/)).toBeTruthy()
  })

  test('renders volume summary, total and compact consumer rows with right-aligned full sizes', () => {
    const onRefresh = vi.fn()
    const {container} = render(<StorageOverviewContent data={normal} onRefresh={onRefresh} />)
    expect(screen.getByRole('list', {name: '存储卷摘要'})).toBeTruthy()
    expect(screen.getByText('C 盘')).toBeTruthy()
    expect(screen.getByText('空间充足')).toBeTruthy()
    expect(screen.getByText('可用 180.0 GB / 共 512.0 GB')).toBeTruthy()
    const progress = screen.getByRole('progressbar', {name: 'C 盘 使用量'})
    expect(progress.getAttribute('max')).toBe(String(512 * GiB))
    expect(progress.getAttribute('value')).toBe(String(332 * GiB))

    expect(screen.getByText('应用占用合计')).toBeTruthy()
    expect(container.querySelector('.storage-total .ui-compact-row-tail')?.textContent).toBe('25.4 GB')
    const rows = [...container.querySelectorAll('.storage-consumers .ui-compact-row')]
    expect(rows).toHaveLength(5)
    expect(rows.map(row => row.querySelector('.ui-compact-row-title')?.textContent)).toEqual(['播放缓存', '插件封面缓存', '安装包缓存', '热搜缓存', '下载文件'])
    expect(rows.map(row => row.querySelector('.ui-compact-row-tail')?.textContent)).toEqual(['1.0 GB', '648 KB', '200 MB', '12 MB', '24.0 GB'])
    expect(rows[0].querySelector('.ui-compact-row-description')?.textContent).toBe('上限 1.0 GB · 清理影响离线播放')
    expect(rows[4].querySelector('.ui-compact-row-description')?.textContent).toContain('下载列表')
    for (const row of rows) {
      expect(row.querySelector('.ui-compact-row-copy')).toBeTruthy()
      expect(row.querySelector('.ui-compact-row-tail')).toBeTruthy()
    }

    fireEvent.click(screen.getByRole('button', {name: '刷新'}))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  test('keeps low-space, multi-volume and read-failure states visible', () => {
    const low: StorageOverview = {
      ...normal,
      volumes: [{id: 'C:', totalBytes: 256 * GiB, availableBytes: 120 * MiB, state: 'danger', errorKind: null}],
      consumers: normal.consumers.slice(0, 4)
    }
    const lowView = render(<StorageOverviewContent data={low} />)
    expect(lowView.getByText('空间严重不足')).toBeTruthy()
    expect(lowView.container.querySelector('.storage-volume')?.getAttribute('data-state')).toBe('danger')
    lowView.unmount()

    const multi: StorageOverview = {
      ...normal,
      volumes: [
        {id: 'C:', totalBytes: 512 * GiB, availableBytes: 16 * GiB, state: 'warning', errorKind: null},
        {id: 'D:', totalBytes: null, availableBytes: null, state: 'ok', errorKind: 'permission_denied'},
        {id: '\\\\server\\share', totalBytes: null, availableBytes: null, state: 'ok', errorKind: 'path_unavailable'}
      ],
      consumers: [...normal.consumers.slice(0, 3), {id: 'diagnostics', bytes: 0, limitBytes: null, reclaimable: false, volumeIds: [], errorKind: 'permission_denied'}]
    }
    const multiView = render(<StorageOverviewContent data={multi} />)
    expect(multiView.getAllByRole('listitem')).toHaveLength(7)
    const volumes = [...multiView.container.querySelectorAll('.storage-volume')]
    expect(volumes).toHaveLength(3)
    expect(volumes[0].textContent).toContain('空间偏低')
    expect(volumes[0].querySelector('progress')).toBeTruthy()
    expect(volumes[1].textContent).toContain('没有访问权限')
    expect(volumes[1].textContent).toContain('无法读取容量信息')
    expect(volumes[1].querySelector('progress')).toBeNull()
    expect(volumes[2].textContent).toContain('路径不可用')
    expect(volumes[2].textContent).toContain('无法读取容量信息')
    expect(volumes[2].getAttribute('data-error')).toBe('path_unavailable')
    const errorConsumer = multiView.container.querySelector('[aria-label="本机记录"] li') as HTMLElement
    expect(errorConsumer.textContent).toContain('诊断记录')
    expect(errorConsumer.textContent).toContain('无法读取占用（没有访问权限）')
    expect(errorConsumer.querySelector('.ui-compact-row-tail')?.textContent).toBe('—')
    expect(errorConsumer.querySelector('.storage-consumer-size')?.getAttribute('data-error')).toBe('permission_denied')
  })

  test('does not truncate long identifiers, descriptions or capacities', () => {
    const long: StorageOverview = {
      volumes: [{id: '\\\\file-server\\an-exceptionally-long-audio-library-share-name', totalBytes: 9_000_000_000_000_000, availableBytes: 7_000_000_000_000_000, state: 'warning', errorKind: null}],
      totalBytes: 9_000_000_000_000_000,
      consumers: [{id: 'plugin_data_with_an_exceptionally_long_identifier_for_a_narrow_screen', bytes: 9_000_000_000_000_000, limitBytes: 9_000_000_000_000_000, reclaimable: true, volumeIds: [], errorKind: null}]
    }
    const {container} = render(<StorageOverviewContent data={long} />)
    expect(screen.getByText('网络位置')).toBeTruthy()
    expect(screen.getAllByText('8381903.2 GB').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('上限 8381903.2 GB')).toBeTruthy()
    const title = container.querySelector('.storage-consumers .ui-compact-row-title')
    expect(title?.textContent).toBe('plugin_data_with_an_exceptionally_long_identifier_for_a_narrow_screen')
    const tail = container.querySelector('.storage-consumers .ui-compact-row-tail')
    expect(tail?.textContent).toBe('8381903.2 GB')
    expect(tail?.textContent).not.toContain('…')
  })

  test('keeps loading, error, empty and refreshing states', () => {
    const loading = render(<StorageOverviewContent loading />)
    expect(loading.getByRole('status').textContent).toContain('正在读取存储信息')
    loading.unmount()

    const error = render(<StorageOverviewContent error="读取存储信息失败：没有访问权限" />)
    expect(error.getByRole('alert').textContent).toBe('读取存储信息失败：没有访问权限')
    error.unmount()

    const empty = render(<StorageOverviewContent data={{volumes: [], consumers: [], totalBytes: 0}} />)
    expect(empty.getByText('无法读取磁盘剩余空间。')).toBeTruthy()
    expect(empty.getByText('暂未发现应用占用的存储空间。')).toBeTruthy()
    empty.unmount()

    const refreshing = render(<StorageOverviewContent data={normal} refreshing />)
    expect((refreshing.getByRole('button', {name: '刷新'}) as HTMLButtonElement).disabled).toBe(true)
  })
})

const button = (name: string) => screen.getByRole('button', {name}) as HTMLButtonElement
function openStorage() {
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
  const {container} = render(
    <QueryClientProvider client={client}>
      <StorageOverviewSettings />
    </QueryClientProvider>
  )
  expect(invoke).not.toHaveBeenCalled()
  const details = container.querySelector('details')!
  fireEvent.click(container.querySelector('summary')!)
  fireEvent(details, new Event('toggle'))
  return {client, details}
}

function overviewWith(...ids: string[]): StorageOverview {
  return {...normal, consumers: ids.map(id => ({id, bytes: MiB, volumeIds: ['C:'], errorKind: null, limitBytes: null, reclaimable: true}))}
}

const writes = () => invoke.mock.calls.filter(([cmd]) => cmd.endsWith('_clear') || cmd === 'storage_clear_cache').map(([cmd, args]) => [cmd, args])

describe('StorageOverviewSettings', () => {
  test('only queries while expanded and refreshes the live overview', async () => {
    const {client, details} = openStorage()
    await screen.findByText('播放缓存')
    fireEvent.click(button('刷新'))
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2))
    fireEvent.click(details.querySelector('summary')!)
    fireEvent(details, new Event('toggle'))
    await client.invalidateQueries()
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  test('passes command errors into the alert', async () => {
    invoke.mockRejectedValueOnce('permission denied')
    openStorage()
    expect((await screen.findByRole('alert')).textContent).toBe('错误：permission denied')
  })

  test('never includes protected, unreadable, empty or unknown rows, even with stale reclaimable flags', async () => {
    const data = overviewWith('playback_cache', 'hot_search', 'sync_cache', 'updates', 'plugin_artwork', 'diagnostics', 'main_database', 'downloads', 'plugin_data', 'plugin_blobs', 'recommendations', 'music_lexicon', 'new_cache', 'constructor')
    data.consumers[2].reclaimable = false
    data.consumers[3].errorKind = 'permission_denied'
    data.consumers[4].bytes = 0
    invoke.mockResolvedValue(data)
    openStorage()
    fireEvent.click(await screen.findByRole('button', {name: '清理缓存'}))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getAllByRole('checkbox').map(e => [e.getAttribute('aria-label'), (e as HTMLInputElement).checked])).toEqual([
      ['播放缓存', false],
      ['热搜缓存', true]
    ])
    expect(dialog.getByText(/音源失效/)).toBeTruthy()
    fireEvent.click(dialog.getByRole('checkbox', {name: '热搜缓存'}))
    expect(button('清理所选').disabled).toBe(true)
    fireEvent.click(button('取消'))
    expect(writes()).toEqual([])
  })

  test('runs selected items once, refreshes after partial failure, and measures only selected sizes', async () => {
    const data = overviewWith('playback_cache', 'sync_cache', 'updates', 'downloads')
    const after = overviewWith('playback_cache', 'sync_cache', 'updates', 'downloads')
    after.consumers[2].bytes = 0
    after.consumers[3].bytes = 5 * GiB
    let reads = 0
    invoke.mockImplementation(async cmd => {
      if (cmd === 'storage_overview') return ++reads === 1 ? data : after
      if (cmd === 'storage_clear_cache' && writes().length === 1) throw new Error('正在同步')
    })
    openStorage()
    fireEvent.click(await screen.findByRole('button', {name: '清理缓存'}))
    const confirm = button('清理所选')
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    const message = (await screen.findByRole('alert')).textContent
    expect(message).toContain('减少 1 MB')
    expect(message).toContain('正在同步')
    expect(reads).toBe(2)
    expect(writes()).toEqual([
      ['storage_clear_cache', {cache: 'sync_cache'}],
      ['storage_clear_cache', {cache: 'updates'}]
    ])
  })

  test('playback requires opt in, protects the active track and refreshes offline music', async () => {
    const status = {usedBytes: 1024, limitBytes: GiB, tracks: 1, completeTracks: 1}
    invoke.mockImplementation(async cmd => (cmd === 'storage_overview' ? overviewWith('playback_cache') : status))
    const {client} = openStorage()
    const changed = vi.fn()
    window.addEventListener('bilimusic-offline-files-changed', changed, {once: true})
    fireEvent.click(await screen.findByRole('button', {name: '清理缓存'}))
    expect(button('清理所选').disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', {name: '播放缓存'}))
    fireEvent.click(button('清理所选'))
    await screen.findByText(/已保留正在使用/)
    expect(writes()).toEqual([['playback_cache_clear', {playingTrackId: 'song'}]])
    expect(changed).toHaveBeenCalledTimes(1)
    expect(client.getQueryData(['playback-cache'])).toEqual(status)
  })

  test('remote Enter toggles a cache once per press and never submits the dialog', async () => {
    const dispose = installDirectionalFocus()
    try {
      openStorage()
      fireEvent.click(await screen.findByRole('button', {name: '清理缓存'}))
      const box = screen.getByRole<HTMLInputElement>('checkbox', {name: '播放缓存'})
      expect(box.checked).toBe(false)
      fireEvent.keyDown(box, {key: 'Enter'})
      fireEvent.keyDown(box, {key: 'Enter', repeat: true})
      expect(box.checked).toBe(true)
      fireEvent.keyDown(box, {key: 'Enter'})
      expect(box.checked).toBe(false)
      expect(writes()).toEqual([])
    } finally {
      dispose()
    }
  })

  test('does not report reclaimed bytes when the post-cleanup measurement fails', async () => {
    invoke.mockResolvedValueOnce(overviewWith('hot_search')).mockResolvedValueOnce(undefined).mockRejectedValueOnce('读取失败')
    openStorage()
    fireEvent.click(await screen.findByRole('button', {name: '清理缓存'}))
    fireEvent.click(button('清理所选'))
    await screen.findByText(/暂时无法核对剩余占用/)
    expect(screen.queryByText(/占用减少/)).toBeNull()
    expect(button('清理缓存').disabled).toBe(true)
    expect(writes()).toEqual([['storage_clear_cache', {cache: 'hot_search'}]])
  })

  test('account change stops a queued cleanup and dismisses stale consent', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    invoke.mockImplementation(async cmd => (cmd === 'storage_overview' ? overviewWith('plugin_artwork', 'hot_search') : gate))
    openStorage()
    fireEvent.click(await screen.findByRole('button', {name: '清理缓存'}))
    fireEvent.click(button('清理所选'))
    await act(async () => {
      advanceAccountEpoch()
      release()
    })
    expect(writes()).toEqual([['storage_clear_cache', {cache: 'plugin_artwork'}]])
    expect(Boolean(screen.queryByRole('dialog'))).toBe(false)
    expect(Boolean(screen.queryByText(/清理完成/))).toBe(false)
  })

  test('diagnostics require separate review and permanent confirmation scoped to the active profile', async () => {
    invoke.mockImplementation(async cmd => {
      if (cmd === 'storage_overview') return overviewWith('diagnostics', 'downloads')
      if (cmd === 'account_session') return 'test-session'
      if (cmd === 'diagnostics_recent') return [{at: 0, event: {area: 'startup', step: 'database', operation: 'op', outcome: 'succeeded'}}]
      return {}
    })
    openStorage()
    fireEvent.click(await screen.findByRole('button', {name: '查看与清空诊断记录'}))
    await waitFor(() => expect(button('清空记录').disabled).toBe(false))
    fireEvent.click(button('清空记录'))
    expect(screen.getByRole('alert').textContent).toContain('无法恢复')
    fireEvent.click(button('取消'))
    expect(writes()).toEqual([])
    fireEvent.click(button('清空记录'))
    fireEvent.click(button('永久清空'))
    await screen.findByText('诊断已清空')
    expect(writes()).toEqual([['diagnostics_clear', {expectedAccountSession: 'test-session'}]])
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'storage_overview')).toHaveLength(2)
  })
})
