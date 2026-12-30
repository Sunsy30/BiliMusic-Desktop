import {resources} from './listResources'
import {StageVisible} from './useListMotion'
import {useContext, Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type HTMLAttributes, type ReactNode, type RefObject} from 'react'
import {defaultRangeExtractor, measureElement as defaultMeasureElement, useVirtualizer, type Range, type VirtualItem, type Virtualizer} from '@tanstack/react-virtual'
import {cancelStageScrollRestore} from './restoreScroll'
import {findScrollRoot, STICKY_TOOLBAR_SELECTOR} from './scrollLayout'
import {RowGroup} from './Rows'

type Measure = {'data-index': number; ref?: (el: HTMLElement | null) => void}
type RowAnchor = {key: string; offset: number; index: number}
export type WindowedPosition = {top: number; anchor?: RowAnchor; atEnd?: boolean}
type Props<T> = {
  initialPosition?: WindowedPosition
  onPositionChange?: (position: WindowedPosition) => void
  rows: readonly T[]
  identity: (row: T) => string
  children: (row: T, index: number, measure: Measure) => ReactNode
  estimate?: number
  container?: RefObject<HTMLDivElement | null>
  className?: string
  attributes?: HTMLAttributes<HTMLDivElement> & {[key: `data-${string}`]: string | number | boolean | undefined}
  spatialNavigation?: boolean
  rowGroup?: boolean
  enabled?: boolean
  pinnedKey?: string
  onRange?: (start: number, end: number) => void
}
const focusSelector = '[data-row-primary],button:not([disabled]),[tabindex="0"]'
const indexOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>('[data-index]')?.dataset.index : undefined)

let textScaleRevision = 0
let textScaleListenerInstalled = false
const textScaleListeners = new Set<() => void>()

function readTextScaleFactor() {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return 1
  const raw = document.documentElement.style.getPropertyValue('--text-scale') || getComputedStyle(document.documentElement).getPropertyValue('--text-scale')
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1
}

function ensureTextScaleListener() {
  if (textScaleListenerInstalled || typeof window === 'undefined') return
  textScaleListenerInstalled = true
  window.addEventListener('bilimusic-text-scale', () => {
    textScaleRevision += 1
    for (const listener of textScaleListeners) listener()
  })
}

function subscribeTextScale(listener: () => void) {
  ensureTextScaleListener()
  textScaleListeners.add(listener)
  return () => {
    textScaleListeners.delete(listener)
  }
}

function getTextScaleRevision() {
  ensureTextScaleListener()
  return textScaleRevision
}

function useTextScaleState() {
  const revision = useSyncExternalStore(subscribeTextScale, getTextScaleRevision, () => 0)
  return {revision, factor: readTextScaleFactor()}
}

