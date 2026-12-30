import {useCallback, useEffect, useLayoutEffect, useRef, type AnimationEvent as ReactAnimationEvent, type PointerEvent as ReactPointerEvent} from 'react'
import {isMobile} from '../services/platform'
import {swipeAxis, trackSwipeDirection} from '../shared/gestureRelease'

export type DockSwipePhase = 'idle' | 'dragging' | 'enter-left' | 'enter-right'

const DOCK_SWIPE_CLASSES = ['dock-swipe-idle', 'dock-swipe-dragging', 'dock-swipe-enter-left', 'dock-swipe-enter-right'] as const
const DOCK_SWIPE_ENTER_FALLBACK_MS = 350

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

type ActiveGesture = {
  id: number
  startX: number
  startY: number
  startedAt: number
  group: HTMLElement
  axis?: ReturnType<typeof swipeAxis>
}

function applySwipeClass(element: Element, phase: DockSwipePhase) {
  for (const name of DOCK_SWIPE_CLASSES) element.classList.remove(name)
  element.classList.add(`dock-swipe-${phase}`)
}

function syncSwipeClasses(root: ParentNode | null, phase: DockSwipePhase) {
  if (!root) return
  for (const group of root.querySelectorAll('.dock-track-group')) {
    applySwipeClass(group, phase)
  }
}

type Options = {
  readonly currentId: string | undefined
  readonly onNext: () => Promise<void> | void
  readonly onPrevious: () => Promise<void> | void
}

/**
 * Isolated mobile dock swipe gesture hook extracted from `App.tsx`.
 * Applies drag offsets and swipe-phase classes directly to `.dock-track-group`
 * without calling React `setState` in `App`, avoiding full-shell re-renders
 * during high-frequency pointer gestures.
 */
export function useDockSwipe({currentId, onNext, onPrevious}: Options) {
  const dockGesture = useRef<ActiveGesture | null>(null)
  const suppressDockClick = useRef(false)
  const dockSwitch = useRef<{from: string; direction: number; expires: number} | undefined>(undefined)
  const phaseRef = useRef<DockSwipePhase>('idle')
  const dockHostRef = useRef<HTMLElement | null>(null)
  const enterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearEnterTimer = useCallback(() => {
    if (enterTimerRef.current !== null) {
      clearTimeout(enterTimerRef.current)
      enterTimerRef.current = null
    }
  }, [])

  const setPhase = useCallback(
    (phase: DockSwipePhase, explicitHost?: HTMLElement | null) => {
      clearEnterTimer()
      phaseRef.current = phase
      const host = explicitHost ?? dockHostRef.current ?? (typeof document !== 'undefined' ? document : null)
      syncSwipeClasses(host, phase)
      if (phase === 'enter-left' || phase === 'enter-right') {
        enterTimerRef.current = setTimeout(() => {
          enterTimerRef.current = null
          if (phaseRef.current === 'enter-left' || phaseRef.current === 'enter-right') {
            phaseRef.current = 'idle'
            syncSwipeClasses(dockHostRef.current ?? (typeof document !== 'undefined' ? document : null), 'idle')
          }
        }, DOCK_SWIPE_ENTER_FALLBACK_MS)
      }
    },
    [clearEnterTimer]
  )

  useEffect(() => clearEnterTimer, [clearEnterTimer])

  useLayoutEffect(() => {
    const pending = dockSwitch.current
    if (!pending || currentId === pending.from) return
    dockSwitch.current = undefined
    if (currentId && !dockGesture.current && performance.now() < pending.expires) {
      if (prefersReducedMotion()) {
        setPhase('idle')
      } else {
        setPhase(pending.direction < 0 ? 'enter-left' : 'enter-right')
      }
    }
  }, [currentId, setPhase])

  useLayoutEffect(() => {
    if (phaseRef.current !== 'idle') {
      syncSwipeClasses(dockHostRef.current ?? (typeof document !== 'undefined' ? document : null), phaseRef.current)
    }
  })

  const startDockSwipe = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      dockHostRef.current = event.currentTarget
      suppressDockClick.current = false
      const target = event.target as Element
      const group = event.currentTarget.querySelector<HTMLDivElement>('.dock-track-group')
      if (!isMobile || !currentId || dockGesture.current || !event.isPrimary || event.button !== 0 || event.pointerType === 'mouse' || !group || target.closest('button:not(.dock-track),input,[role="slider"]')) return
      dockGesture.current = {id: event.pointerId, startX: event.clientX, startY: event.clientY, startedAt: event.timeStamp, group}
      // Keep capture on the original target. Moving it to the wrapper emits
      // lostpointercapture on the pressed button during the same gesture.
      target.setPointerCapture(event.pointerId)
      setPhase('idle', event.currentTarget)
    },
    [currentId, setPhase]
  )

  const moveDockSwipe = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const gesture = dockGesture.current
      if (!gesture || gesture.id !== event.pointerId) return
      const dx = event.clientX - gesture.startX
      const dy = event.clientY - gesture.startY
      if (!gesture.axis) {
        gesture.axis = swipeAxis(dx, dy)
        if (!gesture.axis) return
        if (gesture.axis === 'horizontal') setPhase('dragging', event.currentTarget)
      }
      if (gesture.axis === 'horizontal') gesture.group.style.setProperty('--dock-drag-x', `${Math.max(-96, Math.min(96, dx * 0.82))}px`)
    },
    [setPhase]
  )

  const settleDockSwipe = useCallback(
    (event: ReactPointerEvent<HTMLElement>, commit: boolean, expires: number) => {
      const gesture = dockGesture.current
      if (!gesture || gesture.id !== event.pointerId) return
      dockGesture.current = null
      gesture.group.style.removeProperty('--dock-drag-x')
      const dx = event.clientX - gesture.startX,
        dy = event.clientY - gesture.startY
      const elapsed = event.timeStamp - gesture.startedAt
      const axis = gesture.axis ?? swipeAxis(dx, dy)
      suppressDockClick.current = Boolean(axis)
      const direction = commit && axis === 'horizontal' ? trackSwipeDirection(dx, elapsed) : 0
      setPhase('idle', event.currentTarget)
      if (direction && currentId) dockSwitch.current = {from: currentId, direction, expires}
      if (direction < 0) void onNext()
      else if (direction > 0) void onPrevious()
    },
    [currentId, onNext, onPrevious, setPhase]
  )

  const onDockAnimationEnd = useCallback(
    (event: ReactAnimationEvent<HTMLElement>) => {
      const target = event.target
      if (target instanceof Element && target.classList.contains('dock-track-group')) setPhase('idle', event.currentTarget)
    },
    [setPhase]
  )

  const consumeSuppressedClick = useCallback((detail: number) => {
    if (detail && suppressDockClick.current) {
      suppressDockClick.current = false
      return true
    }
    return false
  }, [])

  return {
    dockHostRef,
    startDockSwipe,
    moveDockSwipe,
    settleDockSwipe,
    onDockAnimationEnd,
    consumeSuppressedClick
  }
}
