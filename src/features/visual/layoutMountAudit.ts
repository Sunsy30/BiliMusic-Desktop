import type {LayoutHostCapability} from './layout'
import {getHostControlSpec, type HostControlId, type HostControlParams, type HostSlotId} from './controlRegistry'

export type LayoutMountCheckKind = 'control' | 'slot' | 'widget'

export type LayoutMountCheck = {
  readonly key: string
  readonly control: HostControlId
  readonly capability?: LayoutHostCapability
  readonly actions: readonly string[]
  readonly source: 'layout' | 'widget' | 'safety'
  readonly region?: string
  readonly ref?: string
  readonly focus?: string
  readonly params: HostControlParams
  readonly nodeKey: string
  readonly kind: LayoutMountCheckKind
  readonly mountId?: string
  readonly slot?: HostSlotId
  readonly expectedControls?: readonly HostControlId[]
  readonly expectedIndex?: number
  readonly binding?: string
  /** Optional explicit expected `data-visual-control` / `data-visual-binding`
   * annotation for rebound triggers such as `more` (pageMenu). */
  readonly expectedBinding?: string
  readonly interactive: boolean
  readonly capabilityActive: boolean
  readonly declaredAvailable: boolean
  readonly declaredReason?: string
  readonly authorize: () => boolean
}

export type LayoutMountAudit = {
  readonly effective: boolean
  readonly reason?: string
  readonly binding?: string
}

export type LayoutMountAuditOptions = {
  /** Scaled/scrollable editor previews can sit outside the host viewport;
   * auditing them against window bounds injects false safety controls. */
  readonly ignoreViewport?: boolean
  /** Ignore entrance fade opacity on ancestors outside the audited surface
   * (such as an opening dialog) while still catching opacity:0 inside it. */
  readonly ignoreOuterOpacity?: boolean
}

type Box = {readonly left: number; readonly top: number; readonly right: number; readonly bottom: number; readonly width: number; readonly height: number}

const ZERO_BOX: Box = Object.freeze({left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0})
const INTERACTIVE_SELECTOR = 'button,input:not([type="hidden"]),select,textarea,a[href],[role="button"],[role="slider"],[tabindex]:not([tabindex="-1"])'
const RANGE_SELECTOR = 'input[type="range"],[role="slider"]'
const ANNOTATED_SELECTOR = '[data-visual-control],[data-visual-binding]'
const MOUNT_TARGET_SELECTOR = `${INTERACTIVE_SELECTOR},${ANNOTATED_SELECTOR}`
const MOUNT_STRUCTURE_SELECTOR = `${MOUNT_TARGET_SELECTOR},[data-visual-mount],[data-mount-key]`

export const LAYOUT_MOUNT_VISIBILITY_ATTRIBUTES: readonly string[] = Object.freeze(['style', 'class', 'hidden', 'inert', 'disabled', 'aria-disabled', 'data-panel-open', 'data-panel-dragging', 'data-player-moving'])
export const LAYOUT_MOUNT_STRUCTURE_ATTRIBUTES: readonly string[] = Object.freeze(['data-visual-control', 'data-visual-binding', 'data-visual-mount', 'data-mount-key'])

export type LayoutMountTargets = {
  readonly elements: ReadonlySet<Element>
  readonly containers: ReadonlySet<Element>
}

function addWithAncestors(elements: Set<Element>, element: Element) {
  let current: Element | null = element
  while (current) {
    elements.add(current)
    current = current.parentElement
  }
}

/** Collect only the actual control targets and their ancestors. Layout
 * containers, lyric lines, progress decoration and unrelated animated nodes
 * are intentionally excluded from invalidation. */
