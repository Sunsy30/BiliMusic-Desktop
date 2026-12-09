import type {Platform} from './sdk.mjs'

// Targets are syntax floors for a single page bundle. The host owns each
// platform's native runtime floor and supplies compatibility for shared APIs.
export const PLUGIN_VIEW_TARGETS: Readonly<Record<Platform, string>> = Object.freeze({
  macos: 'safari15',
  windows: 'chrome105',
  linux: 'safari15',
  ios: 'ios15',
  android: 'chrome91',
  car: 'chrome66',
  harmony: 'chrome114'
})

const versionComponent = /^[1-9]\d{0,8}$/
const validVersion = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.trim() !== value) return false
  const parts = value.split('.')
  return parts.length >= 1 && parts.length <= 6 && versionComponent.test(parts[0]) && parts.slice(1).every(part => part === '0' || versionComponent.test(part))
}

export function validMinimumWebView(requirements: unknown, platforms: readonly Platform[], permissions: readonly unknown[]): boolean {
  if (!requirements || typeof requirements !== 'object' || Array.isArray(requirements)) return false
  const entries = Object.entries(requirements)
  return (
    entries.length > 0 &&
    entries.every(
      ([platform, version]) =>
        platforms.includes(platform as Platform) &&
        validVersion(version) &&
        permissions.some(request => {
          const item = request as {name?: unknown; platforms?: readonly string[]} | null | undefined
          return item?.name === 'views.open' && (!item.platforms || item.platforms.includes(platform))
        })
    )
  )
}

export function meetsWebViewMinimum(actual: string | undefined, minimum: string | undefined): boolean {
  if (minimum === undefined) return true
  if (!validVersion(actual) || !validVersion(minimum)) return false
  const found = actual.split('.').map(Number)
  const required = minimum.split('.').map(Number)
  for (let i = 0; i < Math.max(found.length, required.length); i++) {
    const delta = (found[i] ?? 0) - (required[i] ?? 0)
    if (delta !== 0) return delta > 0
  }
  return true
}
