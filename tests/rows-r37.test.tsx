// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import postcss, {type Declaration, type Rule} from 'postcss'
import {cleanup, render} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import {MediaRow, RowGroup} from '../src/shared/Rows'

type VirtualizerOptions = {
  count: number
  estimateSize: (index: number) => number
  getItemKey: (index: number) => string
  scrollMargin?: number
  measureElement?: (element: HTMLElement, entry: ResizeObserverEntry | undefined, instance: unknown) => number
  observeElementRect?: (instance: {scrollElement: HTMLElement}, cb: (rect: {width: number; height: number}) => void) => void
}

let virtualizerOptions: VirtualizerOptions | undefined

vi.mock('@tanstack/react-virtual', () => ({
  defaultRangeExtractor: (range: {startIndex: number; endIndex: number}) => Array.from({length: range.endIndex - range.startIndex + 1}, (_, index) => range.startIndex + index),
  measureElement: (element: HTMLElement, entry: ResizeObserverEntry | undefined) => entry?.borderBoxSize?.[0]?.blockSize ?? element.offsetHeight,
  useVirtualizer: (options: VirtualizerOptions) => {
    virtualizerOptions = options
    const estimate = options.estimateSize(0)
    const margin = options.scrollMargin ?? 0
    const items = Array.from({length: Math.min(options.count, 2)}, (_, index) => {
      const start = margin + index * estimate
      return {index, key: options.getItemKey(index), start, end: start + estimate, size: estimate}
    })
    return {
      getVirtualItems: () => items,
      getTotalSize: () => margin + options.count * estimate,
      measurementsCache: items.map(item => ({start: item.start})),
      range: {startIndex: 0, endIndex: Math.max(0, items.length - 1)},
      scrollToIndex: vi.fn(),
      measureElement: vi.fn(),
      getVirtualItemForOffset: () => items[0],
      shouldAdjustScrollPositionOnItemSizeChange: undefined
    }
  }
}))

const {WindowedRows} = await import('../src/shared/WindowedRows')

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  virtualizerOptions = undefined
})

function declarations(rule: Rule): Record<string, string> {
  return Object.fromEntries(rule.nodes?.filter((node): node is Declaration => node.type === 'decl').map(node => [node.prop, node.value] as const) ?? [])
}

function rules(css: string, selector: string): Rule[] {
  const root = postcss.parse(css)
  const matches: Rule[] = []
  root.walkRules(node => {
    if (
      !node.selector
        .split(',')
        .map(value => value.trim())
        .includes(selector)
    )
      return
    matches.push(node)
  })
  return matches
}

function firstRule(css: string, selector: string): Record<string, string> {
  const found = rules(css, selector)
  expect(found.length, `missing rule ${selector}`).toBeGreaterThan(0)
  return declarations(found[0])
}

test('RowGroup forwards container ref and attributes for real lists', () => {
  let node: HTMLElement | null = null
  const {container} = render(
    <RowGroup
      divided={false}
      ref={element => {
        node = element
      }}
      className="download-list"
      data-virtual-scroll=""
      aria-label="下载列表"
    >
      <span>一</span>
      <span>二</span>
    </RowGroup>
  )
  const group = container.querySelector('.download-list') as HTMLElement
  expect(node).toBe(group)
  expect(group.hasAttribute('data-virtual-scroll')).toBe(true)
  expect(group.getAttribute('role')).toBe('group')
  expect(group.getAttribute('aria-label')).toBe('下载列表')
  expect(group.getAttribute('data-divided')).toBe('false')
})

