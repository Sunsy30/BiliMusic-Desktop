import {listen as nativeListen, type UnlistenFn} from '@tauri-apps/api/event'

// Navigation can discard the React root without unmounting it. The native
// registry outlives this document, so release even a pending subscription.
export async function listen<T>(...args: Parameters<typeof nativeListen<T>>): Promise<UnlistenFn> {
  if (typeof window === 'undefined' || !window.addEventListener) return nativeListen<T>(...args)
  const owner = window
  let stop: UnlistenFn | undefined
  let attached = true
  function release() {
    if (!attached) return
    attached = false
    owner.removeEventListener('pagehide', onExit)
    return stop?.()
  }
  function onExit(event: PageTransitionEvent) {
    if (!event.persisted) release()
  }
  owner.addEventListener('pagehide', onExit)
  try {
    stop = await nativeListen<T>(...args)
    if (!attached) stop()
    return release
  } catch (error) {
    release()
    throw error
  }
}
