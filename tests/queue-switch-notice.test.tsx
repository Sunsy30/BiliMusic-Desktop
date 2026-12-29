// @vitest-environment jsdom
import {act, cleanup, render, screen} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import {QueueSwitchNotice} from '../src/features/player/QueueSwitchNotice'

const {state, dismiss} = vi.hoisted(() => ({
  state: {queueFeedback: undefined as {serial: number; title?: string} | undefined},
  dismiss: vi.fn()
}))
vi.mock('../src/features/player/playerStore', () => ({usePlayerStore: (select: (value: typeof state) => unknown) => select(state)}))
vi.mock('../src/features/player/playerShell', () => ({dismissQueueFeedback: dismiss}))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

test('queue switch notice stays outside the covered player and only dismisses the latest switch', () => {
  vi.useFakeTimers()
  const view = () => (
    <div className="app-shell" inert>
      <footer className="player-dock" />
      <QueueSwitchNotice playerOpen={false} />
    </div>
  )
  const {container, rerender} = render(view())
  const dock = container.querySelector('footer')!
  vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 550, 360, 98))
  expect(screen.queryByRole('status')).toBeNull()
  state.queueFeedback = {serial: 1, title: '合集'}
  rerender(view())
  const notice = screen.getByRole('status')
  expect(container.contains(notice)).toBe(false)
  expect(notice.style.bottom).toBe(`${window.innerHeight - 550 + 12}px`)
  expect(notice.style.left).toBe('180px')
  expect(notice.textContent).toBe('已切换到 合集')
  act(() => vi.advanceTimersByTime(1500))
  state.queueFeedback = {serial: 2}
  rerender(view())
  expect(screen.getByRole('status').textContent).toBe('已切换播放队列')
  act(() => vi.advanceTimersByTime(1000))
  expect(dismiss).not.toHaveBeenCalled()
  act(() => vi.advanceTimersByTime(1400))
  expect(dismiss).toHaveBeenCalledExactlyOnceWith(2)
})