test('MediaRow keeps progress details and the shared action tail inside a real list row', () => {
  let node: HTMLElement | null = null
  const {container} = render(
    <MediaRow
      as="article"
      className="download-row"
      rootRef={element => {
        node = element
      }}
      rootData={{'data-download-id': 'download-1'}}
      media={<span>状态</span>}
      mediaClassName="download-state-wrap"
      copyClassName="download-copy"
      title="青花瓷"
      subtitle="下载中 · 4.2 MB"
      details={<progress aria-label="下载进度" max={10} value={4} />}
      actionsClassName="row-actions"
      actionsSlots={2}
      actions={<button type="button">暂停下载</button>}
    />
  )
  const row = container.querySelector('article.download-row') as HTMLElement
  expect(node).toBe(row)
  expect(row.getAttribute('data-download-id')).toBe('download-1')
  expect(row.querySelector('.download-copy strong')?.textContent).toBe('青花瓷')
  expect(row.querySelector('.ui-media-row-details progress')).toBeTruthy()
  const tail = row.querySelector('.ui-media-row-tail') as HTMLElement
  expect(tail.classList.contains('ui-tail-actions')).toBe(true)
  expect(tail.classList.contains('row-actions')).toBe(true)
  expect(tail.getAttribute('data-slots')).toBe('2')
  expect(tail.querySelector('button')?.textContent).toBe('暂停下载')
})

test('WindowedRows keeps measured row sizes and scroll viewport when a retained page is hidden', () => {
  const resizeCallbacks: Array<() => void> = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resizeCallbacks.push(callback)
      }
      observe() {}
      disconnect() {}
    }
  )
  const {container} = render(
    <div data-virtual-scroll="">
      <WindowedRows rows={['a', 'b', 'c', 'd', 'e']} identity={row => row} estimate={68} rowGroup>
        {(row, _index, measure) => <div {...measure}>{row}</div>}
      </WindowedRows>
    </div>
  )
  const host = container.querySelector('.ui-row-group') as HTMLElement
  expect(host).toBeTruthy()
  const options = virtualizerOptions
  expect(options?.measureElement).toBeTypeOf('function')
  expect(options?.observeElementRect).toBeTypeOf('function')

  const hiddenElement = {getClientRects: () => [], offsetHeight: 0} as unknown as HTMLElement
  const instance = {
    indexFromElement: () => 2,
    options: {getItemKey: (index: number) => `row-${index}`, estimateSize: () => 68},
    itemSizeCache: new Map<string, number>([['row-2', 72]])
  }
  expect(options?.measureElement?.(hiddenElement, {borderBoxSize: [{blockSize: 0}]} as unknown as ResizeObserverEntry, instance)).toBe(72)
  instance.itemSizeCache.clear()
  expect(options?.measureElement?.(hiddenElement, undefined, instance)).toBe(68)
  const visibleElement = {getClientRects: () => [{}], offsetHeight: 80} as unknown as HTMLElement
  expect(options?.measureElement?.(visibleElement, undefined, instance)).toBe(80)

  const seen: Array<{width: number; height: number}> = []
  const scrollElement = {clientWidth: 360, clientHeight: 500} as unknown as HTMLElement
  options?.observeElementRect?.({scrollElement}, rect => seen.push(rect))
  expect(seen).toEqual([{width: 360, height: 500}])
  const observerIndex = resizeCallbacks.length - 1
  Object.defineProperty(scrollElement, 'clientWidth', {configurable: true, value: 0})
  Object.defineProperty(scrollElement, 'clientHeight', {configurable: true, value: 0})
  resizeCallbacks[observerIndex]()
  expect(seen).toEqual([{width: 360, height: 500}])
})

