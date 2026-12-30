// @vitest-environment jsdom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import type {QueryClient} from '@tanstack/react-query'
import {invoke} from '@tauri-apps/api/core'
import {startBackgroundSync} from '../src/services/backgroundSync'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn()
}))

vi.mock('../src/services/platform', () => ({
  isIOS: false,
  isAndroid: false,
  isOHOS: false,
  isMobile: false,
  isLargeScreen: false
}))

vi.mock('../src/services/playlistImport', () => ({
  usePlaylistImport: {
    getState: () => ({job: null})
  }
}))

describe('ARCH-08 / D-06 backgroundSync event-driven scheduling & single-flight', () => {
  const invokeMock = vi.mocked(invoke)
  const queryClient = {
    invalidateQueries: vi.fn().mockResolvedValue(undefined)
  } as unknown as QueryClient

  beforeEach(() => {
    vi.useFakeTimers()
    invokeMock.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('issues 0 sync_background IPC calls during 60 seconds of idle time', async () => {
    invokeMock.mockImplementation(async (_command, args) => {
      const {hint} = args as {hint: string}
      return {
        statistics: false,
        nextDueMs: hint === 'configured' ? 180_000 : null
      }
    })
    const setIntervalSpy = vi.spyOn(window, 'setInterval')
    const stop = startBackgroundSync(queryClient)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(setIntervalSpy).not.toHaveBeenCalled()
      expect(invokeMock).toHaveBeenCalledTimes(1)
      expect(invokeMock).toHaveBeenCalledWith('sync_background', {hint: 'configured', bulkImport: false})

      invokeMock.mockClear()
      // 60 seconds of idle time -> strictly 0 IPC calls.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(invokeMock).toHaveBeenCalledTimes(0)

      // Advancing the remaining 120 seconds reaches the exact 180s wake deadline -> 1 single-shot tick.
      await vi.advanceTimersByTimeAsync(120_000)
      expect(invokeMock).toHaveBeenCalledTimes(1)
      expect(invokeMock).toHaveBeenCalledWith('sync_background', {hint: 'tick', bulkImport: false})

      // Once Rust returns nextDueMs: null, another 60s of idle time issues 0 calls.
      invokeMock.mockClear()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(invokeMock).toHaveBeenCalledTimes(0)
    } finally {
      stop()
      setIntervalSpy.mockRestore()
    }
  })

  it('coalesces concurrent triggers into a single in-flight IPC call', async () => {
    const resolvers: Array<(value: unknown) => void> = []
    invokeMock.mockImplementation(
      () =>
        new Promise(resolve => {
          resolvers.push(resolve)
        })
    )
    const stop = startBackgroundSync(queryClient)
    try {
      expect(invokeMock).toHaveBeenCalledTimes(1)
      // Fire a burst of concurrent triggers while the first request is in flight.
      window.dispatchEvent(new Event('online'))
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('bilimusic-statistics-sync-requested'))
      window.dispatchEvent(new Event('bilimusic-data-changed'))
      window.dispatchEvent(new Event('bilimusic-data-changed'))
      await vi.advanceTimersByTimeAsync(0)

      expect(invokeMock).toHaveBeenCalledTimes(1)

      // Resolve first in-flight call -> runs exactly one coalesced highest-priority follow-up ('data').
      resolvers.shift()?.({statistics: false, nextDueMs: 180_000})
      await vi.advanceTimersByTimeAsync(0)
      expect(invokeMock).toHaveBeenCalledTimes(2)
      expect(invokeMock).toHaveBeenLastCalledWith('sync_background', {hint: 'data', bulkImport: false})

      // Resolve follow-up -> schedules 10s dirty flush timer, no extra overlapping calls.
      resolvers.shift()?.({statistics: false, nextDueMs: 10_000})
      await vi.advanceTimersByTimeAsync(0)
      expect(invokeMock).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(9_999)
      expect(invokeMock).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(1)
      expect(invokeMock).toHaveBeenCalledTimes(3)
      expect(invokeMock).toHaveBeenLastCalledWith('sync_background', {hint: 'tick', bulkImport: false})
      resolvers.shift()?.({statistics: false, nextDueMs: null})
      await vi.advanceTimersByTimeAsync(0)
    } finally {
      stop()
    }
  })
})
