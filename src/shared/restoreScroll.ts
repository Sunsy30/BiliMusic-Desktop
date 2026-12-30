import {findScrollRoot, SCROLL_ROOT_SELECTOR} from './scrollLayout'

const savedStageScrolls = new WeakMap<HTMLElement, number>()
const activeStageRestores = new WeakMap<HTMLElement, {stop: () => void; target: number}>()

function stopActiveStageRestore(element: HTMLElement) {
  const active = activeStageRestores.get(element)
  if (!active) return
  activeStageRestores.delete(element)
  active.stop()
}

export function collectStageScrollTargets(host: HTMLElement | null) {
  if (!host) return []
  const targets = new Set<HTMLElement>()
  const enclosing = findScrollRoot(host)
  if (enclosing) targets.add(enclosing)
  if (typeof host.querySelectorAll === 'function') {
    for (const element of host.querySelectorAll<HTMLElement>(SCROLL_ROOT_SELECTOR)) targets.add(element)
  }
  return [...targets]
}

export function readStageScroll(scroller: HTMLElement | null | undefined) {
  if (!scroller) return 0
  if (scroller.scrollTop > 0) return scroller.scrollTop
  return savedStageScrolls.get(scroller) ?? activeStageRestores.get(scroller)?.target ?? 0
}

export function cancelStageScrollRestore(scroller: HTMLElement | null | undefined) {
  if (!scroller) return
  stopActiveStageRestore(scroller)
  savedStageScrolls.delete(scroller)
}

export function snapshotStageScroll(host: HTMLElement | null, targetMap: Map<HTMLElement, number>) {
  targetMap.clear()
  for (const element of collectStageScrollTargets(host)) {
    const pending = activeStageRestores.get(element)?.target ?? 0
    stopActiveStageRestore(element)
    const top = element.scrollTop > 0 ? element.scrollTop : pending
    if (top > 0) {
      targetMap.set(element, top)
      savedStageScrolls.set(element, top)
    } else {
      savedStageScrolls.delete(element)
    }
  }
}

export function restoreStageScrollSnapshot(host: HTMLElement | null, targetMap: Map<HTMLElement, number>) {
  if (targetMap.size > 0) {
    for (const [element, top] of targetMap) {
      savedStageScrolls.delete(element)
      stopActiveStageRestore(element)
      if (top > 0 && element.isConnected) {
        const entry: {stop: () => void; target: number} = {stop: () => {}, target: top}
        const clear = () => {
          if (activeStageRestores.get(element) === entry) activeStageRestores.delete(element)
        }
        entry.stop = restoreScroll(element, top, clear)
        activeStageRestores.set(element, entry)
      }
    }
    targetMap.clear()
  } else {
    for (const element of collectStageScrollTargets(host)) savedStageScrolls.delete(element)
  }
}

const restoreCancelEvents = ['pointerdown', 'mousedown', 'touchstart', 'wheel', 'keydown'] as const

/** Restore after the destination commits; retry if its content is still expanding. */
export function restoreScroll(host: HTMLElement, top: number, onStop?: () => void) {
  let stopped = false,
    applying = false,
    appliedTop = top,
    frame = 0
  const stop = () => {
    if (stopped) return
    stopped = true
    cancelAnimationFrame(frame)
    observer?.disconnect()
    clearTimeout(timeout)
    for (const name of restoreCancelEvents) host.removeEventListener(name, stop)
    host.removeEventListener('scroll', onScroll)
    onStop?.()
  }
  const onScroll = () => {
    if (stopped || applying) return
    const current = host.scrollTop
    if (Math.abs(current - appliedTop) <= 1) return
    const maxScroll = typeof host.scrollHeight === 'number' && typeof host.clientHeight === 'number' ? Math.max(0, host.scrollHeight - host.clientHeight) : undefined
    const clamped = maxScroll !== undefined && appliedTop > maxScroll && Math.abs(current - maxScroll) <= 1
    if (!clamped) stop()
  }
  const apply = () => {
    if (stopped) return
    applying = true
    try {
      host.scrollTop = top
      appliedTop = host.scrollTop
    } finally {
      applying = false
    }
  }
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(apply) : undefined
  if (observer) {
    observer.observe(host)
    for (const child of host.children) observer.observe(child)
  }
  for (const name of restoreCancelEvents) host.addEventListener(name, stop, {passive: true})
  host.addEventListener('scroll', onScroll, {passive: true})
  const timeout = setTimeout(stop, 2000)
  apply()
  // A second frame also follows row-location effects in child components.
  frame = requestAnimationFrame(() => {
    apply()
    frame = requestAnimationFrame(apply)
  })
  return stop
}