function addMountTargetElements(elements: Set<Element>, container: Element, check: LayoutMountCheck) {
  if (check.kind === 'slot' && !check.interactive) {
    for (const child of Array.from(container.children)) addWithAncestors(elements, child)
    return
  }
  if (check.kind === 'control' && !check.interactive) return
  const targets = check.kind === 'control' ? container.querySelectorAll(INTERACTIVE_SELECTOR) : container.querySelectorAll(MOUNT_TARGET_SELECTOR)
  for (const target of targets) addWithAncestors(elements, target)
}

export function collectLayoutMountTargets(root: Element, checks: readonly LayoutMountCheck[]): LayoutMountTargets {
  const elements = new Set<Element>()
  const containers = new Set<Element>()
  addWithAncestors(elements, root)
  const containerMap = elementMap(root, 'data-mount-key')
  const mountMap = elementMap(root, 'data-visual-mount')
  for (const check of checks) {
    if (check.source === 'safety') continue
    let container: Element | undefined
    if (check.kind === 'control') container = check.mountId ? mountMap.get(check.mountId) : undefined
    else container = containerMap.get(check.nodeKey)
    if (!container) continue
    containers.add(container)
    addWithAncestors(elements, container)
    addMountTargetElements(elements, container, check)
  }
  return {elements, containers}
}

/** True only when the whole layout surface is inert, either on the surface
 * root itself (host sibling lock) or on an ancestor (host app/modal lock).
 * Inert descendants stay local: the safety rail sits beside them and must
 * still fill the controls those regions really stop providing. */
export function layoutSurfaceInert(root: Element | null): boolean {
  for (let current = root; current; current = current.parentElement) {
    if (current.hasAttribute('inert') || (current as HTMLElement).inert === true) return true
  }
  return false
}

export function isMountStructureNode(node: Node): boolean {
  if (node.nodeType !== 1) return false
  const element = node as Element
  return element.matches(MOUNT_STRUCTURE_SELECTOR) || Boolean(element.querySelector(MOUNT_STRUCTURE_SELECTOR))
}

function declarationEnd(cssText: string, start: number): number | undefined {
  let depth = 0
  let quote = ''
  for (let index = start; index < cssText.length; index++) {
    const character = cssText[index]
    if (quote) {
      if (character === quote && cssText[index - 1] !== '\\') quote = ''
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === '(') depth++
    else if (character === ')') depth = Math.max(0, depth - 1)
    if (character === ';' && depth === 0) return index
  }
  return undefined
}

function normalStyleDeclarations(cssText: string | null): string {
  if (!cssText) return ''
  const declarations = new Map<string, string>()
  let start = 0
  for (;;) {
    const end = declarationEnd(cssText, start)
    const declaration = cssText.slice(start, end ?? cssText.length)
    const colon = declaration.indexOf(':')
    if (colon >= 0) {
      const property = declaration.slice(0, colon).trim().toLowerCase()
      if (property && !property.startsWith('--')) declarations.set(property, declaration.slice(colon + 1).trim())
    }
    if (end === undefined) break
    start = end + 1
  }
  return [...declarations.entries()]
    .sort(([left], [right]) => {
      if (left < right) return -1
      if (left > right) return 1
      return 0
    })
    .map(([property, value]) => `${property}:${value}`)
    .join(';')
}

/** Custom properties such as --range-fill, --word-progress and
 * --volume-progress are painted every frame and never change geometry or the
 * audit result. Ordinary inline style changes still invalidate. */
export function styleChangeNeedsAudit(previous: string | null, next: string | null): boolean {
  return normalStyleDeclarations(previous) !== normalStyleDeclarations(next)
}

function hasBox(box: Box): boolean {
  return box.width > 0 && box.height > 0
}

function rectOf(element: Element | null | undefined): Box {
  if (!element || typeof element.getBoundingClientRect !== 'function') return ZERO_BOX
  try {
    const rect = element.getBoundingClientRect()
    const left = Number.isFinite(rect.left) ? rect.left : 0
    const top = Number.isFinite(rect.top) ? rect.top : 0
    const width = Number.isFinite(rect.width) ? rect.width : 0
    const height = Number.isFinite(rect.height) ? rect.height : 0
    return {left, top, right: Number.isFinite(rect.right) ? rect.right : left + width, bottom: Number.isFinite(rect.bottom) ? rect.bottom : top + height, width, height}
  } catch {
    return ZERO_BOX
  }
}

