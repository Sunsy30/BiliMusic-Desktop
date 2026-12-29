// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act, cleanup, renderHook, waitFor} from '@testing-library/react'
import type {ReactNode} from 'react'
import {afterEach, expect, test, vi} from 'vitest'
import {useLinkedFolderRefresh} from '../src/features/library/useLinkedFolderRefresh'
import {linkedFolderKey, linkedRefreshKey, reloadLinkedFolder} from '../src/services/linkedFolders'
import {refreshLinkedFolder} from '../src/services/desktopApi'

vi.mock('../src/services/desktopApi', () => ({refreshLinkedFolder: vi.fn()}))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.mocked(refreshLinkedFolder).mockReset()
})

test('page updates reach first-load observers without rerendering a cached folder', async () => {
  const client = new QueryClient()
  const wrapper = ({children}: {children: ReactNode}) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  let finish!: (folder: Awaited<ReturnType<typeof refreshLinkedFolder>>) => void
  vi.mocked(refreshLinkedFolder).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  let renders = 0
  const cached = renderHook(
    () => {
      renders++
      return useLinkedFolderRefresh(42, false, false, 123)
    },
    {wrapper}
  )
  const initial = renderHook(() => useLinkedFolderRefresh(42, false, false, 0), {wrapper})
  await waitFor(() => expect(cached.result.current.refreshing).toBe(true))
  const baseline = renders
  const progress = vi.mocked(refreshLinkedFolder).mock.calls[0][3]!
  for (const count of [20, 40, 60]) {
    act(() => progress(count))
    await waitFor(() => expect(initial.result.current.read).toBe(count))
    expect(renders).toBe(baseline)
  }
  expect(client.getQueryData(linkedRefreshKey(42))).toEqual({refreshing: true, read: 60})
  finish({folderId: 42, name: 'updated', videos: [], refreshedAt: 321})
  await waitFor(() => expect(cached.result.current.refreshing).toBe(false))
  expect(client.getQueryData(linkedFolderKey(42))).toMatchObject({refreshedAt: 321})
  vi.mocked(refreshLinkedFolder).mockRejectedValueOnce({code: 'bili_auth_required'})
  await expect(reloadLinkedFolder(client, 42)).rejects.toMatchObject({code: 'bili_auth_required'})
  await waitFor(() => expect(cached.result.current.paused).toBe(true))
  expect(client.getQueryData(linkedFolderKey(42))).toMatchObject({refreshedAt: 321})
  cleanup()
  client.clear()
})

function renderPausedRefresh(deliveryDelay: number) {
  vi.useFakeTimers()
  const client = new QueryClient()
  const wrapper = ({children}: {children: ReactNode}) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const refreshedAt = Math.floor(Date.now() / 1000)
  const folder = {folderId: 42, name: 'cached', videos: [], refreshedAt}
  client.setQueryData(linkedFolderKey(42), folder)
  const page = renderHook((offline: boolean) => useLinkedFolderRefresh(42, false, offline, refreshedAt), {wrapper, initialProps: false})
  const error = {code: 'bili_rate_limited', retryAt: Date.now() + 60_000}
  vi.advanceTimersByTime(deliveryDelay)
  act(() => {
    client.setQueryData(linkedRefreshKey(42), {refreshing: false, read: 0, error})
    vi.advanceTimersByTime(0)
  })
  expect(page.result.current.paused).toBe(true)
  return {page, client, folder}
}

test('a rate limit delivered after its deadline allows an immediate manual refresh', async () => {
  const {page, client, folder} = renderPausedRefresh(61_000)
  expect(page.result.current.message).toBe('B 站暂时限制了请求，可重试')
  expect(page.result.current.canRetry).toBe(true)
  expect(refreshLinkedFolder).not.toHaveBeenCalled()
  vi.mocked(refreshLinkedFolder).mockResolvedValueOnce(folder)
  await act(async () => page.result.current.refresh())
  expect(refreshLinkedFolder).toHaveBeenCalledTimes(1)
  page.unmount()
  client.clear()
})

test('the retry deadline only enables the button and respects offline mode', async () => {
  const {page, client} = renderPausedRefresh(0)
  act(() => vi.advanceTimersByTime(59_999))
  expect(page.result.current.canRetry).toBe(false)
  await page.result.current.refresh()
  act(() => vi.advanceTimersByTime(1))
  expect(page.result.current.message).toBe('B 站暂时限制了请求，可重试')
  expect(page.result.current.canRetry).toBe(true)
  page.rerender(true)
  expect(page.result.current.canRetry).toBe(false)
  await page.result.current.refresh()
  expect(refreshLinkedFolder).not.toHaveBeenCalled()
  page.unmount()
  client.clear()
})
