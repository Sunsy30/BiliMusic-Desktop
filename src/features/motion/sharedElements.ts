/* eslint-disable sonarjs/cognitive-complexity, sonarjs/no-nested-conditional -- Shared-element pairing, proxy rendering and native transitions stay together so every failure path restores the same snapshot. */
import {memoryAvailable, reserveMemory, type MemoryLease} from '../../shared/memoryBudget'
import type {CompiledEffect} from '../visual/compiler'
import {sampleCompiledPath} from '../visual/sampler'
import type {VisualTargetAdapter, VisualTargetBinding} from '../visual/motion'

export type SharedVisualRole = 'artwork' | 'avatar' | 'title' | 'container'

export type VisualRect = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type VisualRadius = {
  readonly topLeft: number
  readonly topRight: number
  readonly bottomRight: number
  readonly bottomLeft: number
}

export type SharedVisualImage = {
  readonly src: string
  readonly naturalWidth: number
  readonly naturalHeight: number
  readonly element?: HTMLImageElement
}

export type SharedVisualItem = {
  readonly role: SharedVisualRole
  readonly key: string
  readonly element: Element
  readonly rect: VisualRect
  readonly radius: VisualRadius
  readonly image?: SharedVisualImage
  readonly text?: string
  readonly visual?: Readonly<Record<string, string>>
  readonly nativeAllowed: boolean
  readonly order: number
}

export type SharedVisualCapture = {
  readonly root: ParentNode
  readonly trigger: Element | null
  readonly items: readonly SharedVisualItem[]
  readonly focus: HTMLElement | null
  readonly scroll: ReadonlyMap<Element, {readonly left: number; readonly top: number}>
}

export type SharedElementPair = {
  readonly id: string
  readonly role: SharedVisualRole
  readonly key: string
  readonly source: SharedVisualItem
  readonly target: SharedVisualItem
  readonly sourceElement: HTMLElement
  readonly targetElement: HTMLElement
  readonly sourceRect: VisualRect
  readonly targetRect: VisualRect
  readonly sourceRadius: VisualRadius
  readonly targetRadius: VisualRadius
}

export type SharedElementFlight = {
  readonly pairs: readonly SharedElementPair[]
  readonly progress: number
  readonly released: boolean
  readonly layer: HTMLElement | undefined
  bindEffect(compiled: CompiledEffect): Readonly<Record<string, VisualTargetBinding>>
  seek(progress: number): void
  reflow(): boolean
  validate(): boolean
  abort(reason?: string): void
  release(options?: {readonly restoreFocus?: boolean; readonly restoreScroll?: boolean}): void
}

export type SharedFlightOptions = {
  readonly source: SharedVisualCapture
  readonly targetRoot?: ParentNode | (() => ParentNode | undefined)
  readonly targetTrigger?: Element | null
  readonly maxPairs?: number
  readonly host?: HTMLElement
  readonly document?: Document
  readonly isTrusted?: () => boolean
  readonly onAbort?: (reason: string) => void
  readonly onReleased?: () => void
}

const rolePriority: Readonly<Record<SharedVisualRole, number>> = {artwork: 0, avatar: 1, title: 2, container: 3}
const roleSet = new Set<string>(['artwork', 'avatar', 'title', 'container'])
const excludedSelector = '[data-visual-proxy-exclude],[data-visual-no-shared]'
const nativeBlockedSelector = 'video,[data-visual-no-native],[data-visual-sensitive]'

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function finiteNumber(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback
}

export function interpolateNumber(from: number, to: number, progress: number): number {
  const t = clamp01(progress)
  return finiteNumber(from) + (finiteNumber(to) - finiteNumber(from)) * t
}

export function interpolateVisualRadius(from: VisualRadius, to: VisualRadius, progress: number): VisualRadius {
  const t = clamp01(progress)
  return {
    topLeft: Math.max(0, interpolateNumber(from.topLeft, to.topLeft, t)),
    topRight: Math.max(0, interpolateNumber(from.topRight, to.topRight, t)),
    bottomRight: Math.max(0, interpolateNumber(from.bottomRight, to.bottomRight, t)),
    bottomLeft: Math.max(0, interpolateNumber(from.bottomLeft, to.bottomLeft, t))
  }
}

export function interpolateVisualRect(from: VisualRect, to: VisualRect, progress: number): VisualRect {
  const t = clamp01(progress)
  return {
    x: interpolateNumber(from.x, to.x, t),
    y: interpolateNumber(from.y, to.y, t),
    width: Math.max(0, interpolateNumber(from.width, to.width, t)),
    height: Math.max(0, interpolateNumber(from.height, to.height, t))
  }
}

export function visualRectError(left: VisualRect, right: VisualRect): number {
  return Math.max(Math.abs(left.x - right.x), Math.abs(left.y - right.y), Math.abs(left.width - right.width), Math.abs(left.height - right.height))
}

