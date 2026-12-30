import {useEffect, useLayoutEffect, useRef} from 'react'
export {completeAuthenticatedAccountSwitch, logoutAccountSession, type AccountSessionDeps} from '../../features/account/accountSession'

/**
 * Registers a shell-level reset callback invoked whenever the active account
 * epoch advances (`bilimusic-account-changing`).
 */
export function useAccountChangingReset(onReset: () => void): void {
  const latest = useRef(onReset)
  useLayoutEffect(() => {
    latest.current = onReset
  })
  useEffect(() => {
    const handle = () => latest.current()
    window.addEventListener('bilimusic-account-changing', handle)
    return () => window.removeEventListener('bilimusic-account-changing', handle)
  }, [])
}