function intersect(left: Box, right: Box): Box {
  const x1 = Math.max(left.left, right.left)
  const y1 = Math.max(left.top, right.top)
  const x2 = Math.min(left.right, right.right)
  const y2 = Math.min(left.bottom, right.bottom)
  const width = Math.max(0, x2 - x1)
  const height = Math.max(0, y2 - y1)
  return {left: x1, top: y1, right: x1 + width, bottom: y1 + height, width, height}
}

function styleOf(element: Element): CSSStyleDeclaration | undefined {
  if (typeof getComputedStyle !== 'function') return undefined
  try {
    return getComputedStyle(element)
  } catch {
    return undefined
  }
}

function dimensionIsZero(value: string | undefined): boolean {
  if (!value || value === 'auto') return false
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) && parsed <= 0
}

function styleHasZeroSize(style: {readonly width?: string; readonly height?: string} | undefined): boolean {
  return Boolean(style && (dimensionIsZero(style.width) || dimensionIsZero(style.height)))
}

function explicitZeroSize(element: Element): boolean {
  const inline = (element as HTMLElement).style
  return styleHasZeroSize(styleOf(element)) || styleHasZeroSize({width: inline?.width, height: inline?.height})
}

function hiddenByStyle(element: Element, checkOpacity = true): boolean {
  if (element.hasAttribute('hidden') || element.hasAttribute('inert')) return true
  const style = styleOf(element)
  if (!style) return false
  if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return true
  if (style.contentVisibility === 'hidden') return true
  return checkOpacity && Boolean(style.opacity && Number(style.opacity) === 0)
}

function hasHiddenAncestor(element: Element, boundaryRoot: Element | null | undefined, options: LayoutMountAuditOptions): boolean {
  let crossedBoundary = false
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (hiddenByStyle(current, !(options.ignoreOuterOpacity && crossedBoundary))) return true
    if (boundaryRoot && current === boundaryRoot) crossedBoundary = true
  }
  return false
}

function disabledElement(element: Element): boolean {
  if ('disabled' in element && Boolean((element as HTMLButtonElement).disabled)) return true
  if (element.getAttribute('aria-disabled') === 'true') return true
  if (element.closest('fieldset[disabled]')) return true
  return Boolean(element.closest('[aria-disabled="true"]'))
}

function clippingOverflow(element: Element): boolean {
  if (element.classList.contains('visual-layout-clip')) return true
  const style = styleOf(element)
  if (!style) return false
  const values = [style.overflow, style.overflowX, style.overflowY]
  return values.some(value => value === 'hidden' || value === 'clip' || value === 'auto' || value === 'scroll')
}

function clippedByAncestor(element: Element, elementRect: Box, stopBefore?: Element | null): boolean {
  for (let ancestor = element.parentElement; ancestor && ancestor !== stopBefore; ancestor = ancestor.parentElement) {
    if (!clippingOverflow(ancestor)) continue
    if (explicitZeroSize(ancestor)) return true
    const ancestorRect = rectOf(ancestor)
    if (!hasBox(ancestorRect)) continue
    if (!hasBox(intersect(elementRect, ancestorRect))) return true
  }
  return false
}

function insideViewport(rect: Box): boolean {
  if (typeof window === 'undefined' || window.innerWidth <= 0 || window.innerHeight <= 0) return true
  const viewport: Box = {left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth, height: window.innerHeight}
  return hasBox(intersect(rect, viewport))
}