function normalizedRect(rect: Partial<DOMRectReadOnly> | VisualRect | undefined): VisualRect | undefined {
  if (!rect) return undefined
  const x = finiteNumber(Number(rect.x), Number.NaN)
  const y = finiteNumber(Number(rect.y), Number.NaN)
  const width = finiteNumber(Number(rect.width), Number.NaN)
  const height = finiteNumber(Number(rect.height), Number.NaN)
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return undefined
  return {x, y, width, height}
}

function parseRadiusValue(value: string | undefined): number {
  if (!value) return 0
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function computedStyle(element: Element): CSSStyleDeclaration | undefined {
  if (typeof getComputedStyle !== 'function') return undefined
  try {
    return getComputedStyle(element)
  } catch {
    return undefined
  }
}

export function measureVisualRect(element: Element): VisualRect | undefined {
  if (typeof element.getBoundingClientRect !== 'function') return undefined
  try {
    return normalizedRect(element.getBoundingClientRect())
  } catch {
    return undefined
  }
}

export function measureVisualRadius(element: Element): VisualRadius {
  const style = computedStyle(element)
  return {
    topLeft: parseRadiusValue(style?.borderTopLeftRadius),
    topRight: parseRadiusValue(style?.borderTopRightRadius),
    bottomRight: parseRadiusValue(style?.borderBottomRightRadius),
    bottomLeft: parseRadiusValue(style?.borderBottomLeftRadius)
  }
}

function viewportSize(doc?: Document): {width: number; height: number} {
  const view = doc?.defaultView ?? (typeof window !== 'undefined' ? window : undefined)
  return {width: view?.innerWidth || 1024, height: view?.innerHeight || 768}
}

function intersectsViewport(rect: VisualRect, doc?: Document): boolean {
  const viewport = viewportSize(doc)
  return rect.x + rect.width > 0 && rect.y + rect.height > 0 && rect.x < viewport.width && rect.y < viewport.height
}

function hasFixedAncestor(element: Element): boolean {
  let current: Element | null = element
  while (current && current !== current.ownerDocument?.documentElement) {
    const style = computedStyle(current)
    if (style?.position === 'fixed') return true
    current = current.parentElement
  }
  return false
}

export function sharedVisualItemAllowsNativeSnapshot(item: Pick<SharedVisualItem, 'element' | 'role' | 'nativeAllowed'>): boolean {
  if (!item.nativeAllowed) return false
  const element = item.element
  if (element.closest(nativeBlockedSelector)) return false
  if (hasFixedAncestor(element)) return false
  return true
}

function imageForItem(element: Element): SharedVisualImage | undefined {
  const candidate = element.matches('img') ? element : element.querySelector('img')
  if (!candidate || (typeof HTMLImageElement !== 'undefined' && !(candidate instanceof HTMLImageElement))) return undefined
  const image = candidate as HTMLImageElement
  if (!image.complete || !image.naturalWidth || !image.naturalHeight) return undefined
  const src = image.currentSrc || image.src
  if (!src) return undefined
  return {src, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight, element: image}
}

function textForItem(element: Element): string | undefined {
  const text = element.textContent?.replace(/\s+/g, ' ').trim()
  return text ? text : undefined
}

function visualStyleForItem(element: Element, role: SharedVisualRole): Readonly<Record<string, string>> {
  if (role !== 'title' && role !== 'container') return {}
  const style = computedStyle(element)
  if (!style) return {}
  if (role === 'container') return {backgroundColor: style.backgroundColor, backgroundImage: style.backgroundImage}
  return {
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    fontWeight: style.fontWeight,
    fontStyle: style.fontStyle,
    lineHeight: style.lineHeight,
    letterSpacing: style.letterSpacing,
    color: style.color,
    textAlign: style.textAlign
  }
}

function isVisibleElement(element: Element): boolean {
  if (element.closest('[hidden],[data-visual-hidden]')) return false
  const style = computedStyle(element)
  return !style || (style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse')
}

function collectScrollAncestors(root: ParentNode, elements: readonly Element[]): Map<Element, {left: number; top: number}> {
  const result = new Map<Element, {left: number; top: number}>()
  const visit = (node: Element | null) => {
    let current = node
    while (current) {
      const owner = current.ownerDocument
      if (current === owner?.body || current === owner?.documentElement) break
      const scrollable = current.scrollHeight > current.clientHeight + 1 || current.scrollWidth > current.clientWidth + 1 || /auto|scroll/.test(computedStyle(current)?.overflowY ?? '') || /auto|scroll/.test(computedStyle(current)?.overflowX ?? '')
      if (scrollable && !result.has(current)) result.set(current, {left: current.scrollLeft, top: current.scrollTop})
      current = current.parentElement
    }
  }
  for (const element of elements) visit(element)
  if (typeof Element !== 'undefined' && root instanceof Element) visit(root)
  return result
}

export function captureSharedVisual(root: ParentNode, options: {readonly trigger?: Element | null; readonly document?: Document} = {}): SharedVisualCapture {
  const doc = options.document ?? root.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined)
  const trigger = options.trigger ?? null
  const items: SharedVisualItem[] = []
  if (root && typeof root.querySelectorAll === 'function') {
    const elements = root.querySelectorAll<HTMLElement>('[data-visual-role]')
    let order = 0
    for (const element of elements) {
      const role = element.getAttribute('data-visual-role') ?? ''
      if (!roleSet.has(role)) {
        order++
        continue
      }
      if (element.closest(excludedSelector)) {
        order++
        continue
      }
      const key = element.getAttribute('data-visual-key')?.trim()
      if (!key || !isVisibleElement(element)) {
        order++
        continue
      }
      const rect = measureVisualRect(element)
      if (!rect || !intersectsViewport(rect, doc)) {
        order++
        continue
      }
      const typedRole = role as SharedVisualRole
      let image: SharedVisualImage | undefined
      let text: string | undefined
      if (typedRole === 'artwork' || typedRole === 'avatar') {
        image = imageForItem(element)
        if (!image) {
          order++
          continue
        }
      } else if (typedRole === 'title') {
        text = textForItem(element)
        if (!text) {
          order++
          continue
        }
      }
      items.push({
        role: typedRole,
        key,
        element,
        rect,
        radius: measureVisualRadius(element),
        ...(image ? {image} : {}),
        ...(text ? {text} : {}),
        visual: visualStyleForItem(element, typedRole),
        nativeAllowed: !element.closest(nativeBlockedSelector),
        order: order++
      })
    }
  }
  items.sort((left, right) => rolePriority[left.role] - rolePriority[right.role] || left.order - right.order)
  const active = doc?.activeElement
  const focus = active && (typeof HTMLElement === 'undefined' || active instanceof HTMLElement) ? (active as HTMLElement) : null
  const scroll = doc
    ? collectScrollAncestors(
        root,
        items.map(item => item.element)
      )
    : new Map()
  return {root, trigger, items, focus, scroll}
}

function chooseSource(candidates: readonly SharedVisualItem[], trigger: Element | null): SharedVisualItem | undefined {
  if (candidates.length === 0) return undefined
  if (trigger) {
    const matched = candidates.find(item => item.element === trigger || item.element.contains(trigger) || trigger.contains(item.element))
    if (matched) return matched
    if (candidates.length === 1) return candidates[0]
    return undefined
  }
  return candidates.length === 1 ? candidates[0] : undefined
}

export function pairSharedVisualItems(sourceItems: readonly SharedVisualItem[], targetItems: readonly SharedVisualItem[], options: {readonly maxPairs?: number; readonly trigger?: Element | null} = {}): SharedElementPair[] {
  const maxPairs = Math.max(1, Math.min(4, options.maxPairs ?? 4))
  const targets = new Map<string, SharedVisualItem[]>()
  for (const item of targetItems) {
    const key = `${item.role}\u0000${item.key}`
    const list = targets.get(key) ?? []
    list.push(item)
    targets.set(key, list)
  }
  const sources = new Map<string, SharedVisualItem[]>()
  for (const item of sourceItems) {
    const key = `${item.role}\u0000${item.key}`
    const list = sources.get(key) ?? []
    list.push(item)
    sources.set(key, list)
  }
  const keys = [...targets.keys()].sort((left, right) => {
    const [leftRole, leftKey] = left.split('\u0000')
    const [rightRole, rightKey] = right.split('\u0000')
    return rolePriority[leftRole as SharedVisualRole] - rolePriority[rightRole as SharedVisualRole] || leftKey.localeCompare(rightKey)
  })
  const pairs: SharedElementPair[] = []
  for (const key of keys) {
    if (pairs.length >= maxPairs) break
    const targetList = targets.get(key) ?? []
    if (targetList.length !== 1) continue
    const sourceList = sources.get(key) ?? []
    const source = chooseSource(sourceList, options.trigger ?? null)
    const target = targetList[0]
    if (!source || source.element === target.element) continue
    if (typeof HTMLElement !== 'undefined' && (!(source.element instanceof HTMLElement) || !(target.element instanceof HTMLElement))) continue
    const [role, itemKey] = key.split('\u0000')
    pairs.push({
      id: `${role}:${itemKey}`,
      role: role as SharedVisualRole,
      key: itemKey,
      source,
      target,
      sourceElement: source.element as HTMLElement,
      targetElement: target.element as HTMLElement,
      sourceRect: source.rect,
      targetRect: target.rect,
      sourceRadius: source.radius,
      targetRadius: target.radius
    })
  }
  return pairs
}

function cssTransform(source: VisualRect, target: VisualRect, progress: number): string {
  const t = clamp01(progress)
  if (t >= 1) return 'none'
  const offsetX = (source.x - target.x) * (1 - t)
  const offsetY = (source.y - target.y) * (1 - t)
  const scaleX = target.width > 0 ? interpolateNumber(source.width / target.width, 1, t) : 1
  const scaleY = target.height > 0 ? interpolateNumber(source.height / target.height, 1, t) : 1
  return `translate3d(${offsetX}px, ${offsetY}px, 0) scale(${scaleX}, ${scaleY})`
}

function radiusCss(radius: VisualRadius, scaleX: number, scaleY: number): string {
  const sx = Math.abs(scaleX) > 0.0001 ? scaleX : 1
  const sy = Math.abs(scaleY) > 0.0001 ? scaleY : 1
  const horiz = [radius.topLeft / sx, radius.topRight / sx, radius.bottomRight / sx, radius.bottomLeft / sx].map(value => `${Math.max(0, value)}px`).join(' ')
  const vertical = [radius.topLeft / sy, radius.topRight / sy, radius.bottomRight / sy, radius.bottomLeft / sy].map(value => `${Math.max(0, value)}px`).join(' ')
  return `${horiz} / ${vertical}`
}

function elementStillMatches(pair: SharedElementPair): boolean {
  const source = pair.sourceElement
  const target = pair.targetElement
  if (!source?.isConnected || !target?.isConnected) return false
  if (source.getAttribute('data-visual-role') !== pair.role || target.getAttribute('data-visual-role') !== pair.role) return false
  if (source.getAttribute('data-visual-key') !== pair.key || target.getAttribute('data-visual-key') !== pair.key) return false
  for (const item of [pair.source, pair.target]) {
    const image = item.image?.element
    if (image && (!image.isConnected || !item.element.contains(image))) return false
  }
  return true
}

type ProxyNode = {
  readonly pair: SharedElementPair
  readonly role: SharedVisualRole
  readonly root: HTMLElement
  readonly effectLayer: HTMLElement
  readonly sourceLayer?: HTMLElement
  readonly targetLayer?: HTMLElement
  readonly sourceText?: HTMLElement
  readonly targetText?: HTMLElement
  readonly canvas?: HTMLCanvasElement
  readonly memory?: MemoryLease
  targetRect: VisualRect
  sourceRect: VisualRect
  targetRadius: VisualRadius
  sourceRadius: VisualRadius
}

type SharedFlightEffectState = {
  readonly compiled: CompiledEffect
  readonly groups: Map<string, string>
  readonly pathOffsets: Map<string, number>
}

const MAX_PROXY_DRAW_SIDE = 1024

function boundedProxySize(pair: SharedElementPair, doc: Document): {readonly width: number; readonly height: number} | undefined {
  const width = Math.max(1, pair.targetRect.width || pair.sourceRect.width)
  const height = Math.max(1, pair.targetRect.height || pair.sourceRect.height)
  const view = doc.defaultView ?? (typeof window !== 'undefined' ? window : undefined)
  const dpr = Math.max(1, Math.min(2, Number.isFinite(view?.devicePixelRatio) && (view?.devicePixelRatio ?? 0) > 0 ? (view?.devicePixelRatio as number) : 1))
  const scale = Math.min(dpr, MAX_PROXY_DRAW_SIDE / Math.max(width, height))
  let drawWidth = Math.max(1, Math.round(width * scale))
  let drawHeight = Math.max(1, Math.round(height * scale))
  let bytes = drawWidth * drawHeight * 4
  const available = memoryAvailable('draw')
  if (bytes > available) {
    if (available <= 0) return undefined
    const ratio = Math.sqrt(available / bytes)
    drawWidth = Math.max(1, Math.floor(drawWidth * ratio))
    drawHeight = Math.max(1, Math.floor(drawHeight * ratio))
    bytes = drawWidth * drawHeight * 4
    if (bytes > available) return undefined
  }
  return {width: drawWidth, height: drawHeight}
}

function drawCoverImage(canvas: HTMLCanvasElement, image: HTMLImageElement, naturalWidth: number, naturalHeight: number): void {
  let context: CanvasRenderingContext2D | null = null
  try {
    context = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
  } catch {
    context = null
  }
  if (!context || typeof context.drawImage !== 'function') return
  const sourceAspect = naturalWidth > 0 && naturalHeight > 0 ? naturalWidth / naturalHeight : 1
  const targetAspect = canvas.width / Math.max(1, canvas.height)
  let sourceWidth = naturalWidth
  let sourceHeight = naturalHeight
  let sourceX = 0
  let sourceY = 0
  if (sourceAspect > targetAspect) {
    sourceWidth = naturalHeight * targetAspect
    sourceX = (naturalWidth - sourceWidth) / 2
  } else if (sourceAspect < targetAspect) {
    sourceHeight = naturalWidth / targetAspect
    sourceY = (naturalHeight - sourceHeight) / 2
  }
  const safeSourceWidth = Math.max(1, sourceWidth)
  const safeSourceHeight = Math.max(1, sourceHeight)
  try {
    context.drawImage(image, Math.max(0, sourceX), Math.max(0, sourceY), safeSourceWidth, safeSourceHeight, 0, 0, canvas.width, canvas.height)
  } catch {
    // A detached or revoked image handle falls back to an empty proxy frame.
  }
}

function createProxyCanvas(pair: SharedElementPair, doc: Document): {readonly canvas: HTMLCanvasElement; readonly memory?: MemoryLease} | undefined {
  const size = boundedProxySize(pair, doc)
  if (!size) return undefined
  const bytes = size.width * size.height * 4
  const memory = reserveMemory('draw', bytes)
  const canvas = doc.createElement('canvas')
  canvas.className = 'visual-shared-image'
  canvas.width = size.width
  canvas.height = size.height
  canvas.setAttribute('aria-hidden', 'true')
  const image = pair.source.image ?? pair.target.image
  if (image?.element) drawCoverImage(canvas, image.element, image.naturalWidth, image.naturalHeight)
  return {canvas, memory}
}

function createProxyNode(pair: SharedElementPair, doc: Document): ProxyNode {
  const root = doc.createElement('div')
  root.className = `visual-shared-proxy visual-shared-proxy-${pair.role}`
  root.dataset.visualProxyRole = pair.role
  root.dataset.visualProxyKey = pair.key
  root.setAttribute('aria-hidden', 'true')
  root.style.left = `${pair.targetRect.x}px`
  root.style.top = `${pair.targetRect.y}px`
  root.style.width = `${pair.targetRect.width}px`
  root.style.height = `${pair.targetRect.height}px`
  root.style.overflow = 'visible'
  const effectLayer = doc.createElement('div')
  effectLayer.className = 'visual-shared-effect-layer'
  effectLayer.style.position = 'absolute'
  effectLayer.style.top = '0'
  effectLayer.style.right = '0'
  effectLayer.style.bottom = '0'
  effectLayer.style.left = '0'
  const frame = doc.createElement('div')
  frame.className = 'visual-shared-frame'
  frame.style.position = 'absolute'
  frame.style.top = '0'
  frame.style.right = '0'
  frame.style.bottom = '0'
  frame.style.left = '0'
  frame.style.overflow = 'hidden'
  frame.style.borderRadius = 'inherit'
  effectLayer.append(frame)
  root.append(effectLayer)
  let sourceLayer: HTMLElement | undefined
  let targetLayer: HTMLElement | undefined
  let sourceText: HTMLElement | undefined
  let targetText: HTMLElement | undefined
  let canvas: HTMLCanvasElement | undefined
  let memory: MemoryLease | undefined
  if (pair.role === 'artwork' || pair.role === 'avatar') {
    const created = createProxyCanvas(pair, doc)
    if (created) {
      canvas = created.canvas
      memory = created.memory
      frame.append(canvas)
    }
  } else if (pair.role === 'title') {
    sourceLayer = doc.createElement('span')
    targetLayer = doc.createElement('span')
    sourceLayer.className = 'visual-shared-text visual-shared-text-source'
    targetLayer.className = 'visual-shared-text visual-shared-text-target'
    sourceText = sourceLayer
    targetText = targetLayer
    sourceLayer.textContent = pair.source.text ?? ''
    targetLayer.textContent = pair.target.text ?? ''
    const style = pair.target.visual ?? pair.source.visual ?? {}
    for (const [property, value] of Object.entries(style)) {
      if (value && property !== 'backgroundColor' && property !== 'backgroundImage') (sourceLayer.style as unknown as Record<string, string>)[property] = value
    }
    const targetStyle = {...(pair.source.visual ?? {}), ...(pair.target.visual ?? {})}
    for (const [property, value] of Object.entries(targetStyle)) {
      if (value && property !== 'backgroundColor' && property !== 'backgroundImage') (targetLayer.style as unknown as Record<string, string>)[property] = value
    }
    frame.append(sourceLayer, targetLayer)
  } else {
    sourceLayer = doc.createElement('div')
    targetLayer = doc.createElement('div')
    sourceLayer.className = 'visual-shared-container visual-shared-container-source'
    targetLayer.className = 'visual-shared-container visual-shared-container-target'
    if (pair.source.visual?.backgroundColor) sourceLayer.style.backgroundColor = pair.source.visual.backgroundColor
    if (pair.target.visual?.backgroundColor) targetLayer.style.backgroundColor = pair.target.visual.backgroundColor
    if (pair.source.visual?.backgroundImage && pair.source.visual.backgroundImage !== 'none') sourceLayer.style.backgroundImage = pair.source.visual.backgroundImage
    if (pair.target.visual?.backgroundImage && pair.target.visual.backgroundImage !== 'none') targetLayer.style.backgroundImage = pair.target.visual.backgroundImage
    frame.append(sourceLayer, targetLayer)
  }
  return {
    pair,
    role: pair.role,
    root,
    effectLayer,
    ...(sourceLayer ? {sourceLayer} : {}),
    ...(targetLayer ? {targetLayer} : {}),
    ...(sourceText ? {sourceText} : {}),
    ...(targetText ? {targetText} : {}),
    ...(canvas ? {canvas} : {}),
    ...(memory ? {memory} : {}),
    targetRect: pair.targetRect,
    sourceRect: pair.sourceRect,
    targetRadius: pair.targetRadius,
    sourceRadius: pair.sourceRadius
  }
}

function effectPathOffset(node: ProxyNode, effect: SharedFlightEffectState): {readonly x: number; readonly y: number} {
  if (effect.pathOffsets.size === 0) return {x: 0, y: 0}
  const view = node.root.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : undefined)
  const width = view?.innerWidth || 1
  const height = view?.innerHeight || 1
  let x = 0
  let y = 0
  for (const [id, value] of effect.pathOffsets) {
    const path = effect.compiled.paths.get(id)
    if (!path || path.points.length < 2) continue
    const ratio = clamp01(value)
    const sample = sampleCompiledPath(path, ratio)
    const from = path.points[0]
    const to = path.points[path.points.length - 1]
    const baselineX = from[0] + (to[0] - from[0]) * ratio
    const baselineY = from[1] + (to[1] - from[1]) * ratio
    x += ((sample.x - baselineX) / 100) * width
    y += ((sample.y - baselineY) / 100) * height
  }
  return {x, y}
}