test('R37 row geometry uses shared tokens and consecutive rows instead of stacked cards', () => {
  const globalCss = readFileSync('src/styles/global.css', 'utf8')
  const libraryCss = readFileSync('src/styles/components/library.css', 'utf8')
  const downloadsCss = readFileSync('src/styles/downloads.css', 'utf8')
  const controlsCss = readFileSync('src/styles/controls.css', 'utf8')

  const grid = firstRule(globalCss, '.library-grid')
  expect(grid.gap).toBe('0')
  const track = firstRule(globalCss, '.library-track')
  expect(track.padding).toBe('8px var(--layout-row-inline)')
  expect(track['border-bottom']).toBeUndefined()
  expect(track['border-radius']).toBe('0')
  expect(track.background).toBe('transparent')
  expect(track['grid-template-columns']).toBe('54px minmax(0,1fr) auto auto')
  expect(firstRule(globalCss, '.library-track::before')['border-bottom']).toBe('1px solid var(--line)')

  const gallery = firstRule(libraryCss, '.library-gallery')
  expect(gallery.gap).toBe('var(--library-card-gap)')
  expect(gallery['--library-card-gap']).toBe('var(--layout-card-gap)')
  const galleryEntry = firstRule(libraryCss, '.library-gallery .library-entry:not(.library-entry-sidebar)')
  expect(galleryEntry.padding).toBe('4px var(--layout-row-inline)')
  expect(galleryEntry['grid-template-columns']).toBe('1fr auto')
  const partRow = firstRule(libraryCss, '.video-parts-list .video-part-row')
  expect(partRow.padding).toBe('0 var(--layout-row-inline)')
  expect(partRow['border-bottom']).toBeUndefined()
  expect(firstRule(libraryCss, '.video-part-row::before')['border-bottom']).toBe('1px solid var(--line)')

  const downloadRow = firstRule(downloadsCss, '.downloads-view .download-list > div > .download-row')
  expect(downloadRow.padding).toBe('8px var(--layout-row-inline)')
  expect(downloadRow['border-bottom']).toBe('1px solid var(--line)')
  expect(downloadRow['border-radius']).toBe('0')
  expect(downloadRow.background).toBe('transparent')
  const downloadAction = firstRule(downloadsCss, '.download-row > .row-actions > button')
  expect(downloadAction.width).toBe('44px')
  expect(downloadAction.height).toBe('44px')

  for (const selector of [
    ':root[data-layout="mobile"] .library-track-actions button',
    ':root[data-layout="mobile"] .video-parts-list .video-part-row .track-selection-slot button',
    ':root[data-layout="mobile"] .video-result-actions .icon-action',
    ':root[data-layout="mobile"] .library-gallery .library-entry:not(.library-entry-sidebar) > .action-menu-trigger'
  ]) {
    const rule = rules(controlsCss, selector)[0]
    expect(rule, `missing touch target rule ${selector}`).toBeTruthy()
    const values = declarations(rule)
    expect(values['min-width'] ?? values.width).toMatch(/44|var\(--control-touch\)/)
    expect(values['min-height'] ?? values.height).toMatch(/44|var\(--control-touch\)/)
  }
})

test('R37 list pages wire the shared row container and tail classes', () => {
  const libraryView = readFileSync('src/features/library/LibraryView.tsx', 'utf8')
  const downloadsView = readFileSync('src/features/downloads/DownloadsView.tsx', 'utf8')
  const videoPartsList = readFileSync('src/features/library/VideoPartsList.tsx', 'utf8')
  const playlistsView = readFileSync('src/features/library/PlaylistsView.tsx', 'utf8')
  const collectionsView = readFileSync('src/features/collections/CollectionsView.tsx', 'utf8')
  const videoResultRow = readFileSync('src/shared/VideoResultRow.tsx', 'utf8')

  expect(libraryView).toContain('rowGroup')
  expect(libraryView).toContain('estimate={compact ? 72 : 68}')
  expect(libraryView).toContain('library-track-actions ui-tail-actions')
  expect(downloadsView).toContain('<RowGroup')
  expect(downloadsView).toContain('<MediaRow')
  expect(downloadsView).toContain('copyClassName="download-copy"')
  expect(videoPartsList).toContain('rowGroup={!videoCollection}')
  expect(readFileSync('src/shared/WindowedRows.tsx', 'utf8')).toContain('<RowGroup')
  expect(playlistsView).toContain('<GalleryRows')
  expect(collectionsView).toContain('<GalleryRows')
  expect(readFileSync('src/shared/WindowedRows.tsx', 'utf8')).toContain('<WindowedRows {...rest} rowGroup')
  expect(videoResultRow).toContain('video-result-actions ui-tail-actions')
})
