// @vitest-environment jsdom
import {afterEach, describe, expect, test, vi} from 'vitest'

const backMock = vi.hoisted(() => ({
  dispatchBack: vi.fn(() => true)
}))

vi.mock('../src/services/platform', () => ({
  isIOS: true,
  isMobile: true
}))

vi.mock('../src/shared/overlayStack', () => ({
  dispatchBack: backMock.dispatchBack,
  isTopOverlay: () => true
}))

const {installMobileGestures} = await import('../src/shared/mobileGestures')

function makeTouchEvent(type: string, clientX: number, clientY: number, timeStamp: number) {
  const event = new Event(type, {bubbles: true, cancelable: true}) as unknown as TouchEvent
  const touch = {clientX, clientY}
  Object.defineProperty(event, 'touches', {value: type === 'touchend' ? [] : [touch]})
  Object.defineProperty(event, 'changedTouches', {value: [touch]})
  Object.defineProperty(event, 'timeStamp', {value: timeStamp})
  return event
}

let installed = false

afterEach(() => {
  backMock.dispatchBack.mockClear()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('U-13: iOS fallbackBack excludes horizontally scrollable containers', () => {
  test('left-edge rightward swipe inside a horizontally scrollable strip does not trigger fallbackBack, while normal content does', () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn(() => ({matches: false}))
    })
    Object.defineProperty(window, 'innerWidth', {configurable: true, value: 390})
    if (!installed) {
      installMobileGestures()
      installed = true
    }

    const tabStrip = document.createElement('div')
    tabStrip.style.overflowX = 'auto'
    Object.defineProperty(tabStrip, 'scrollWidth', {configurable: true, value: 800})
    Object.defineProperty(tabStrip, 'clientWidth', {configurable: true, value: 390})
    const tabItem = document.createElement('span')
    tabItem.textContent = '合集分栏'
    tabStrip.appendChild(tabItem)

    const plainBox = document.createElement('div')
    plainBox.textContent = '普通正文'
    document.body.append(tabStrip, plainBox)

    // 1. Swipe from left edge (x=10 -> x=160) starting on tabItem inside horizontally scrollable strip
    tabItem.dispatchEvent(makeTouchEvent('touchstart', 10, 120, 100))
    const moveOnStrip = makeTouchEvent('touchmove', 120, 122, 160)
    tabItem.dispatchEvent(moveOnStrip)
    tabItem.dispatchEvent(makeTouchEvent('touchend', 160, 122, 200))

    expect(moveOnStrip.defaultPrevented).toBe(false)
    expect(backMock.dispatchBack).not.toHaveBeenCalled()

    // 2. Swipe from left edge (x=10 -> x=160) on non-scrollable content still triggers fallbackBack
    plainBox.dispatchEvent(makeTouchEvent('touchstart', 10, 220, 300))
    const moveOnPlain = makeTouchEvent('touchmove', 120, 222, 360)
    plainBox.dispatchEvent(moveOnPlain)
    plainBox.dispatchEvent(makeTouchEvent('touchend', 160, 222, 400))

    expect(moveOnPlain.defaultPrevented).toBe(true)
    expect(backMock.dispatchBack).toHaveBeenCalledTimes(1)
  })
})