function applyProxyEffect(node: ProxyNode, effect: SharedFlightEffectState | undefined): void {
  const layer = node.effectLayer
  if (!effect) {
    layer.style.removeProperty('transform')
    layer.style.removeProperty('opacity')
    layer.style.removeProperty('filter')
    layer.style.removeProperty('clip-path')
    layer.style.removeProperty('border-radius')
    return
  }
  for (const property of ['opacity', 'filter', 'clip-path', 'border-radius']) {
    const value = effect.groups.get(property)
    if (value !== undefined) layer.style.setProperty(property, value)
    else layer.style.removeProperty(property)
  }
  const offset = effectPathOffset(node, effect)
  const parts: string[] = []
  if (offset.x !== 0 || offset.y !== 0) parts.push(`translate3d(${offset.x.toFixed(3)}px, ${offset.y.toFixed(3)}px, 0px)`)
  const transform = effect.groups.get('transform')
  if (transform && transform !== 'none') parts.push(transform)
  if (parts.length) layer.style.transform = parts.join(' ')
  else layer.style.removeProperty('transform')
  for (const [group, value] of effect.groups) {
    if (group === 'transform' || group === 'opacity' || group === 'filter' || group === 'clip-path' || group === 'border-radius') continue
    if (group.startsWith('semantic:')) layer.style.setProperty(`--visual-${group.slice('semantic:'.length)}`, value)
    else layer.style.setProperty(group, value)
  }
}

