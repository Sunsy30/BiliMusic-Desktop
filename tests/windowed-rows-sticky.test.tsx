// @vitest-environment jsdom
import {act, cleanup, render} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'

const jumpTo = vi.hoisted(() => vi.fn())
let virtualizerOptions: {scrollMargin?: number; count: number} | undefined

vi.mock('@tanstack/react-virtual', () => ({
  defaultRangeExtractor: (range: {startIndex: number; endIndex: number}) => Array.from({length: range.endIndex - range.startIndex + 1}, (_, index) => range.startIndex + index),
  useVirtualizer: (options: {rangeExtractor: (range: {count: number; startIndex: number; endIndex: number; overscan: number}) => number[]; count: number; estimateSize: () => number; getItemKey: (index: number) => string; scrollMargin?: number}) => {
    virtualizerOptions = options
    const margin = options.scrollMargin ?? 0
    const estimate = options.estimateSize()
    const items = options.rangeExtractor({count: options.count, startIndex: 0, endIndex: Math.min(options.count, 4) - 1, overscan: 0}).map(index => {
      const start = margin + index * estimate
      return {index, key: options.getItemKey(index), start, end: start + estimate, size: estimate}
    })
    return {
      getVirtualItems: () => items,
      getTotalSize: () => margin + options.count * estimate,
      measurementsCache: items.map(item => ({start: item.start})),
      range: {startIndex: 0, endIndex: Math.max(0, items.length - 1)},
      scrollToIndex: jumpTo,
      measureElement: () => {},
      getVirtualItemForOffset: () => items[0],
      shouldAdjustScrollPositionOnItemSizeChange: undefined
    }
  }
}))

const {WindowedRows} = await import('../src/shared/WindowedRows')

function rect(top: number, height: number): DOMRect {
  return {x: 0, y: top, top, bottom: top + height, left: 0, right: 320, width: 320, height, toJSON: () => ({})} as DOMRect
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('virtual list margin follows the measured sticky toolbar height instead of a fixed offset', () => {
  const callbacks: Array<() => void> = []
  const observed: Element[] = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        callbacks.push(callback)
      }
      observe(element: Element) {
        observed.push(element)
      }
      disconnect() {}
    }
  )
  const rows = ['a', 'b', 'c', 'd']
  const {container} = render(
    <div data-virtual-scroll="">
      <div className="playlist-sticky-toolbar">工具栏</div>
      <WindowedRows rows={rows} identity={row => row} estimate={40}>
        {(row, _index, measure) => <div {...measure}>{row}</div>}
      </WindowedRows>
    </div>
  )
  const scroller = container.querySelector('[data-virtual-scroll]') as HTMLElement
  const toolbar = container.querySelector('.playlist-sticky-toolbar') as HTMLElement
  const host = container.querySelector('[data-virtual-scroll] > div:last-child') as HTMLElement
  expect(observed).toContain(toolbar)
  expect(observed).toContain(scroller)
  Object.defineProperty(scroller, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 400)})
  Object.defineProperty(scroller, 'clientHeight', {configurable: true, value: 400})
  Object.defineProperty(scroller, 'scrollTop', {configurable: true, writable: true, value: 0})
  let headerHeight = 56
  Object.defineProperty(host, 'getBoundingClientRect', {configurable: true, value: () => rect(headerHeight, 120)})

  act(() => {
    for (const callback of callbacks) callback()
  })
  expect(virtualizerOptions?.scrollMargin).toBe(56)

  headerHeight = 96
  act(() => {
    for (const callback of callbacks) callback()
  })
  expect(virtualizerOptions?.scrollMargin).toBe(96)
})

test('locating an unmounted track uses the full logical index without rendering its prefix', () => {
  const rows = Array.from({length: 10000}, (_, i) => 'id-' + i)
  const {container} = render(
    <div data-virtual-scroll="">
      <WindowedRows className="records" rows={rows} identity={id => id}>
        {(row, _i, measure) => <div {...measure}>{row}</div>}
      </WindowedRows>
    </div>
  )
  const host = container.querySelector('.records')!
  expect(virtualizerOptions?.count).toBe(10000)
  for (const index of [9998, 0]) {
    jumpTo.mockClear()
    const event = new CustomEvent('locate-row', {detail: rows[index], cancelable: true})
    expect(host.dispatchEvent(event)).toBe(false)
    expect(jumpTo).toHaveBeenCalledWith(index, {align: 'center'})
    expect(host.querySelectorAll('[data-index]').length).toBeLessThan(64)
  }
  expect(host.dispatchEvent(new CustomEvent('locate-row', {detail: 'absent', cancelable: true}))).toBe(true)
})

test('a drag pins one stable id beyond the window and releases it on cancellation or reopening', () => {
  const rows = Array.from({length: 10000}, (_, i) => String(i))
  const list = (key: string, pinnedKey?: string) => (
    <div data-virtual-scroll="">
      <WindowedRows key={key} rows={rows} identity={id => id} pinnedKey={pinnedKey}>
        {(id, _i, measure) => <div {...measure}>{id}</div>}
      </WindowedRows>
    </div>
  )
  const {container, rerender} = render(list('first', '9998'))
  const mounted = () => Array.from(container.querySelectorAll('[data-index]'), el => el.textContent)
  expect(mounted()).toEqual(['0', '1', '2', '3', '9998'])
  rows.reverse()
  rerender(list('first', '9998'))
  expect(mounted()).toEqual(rows.slice(0, 4))
  rerender(list('first', '0'))
  expect(mounted()).toHaveLength(5)
  rerender(list('first'))
  expect(mounted()).toHaveLength(4)
  rerender(list('second'))
  expect(mounted()).toHaveLength(4)
})
