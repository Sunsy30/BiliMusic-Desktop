import {useLayoutEffect, useRef, useState, type SyntheticEvent, type RefObject} from 'react'
import {usePanelReveal} from './usePanelReveal'
// Dialog owners unmount on close. Delay only user-requested dismissals,
// never session invalidation or parent teardown.
export function useDialogExit(layer: RefObject<HTMLElement | null>, enabled: boolean, close: () => void) {
  const [closing, setClosing] = useState(false)
  const requested = useRef(false)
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
  const dismiss = () => {
    if (!enabled) return close()
    if (requested.current) return
    requested.current = true
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === false) setClosing(true)
    else close()
  }
  // inert is unavailable on older WebViews. Block default keyboard activation
  // and form submission at capture time, including the turn before React commits.
  const guard = (event: SyntheticEvent) => {
    if (!requested.current) return
    event.preventDefault()
    event.stopPropagation()
  }
  return {dismiss, exitProps: {inert: closing, onKeyDownCapture: guard, onClickCapture: guard, onSubmitCapture: guard}}
}