function visibleBox(element: Element, boundaryRoot: Element | null | undefined, options: LayoutMountAuditOptions): boolean {
  if (!element.isConnected || explicitZeroSize(element) || hasHiddenAncestor(element, boundaryRoot, options)) return false
  const elementRect = rectOf(element)
  const rootRect = boundaryRoot ? rectOf(boundaryRoot) : ZERO_BOX
  if (!hasBox(elementRect) && !hasBox(rootRect)) return true
  if (!hasBox(elementRect) || (!options.ignoreViewport && !insideViewport(elementRect))) return false
  if (boundaryRoot && boundaryRoot !== element && hasBox(rootRect) && !hasBox(intersect(elementRect, rootRect))) return false
  // The editor scrollport can move the whole preview out of sight.
  // Still audit every clip inside the simulated device, including its root.
  return !clippedByAncestor(element, elementRect, options.ignoreViewport ? boundaryRoot?.parentElement : undefined)
}

function failureReason(disabled: boolean, clipped: boolean, fallback: string): string {
  if (disabled) return 'disabled'
  if (clipped) return 'clipped'
  return fallback
}

type UsableResult = LayoutMountAudit & {readonly target?: Element}

function usableElement(element: Element, boundaryRoot: Element | null, options: LayoutMountAuditOptions): UsableResult {
  if (disabledElement(element)) return {effective: false, target: element, reason: 'disabled'}
  return visibleBox(element, boundaryRoot, options) ? {effective: true, target: element} : {effective: false, target: element, reason: 'clipped'}
}

function firstUsableDescendant(element: Element, boundaryRoot: Element | null, options: LayoutMountAuditOptions): UsableResult {
  let sawDisabled = false
  let sawHidden = false
  for (const candidate of element.querySelectorAll(INTERACTIVE_SELECTOR)) {
    if (disabledElement(candidate)) {
      sawDisabled = true
      continue
    }
    if (hiddenByStyle(candidate) || !visibleBox(candidate, boundaryRoot, options)) {
      sawHidden = true
      continue
    }
    return {effective: true, target: candidate}
  }
  return {effective: false, reason: failureReason(sawDisabled, sawHidden, 'not_mounted')}
}

function firstUsable(element: Element, options: {readonly interactive: boolean; readonly boundaryRoot: Element | null; readonly audit: LayoutMountAuditOptions}): UsableResult {
  if (!element.isConnected) return {effective: false, reason: 'not_mounted'}
  if (hiddenByStyle(element)) return {effective: false, reason: 'hidden'}
  if (!options.interactive) return visibleBox(element, options.boundaryRoot, options.audit) ? {effective: true, target: element} : {effective: false, reason: 'clipped'}
  if (element.matches(INTERACTIVE_SELECTOR)) {
    const result = usableElement(element, options.boundaryRoot, options.audit)
    return result
  }
  return firstUsableDescendant(element, options.boundaryRoot, options.audit)
}

function annotationBinding(element: Element): string | undefined {
  return element.getAttribute('data-visual-control') || element.getAttribute('data-visual-binding') || undefined
}

type BindingRule = {readonly direct: readonly string[]; readonly aliases: readonly string[]}

function controlBindingRules(control: HostControlId): BindingRule | undefined {
  const spec = getHostControlSpec(control)
  if (!spec) return undefined
  const direct = [spec.id, ...spec.aliases, ...spec.actions]
  const aliases: string[] = direct.flatMap(value => [value, `host/controls/${value}`])
  if (spec.capability === 'play') aliases.push('play', 'pause', 'playPause', 'toggle', 'player.play', 'player.pause', 'player.playPause', 'player.toggle')
  if (spec.id === 'seek') aliases.push('seek', 'progress', 'player.seek', 'host/controls/seek', 'host/controls/progress')
  if (spec.id === 'volume') aliases.push('volume', 'player.setVolume')
  if (spec.capability === 'back') aliases.push('back', 'close', 'collapse', 'expand', 'host.back', 'host.close', 'host.collapse', 'host.expand')
  if (spec.capability === 'favorite') aliases.push('favorite', 'toggleFavorite', 'player.favorite', 'player.toggleFavorite')
  if (spec.capability === 'queue') aliases.push('queue', 'host.openQueue')
  if (spec.capability === 'lyrics') aliases.push('lyrics', 'display', 'display.toggle')
  return {direct, aliases}
}

