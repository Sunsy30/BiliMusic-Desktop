import {useCallback, useState} from 'react'
import {commandErrorMessage} from '../../services/desktopApi'
import {defaultHostCapabilities, useHostCapabilities, type HostCapabilities} from '../../services/hostCapabilities'
import {controlMobileAudio} from './mobileAudio'
import {controlDesktopSleep, usePlayerStore} from './playerStore'
import {useSleepLabel} from './useSleepLabel'

export type SleepTimerCommand = Parameters<typeof controlDesktopSleep>[0]

export type SleepTimerDispatchDeps = {
  readonly capabilities?: Pick<HostCapabilities, 'supportsMobileAudio' | 'supportsDesktopSleep'>
  readonly controlMobileAudio?: typeof controlMobileAudio
  readonly controlDesktopSleep?: typeof controlDesktopSleep
}

/**
 * Dispatches sleep timer actions according to host capabilities:
 * - Mobile hosts (`supportsMobileAudio: true`) invoke `controlMobileAudio`.
 * - Desktop hosts (`supportsMobileAudio: false`) invoke `controlDesktopSleep`,
 *   preventing desktop large-screen builds from invoking `android-player`.
 */
export async function dispatchSleepTimerAction(command: SleepTimerCommand, value?: number, deps: SleepTimerDispatchDeps = {}): Promise<void> {
  const capabilities = deps.capabilities ?? defaultHostCapabilities()
  if (capabilities.supportsMobileAudio) {
    await (deps.controlMobileAudio ?? controlMobileAudio)(command, value)
    return
  }
  await (deps.controlDesktopSleep ?? controlDesktopSleep)(command, value)
}

export function useSleepTimerController(open: boolean, onClose: () => void, initialMinutes = 30) {
  const sleep = usePlayerStore(state => state.sleep)
  const capabilities = useHostCapabilities()
  const [minutes, setMinutes] = useState(initialMinutes)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const label = useSleepLabel(open)

  const runAction = useCallback(
    async (command: SleepTimerCommand, value?: number) => {
      setError('')
      setBusy(true)
      try {
        await dispatchSleepTimerAction(command, value, {capabilities})
        onClose()
      } catch (cause) {
        setError(commandErrorMessage(cause))
      } finally {
        setBusy(false)
      }
    },
    [capabilities, onClose]
  )

  return {sleep, minutes, setMinutes, busy, error, label, runAction}
}
