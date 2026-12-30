import {useEffect, useState} from 'react'
import {isTauri} from '@tauri-apps/api/core'
import type {NetworkServeCapability} from '../../packages/plugin-sdk/sdk.mjs'
import {commands, type HostCapabilities} from './bindings.gen'
import {isAndroid, isIOS, isMobile, isOHOS} from '../services/platform'

// LAN and public listeners stay reserved after v0 (D-29). The marker is always
// present so plugins can degrade without probing, and the host never binds a
// non-loopback socket. Ordinary users only see the disabled row in settings.
export const networkServeCapability: NetworkServeCapability = Object.freeze({
  loopback: true,
  lan: false,
  public: false,
  reserved: Object.freeze(['lan'])
})

export type {HostCapabilities}

function fallbackPlatform(): string {
  if (isOHOS) return 'ohos'
  if (isAndroid) return 'android'
  if (isIOS) return 'ios'
  const ua = typeof navigator === 'object' ? navigator.userAgent : ''
  if (/Windows/i.test(ua)) return 'windows'
  if (/Macintosh|Mac OS/i.test(ua)) return 'macos'
  return 'linux'
}

function tauriRuntime(): boolean {
  return typeof isTauri === 'function' && isTauri()
}

export function defaultHostCapabilities(): HostCapabilities {
  const platform = fallbackPlatform()
  const desktop = !isMobile
  const hasTauri = tauriRuntime()
  return {
    platform,
    hasSystemTray: hasTauri && desktop,
    supportsCloseToTray: hasTauri && desktop && platform === 'windows',
    supportsCloseAsk: hasTauri && desktop && platform === 'windows',
    supportsSystemTitleLyrics: isAndroid || isOHOS,
    supportsDesktopSleep: desktop,
    supportsMobileAudio: isMobile,
    supportsFloatingLyrics: desktop,
    supportsGlobalShortcuts: desktop
  }
}

let cached: HostCapabilities | undefined
let pending: Promise<HostCapabilities> | undefined

export function readHostCapabilities(): Promise<HostCapabilities> {
  if (cached) return Promise.resolve(cached)
  if (!tauriRuntime()) return Promise.resolve(defaultHostCapabilities())
  pending ??= commands
    .hostCapabilities()
    .then(value => {
      cached = value
      return value
    })
    .catch(() => {
      pending = undefined
      return defaultHostCapabilities()
    })
  return pending
}

export function resetHostCapabilitiesCache() {
  cached = undefined
  pending = undefined
}

export function useHostCapabilities(): HostCapabilities {
  const [capabilities, setCapabilities] = useState<HostCapabilities>(() => cached ?? defaultHostCapabilities())
  useEffect(() => {
    if (cached || !tauriRuntime()) return
    let mounted = true
    void readHostCapabilities().then(value => {
      if (mounted) setCapabilities(value)
      return undefined
    })
    return () => {
      mounted = false
    }
  }, [])
  return capabilities
}
