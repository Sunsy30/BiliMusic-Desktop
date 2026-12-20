import {collectLayoutMountTargets, isMountStructureNode, LAYOUT_MOUNT_STRUCTURE_ATTRIBUTES, LAYOUT_MOUNT_VISIBILITY_ATTRIBUTES, styleChangeNeedsAudit, type LayoutMountCheck} from './layoutMountAudit'

export type LayoutMountObserver = {
  readonly sync: () => void
  readonly dispose: () => void
}

type LayoutMountObserverOptions = {
  readonly root: HTMLElement
  readonly getChecks: () => readonly LayoutMountCheck[]
  readonly onInvalidate: () => void
}

const SAFETY_SELECTOR = '.visual-layout-safety'
const MOTION_END_EVENTS = ['transitionend', 'transitioncancel', 'animationend', 'animationcancel'] as const

function sameElements(previous: ReadonlySet<Element>, next: ReadonlySet<Element>): boolean {
  if (previous.size !== next.size) return false
  for (const element of previous) if (!next.has(element)) return false
  return true
}

function insideSafety(node: EventTarget | null): boolean {
  return node instanceof Element && Boolean(node.closest(SAFETY_SELECTOR))
}

function nodeChangesMountStructure(record: MutationRecord): boolean {
  for (const node of record.addedNodes) if (isMountStructureNode(node)) return true
  for (const node of record.removedNodes) if (isMountStructureNode(node)) return true
  return false
}

function syncResizeTargets(resizeObserver: ResizeObserver | undefined, observed: Set<Element>, elements: ReadonlySet<Element>) {
  if (!resizeObserver) return
  for (const element of observed) {
    if (elements.has(element)) continue
    resizeObserver.unobserve?.(element)
    observed.delete(element)
  }
  for (const element of elements) {
    if (observed.has(element)) continue
    resizeObserver.observe(element)
    observed.add(element)
  }
}

function syncScrollTargets(observed: Set<Element>, elements: ReadonlySet<Element>, handleScroll: (event: Event) => void) {
  for (const element of observed) {
    if (elements.has(element)) continue
    element.removeEventListener('scroll', handleScroll)
    observed.delete(element)
  }
  for (const element of elements) {
    if (observed.has(element)) continue
    element.addEventListener('scroll', handleScroll, {passive: true})
    observed.add(element)
  }
}

function syncMotionTargets(observed: Set<Element>, elements: ReadonlySet<Element>, handleMotion: (event: Event) => void) {
  for (const element of observed) {
    if (elements.has(element)) continue
    for (const type of MOTION_END_EVENTS) element.removeEventListener(type, handleMotion)
    observed.delete(element)
  }
  for (const element of elements) {
    if (observed.has(element)) continue
    for (const type of MOTION_END_EVENTS) element.addEventListener(type, handleMotion, {passive: true})
    observed.add(element)
  }
}

function observeMutationTargets(observer: MutationObserver | undefined, elements: ReadonlySet<Element>, optionsFor: (element: Element) => MutationObserverInit) {
  observer?.disconnect()
  if (!observer) return
  for (const element of elements) observer.observe(element, optionsFor(element))
}

/** Observe only real mounted control targets and their ancestors. Style/class
 * mutations on unrelated lyric, progress and animation nodes never leave the
 * browser's mutation pipeline; non-geometric custom-property repaints are
 * filtered before any audit runs. */
