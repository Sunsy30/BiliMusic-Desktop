import {useCallback, useEffect, useLayoutEffect, useRef, type PointerEvent, type RefObject, type MouseEvent} from 'react'
import {dragDismissDirection, swipeAxis} from './gestureRelease'

type DismissOptions = {
  expand?: () => void
  upLimit?: () => number
  tap?: () => void
  settle?: (offset: number, dismissed: boolean) => void
  onDragChange?: (dragging: boolean) => void
}

// Follow the finger until the upper detent, then approach a bounded overshoot.
export function dismissOffset(distance: number, limit: number) {
  const excess = -distance - limit
  return excess <= 0 ? distance : -limit - (36 * excess) / (72 + excess)
}

export function useVerticalDismiss<T extends HTMLElement = HTMLButtonElement>(panel: RefObject<HTMLElement | null>, enabled: boolean, dismiss: () => void, {expand, upLimit, tap = dismiss, settle, onDragChange}: DismissOptions = {}) {
  const gesture = useRef<{id: number; x: number; y: number; time: number; offset: number; original: string; axis?: ReturnType<typeof swipeAxis>} | null>(null)
  const suppressClick = useRef(false)
  const dragChange = useRef(onDragChange)
  useLayoutEffect(() => {
    dragChange.current = onDragChange
  })
  const reset = useCallback(() => {
    const pointer = gesture.current
    if (!pointer) return
    gesture.current = null
    panel.current?.removeAttribute('data-panel-dragging')
    if (panel.current && pointer.axis === 'vertical') panel.current.style.setProperty('transform', pointer.original)
    dragChange.current?.(false)
  }, [panel])
  const release = (dismissed: boolean) => {
    const offset = gesture.current?.offset
    reset()
    if (offset) settle?.(offset, dismissed)
  }
  useEffect(() => {
    if (!enabled) reset()
    return reset
  }, [enabled, reset])

  return {
    onPointerDown(event: PointerEvent<T>) {
      suppressClick.current = false
      if (!enabled || !event.isPrimary || event.button !== 0 || event.pointerType === 'mouse' || panel.current?.hasAttribute('data-player-moving')) return
      gesture.current = {id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp, offset: 0, original: panel.current?.style.transform ?? ''}
      if (event.target instanceof Element) event.target.setPointerCapture(event.pointerId)
      panel.current?.setAttribute('data-panel-dragging', '')
      dragChange.current?.(true)
    },
    onPointerMove(event: PointerEvent<T>) {
      const pointer = gesture.current
      if (pointer?.id !== event.pointerId) return
      const distance = event.clientY - pointer.y
      pointer.axis ??= swipeAxis(event.clientX - pointer.x, distance)
      suppressClick.current ||= Boolean(pointer.axis)
      if (pointer.axis !== 'vertical') return
      pointer.offset = dismissOffset(distance, upLimit?.() ?? 0)
      if (panel.current) panel.current.style.setProperty('transform', `translate3d(0,${pointer.offset}px,0)`)
    },
    onPointerUp(event: PointerEvent<T>) {
      const pointer = gesture.current
      if (pointer?.id !== event.pointerId) return
      const distance = event.clientY - pointer.y
      const axis = pointer.axis ?? swipeAxis(event.clientX - pointer.x, distance)
      const direction = axis === 'vertical' ? dragDismissDirection(distance, event.timeStamp - pointer.time) : 0
      suppressClick.current ||= Boolean(axis)
      if (direction > 0 && panel.current?.matches('.lyrics-view')) {
        panel.current.style.setProperty('--lyrics-exit-y', `${Math.max(0, distance)}px`)
      }
      release(direction > 0)
      if (direction > 0) dismiss()
      if (direction < 0) expand?.()
    },
    onPointerCancel: () => release(false),
    onLostPointerCapture(event: PointerEvent<T>) {
      if (gesture.current?.id === event.pointerId) release(false)
    },
    onClick(event: MouseEvent<T>) {
      if (event.detail === 0 || !suppressClick.current) tap()
      suppressClick.current = false
    }
  }
}
