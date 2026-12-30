import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {invoke} from '@tauri-apps/api/core'

vi.mock('@tauri-apps/api/core', () => ({invoke: vi.fn(), isTauri: () => true}))
vi.mock('../src/shared/runtime', () => ({inDesktopShell: true}))
vi.mock('../src/services/accountScope', () => ({accountEpoch: () => 1}))

beforeEach(() => {
  vi.resetModules()
  vi.mocked(invoke).mockReset()
})

afterEach(() => {
  vi.clearAllMocks()
})

test('uploaderAffinityCache evicts rejected requests immediately so retries recover', async () => {
  const {loadRecognitionUploaderAffinities} = await import('../src/services/desktopApi')
  vi.mocked(invoke)
    .mockResolvedValueOnce('session-1')
    .mockRejectedValueOnce(new Error('transient db busy'))
    .mockResolvedValueOnce('session-1')
    .mockResolvedValueOnce([{uploaderId: 42, uploaderName: '', musicPlays: 5}])

  const first = await loadRecognitionUploaderAffinities()
  expect(first.size).toBe(0)

  const second = await loadRecognitionUploaderAffinities()
  expect(second.get('id:42')).toBe(5)
  expect(invoke).toHaveBeenCalledTimes(4)

  // Successful result stays cached within TTL.
  vi.mocked(invoke).mockResolvedValueOnce('session-1')
  const third = await loadRecognitionUploaderAffinities()
  expect(third.get('id:42')).toBe(5)
  expect(invoke).toHaveBeenCalledTimes(5)
})

test('uploaderAffinityCache caches unsupported command errors within TTL to avoid IPC spam', async () => {
  const {loadRecognitionUploaderAffinities} = await import('../src/services/desktopApi')
  vi.mocked(invoke).mockResolvedValueOnce('session-unsupported').mockRejectedValueOnce(new Error('unknown command')).mockResolvedValueOnce('session-unsupported')

  const first = await loadRecognitionUploaderAffinities()
  const second = await loadRecognitionUploaderAffinities()
  expect(first.size).toBe(0)
  expect(second.size).toBe(0)
  expect(invoke).toHaveBeenCalledTimes(3)
})
