import {test, expect, vi} from 'vitest'
import {beforeListeningSeek} from '../src/features/player/listeningSeek'
import {startListeningStatistics} from '../src/features/player/listeningStatistics'
import {invoke} from '@tauri-apps/api/core'

const playback = vi.hoisted(() => ({position: 0, status: 'playing', notify: () => {}}))
vi.mock('../src/services/platform', () => ({isMobile: false}))
vi.mock('../src/services/desktopApi', () => ({inDesktopShell: true}))
vi.mock('../src/shared/randomUuid', () => ({randomUuid: () => 'session'}))
vi.mock('@tauri-apps/api/core', () => ({invoke: vi.fn().mockResolvedValue('account')}))
vi.mock('../src/features/player/playerStore', () => {
  const getState = () => ({current: {id: 'bilibili:A:1'}, rate: 2, status: playback.status})
  return {
    playbackClock: () => playback.position,
    usePlayerStore: {
      getState,
      subscribe(callback: (s: ReturnType<typeof getState>) => void) {
        playback.notify = () => callback(getState())
        return () => {
          playback.notify = () => {}
        }
      }
    }
  }
})

test('twice-speed counts wall time and ignores seek jumps, stalled output and pause', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', Object.assign(new EventTarget(), {setInterval, clearInterval}))
  const stop = startListeningStatistics()
  try {
    await Promise.resolve()
    const advance = (delta: number) => {
      playback.position += delta
      vi.advanceTimersByTime(1000)
    }
    for (let i = 0; i < 15; i++) advance(2)
    expect(playback.position).toBe(30)
    expect(invoke).toHaveBeenCalledWith('listening_record', expect.objectContaining({seconds: 15, sessionId: 'session', scope: 'account'}))
    vi.advanceTimersByTime(999)
    beforeListeningSeek(32)
    playback.position = 32
    vi.advanceTimersByTime(1)
    advance(2)
    playback.status = 'paused'
    playback.notify()
    playback.status = 'playing'
    playback.notify()
    advance(0)
    advance(100)
    advance(-20)
    playback.status = 'paused'
    playback.notify()
    advance(2)
  } finally {
    stop?.()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'listening_record')).toHaveLength(2)
  expect(invoke).toHaveBeenLastCalledWith('listening_record', expect.objectContaining({seconds: 1, sessionId: 'session'}))
})