function controlAcceptsBinding(control: HostControlId, binding: string | undefined): boolean {
  if (!binding) return false
  const rules = controlBindingRules(control)
  if (!rules) return false
  const value = binding.trim()
  return rules.direct.includes(value) || rules.aliases.includes(value)
}

function accessibleText(element: Element): string {
  const label = element.getAttribute('aria-label') || element.getAttribute('title') || ''
  const text = element.textContent || ''
  const focus = element.getAttribute('data-focus') || ''
  const className = typeof element.className === 'string' ? element.className : ''
  return `${label} ${text} ${focus} ${className}`.toLowerCase()
}

const CONTROL_CUES: Readonly<Record<string, {positive: RegExp; negative: RegExp}>> = Object.freeze({
  volume: {positive: /音量|volume/, negative: /进度|progress|seek|播放位置/},
  seek: {positive: /进度|progress|seek|播放位置/, negative: /音量|volume/},
  favorite: {positive: /喜欢|收藏|favorite|heart/, negative: /音量|进度|volume|progress|队列|queue|返回|back|播放|暂停|play|pause/},
  queue: {positive: /队列|queue/, negative: /音量|进度|volume|progress|返回|back/},
  back: {positive: /返回|收起|back|collapse|close|expand/, negative: /音量|进度|volume|progress/},
  previous: {positive: /上一|previous/, negative: /音量|进度|volume|progress|下一|next/},
  next: {positive: /下一|next/, negative: /音量|进度|volume|progress|上一|previous/},
  playPause: {positive: /播放|暂停|play|pause/, negative: /音量|进度|volume|progress/},
  play: {positive: /播放|暂停|play|pause/, negative: /音量|进度|volume|progress/},
  pause: {positive: /播放|暂停|play|pause/, negative: /音量|进度|volume|progress/},
  lyrics: {positive: /歌词|lyrics|封面|display/, negative: /音量|进度|volume|progress/}
})

function ambiguousRangeBinding(element: Element, expected: HostControlId): boolean {
  if (!element.matches(RANGE_SELECTOR)) return true
  const text = accessibleText(element)
  const cue = CONTROL_CUES[expected]
  if (!cue) return true
  if (cue.negative.test(text) && !cue.positive.test(text)) return false
  return cue.positive.test(text)
}

function labelConflict(element: Element, expected: HostControlId): boolean {
  if (element.matches(RANGE_SELECTOR)) return false
  const text = accessibleText(element)
  for (const [control, cue] of Object.entries(CONTROL_CUES)) {
    if (control === expected) continue
    const sameCapability = (control === 'playPause' && (expected === 'play' || expected === 'pause')) || (control === 'play' && (expected === 'playPause' || expected === 'pause')) || (control === 'pause' && (expected === 'playPause' || expected === 'play'))
    if (sameCapability) continue
    if (!cue.positive.test(text) || cue.negative.test(text)) continue
    if (CONTROL_CUES[expected]?.positive.test(text)) continue
    return true
  }
  return false
}

function slotElements(container: Element): {readonly annotated: readonly Element[]; readonly interactive: readonly Element[]} {
  return {
    annotated: [...container.querySelectorAll('[data-visual-control],[data-visual-binding]')],
    interactive: [...container.querySelectorAll(INTERACTIVE_SELECTOR)]
  }
}

