import {useLayoutEffect, useRef, type RefObject} from 'react'
import {cancelStageScrollRestore} from './restoreScroll'
import {findScrollRoot, measureScrollOcclusion} from './scrollLayout'

function scrollToCurrentRow(host: HTMLElement | null, rowId: string, manual = false) {
  const id = CSS.escape(rowId)
  const row = host?.querySelector<HTMLElement>(`[data-current-row="${id}"]`) ?? host?.querySelector<HTMLElement>(`[data-locate-group="${id}"] [data-current-row]`)
  if (!row) {
    if (!host?.dispatchEvent || !host.ownerDocument?.defaultView) return false
    if (manual) cancelStageScrollRestore(findScrollRoot(host))
    const jump = new host.ownerDocument.defaultView.CustomEvent('locate-row', {cancelable: true, detail: rowId})
    return !host.dispatchEvent(jump)
  }
  const scroller = findScrollRoot(row)
  if (!scroller?.clientHeight || !row.getClientRects().length) return false
  const viewport = measureScrollOcclusion(scroller, row)
  const bounds = row.getBoundingClientRect()
  const top = viewport.top
  if (manual || bounds.top < top + 8 || bounds.bottom > viewport.bottom - 8) {
    cancelStageScrollRestore(scroller)
    const offset = bounds.top - top - (viewport.bottom - top - row.offsetHeight) / 2
    if (manual && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      scroller.scrollTo({top: scroller.scrollTop + offset, behavior: 'smooth'})
      row.classList.remove('located-current-row')
      if (row.offsetWidth) row.classList.add('located-current-row')
    } else {
      scroller.scrollTop += offset
    }
  }
  return true
}

export function useLocateCurrentRow(root: RefObject<HTMLElement | null>, open: boolean, rowId?: string, keepLocation = false) {
  const located = useRef(false)
  const manualFrame = useRef(0)
  useLayoutEffect(() => () => cancelAnimationFrame(manualFrame.current), [root])
  useLayoutEffect(() => {
    if (!open) {
      if (!keepLocation) located.current = false
      return
    }
    if (!rowId || located.current) return
    const frame = requestAnimationFrame(() => {
      located.current = scrollToCurrentRow(root.current, rowId)
    })
    return () => cancelAnimationFrame(frame)
  }, [root, open, rowId, keepLocation])

  return (target = rowId) => {
    if (!target) return
    cancelAnimationFrame(manualFrame.current)
    manualFrame.current = requestAnimationFrame(() => {
      if (scrollToCurrentRow(root.current, target, true)) located.current = true
    })
  }
}
