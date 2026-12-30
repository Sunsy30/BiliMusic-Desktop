import {invoke} from '@tauri-apps/api/core'
import {useEffect, useSyncExternalStore} from 'react'
import {isOHOS} from './platform'

export const DEFAULT_OHOS_BUNDLE_NAME = 'app.bilimusic.harmony'
const bundleSegmentPattern = /^[A-Za-z]\w*$/

let cached: string | undefined
let pending: Promise<string> | undefined
const listeners = new Set<() => void>()

export function validOHOSBundleName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length < 7 || value.length > 128) return undefined
  const segments = value.split('.')
  return segments.length >= 2 && segments.every(segment => bundleSegmentPattern.test(segment)) ? value : undefined
}

export function ohosDownloadLocation(bundleName: string) {
  return `文件管理 → 下载 → ${bundleName}`
}

function currentBundleName() {
  return cached ?? DEFAULT_OHOS_BUNDLE_NAME
}

function publish(value: string) {
  cached = value
  for (const listener of listeners) listener()
}

export function readOHOSBundleName(): Promise<string> {
  if (!isOHOS) return Promise.resolve(DEFAULT_OHOS_BUNDLE_NAME)
  if (cached) return Promise.resolve(cached)
  if (!pending) {
    pending = invoke<unknown>('plugin:ohos-player|control', {action: 'bundleName'})
      .then(
        value => {
          const name = validOHOSBundleName(value)
          if (name) {
            publish(name)
            return name
          }
          return currentBundleName()
        },
        () => currentBundleName()
      )
      .finally(() => {
        pending = undefined
      })
  }
  return pending
}

export function primeOHOSBundleName(): void {
  if (isOHOS) void readOHOSBundleName()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useOHOSBundleName(): string {
  const bundleName = useSyncExternalStore(subscribe, currentBundleName, () => DEFAULT_OHOS_BUNDLE_NAME)
  useEffect(() => {
    primeOHOSBundleName()
  }, [])
  return bundleName
}