function auditNonInteractiveSlot(container: Element, boundaryRoot: Element | null, options: LayoutMountAuditOptions): LayoutMountAudit {
  if (hiddenByStyle(container)) return {effective: false, reason: 'hidden'}
  const descendants = [...container.querySelectorAll('*')]
  const visible = visibleBox(container, boundaryRoot, options) || descendants.some(element => visibleBox(element, boundaryRoot, options))
  return visible ? {effective: true} : {effective: false, reason: 'clipped'}
}

function firstUsableMatch(elements: readonly Element[], interactive: boolean, boundaryRoot: Element | null, fallback: string, audit: LayoutMountAuditOptions): {readonly result: LayoutMountAudit; readonly element?: Element} {
  let sawDisabled = false
  let sawClipped = false
  for (const element of elements) {
    const target = firstUsable(element, {interactive, boundaryRoot, audit})
    if (target.effective) return {result: {effective: true}, element}
    if (target.reason === 'disabled') sawDisabled = true
    if (target.reason === 'clipped') sawClipped = true
  }
  return {result: {effective: false, reason: failureReason(sawDisabled, sawClipped, fallback)}}
}

function auditAnnotatedSlot(check: LayoutMountCheck, annotated: readonly Element[], boundaryRoot: Element | null, options: LayoutMountAuditOptions): LayoutMountAudit {
  const matching = annotated.filter(element => controlAcceptsBinding(check.control, annotationBinding(element)))
  const matched = firstUsableMatch(matching, true, boundaryRoot, 'binding_mismatch', options)
  const element = matched.element
  return element ? {...matched.result, ...(matched.result.effective ? {binding: annotationBinding(element)} : {})} : matched.result
}

function auditFallbackSlot(check: LayoutMountCheck, interactive: readonly Element[], boundaryRoot: Element | null, options: LayoutMountAuditOptions): LayoutMountAudit {
  const expected: readonly HostControlId[] = check.expectedControls ?? [check.control]
  const index = check.expectedIndex ?? 0
  const candidates: Element[] = []
  for (const element of interactive) {
    if (hiddenByStyle(element) || disabledElement(element) || !visibleBox(element, boundaryRoot, options)) continue
    candidates.push(element)
  }
  if (index >= expected.length || index >= candidates.length) return {effective: false, reason: 'not_mounted'}
  const selected = candidates[index]
  return ambiguousRangeBinding(selected, check.control) && !labelConflict(selected, check.control) ? {effective: true} : {effective: false, reason: 'binding_mismatch'}
}

function auditSlot(check: LayoutMountCheck, container: Element | null, boundaryRoot: Element | null, options: LayoutMountAuditOptions): LayoutMountAudit {
  if (!container || !container.isConnected) return {effective: false, reason: 'not_mounted'}
  if (!check.interactive) return auditNonInteractiveSlot(container, boundaryRoot, options)
  const {annotated, interactive} = slotElements(container)
  return annotated.length > 0 ? auditAnnotatedSlot(check, annotated, boundaryRoot, options) : auditFallbackSlot(check, interactive, boundaryRoot, options)
}

function auditWidget(check: LayoutMountCheck, container: Element | null, boundaryRoot: Element | null, options: LayoutMountAuditOptions): LayoutMountAudit {
  if (!container || !container.isConnected) return {effective: false, reason: 'not_mounted'}
  const annotated = [...container.querySelectorAll('[data-visual-control],[data-visual-binding]')]
  const binding = check.binding ?? check.control
  const matching = annotated.filter(element => {
    const value = annotationBinding(element)
    return controlAcceptsBinding(check.control, value) || value === binding
  })
  if (!matching.length) return {effective: false, reason: annotated.length ? 'binding_mismatch' : 'not_mounted'}
  const matched = firstUsableMatch(matching, check.interactive, boundaryRoot, 'not_mounted', options)
  const element = matched.element
  return element ? {...matched.result, ...(matched.result.effective ? {binding: annotationBinding(element)} : {})} : matched.result
}