function useGeometry(host: HTMLDivElement | null, scaleRevision: number, visible: boolean) {
  const [box, setBox] = useState<{scroll: HTMLElement | null; margin: number; gap: number; revealed: number} | undefined>(undefined)
  useLayoutEffect(() => {
    if (!host) return
    const scroll = findScrollRoot(host.parentElement ?? host)
    let wasHidden = false
    const read = () => {
      const style = getComputedStyle(host)
      const gap = parseFloat(style.rowGap) || 0
      const hostRect = host.getBoundingClientRect()
      const scrollRect = scroll?.getBoundingClientRect()
      // A retained page can be hidden with [hidden]. ResizeObserver reports
      // zero geometry for the scroll port and its rows while hidden; keeping
      // the last visible margin and row measurements avoids clamping scrollTop
      // and losing the return position when the page becomes visible again.
      if (hostRect.width === 0 && hostRect.height === 0 && (!scrollRect || (scrollRect.width === 0 && scrollRect.height === 0))) {
        wasHidden = true
        setBox(old => (old?.scroll === scroll ? old : {scroll, margin: 0, gap, revealed: old?.revealed ?? 0}))
        return
      }
      const becameVisible = wasHidden
      wasHidden = false
      const margin = scroll ? host.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientTop + scroll.scrollTop + (parseFloat(style.paddingTop) || 0) : 0
      setBox(old => {
        const revealed = (old?.revealed ?? 0) + (becameVisible ? 1 : 0)
        return old?.scroll === scroll && old.gap === gap && old.revealed === revealed && Math.abs(old.margin - margin) < 0.25 ? old : {scroll, margin, gap, revealed}
      })
    }
    read()
    if (!scroll || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    const observed = new Set<HTMLElement>()
    const observe = (node: HTMLElement | null) => {
      if (!node || observed.has(node)) return
      observed.add(node)
      observer.observe(node)
    }
    for (let el: HTMLElement | null = host; el && el !== scroll; el = el.parentElement) {
      observe(el)
      for (let prior = el.previousElementSibling; prior; prior = prior.previousElementSibling) observe(prior as HTMLElement)
    }
    observe(scroll)
    if (typeof scroll.querySelectorAll === 'function') {
      for (const element of scroll.querySelectorAll<HTMLElement>(STICKY_TOOLBAR_SELECTOR)) observe(element)
    }
    return () => observer.disconnect()
  }, [host, scaleRevision, visible])
  return box
}

function rangeWithFocus(range: Range, focus: number) {
  const indexes = defaultRangeExtractor(range)
  if (focus >= 0 && focus < range.count && !indexes.includes(focus)) {
    if (focus < indexes[0]) indexes.unshift(focus)
    else indexes.push(focus)
  }
  return indexes
}
function navigation(event: KeyboardEvent, index: number, count: number) {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.defaultPrevented || (event.target as Element).closest('input, textarea, [contenteditable], .order-drag-handle')) return
  const target = {ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: count - 1}[event.key]
  if (target !== undefined && target >= 0 && target < count) return target
}
// A non-zero transition duration (including the reduced-motion reset) can
// leave the old spacer height in layout for one frame and clamp the next scroll.
function spacer(key: string, height: number) {
  return <div key={key} data-window-spacer="" aria-hidden="true" style={{height, gridColumn: '1/-1', width: '100%', transitionProperty: 'none'}} />
}
function renderWindow<T>(props: Props<T>, items: VirtualItem[], total: number, margin: number, gap: number, measure: Measure['ref']) {
  let end = margin
  const output: ReactNode[] = []
  for (const item of items) {
    const space = item.start - end
    if (space > gap + 0.5) output.push(spacer('before:' + item.index, space - gap))
    output.push(<Fragment key={'item:' + String(item.key)}>{props.children(props.rows[item.index], item.index, {'data-index': item.index, ref: measure})}</Fragment>)
    end = item.end + gap
  }
  const remaining = total + margin - end
  if (remaining > 0.5) output.push(spacer('after', remaining))
  return output
}

function quartileEstimate(sizes: number[]): number | undefined {
  if (sizes.length === 0) return undefined
  sizes.sort((a, b) => a - b)
  // Lower quartile resists expanded detail rows (~200px) while tracking
  // uniform row height changes (such as text-scale updates).
  return Math.round(sizes[Math.floor((sizes.length - 1) * 0.25)])
}

function visibleRowHeights(children: readonly HTMLElement[]): number[] {
  const heights: number[] = []
  for (const child of children) {
    if (typeof child.getClientRects === 'function' && child.getClientRects().length === 0) continue
    const height = child.offsetHeight
    if (Number.isFinite(height) && height > 0) heights.push(height)
  }
  return heights
}