function applyProxyNode(node: ProxyNode, progress: number, effect?: SharedFlightEffectState): void {
  const t = clamp01(progress)
  const rect = interpolateVisualRect(node.sourceRect, node.targetRect, t)
  const radius = interpolateVisualRadius(node.sourceRadius, node.targetRadius, t)
  const scaleX = node.targetRect.width > 0 ? rect.width / node.targetRect.width : 1
  const scaleY = node.targetRect.height > 0 ? rect.height / node.targetRect.height : 1
  node.root.style.left = `${node.targetRect.x}px`
  node.root.style.top = `${node.targetRect.y}px`
  node.root.style.width = `${node.targetRect.width}px`
  node.root.style.height = `${node.targetRect.height}px`
  node.root.style.transform = cssTransform(node.sourceRect, node.targetRect, t)
  node.root.style.borderRadius = radiusCss(radius, scaleX, scaleY)
  applyProxyEffect(node, effect)
  if (node.role === 'title') {
    if (node.sourceText) node.sourceText.style.opacity = String(1 - t)
    if (node.targetText) node.targetText.style.opacity = String(t)
  } else if (node.role === 'container') {
    if (node.sourceLayer) node.sourceLayer.style.opacity = String(1 - t)
    if (node.targetLayer) node.targetLayer.style.opacity = String(t)
  }
}

