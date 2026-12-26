import {useLayoutEffect, useRef, useState, type RefObject} from 'react'
import {usePanelReveal} from './usePanelReveal'
// Dialog owners unmount on close. Delay only user-requested dismissals,
// never session invalidation or parent teardown.
export function useDialogExit(layer: RefObject<HTMLElement | null>, enabled: boolean, close: () => void) {
  const [closing, setClosing] = useState(false)
  const callback = useRef(close)
  useLayoutEffect(() => {
    callback.current = close
  })
  usePanelReveal(layer, enabled ? !closing : undefined)
  useLayoutEffect(() => {
    if (!closing || !enabled) return
    const timer = window.setTimeout(() => callback.current(), 110)
    return () => window.clearTimeout(timer)
  }, [closing, enabled])
  if (!enabled) return close
  return () => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === false) setClosing(true)
    else close()
  }
}