export function WindowedRows<T>(props: Readonly<Props<T>>) {
  const {rows, identity, spatialNavigation, enabled = true, container, estimate = 64, onRange, initialPosition, onPositionChange, rowGroup = false} = props
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      if (container) container.current = node
      setHost(node)
    },
    [container]
  )
  const visible = useContext(StageVisible)
  const {revision: scaleRevision, factor: textScaleFactor} = useTextScaleState()
  const measuredEstimateRef = useRef<number | undefined>(undefined)
  const lastEstimatedRef = useRef<number>(estimate)
  const geometry = useGeometry(host, scaleRevision, visible)
  const scroll = geometry?.scroll
  const margin = geometry?.margin ?? 0
  const gap = geometry?.gap ?? 0
  const revealed = geometry?.revealed ?? 0
  const keys = useMemo(() => rows.map(identity), [rows, identity])
  const getItemKey = useCallback((index: number) => keys[index], [keys])
  const [focused, setFocused] = useState<string>()
  const retained = props.pinnedKey ?? focused
  const focus = retained === undefined ? -1 : keys.indexOf(retained)
  const rangeExtractor = useCallback((range: Range) => rangeWithFocus(range, focus), [focus])
  const active = Boolean(enabled && scroll)
  const estimateSize = useCallback(() => {
    const value = measuredEstimateRef.current ?? estimate
    lastEstimatedRef.current = value
    return value
  }, [estimate])
  const measure = useCallback((element: HTMLElement, entry: ResizeObserverEntry | undefined, instance: Virtualizer<HTMLElement, HTMLElement>) => {
    const index = instance.indexFromElement(element)
    const key = instance.options.getItemKey(index)
    // Hidden retained pages report a zero ResizeObserver box. Reuse the
    // measured size instead of caching zero for every mounted row.
    if (typeof element.getClientRects === 'function' && element.getClientRects().length === 0) {
      return instance.itemSizeCache.get(key) ?? instance.options.estimateSize(index)
    }
    const size = defaultMeasureElement(element, entry, instance)
    if (Number.isFinite(size) && size > 0) {
      const sizes: number[] = [size]
      for (const [cachedKey, cachedSize] of instance.itemSizeCache) {
        if (cachedKey !== key && Number.isFinite(cachedSize) && cachedSize > 0) sizes.push(cachedSize)
      }
      if (sizes.length >= 2 || measuredEstimateRef.current === undefined) {
        measuredEstimateRef.current = quartileEstimate(sizes)
      }
    }
    return size
  }, [])
  const observeRect = useCallback((instance: Virtualizer<HTMLElement, HTMLElement>, cb: (rect: {width: number; height: number}) => void) => {
    const element = instance.scrollElement
    if (!element) return
    let visible = false
    const report = () => {
      const width = element.clientWidth
      const height = element.clientHeight
      if (width === 0 && height === 0) {
        if (visible) return
      } else visible = true
      cb({width: Math.round(width), height: Math.round(height)})
    }
    report()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(report)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  // eslint-disable-next-line react-hooks/incompatible-library -- virtual measurements are read synchronously on every render, never memoized.
  const virtual = useVirtualizer<HTMLElement, HTMLElement>({
    count: rows.length,
    enabled: active,
    getScrollElement: () => scroll ?? null,
    estimateSize,
    measureElement: measure,
    observeElementRect: observeRect,
    getItemKey,
    overscan: resources.overscan,
    rangeExtractor,
    scrollMargin: margin,
    gap
  })
  const lastScale = useRef({estimate, revision: scaleRevision, factor: textScaleFactor})
  const staleScale = useRef(false)
  useLayoutEffect(() => {
    const scaleChanged = lastScale.current.estimate !== estimate || lastScale.current.revision !== scaleRevision || lastScale.current.factor !== textScaleFactor
    if (scaleChanged) {
      lastScale.current = {estimate, revision: scaleRevision, factor: textScaleFactor}
      measuredEstimateRef.current = undefined
      staleScale.current = true
    }
    if (!staleScale.current) return
    if (!visible || !active || !host) {
      virtual.measure()
      return
    }
    const rect = host.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) {
      virtual.measure()
      return
    }
    staleScale.current = false
    const children = Array.from(host.querySelectorAll<HTMLElement>(':scope > [data-index]'))
    const seeded = quartileEstimate(visibleRowHeights(children))
    if (seeded !== undefined) measuredEstimateRef.current = seeded
    virtual.measure()
    for (const child of children) {
      virtual.measureElement(child)
    }
    const converged = measuredEstimateRef.current
    if (converged !== undefined && lastEstimatedRef.current !== converged) {
      virtual.measure()
    }
  }, [estimate, scaleRevision, textScaleFactor, visible, active, host, virtual, margin, gap, revealed])
  useLayoutEffect(() => {
    // Reordering may look like a backward scroll. Preserve the first visible
    // item when measurements of fully hidden rows above it change.
    virtual.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, list) => item.end <= (list.scrollOffset ?? 0)
    return () => {
      virtual.shouldAdjustScrollPositionOnItemSizeChange = undefined
    }
  }, [virtual])
  const items = virtual.getVirtualItems()
  const total = virtual.getTotalSize()
  const position = useRef<RowAnchor | undefined>(undefined)
  const restored = useRef(false)
  const ready = active && items.length > 0
  useLayoutEffect(() => {
    if (!scroll || !ready || restored.current || !initialPosition) return
    restored.current = true
    // Remounting discards measured heights. Restore against the new measurements
    // and let the virtualizer compensate as the rows above the anchor resize.
    if (initialPosition.atEnd) {
      virtual.scrollToEnd()
      return
    }
    const {anchor, top} = initialPosition
    if (anchor) {
      const index = keys[anchor.index] === anchor.key ? anchor.index : keys.indexOf(anchor.key)
      const start = index >= 0 ? virtual.getOffsetForIndex(index, 'start')?.[0] : undefined
      if (start !== undefined) {
        scroll.scrollTop = start + anchor.offset
        return
      }
    }
    scroll.scrollTop = top
  }, [ready, scroll, virtual, keys, initialPosition])
  const frame = useRef(0)
  useLayoutEffect(() => {
    if (!scroll || !active) return
    const previous = position.current
    // A refresh can commit between a user scroll and its scroll event.
    // Only restore the anchor when the row actually changed position.
    if (previous && keys[previous.index] !== previous.key) {
      const index = keys.indexOf(previous.key)
      const measurement = virtual.measurementsCache[index]
      if (measurement && Math.abs(scroll.scrollTop - measurement.start - previous.offset) > 1) scroll.scrollTop = measurement.start + previous.offset
    }
    const remember = (event?: Event) => {
      const top = scroll.scrollTop
      let item = virtual.getVirtualItemForOffset(top)
      // A viewport starting in the gap belongs to the next visible row.
      if (onPositionChange && item && item.end <= top) item = virtual.measurementsCache[item.index + 1] ?? item
      position.current = item && top >= margin ? {key: String(item.key), offset: top - item.start, index: item.index} : undefined
      if (event && onPositionChange) onPositionChange({top, anchor: position.current, atEnd: top > 0 && scroll.scrollHeight - scroll.clientHeight - top <= 1})
    }
    remember()
    scroll.addEventListener('scroll', remember, {passive: true})
    return () => scroll.removeEventListener('scroll', remember)
  }, [active, keys, margin, scroll, virtual, onPositionChange])
  useLayoutEffect(() => {
    if (!host || !active) return
    const jump = (event: Event) => {
      const index = keys.indexOf((event as CustomEvent<string>).detail)
      if (index < 0) return
      event.preventDefault()
      cancelStageScrollRestore(scroll)
      virtual.scrollToIndex(index, {align: 'center'})
    }
    host.addEventListener('locate-row', jump)
    return () => {
      host.removeEventListener('locate-row', jump)
      cancelAnimationFrame(frame.current)
    }
  }, [active, keys, host, scroll, virtual])
  const first = virtual.range ? Math.max(0, virtual.range.startIndex - 8) : undefined
  const last = virtual.range ? Math.min(rows.length - 1, virtual.range.endIndex + 8) : undefined
  const sent = useRef<{start: number; end: number; handler: Props<T>['onRange']} | undefined>(undefined)
  useLayoutEffect(() => {
    if (!onRange || first === undefined || last === undefined) return
    const prior = sent.current
    if (prior?.handler === onRange && Math.abs(prior.start - first) < 4 && Math.abs(prior.end - last) < 4 && last !== rows.length - 1) return
    sent.current = {start: first, end: last, handler: onRange}
    onRange(first, last + 1)
  }, [first, last, rows.length, onRange])
  useLayoutEffect(() => {
    if (!host || !active) return
    function onKeyDown(event: KeyboardEvent) {
      const current = indexOf(event.target)
      if (current === undefined || !active) return
      const target = navigation(event, Number(current), rows.length)
      if (target === undefined) return
      // Retain directional navigation between action columns on TV/car.
      if (spatialNavigation && (event.key === 'ArrowUp' || event.key === 'ArrowDown') && host?.querySelector('[data-index="' + target + '"]')) return
      event.preventDefault()
      cancelStageScrollRestore(scroll)
      virtual.scrollToIndex(target, {align: 'auto'})
      cancelAnimationFrame(frame.current)
      const focusTarget = () =>
        host
          ?.querySelector<HTMLElement>('[data-index="' + target + '"]')
          ?.querySelector<HTMLElement>(focusSelector)
          ?.focus({preventScroll: true})
      frame.current = requestAnimationFrame(() => {
        frame.current = requestAnimationFrame(focusTarget)
      })
    }
    host.addEventListener('keydown', onKeyDown)
    return () => host.removeEventListener('keydown', onKeyDown)
  }, [host, active, rows.length, scroll, virtual, spatialNavigation])
  const limit = !enabled || geometry?.scroll === null ? rows.length : 20
  const content = !visible ? spacer('paused', total) : active && items.length ? renderWindow(props, items, total, margin, gap, virtual.measureElement) : rows.slice(0, limit).map((row, index) => <Fragment key={'item:' + keys[index]}>{props.children(row, index, {'data-index': index})}</Fragment>)
  if (rowGroup) {
    return (
      <RowGroup
        divided={false}
        ref={attach}
        className={props.className}
        {...props.attributes}
        style={active ? {...props.attributes?.style, overflowAnchor: 'none'} : props.attributes?.style}
        onFocusCapture={event => setFocused(keys[Number(indexOf(event.target))])}
        onBlurCapture={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(undefined)
        }}
      >
        {content}
      </RowGroup>
    )
  }
  return (
    <div
      ref={attach}
      className={props.className}
      {...props.attributes}
      // The virtualizer already compensates for row height changes. Native
      // anchoring would also move the viewport when it replaces spacers.
      style={active ? {...props.attributes?.style, overflowAnchor: 'none'} : props.attributes?.style}
      onFocusCapture={event => setFocused(keys[Number(indexOf(event.target))])}
      onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(undefined)
      }}
    >
      {content}
    </div>
  )
}

