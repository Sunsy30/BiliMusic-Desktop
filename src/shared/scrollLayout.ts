export const SCROLL_ROOT_SELECTOR = '.queue-list, .mini-queue, [data-virtual-scroll], .swipe-pages-fill .swipe-pane-content, .mobile-page-content, .stage-scroll:not(.library-stage-pager), .collection-dialog, .large-dialog, .large-main, .library-panel'

export const STICKY_TOOLBAR_SELECTOR = '[data-sticky-toolbar], .playlist-sticky-toolbar, .downloads-toolbar, .standard-sticky-header, .large-sticky-list-toolbar, .large-queue-tools, .large-playlist-heading'

export function findScrollRoot(element: HTMLElement | null): HTMLElement | null {
  if (!element || typeof element.closest !== 'function') return null
  const candidate = element.closest<HTMLElement>(SCROLL_ROOT_SELECTOR)
  if (!candidate || candidate.classList?.contains('library-stage-pager')) return null
  return candidate
}

export type ScrollOcclusion = {
  root: HTMLElement
  top: number
  bottom: number
  height: number
}

function stickyToolbarVisible(element: HTMLElement, root: HTMLElement, viewportTop: number) {
  if (element.dataset?.stuck === 'true') return true
  if (typeof getComputedStyle !== 'function') return false
  const style = getComputedStyle(element)
  if (style.position !== 'sticky') return false
  const rect = element.getBoundingClientRect()
  if (rect.height <= 0 || rect.width <= 0) return false
  const stickyTop = Number.parseFloat(style.top) || 0
  return root.scrollTop > 2 && rect.top <= viewportTop + Math.max(stickyTop, 0) + 4
}

// Sticky toolbars and in-root sticky headers are the only scroll content that
// covers rows at the top of the viewport. Measure their current bottom instead
// of assuming a fixed height or a second offset calculation in CSS.
export function measureScrollOcclusion(root: HTMLElement, target?: HTMLElement | null): ScrollOcclusion {
  const rect = root.getBoundingClientRect()
  const viewportTop = rect.top + (root.clientTop || 0)
  const viewportBottom = root.clientHeight > 0 ? Math.min(rect.bottom, viewportTop + root.clientHeight) : rect.bottom
  let top = viewportTop
  const toolbars: HTMLElement[] = []
  if (typeof root.querySelectorAll === 'function') {
    for (const element of root.querySelectorAll<HTMLElement>(STICKY_TOOLBAR_SELECTOR)) toolbars.push(element)
  }
  for (const element of toolbars) {
    if (target && element.contains(target)) continue
    if (!stickyToolbarVisible(element, root, viewportTop)) continue
    const bounds = element.getBoundingClientRect()
    if (bounds.bottom > top) top = Math.min(viewportBottom, bounds.bottom)
  }
  return {root, top, bottom: viewportBottom, height: Math.max(0, top - viewportTop)}
}
