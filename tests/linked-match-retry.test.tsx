// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import {LinkedMatchStatus} from '../src/features/library/LinkedMatchControls'
import {useOfflinePlayback} from '../src/features/player/offlinePlayback'
import * as matching from '../src/services/linkedBatchMatching'

afterEach(() => {
  cleanup()
  matching.useLinkedMatchJobs.setState({}, true)
  useOfflinePlayback.setState({offline: false})
  vi.useRealTimers()
})

function renderMatch(large: boolean) {
  vi.useFakeTimers()
  const resume = vi.spyOn(matching, 'runLinkedMatch').mockResolvedValue(undefined)
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <LinkedMatchStatus folderId={42} large={large} />
    </QueryClientProvider>
  )
  const pause = (retryAt: number, working = false) => {
    const job = {state: 'paused', reason: 'rateLimited', retryAt, runId: 'test', overwriteLegacy: false, done: 3, total: 10, matched: 2, skipped: 0, protected: 0, unmatched: 0, conflicts: 0, failed: 0} as const
    act(() => matching.useLinkedMatchJobs.setState({42: {job, working}}))
    return screen.getByRole<HTMLButtonElement>('button', {name: '继续匹配'})
  }
  return {pause, resume}
}

test.each([false, true])('a late pause allows manual resume immediately (large=%s)', large => {
  const {pause, resume} = renderMatch(large)
  const deadline = Date.now() + 60_000
  act(() => vi.advanceTimersByTime(61_000))
  const button = pause(deadline)
  expect(screen.getByRole('status').textContent).toContain('可重试')
  expect(button.disabled).toBe(false)
  expect(resume).not.toHaveBeenCalled()
  fireEvent.click(button)
  expect(resume).toHaveBeenCalledTimes(1)
  expect(resume).toHaveBeenCalledWith(42, expect.anything())
})

test('matching waits for the latest deadline and never resumes automatically', () => {
  const {pause, resume} = renderMatch(false)
  const deadline = Date.now() + 60_000
  pause(deadline)
  const button = pause(deadline + 1000)
  act(() => vi.advanceTimersByTime(60_999))
  expect(button.disabled).toBe(true)
  act(() => vi.advanceTimersByTime(1))
  expect(button.disabled).toBe(false)
  expect(screen.getByRole('status').textContent).toContain('可重试')
  expect(resume).not.toHaveBeenCalled()
})

test('an expired deadline does not override offline or busy state', () => {
  const {pause, resume} = renderMatch(true)
  const deadline = Date.now() - 1
  expect(pause(deadline, true).disabled).toBe(true)
  act(() => useOfflinePlayback.setState({offline: true}))
  const button = pause(deadline)
  expect(button.disabled).toBe(true)
  act(() => useOfflinePlayback.setState({offline: false}))
  expect(button.disabled).toBe(false)
  expect(resume).not.toHaveBeenCalled()
})
