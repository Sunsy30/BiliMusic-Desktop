import {useEffect, type RefObject} from 'react'
import {findScrollRoot} from './scrollLayout'

function stickyMetrics(element: HTMLElement) {
  const style = getComputedStyle(element)
  return {sticky: style.position === 'sticky', top: Number.parseFloat(style.top) || 0}
}

function syncStickyState(element: HTMLElement, scroller: HTMLElement, metrics: {sticky: boolean; top: number}): void {
  if (!metrics.sticky) {
    delete element.dataset.stuck
    return
  }
  const threshold = scroller.getBoundingClientRect().top + Math.max(metrics.top, 0) + 2
  const stuck = scroller.scrollTop > 2 && element.getBoundingClientRect().top <= threshold
  if (stuck) element.dataset.stuck = 'true'
  else delete element.dataset.stuck
}

export function useStickyState(ref: RefObject<HTMLElement | null>, enabled = true, revision?: unknown): void {
  useEffect(() => {
    const element = ref.current
    if (!enabled || !element) {
      if (element) delete element.dataset.stuck
      return
    }
    const scroller = findScrollRoot(element.parentElement ?? element)
    if (!scroller) {
      delete element.dataset.stuck
      return
    }
    let metrics = stickyMetrics(element)
    let frame = 0
    const update = () => {
      frame = 0
      syncStickyState(element, scroller, metrics)
    }
    const schedule = () => {
      if (frame) return
      if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(update)
      else update()
    }
    const refresh = () => {
      metrics = stickyMetrics(element)
      schedule()
    }
    update()
    scroller.addEventListener('scroll', schedule, {passive: true})
    window.addEventListener('resize', refresh, {passive: true})
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(refresh)
      observer.observe(element)
      observer.observe(scroller)
    }
    return () => {
      scroller.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', refresh)
      observer?.disconnect()
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      delete element.dataset.stuck
    }
  }, [ref, enabled, revision])
}
