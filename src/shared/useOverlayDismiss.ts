import {useLayoutEffect, useRef, type RefObject} from 'react'
import {registerOverlay} from './overlayStack'
import type {SlideTiming} from './slideNavigation'
import {beginNavigationGesture} from './navigationGestureHooks'
import type {VisualNavigationSession} from '../features/motion/navigationRuntime'

export function useOverlayDismiss(element: RefObject<HTMLElement | null>, open: boolean, dismiss: (timing?: SlideTiming) => void, raise = false) {
  const action = useRef(dismiss)
  action.current = dismiss
  useLayoutEffect(() => {
    if (open && element.current) {
      const target = element.current
      let activeSession: VisualNavigationSession | undefined
      let suppressPendingCommit: (() => void) | undefined
      const unregister = registerOverlay(
        target,
        timing => {
          if (!target.hasAttribute('data-mobile-page')) {
            const doc = target.ownerDocument
            const root = doc.getElementById('root') ?? doc.body
            const duration = timing?.duration ?? 180
            let committed = false
            const commit = () => {
              if (committed) return
              committed = true
              action.current(timing)
            }
            const session = beginNavigationGesture({
              kind: target.hasAttribute('data-ui-layer') || target.getAttribute('role') === 'dialog' ? 'overlay' : 'portal',
              intent: 'close',
              role: 'overlay',
              interactive: false,
              shared: false,
              source: target,
              target: root,
              sourceRoot: target,
              targetRoot: root,
              reducedMotion: doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true,
              durationMs: duration,
              onCommit: commit,
              onRelease: commit
            })
            if (session) {
              const hasVisuals = Boolean(session.executor || session.decorationExecutor || (session.flight && session.flight.pairs.length > 0))
              if (!hasVisuals) {
                session.confirm({durationMs: 0, release: true})
                return
              }
              activeSession = session
              suppressPendingCommit = () => {
                committed = true
              }
              session.confirm({durationMs: duration, easing: 'cubic-out', release: true, commitAt: 'end'})
              return
            }
          }
          action.current(timing)
        },
        raise
      )
      return () => {
        unregister()
        if (activeSession && !activeSession.released) {
          suppressPendingCommit?.()
          activeSession.cancel({durationMs: 0, release: true})
        }
        activeSession = undefined
        suppressPendingCommit = undefined
      }
    }
  }, [element, open, raise])
}