function auditControl(check: LayoutMountCheck, container: Element | null, boundaryRoot: Element | null, options: LayoutMountAuditOptions): LayoutMountAudit {
  if (!container || !container.isConnected) return {effective: false, reason: 'not_mounted'}
  const annotated = annotationBinding(container)
  if (check.expectedBinding) {
    if (annotated !== check.expectedBinding) return {effective: false, reason: 'binding_mismatch'}
    const target = firstUsable(container, {interactive: check.interactive, boundaryRoot, audit: options})
    return target.effective ? {effective: true, binding: annotated} : {effective: false, reason: target.reason ?? 'not_mounted'}
  }
  if (annotated && !controlAcceptsBinding(check.control, annotated)) return {effective: false, reason: 'binding_mismatch'}
  const target = firstUsable(container, {interactive: check.interactive, boundaryRoot, audit: options})
  return target.effective ? {effective: true, ...(annotated ? {binding: annotated} : {})} : {effective: false, reason: target.reason ?? 'not_mounted'}
}

function elementMap(root: Element, attribute: string): Map<string, Element> {
  const map = new Map<string, Element>()
  for (const element of root.querySelectorAll(`[${attribute}]`)) {
    const key = element.getAttribute(attribute)
    if (key) map.set(key, element)
  }
  return map
}

function resolveContainer(root: Element, containerMap: ReadonlyMap<string, Element>, mountMap: ReadonlyMap<string, Element>, check: LayoutMountCheck): Element | null {
  if (check.kind === 'control') return check.mountId ? (mountMap.get(check.mountId) ?? null) : null
  return containerMap.get(check.nodeKey) ?? root
}

function auditCheck(root: Element, containerMap: ReadonlyMap<string, Element>, mountMap: ReadonlyMap<string, Element>, check: LayoutMountCheck, options: LayoutMountAuditOptions): LayoutMountAudit {
  let authorized = false
  try {
    authorized = check.authorize()
  } catch {
    authorized = false
  }
  if (!authorized) return {effective: false, reason: 'unauthorized'}
  if (!check.declaredAvailable) return {effective: false, ...(check.declaredReason ? {reason: check.declaredReason} : {})}
  const container = resolveContainer(root, containerMap, mountMap, check)
  if (!container || !root.contains(container)) return {effective: false, reason: 'not_mounted'}
  if (check.kind === 'slot') return auditSlot(check, container, root, options)
  if (check.kind === 'widget') return auditWidget(check, container, root, options)
  return auditControl(check, container, root, options)
}

const EMPTY_AUDIT_OPTIONS: LayoutMountAuditOptions = Object.freeze({})

/** Measure only real mounted DOM controls. Declarations alone never produce a
 * capability: the matching element must exist, be enabled, unclipped/visible
 * and carry the expected binding. */
export function auditLayoutMounts(root: HTMLElement | null, checks: readonly LayoutMountCheck[], options: LayoutMountAuditOptions = EMPTY_AUDIT_OPTIONS): Map<string, LayoutMountAudit> {
  const result = new Map<string, LayoutMountAudit>()
  if (!root) {
    for (const check of checks) result.set(check.key, {effective: false, reason: 'not_mounted'})
    return result
  }
  const containerMap = elementMap(root, 'data-mount-key')
  const mountMap = elementMap(root, 'data-visual-mount')
  for (const check of checks) result.set(check.key, auditCheck(root, containerMap, mountMap, check, options))
  return result
}

export function layoutMountCheckSignature(check: LayoutMountCheck): string {
  return JSON.stringify([
    check.key,
    check.control,
    check.capability ?? '',
    check.source,
    check.nodeKey,
    check.kind,
    check.mountId ?? '',
    check.slot ?? '',
    check.expectedControls ?? [],
    check.expectedIndex ?? 0,
    check.binding ?? '',
    check.expectedBinding ?? '',
    check.interactive,
    check.capabilityActive,
    check.declaredAvailable,
    check.declaredReason ?? '',
    check.actions
  ])
}