function createProxyLayer(doc: Document, host?: HTMLElement): HTMLElement {
  const layer = doc.createElement('div')
  layer.className = 'action-menu-portal visual-motion-proxy-layer'
  layer.style.pointerEvents = 'none'
  layer.setAttribute('aria-hidden', 'true')
  layer.setAttribute('inert', '')
  layer.dataset.visualProxyLayer = ''
  ;(host ?? doc.body).append(layer)
  return layer
}

export function createSharedElementFlight(options: SharedFlightOptions): SharedElementFlight {
  const doc = options.document ?? options.source.root.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined)
  const targetRoot = typeof options.targetRoot === 'function' ? options.targetRoot() : options.targetRoot
  const targetCapture = targetRoot && doc ? captureSharedVisual(targetRoot, {trigger: options.targetTrigger ?? null, document: doc}) : undefined
  const pairs = targetCapture ? pairSharedVisualItems(options.source.items, targetCapture.items, {maxPairs: options.maxPairs, trigger: options.source.trigger}) : []
  const focusSnapshot = options.source.focus
  const scrollSnapshots = new Map<Element, {left: number; top: number}>(options.source.scroll)
  if (targetCapture) for (const [element, position] of targetCapture.scroll) if (!scrollSnapshots.has(element)) scrollSnapshots.set(element, position)
  const hiddenOriginals = new Map<HTMLElement, {opacity: string; hadAttribute: boolean}>()
  let layer: HTMLElement | undefined
  let proxyNodes: ProxyNode[] = []
  let effectState: SharedFlightEffectState | undefined
  let currentProgress = 0
  let released = false
  let aborted = false

  const hideOriginal = (element: HTMLElement) => {
    if (hiddenOriginals.has(element)) return
    const opacity = element.style.getPropertyValue('opacity')
    const hadAttribute = element.hasAttribute('data-visual-proxied')
    hiddenOriginals.set(element, {opacity, hadAttribute})
    element.style.opacity = '0'
    element.setAttribute('data-visual-proxied', '')
  }

  const restoreOriginals = () => {
    for (const [element, snapshot] of hiddenOriginals) {
      if (snapshot.opacity) element.style.setProperty('opacity', snapshot.opacity)
      else element.style.removeProperty('opacity')
      if (!snapshot.hadAttribute) element.removeAttribute('data-visual-proxied')
    }
    hiddenOriginals.clear()
  }

  const restoreFocus = () => {
    if (!focusSnapshot || !focusSnapshot.isConnected) return
    if (focusSnapshot.closest('[inert]')) return
    const active = doc?.activeElement
    if (active && active !== doc?.body && active !== focusSnapshot && !(active instanceof Element && active.closest('.visual-motion-proxy-layer'))) return
    try {
      focusSnapshot.focus({preventScroll: true})
    } catch {
      // Focus restoration is best-effort on detached virtual rows.
    }
  }

  const restoreScroll = () => {
    for (const [element, position] of scrollSnapshots) {
      if (!element.isConnected) continue
      element.scrollLeft = position.left
      element.scrollTop = position.top
    }
  }

  const removeLayer = () => {
    effectState = undefined
    for (const node of proxyNodes) {
      try {
        node.memory?.release()
      } catch {
        // Releasing a draw budget lease is best-effort during teardown.
      }
      if (node.canvas) {
        node.canvas.width = 0
        node.canvas.height = 0
      }
    }
    layer?.remove()
    layer = undefined
    proxyNodes = []
  }

  const cleanup = (restoreFocusNow: boolean, restoreScrollNow: boolean) => {
    if (released) return
    released = true
    restoreOriginals()
    removeLayer()
    if (restoreFocusNow) restoreFocus()
    if (restoreScrollNow) restoreScroll()
    try {
      options.onReleased?.()
    } catch {
      // Lifecycle observers must not break cleanup.
    }
  }

  if (doc && pairs.length > 0) {
    layer = createProxyLayer(doc, options.host)
    proxyNodes = pairs.map(pair => createProxyNode(pair, doc))
    for (const node of proxyNodes) layer.append(node.root)
    for (const pair of pairs) {
      hideOriginal(pair.sourceElement)
      hideOriginal(pair.targetElement)
    }
    for (const node of proxyNodes) applyProxyNode(node, 0, effectState)
  }

  const refreshEffect = () => {
    if (released) return
    for (const node of proxyNodes) applyProxyNode(node, currentProgress, effectState)
  }

  const createEffectAdapter = (target: string, state: SharedFlightEffectState): VisualTargetAdapter => {
    const pathId = target.startsWith('path.') ? target.slice('path.'.length) : undefined
    return {
      write(property, value, detail) {
        if (pathId !== undefined) {
          if (detail.group === 'offset-distance') state.pathOffsets.set(pathId, clamp01(Number(value)))
        } else if (detail.group.startsWith('semantic:')) {
          state.groups.set(`semantic:${property}`, String(value))
        } else if (detail.cssValue !== undefined) {
          state.groups.set(detail.group, detail.cssValue)
        }
        refreshEffect()
      },
      restore(group) {
        if (pathId !== undefined) {
          if (group === 'offset-distance') state.pathOffsets.delete(pathId)
        } else if (group.startsWith('semantic:')) {
          for (const key of [...state.groups.keys()]) if (key.startsWith('semantic:')) state.groups.delete(key)
        } else state.groups.delete(group)
        refreshEffect()
      }
    }
  }

  const validate = (): boolean => {
    if (released) return false
    if (options.isTrusted && !options.isTrusted()) return false
    for (const pair of pairs) if (!elementStillMatches(pair)) return false
    return true
  }

  const abort = (reason = 'invalid') => {
    if (released || aborted) return
    aborted = true
    cleanup(true, true)
    try {
      options.onAbort?.(reason)
    } catch {
      // Abort observers are diagnostic only.
    }
  }

  const flight: SharedElementFlight = {
    pairs,
    get progress() {
      return currentProgress
    },
    get released() {
      return released
    },
    get layer() {
      return layer
    },
    bindEffect(compiled) {
      const targets: Record<string, VisualTargetBinding> = {}
      if (released || proxyNodes.length === 0) return targets
      const state: SharedFlightEffectState = {compiled, groups: new Map(), pathOffsets: new Map()}
      for (const track of compiled.tracks) {
        if ((track.target === 'artwork' || track.target === 'source.artwork' || track.target === 'destination.artwork' || track.target.startsWith('path.')) && !targets[track.target]) {
          targets[track.target] = createEffectAdapter(track.target, state)
        }
      }
      if (Object.keys(targets).length > 0) {
        effectState = state
        refreshEffect()
      }
      return targets
    },
    seek(progress) {
      if (released) return
      if (!validate()) {
        abort('target_changed')
        return
      }
      currentProgress = clamp01(progress)
      for (const node of proxyNodes) applyProxyNode(node, currentProgress, effectState)
    },
    reflow() {
      if (released) return false
      if (!validate()) {
        abort('target_changed')
        return false
      }
      for (const node of proxyNodes) {
        const sourceRect = measureVisualRect(node.pair.sourceElement)
        const targetRect = measureVisualRect(node.pair.targetElement)
        if (!sourceRect || !targetRect || !intersectsViewport(targetRect, doc)) {
          abort('layout_invalid')
          return false
        }
        node.sourceRect = sourceRect
        node.targetRect = targetRect
        node.sourceRadius = measureVisualRadius(node.pair.sourceElement)
        node.targetRadius = measureVisualRadius(node.pair.targetElement)
        applyProxyNode(node, currentProgress, effectState)
      }
      return true
    },
    validate,
    abort,
    release(releaseOptions = {}) {
      cleanup(releaseOptions.restoreFocus === true, releaseOptions.restoreScroll === true)
    }
  }
  if (options.isTrusted && !options.isTrusted()) abort('untrusted')
  return flight
}