function measureFlexItemWidth(host: HTMLElement, coverHeight: number) {
  let maxCard = 0
  const cards = host.querySelectorAll<HTMLElement>('[data-gallery-line] > *')
  const limit = Math.min(cards.length, 8)
  for (let i = 0; i < limit; i++) {
    const card = cards[i]
    const rectWidth = card.getBoundingClientRect().width || card.offsetWidth
    const rawRatio = card.style.getPropertyValue('--library-cover-ratio') || getComputedStyle(card).getPropertyValue('--library-cover-ratio')
    const ratio = parseFloat(rawRatio)
    const estimated = Number.isFinite(ratio) && ratio > 0 ? coverHeight * ratio + 64 : 0
    const cardWidth = Math.max(rectWidth, estimated)
    if (cardWidth > maxCard) maxCard = cardWidth
  }
  return maxCard > 0 ? maxCard : coverHeight + 64
}

// Measure a complete flex line, not each cell as a vertical row. The inner
// flex container can still wrap oversized artwork without clipping it.
export function GalleryRows<T>(props: Readonly<Omit<Props<T>, 'children'> & {children: (row: T) => ReactNode}>) {
  const {rows, identity, container, children, pinnedKey, ...rest} = props
  const fallbackContainer = useRef<HTMLDivElement | null>(null)
  const hostContainer = container ?? fallbackContainer
  const [columns, setColumns] = useState(1)
  const visible = useContext(StageVisible)
  const {revision: scaleRevision, factor: textScaleFactor} = useTextScaleState()
  const hasRows = rows.length > 0
  useLayoutEffect(() => {
    const host = hostContainer.current
    if (!host) return
    const update = () => {
      const style = getComputedStyle(host)
      const height = parseFloat(style.getPropertyValue('--library-cover-height'))
      const gap = parseFloat(style.columnGap) || 0
      if (!host.clientWidth) return
      const tracks = style.gridTemplateColumns?.split(' ').filter(Boolean).length || 1
      const itemWidth = style.display === 'flex' && height ? measureFlexItemWidth(host, height) : 0
      setColumns(itemWidth > 0 ? Math.max(1, Math.floor((host.clientWidth + gap) / (itemWidth + gap))) : tracks)
    }
    update()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update)
    observer?.observe(host)
    const mutations =
      typeof MutationObserver === 'undefined'
        ? undefined
        : new MutationObserver(records => {
            if (records.some(record => record.target instanceof HTMLElement && record.target.parentElement?.hasAttribute('data-gallery-line'))) update()
          })
    mutations?.observe(host, {subtree: true, attributes: true, attributeFilter: ['style']})
    if (!observer) window.addEventListener('resize', update)
    return () => {
      observer?.disconnect()
      mutations?.disconnect()
      if (!observer) window.removeEventListener('resize', update)
    }
  }, [hostContainer, hasRows, visible, scaleRevision, textScaleFactor])
  const lines = useMemo(() => Array.from({length: Math.ceil(rows.length / columns)}, (_, i) => rows.slice(i * columns, (i + 1) * columns)), [rows, columns])
  const lineKey = (line: readonly T[]) => identity(line[0])
  const pinned = pinnedKey === undefined ? undefined : lines.find(line => line.some(row => identity(row) === pinnedKey))
  return (
    <WindowedRows {...rest} rowGroup container={hostContainer} rows={lines} identity={lineKey} pinnedKey={pinned && lineKey(pinned)} estimate={rest.estimate ?? 68}>
      {(line, _index, measure) => (
        <div {...measure} data-gallery-line="" style={{display: 'inherit', gridColumn: '1/-1', gridTemplateColumns: 'inherit', flexWrap: 'wrap', gap: 'inherit', width: '100%', minWidth: 0}}>
          {line.map(children)}
        </div>
      )}
    </WindowedRows>
  )
}
