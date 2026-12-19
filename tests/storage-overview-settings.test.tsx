// @vitest-environment jsdom
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import type {StorageOverview_Serialize as StorageOverview} from '../src/services/bindings.gen'

const fixture = vi.hoisted(() => ({
  options: [] as Array<{enabled?: boolean}>,
  query: {
    isPending: false,
    error: null as unknown,
    data: undefined as StorageOverview | undefined,
    isFetching: false,
    refetch: vi.fn(async () => undefined)
  },
  invoke: vi.fn(async () => undefined)
}))

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: {enabled?: boolean}) => {
    fixture.options.push(options)
    return fixture.query
  }
}))
vi.mock('@tauri-apps/api/core', () => ({invoke: fixture.invoke}))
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
  fixture.options.length = 0
  fixture.query = {
    isPending: false,
    error: null,
    data: undefined,
    isFetching: false,
    refetch: vi.fn(async () => undefined)
  }
  fixture.invoke = vi.fn(async () => undefined)
})

afterEach(cleanup)

describe('StorageOverviewContent', () => {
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
    expect(rows.map(row => row.querySelector('.ui-compact-row-title')?.textContent)).toEqual(['播放缓存', '插件封面缓存', '下载文件', '安装包缓存', '热搜缓存'])
    expect(rows.map(row => row.querySelector('.ui-compact-row-tail')?.textContent)).toEqual(['1.0 GB', '648 KB', '24.0 GB', '200 MB', '12 MB'])
    expect(rows[0].querySelector('.ui-compact-row-description')?.textContent).toBe('上限 1.0 GB · 可回收')
    expect(rows[2].querySelector('.ui-compact-row-description')?.textContent).toBe('无固定上限')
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
    const errorConsumer = multiView.container.querySelector('.storage-consumers li:last-child') as HTMLElement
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
    expect(screen.getByText('上限 8381903.2 GB · 可回收')).toBeTruthy()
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

describe('StorageOverviewSettings', () => {
  test('only queries while expanded and renders the live overview content', () => {
    fixture.query.data = normal
    const {container} = render(<StorageOverviewSettings />)
    expect(fixture.options.at(-1)?.enabled).toBe(false)
    expect(fixture.invoke).not.toHaveBeenCalled()
    expect(screen.queryByText('应用占用合计')).toBeNull()

    const details = container.querySelector('details') as HTMLDetailsElement
    details.open = true
    fireEvent(details, new Event('toggle', {bubbles: false}))
    expect(fixture.options.at(-1)?.enabled).toBe(true)
    expect(screen.getByText('应用占用合计')).toBeTruthy()
    expect(within(container).getByText('播放缓存')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', {name: '刷新'}))
    expect(fixture.query.refetch).toHaveBeenCalledTimes(1)

    details.open = false
    fireEvent(details, new Event('toggle', {bubbles: false}))
    expect(fixture.options.at(-1)?.enabled).toBe(false)
  })

  test('passes command errors into the alert', () => {
    fixture.query.error = 'permission denied'
    const {container} = render(<StorageOverviewSettings />)
    const details = container.querySelector('details') as HTMLDetailsElement
    details.open = true
    fireEvent(details, new Event('toggle', {bubbles: false}))
    expect(screen.getByRole('alert').textContent).toBe('错误：permission denied')
  })
})
