import {useLayoutEffect, useRef, type RefObject} from 'react'
import {registerOverlay} from './overlayStack'
import type {SlideTiming} from './slideNavigation'
import {beginNavigationGesture} from './navigationGestureHooks'

export function useOverlayDismiss(element: RefObject<HTMLElement | null>, open: boolean, dismiss: (timing?: SlideTiming) => void, raise = false) {
  const action = useRef(dismiss)
  action.current = dismiss
  useLayoutEffect(() => {
    if (open && element.current) {
      const target = element.current
      return registerOverlay(
        target,
        timing => {
          if (!target.hasAttribute('data-mobile-page')) {
            const doc = target.ownerDocument
            const root = doc.getElementById('root') ?? doc.body
            const duration = timing?.duration ?? 180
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
              onCommit: () => action.current(timing)
            })
            if (session) {
              session.confirm({durationMs: duration, easing: 'cubic-out', release: true})
              return
            }
          }
          action.current(timing)
        },
        raise
      )
    }
  }, [element, open, raise])
}