export type NativeSharedTransitionPair = {
  readonly pair: SharedElementPair
  readonly target?: () => Element | undefined
}

export type NativeSharedTransitionOptions = {
  readonly pairs: readonly NativeSharedTransitionPair[]
  readonly update: () => void
  readonly document?: Document
  readonly reducedMotion?: boolean
  readonly maxPairs?: number
  readonly onReadyRejected?: (reason: unknown) => void
  readonly onFinished?: () => void
}

export type NativeSharedTransitionResult = {
  readonly handled: boolean
  readonly names: readonly string[]
  readonly finished?: Promise<void>
}

let nativeTransitionSequence = 0

export function sharedVisualNativeSnapshotAllowed(pairs: readonly SharedElementPair[]): boolean {
  const maxPairs = Math.max(1, Math.min(4, 4))
  return pairs.length > 0 && pairs.slice(0, maxPairs).every(pair => sharedVisualItemAllowsNativeSnapshot(pair.source) && sharedVisualItemAllowsNativeSnapshot(pair.target))
}

export function startNativeSharedTransition(options: NativeSharedTransitionOptions): NativeSharedTransitionResult {
  const doc = options.document ?? (typeof document !== 'undefined' ? document : undefined)
  const maxPairs = Math.max(1, Math.min(4, options.maxPairs ?? 4))
  const selected = options.pairs.slice(0, maxPairs)
  if (!doc || typeof (doc as Document & {startViewTransition?: unknown}).startViewTransition !== 'function' || options.reducedMotion || doc.visibilityState === 'hidden' || selected.length === 0) return {handled: false, names: []}
  if (!selected.every(item => sharedVisualItemAllowsNativeSnapshot(item.pair.source) && sharedVisualItemAllowsNativeSnapshot(item.pair.target))) return {handled: false, names: []}
  const sequence = ++nativeTransitionSequence
  const names = selected.map((_, index) => `bm-shared-${sequence}-${index}`)
  const originals = new Map<Element, string>()
  const assign = (element: Element | undefined, name: string) => {
    if (!element || originals.has(element)) return
    const style = (element as HTMLElement).style
    if (!style) return
    originals.set(element, style.getPropertyValue('view-transition-name'))
    style.setProperty('view-transition-name', name)
  }
  const cleanup = () => {
    for (const [element, original] of originals) {
      const style = (element as HTMLElement).style
      if (!style) continue
      if (original) style.setProperty('view-transition-name', original)
      else style.removeProperty('view-transition-name')
    }
    originals.clear()
  }
  selected.forEach((item, index) => assign(item.pair.sourceElement, names[index]))
  let applied = false
  let transition: {ready?: Promise<void>; finished?: Promise<void>}
  try {
    transition = (doc as Document & {startViewTransition: (update: () => void) => {ready?: Promise<void>; finished?: Promise<void>}}).startViewTransition(() => {
      if (applied) return
      applied = true
      options.update()
      selected.forEach((item, index) => assign(item.target?.() ?? item.pair.targetElement, names[index]))
    })
  } catch {
    cleanup()
    return {handled: false, names: []}
  }
  const finish = () => {
    cleanup()
    try {
      options.onFinished?.()
    } catch {
      // Cleanup observers must not re-run navigation.
    }
  }
  try {
    void transition.ready?.catch(reason => {
      try {
        options.onReadyRejected?.(reason)
      } catch {
        // Diagnostic callback only.
      }
    })
    const finished = transition.finished?.then(finish, finish) ?? Promise.resolve().then(finish)
    return {handled: true, names, finished: finished.then(() => undefined)}
  } catch {
    finish()
    return {handled: true, names: []}
  }
}
