import {useEffect} from 'react'
import {isAndroid, isIOS} from '../../services/platform'
import {controlMobileAudio} from './mobileAudio'

export const KEEP_AWAKE_STORAGE_KEY = 'player-keep-awake'
export const KEEP_AWAKE_EVENT = 'bilimusic-player-keep-awake'
export const LARGE_KEEP_AWAKE_STORAGE_KEY = 'large-keep-awake'
export const LARGE_KEEP_AWAKE_EVENT = 'bilimusic-display-changed'
export const keepAwakeSupported = isIOS || isAndroid

type KeepAwakePlaybackStatus = 'idle' | 'resolving' | 'buffering' | 'playing' | 'paused' | 'error'

export type KeepScreenAwakeOptions = {
  readonly readPreference?: () => boolean
  readonly preferenceEvent?: string
}

/** Only an actively playing song holds the display awake on the fully opened lyrics/player page. */
export function lyricsKeepAwakeActive(open: boolean, status: KeepAwakePlaybackStatus) {
  return open && status === 'playing'
}

/** Keep the screen awake on the full player/lyrics surface while playing by default; users can opt out in settings. */
export function keepAwakePreference() {
  try {
    return localStorage.getItem(KEEP_AWAKE_STORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

export function setKeepAwakePreference(enabled: boolean) {
  try {
    localStorage.setItem(KEEP_AWAKE_STORAGE_KEY, String(enabled))
  } catch {
    /* Storage can be unavailable in private or test contexts. */
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(KEEP_AWAKE_EVENT))
}

/** Large-screen keep-awake remains opt-in so existing car/TV toggle preferences stay intact. */
export function largeKeepAwakePreference() {
  try {
    return localStorage.getItem(LARGE_KEEP_AWAKE_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

export function setLargeKeepAwakePreference(enabled: boolean) {
  try {
    localStorage.setItem(LARGE_KEEP_AWAKE_STORAGE_KEY, String(enabled))
  } catch {
    /* Storage can be unavailable in private or test contexts. */
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(LARGE_KEEP_AWAKE_EVENT))
}

export function useKeepScreenAwake(active: boolean, options: KeepScreenAwakeOptions = {}) {
  const readPreference = options.readPreference ?? keepAwakePreference
  const preferenceEvent = options.preferenceEvent ?? KEEP_AWAKE_EVENT
  useEffect(() => {
    if (!active || !keepAwakeSupported) return
    let requested = false
    let disposed = false
    const send = (enabled: boolean) => {
      requested = enabled
      void controlMobileAudio('keepAwake', enabled ? 1 : 0).catch(() => {
        if (!disposed && requested === enabled) requested = !enabled
      })
    }
    const apply = () => {
      if (disposed) return
      const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
      const next = readPreference() && visible
      if (next !== requested) send(next)
    }
    const release = () => {
      if (requested) send(false)
    }
    apply()
    window.addEventListener(preferenceEvent, apply)
    window.addEventListener('storage', apply)
    window.addEventListener('pagehide', release)
    window.addEventListener('pageshow', apply)
    document.addEventListener('visibilitychange', apply)
    return () => {
      disposed = true
      window.removeEventListener(preferenceEvent, apply)
      window.removeEventListener('storage', apply)
      window.removeEventListener('pagehide', release)
      window.removeEventListener('pageshow', apply)
      document.removeEventListener('visibilitychange', apply)
      if (requested) {
        requested = false
        void controlMobileAudio('keepAwake', 0).catch(() => undefined)
      }
    }
  }, [active, preferenceEvent, readPreference])
}
