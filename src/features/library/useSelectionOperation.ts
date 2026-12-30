import {useLayoutEffect, useRef, useState} from 'react'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage} from '../../services/desktopApi'

// Activity reconnects the same hook state. Each disconnect permanently
// invalidates pending resolutions, even if a new action is already running.
export function useSelectionOperation(setMessage: (text: string) => void, scope?: number) {
  const generation = useRef(0)
  const [busy, setBusy] = useState(false)
  const epoch = accountEpoch()
  useLayoutEffect(() => {
    return () => {
      generation.current++
      setBusy(false)
    }
  }, [scope, epoch])
  const run = async (action: (current: () => boolean) => void | Promise<void>) => {
    const request = ++generation.current
    const current = () => generation.current === request && epoch === accountEpoch()
    if (!current()) return
    setBusy(true)
    setMessage('')
    try {
      const pending = action(current)
      if (pending) await pending
    } catch (cause) {
      if (current()) setMessage(commandErrorMessage(cause))
    } finally {
      if (current()) setBusy(false)
    }
  }
  return {busy, run}
}
