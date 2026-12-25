// @vitest-environment jsdom
import {cleanup, fireEvent, render, screen} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import {SidebarResizeHandle} from '../src/shared/SidebarResizeHandle'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('tablet sidebar ignores quick swipes, rolls back cancelled drags and saves a held drag', () => {
  vi.useFakeTimers()
  const setItem = vi.fn()
  vi.stubGlobal('localStorage', {getItem: () => null, setItem})
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const container = document.body.appendChild(document.createElement('div'))
  container.style.padding = '0'
  Object.defineProperty(container, 'clientWidth', {value: 1024})
  render(<SidebarResizeHandle tablet />, {container})
  const handle = screen.getByRole('separator')
  handle.setPointerCapture = vi.fn()
  handle.hasPointerCapture = () => false
  const touch = (type: string, clientX: number) => {
    const event = new MouseEvent(type, {clientX, bubbles: true})
    fireEvent(handle, Object.assign(event, {pointerId: 1, isPrimary: true, pointerType: 'touch'}))
  }
  touch('pointerdown', 312)
  touch('pointermove', 342)
  vi.advanceTimersByTime(500)
  touch('pointerup', 342)
  expect(handle.getAttribute('aria-valuenow')).toBe('236')
  for (const end of ['pointercancel', 'pointerup']) {
    touch('pointerdown', 312)
    vi.advanceTimersByTime(400)
    touch('pointermove', 362)
    expect(handle.getAttribute('aria-valuenow')).toBe('286')
    touch(end, 362)
    expect(handle.getAttribute('aria-valuenow')).toBe(end === 'pointercancel' ? '236' : '286')
  }
  expect(setItem).toHaveBeenCalledTimes(1)
  expect(setItem).toHaveBeenCalledWith('bilimusic-library-width', '286')
})
