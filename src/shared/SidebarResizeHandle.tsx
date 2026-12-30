import {useLayoutEffect, useRef} from 'react'

const storageKey = 'bilimusic-library-width'
const holdDelay = 350
const minWidth = 180
const maxWidth = 420

export function SidebarResizeHandle({tablet = false}: {readonly tablet?: boolean}) {
  const defaultWidth = tablet ? 236 : 210
  const handle = useRef<HTMLDivElement>(null)
  const preferred = useRef(defaultWidth)
  const width = useRef(defaultWidth)
  const drag = useRef<{pointerId: number; x: number; y: number; width: number; timer?: number} | null>(null)
  const maximum = useRef(maxWidth)
  const apply = (value: number) => {
    const next = Math.round(Math.max(minWidth, Math.min(maximum.current, value)))
    width.current = next
    handle.current?.parentElement?.style.setProperty('--library-width', `${next}px`)
    handle.current?.setAttribute('aria-valuenow', String(next))
    handle.current?.setAttribute('aria-valuemax', String(maximum.current))
  }
  const save = (value: number) => {
    apply(value)
    preferred.current = width.current
    try {
      localStorage.setItem(storageKey, String(preferred.current))
    } catch {
      /* Keep resizing available when storage is full. */
    }
  }
  const finish = (pointerId: number, commit: boolean) => {
    const active = drag.current
    if (!active || active.pointerId !== pointerId) return
    window.clearTimeout(active.timer)
    drag.current = null
    delete handle.current?.parentElement?.dataset.resizingSidebar
    if (commit && active.timer === undefined) save(width.current)
    else apply(active.width)
    if (handle.current?.hasPointerCapture(active.pointerId)) handle.current.releasePointerCapture(active.pointerId)
  }

  useLayoutEffect(() => {
    const shell = handle.current?.parentElement
    if (!shell) return
    try {
      const stored = Number(localStorage.getItem(storageKey))
      if (Number.isFinite(stored) && stored >= minWidth && stored <= maxWidth) preferred.current = stored
    } catch {
      /* Use the default width if storage is unavailable. */
    }
    const measure = () => {
      const style = getComputedStyle(shell)
      const available = shell.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      maximum.current = Math.max(minWidth, Math.min(maxWidth, Math.floor(available) - (tablet ? 76 : 68) - 560))
      if (!drag.current) apply(preferred.current)
    }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined
    observer?.observe(shell)
    if (!observer) window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      if (!observer) window.removeEventListener('resize', measure)
      window.clearTimeout(drag.current?.timer)
      drag.current = null
      delete shell.dataset.resizingSidebar
    }
  }, [tablet])

  /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- A focusable role="separator" is an ARIA widget; jsx-a11y's static role table treats separator as non-interactive. */
  return (
    <div
      ref={handle}
      className="sidebar-resize-handle"
      role="separator"
      tabIndex={0}
      aria-label="调整歌单与收藏侧栏宽度"
      aria-controls="library-navigation"
      aria-orientation="vertical"
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={defaultWidth}
      onContextMenu={event => event.preventDefault()}
      onPointerDown={event => {
        if (event.button !== 0 || drag.current || !event.isPrimary) return
        event.preventDefault()
        const {pointerId, clientX: x, clientY: y, currentTarget} = event
        currentTarget.setPointerCapture(pointerId)
        const activate = () => {
          if (drag.current?.pointerId !== pointerId) return
          drag.current.timer = undefined
          currentTarget.parentElement!.dataset.resizingSidebar = 'true'
        }
        drag.current = {pointerId, x, y, width: width.current}
        if (tablet && event.pointerType === 'touch') drag.current.timer = window.setTimeout(activate, holdDelay)
        else activate()
      }}
      onPointerMove={event => {
        const active = drag.current
        if (active?.pointerId !== event.pointerId) return
        const dx = event.clientX - active.x
        if (active.timer !== undefined) {
          if (Math.hypot(dx, event.clientY - active.y) > 8) finish(event.pointerId, false)
          return
        }
        apply(active.width + dx)
      }}
      onPointerUp={event => finish(event.pointerId, true)}
      onPointerCancel={event => finish(event.pointerId, false)}
      onLostPointerCapture={event => finish(event.pointerId, false)}
      onDoubleClick={() => save(defaultWidth)}
      onKeyDown={event => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          save(width.current + (event.key === 'ArrowLeft' ? -10 : 10))
        } else if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault()
          save(event.key === 'Home' ? minWidth : maximum.current)
        }
      }}
    />
  )
  /* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
}