export function observeLayoutMounts({root, getChecks, onInvalidate}: LayoutMountObserverOptions): LayoutMountObserver {
  let disposed = false
  const observedResize = new Set<Element>()
  const observedScroll = new Set<Element>()
  const observedMotion = new Set<Element>()
  let observedElements: ReadonlySet<Element> = new Set()
  let observedContainers: ReadonlySet<Element> = new Set()
  let observedOuter: ReadonlySet<Element> = new Set()
  const handledScrollEvents = new WeakSet<Event>()
  const handledMotionEvents = new WeakSet<Event>()
  const invalidate = () => {
    if (!disposed) onInvalidate()
  }
  const handleResize = () => invalidate()
  const handleScroll = (event: Event) => {
    if (disposed || handledScrollEvents.has(event)) return
    const target = event.target
    if (target === window || target === document || (target instanceof Element && observedScroll.has(target))) {
      handledScrollEvents.add(event)
      invalidate()
    }
  }
  const handleMotion = (event: Event) => {
    if (disposed || handledMotionEvents.has(event)) return
    const target = event.target
    if (!(target instanceof Element) || !observedElements.has(target) || insideSafety(target)) return
    handledMotionEvents.add(event)
    invalidate()
  }
  const structuralInvalidation = () => {
    if (disposed) return
    sync()
    onInvalidate()
  }
  const handleVisibility = (records: MutationRecord[]) => {
    if (disposed) return
    for (const record of records) {
      if (record.type !== 'attributes') continue
      const target = record.target
      if (!(target instanceof Element) || !target.isConnected) continue
      if (record.attributeName === 'style' && !styleChangeNeedsAudit(record.oldValue, target.getAttribute('style'))) continue
      invalidate()
      return
    }
  }
  const handleStructure = (records: MutationRecord[]) => {
    if (disposed) return
    for (const record of records) {
      if (record.type !== 'childList') continue
      const target = record.target
      if (insideSafety(target)) continue
      if (target instanceof Element && observedContainers.has(target)) {
        structuralInvalidation()
        return
      }
      if (nodeChangesMountStructure(record)) {
        structuralInvalidation()
        return
      }
    }
  }
  const handleBinding = (records: MutationRecord[]) => {
    if (disposed) return
    for (const record of records) {
      if (record.type !== 'attributes') continue
      const target = record.target
      if (!(target instanceof Element) || !target.isConnected || insideSafety(target)) continue
      structuralInvalidation()
      return
    }
  }
  const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => invalidate()) : undefined
  const visibilityObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(handleVisibility) : undefined
  const structureObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(handleStructure) : undefined
  const bindingObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(handleBinding) : undefined
  window.addEventListener('resize', handleResize)
  window.addEventListener('scroll', handleScroll, {passive: true})
  document.addEventListener('scroll', handleScroll, {passive: true})

  function sync() {
    if (disposed) return
    const {elements, containers} = collectLayoutMountTargets(root, getChecks())
    const outer = new Set<Element>()
    for (const element of elements) if (!root.contains(element)) outer.add(element)
    syncResizeTargets(resizeObserver, observedResize, elements)
    syncScrollTargets(observedScroll, elements, handleScroll)
    syncMotionTargets(observedMotion, elements, handleMotion)
    const elementsChanged = !sameElements(observedElements, elements)
    const containersChanged = !sameElements(observedContainers, containers)
    const outerChanged = !sameElements(observedOuter, outer)
    if (elementsChanged || outerChanged) {
      observeMutationTargets(visibilityObserver, elements, element => (outer.has(element) ? {attributes: true, attributeOldValue: true} : {attributes: true, attributeFilter: [...LAYOUT_MOUNT_VISIBILITY_ATTRIBUTES], attributeOldValue: true}))
    }
    if (elementsChanged || containersChanged) {
      observeMutationTargets(structureObserver, elements, element => (containers.has(element) ? {childList: true, subtree: true} : {childList: true}))
      observeMutationTargets(bindingObserver, elements, element => ({attributes: true, ...(containers.has(element) ? {subtree: true} : {}), attributeFilter: [...LAYOUT_MOUNT_STRUCTURE_ATTRIBUTES]}))
      observedElements = new Set(elements)
    }
    observedContainers = new Set(containers)
    observedOuter = new Set(outer)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    window.removeEventListener('resize', handleResize)
    window.removeEventListener('scroll', handleScroll)
    document.removeEventListener('scroll', handleScroll)
    for (const element of observedScroll) element.removeEventListener('scroll', handleScroll)
    observedScroll.clear()
    observedResize.clear()
    for (const element of observedMotion) {
      for (const type of MOTION_END_EVENTS) element.removeEventListener(type, handleMotion)
    }
    observedMotion.clear()
    visibilityObserver?.disconnect()
    structureObserver?.disconnect()
    bindingObserver?.disconnect()
    resizeObserver?.disconnect()
    observedElements = new Set()
    observedContainers = new Set()
    observedOuter = new Set()
  }

  return {sync, dispose}
}
