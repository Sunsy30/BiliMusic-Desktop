export const VISUAL_PLATFORM_NAMES = Object.freeze(['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony'] as const)
export const VISUAL_DEVICE_CLASSES = Object.freeze(['phone', 'tablet', 'desktop', 'car'] as const)
export const VISUAL_DEVICE_MAIN_WINDOW = 'main'
export const VISUAL_DEVICE_FLOATING_WINDOW = 'floating'
/** Tablets start at the stable 600 CSS-px/dp short edge used by mobile shells. */
export const VISUAL_TABLET_MIN_SHORT_SIDE = 600

export type VisualPlatformName = (typeof VISUAL_PLATFORM_NAMES)[number]
export type VisualDeviceClass = (typeof VISUAL_DEVICE_CLASSES)[number]

export type VisualDeviceRuntimeHints = {
  readonly userAgent?: string
  readonly platformHint?: string
  readonly maxTouchPoints?: number
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly screenShortSide?: number
  readonly deviceHint?: string
  readonly deviceModel?: string
}

export type VisualDeviceInput = {
  readonly platform?: string
  readonly device?: string
  readonly window?: string
  readonly hints?: VisualDeviceRuntimeHints
  readonly userAgent?: string
  readonly platformHint?: string
  readonly maxTouchPoints?: number
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly screenShortSide?: number
  readonly screen?: {readonly width?: number; readonly height?: number}
  readonly deviceHint?: string
  readonly deviceModel?: string
}

export type VisualDeviceContext = {
  readonly platform: string
  readonly device: string
  readonly deviceClass: VisualDeviceClass
  readonly window: string
  readonly scopeKey: string
  readonly keys: readonly string[]
}

const DEVICE_KEY = /^[a-z][a-z0-9_-]{0,63}$/
const WINDOW_KEY = /^[a-z][a-z0-9_-]{0,31}$/
const DEVICE_CLASS_SET: ReadonlySet<string> = new Set(VISUAL_DEVICE_CLASSES)
const PLATFORM_SET: ReadonlySet<string> = new Set(VISUAL_PLATFORM_NAMES)
/** Legacy `floating` records came from the desktop auxiliary lyric windows. */
export const VISUAL_LEGACY_FLOATING_SCOPE_KEY = 'desktop@floating'

const WINDOW_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  lyrics: VISUAL_DEVICE_FLOATING_WINDOW,
  tray: VISUAL_DEVICE_FLOATING_WINDOW,
  'floating-lyrics': VISUAL_DEVICE_FLOATING_WINDOW,
  'lyrics-unlock': VISUAL_DEVICE_FLOATING_WINDOW,
  'floating-lyrics-unlock': VISUAL_DEVICE_FLOATING_WINDOW,
  'plugin-lyrics': VISUAL_DEVICE_FLOATING_WINDOW,
  'tray-player': VISUAL_DEVICE_FLOATING_WINDOW
})

function hasOwn(value: object, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

export function isVisualPlatformName(value: unknown): value is VisualPlatformName {
  return typeof value === 'string' && PLATFORM_SET.has(value)
}

export function isVisualDeviceClass(value: unknown): value is VisualDeviceClass {
  return typeof value === 'string' && DEVICE_CLASS_SET.has(value)
}

export function isVisualDeviceWindow(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32 && WINDOW_KEY.test(value)
}

/** Stable device-scope keys only. Appearance data uses this to separate a
 * device class (desktop) from a display position (desktop@floating). */
export function isValidVisualDeviceKey(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 64) return false
  if (value === 'global') return true
  const separator = value.indexOf('@')
  if (separator < 0) return DEVICE_KEY.test(value)
  if (separator === 0 || separator === value.length - 1) return false
  const device = value.slice(0, separator)
  const window = value.slice(separator + 1)
  return device.length <= 48 && DEVICE_KEY.test(device) && WINDOW_KEY.test(window)
}

export function normalizeVisualPlatform(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!raw) return 'linux'
  if (raw === 'ipad' || raw === 'ipados' || raw === 'iphone') return 'ios'
  if (raw === 'ohos' || raw === 'harmonyos') return 'harmony'
  if (raw === 'darwin' || raw === 'mac') return 'macos'
  if (raw === 'win32' || raw === 'win') return 'windows'
  return raw
}

function currentNavigator(): Navigator | undefined {
  if (typeof navigator !== 'undefined') return navigator
  if (typeof window !== 'undefined' && window.navigator) return window.navigator
  return undefined
}

function currentScreen(): Screen | undefined {
  if (typeof window !== 'undefined' && window.screen) return window.screen
  if (typeof screen !== 'undefined') return screen
  return undefined
}

function navigatorPlatformHint(nav: Navigator | undefined): string | undefined {
  if (!nav) return undefined
  const source: {readonly platform?: unknown} = nav
  return typeof source.platform === 'string' ? source.platform : undefined
}

/** Read hints from the real runtime without using window dimensions or names. */
export function detectVisualDeviceHints(): VisualDeviceRuntimeHints {
  const nav = currentNavigator()
  const scr = currentScreen()
  const maxTouchPoints = nav && typeof nav.maxTouchPoints === 'number' ? nav.maxTouchPoints : undefined
  const screenWidth = scr && typeof scr.width === 'number' && Number.isFinite(scr.width) && scr.width > 0 ? scr.width : undefined
  const screenHeight = scr && typeof scr.height === 'number' && Number.isFinite(scr.height) && scr.height > 0 ? scr.height : undefined
  const platformHint = navigatorPlatformHint(nav)
  return {
    ...(nav && typeof nav.userAgent === 'string' ? {userAgent: nav.userAgent} : {}),
    ...(platformHint !== undefined ? {platformHint} : {}),
    ...(maxTouchPoints !== undefined ? {maxTouchPoints} : {}),
    ...(screenWidth !== undefined ? {screenWidth} : {}),
    ...(screenHeight !== undefined ? {screenHeight} : {})
  }
}

function mergeHints(explicit: VisualDeviceRuntimeHints = {}): VisualDeviceRuntimeHints {
  const runtime = detectVisualDeviceHints()
  const userAgent = explicit.userAgent ?? runtime.userAgent
  const platformHint = explicit.platformHint ?? runtime.platformHint
  const maxTouchPoints = explicit.maxTouchPoints ?? runtime.maxTouchPoints
  const screenWidth = explicit.screenWidth ?? runtime.screenWidth
  const screenHeight = explicit.screenHeight ?? runtime.screenHeight
  const screenShortSide = explicit.screenShortSide ?? runtime.screenShortSide
  const deviceHint = explicit.deviceHint ?? runtime.deviceHint
  const deviceModel = explicit.deviceModel ?? runtime.deviceModel
  return {
    ...(userAgent !== undefined ? {userAgent} : {}),
    ...(platformHint !== undefined ? {platformHint} : {}),
    ...(maxTouchPoints !== undefined ? {maxTouchPoints} : {}),
    ...(screenWidth !== undefined ? {screenWidth} : {}),
    ...(screenHeight !== undefined ? {screenHeight} : {}),
    ...(screenShortSide !== undefined ? {screenShortSide} : {}),
    ...(deviceHint !== undefined ? {deviceHint} : {}),
    ...(deviceModel !== undefined ? {deviceModel} : {})
  }
}

function inputHints(input: VisualDeviceInput): VisualDeviceRuntimeHints {
  const nested = input.hints ?? {}
  const direct: VisualDeviceRuntimeHints = input
  const pick = <K extends keyof VisualDeviceRuntimeHints>(key: K): VisualDeviceRuntimeHints[K] | undefined => {
    const own = direct[key]
    return own !== undefined ? own : nested[key]
  }
  const screen = input.screen
  const userAgent = pick('userAgent')
  const platformHint = pick('platformHint')
  const maxTouchPoints = pick('maxTouchPoints')
  const screenWidth = pick('screenWidth') ?? (screen && typeof screen.width === 'number' ? screen.width : undefined)
  const screenHeight = pick('screenHeight') ?? (screen && typeof screen.height === 'number' ? screen.height : undefined)
  const screenShortSide = pick('screenShortSide')
  const deviceHint = pick('deviceHint')
  const deviceModel = pick('deviceModel')
  return mergeHints({
    ...(userAgent !== undefined ? {userAgent} : {}),
    ...(platformHint !== undefined ? {platformHint} : {}),
    ...(maxTouchPoints !== undefined ? {maxTouchPoints} : {}),
    ...(screenWidth !== undefined ? {screenWidth} : {}),
    ...(screenHeight !== undefined ? {screenHeight} : {}),
    ...(screenShortSide !== undefined ? {screenShortSide} : {}),
    ...(deviceHint !== undefined ? {deviceHint} : {}),
    ...(deviceModel !== undefined ? {deviceModel} : {})
  })
}

function shortSideOf(hints: VisualDeviceRuntimeHints): number | undefined {
  if (typeof hints.screenShortSide === 'number' && Number.isFinite(hints.screenShortSide) && hints.screenShortSide > 0) return hints.screenShortSide
  const width = hints.screenWidth
  const height = hints.screenHeight
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined
  return Math.min(width, height)
}

function explicitDeviceHint(hints: VisualDeviceRuntimeHints): VisualDeviceClass | undefined {
  const hint = (hints.deviceHint ?? '').trim().toLowerCase()
  if (!hint) return undefined
  if (hint === 'tablet' || hint === 'ipad' || hint === 'pad') return 'tablet'
  if (hint === 'phone' || hint === 'iphone' || hint === 'mobile') return 'phone'
  if (hint === 'desktop' || hint === 'mac' || hint === 'windows' || hint === 'linux') return 'desktop'
  if (hint === 'car' || hint === 'tv') return 'car'
  return undefined
}

function matchesTabletUaOrModel(ua: string, model: string): boolean {
  return /tablet/.test(ua) || /\bpad\b/.test(ua) || /tablet/.test(model) || /pad/.test(model)
}

function iosTabletHint(ua: string, model: string, hints: VisualDeviceRuntimeHints): boolean | undefined {
  if (/ipad/.test(ua) || /ipad/.test(model)) return true
  if (/iphone|ipod/.test(ua) || /iphone/.test(model)) return false
  if (/macintosh/.test(ua) && (hints.maxTouchPoints ?? 0) > 1) return true
  return undefined
}

function androidTabletHint(ua: string, model: string): boolean | undefined {
  if (matchesTabletUaOrModel(ua, model)) return true
  if (/android/.test(ua) && !/\bmobile\b/.test(ua)) return true
  return undefined
}

function harmonyTabletHint(ua: string, model: string): boolean | undefined {
  if (matchesTabletUaOrModel(ua, model)) return true
  if (/phone/.test(ua) || /phone/.test(model)) return false
  return undefined
}

function mobileTabletHint(platform: string, hints: VisualDeviceRuntimeHints): boolean | undefined {
  const ua = (hints.userAgent ?? '').toLowerCase()
  const platformHint = (hints.platformHint ?? '').trim().toLowerCase()
  const model = (hints.deviceModel ?? '').toLowerCase()
  if (platformHint === 'tablet' || platformHint === 'ipad') return true
  if (platform === 'ios') return iosTabletHint(ua, model, hints)
  if (platform === 'android') return androidTabletHint(ua, model)
  if (platform === 'harmony') return harmonyTabletHint(ua, model)
  return undefined
}

function classifyWithHints(platformInput: string, hints: VisualDeviceRuntimeHints): VisualDeviceClass {
  const raw = typeof platformInput === 'string' ? platformInput.trim().toLowerCase() : ''
  if (raw === 'ipad' || raw === 'ipados') return 'tablet'
  const platform = normalizeVisualPlatform(raw)
  if (platform === 'car') return 'car'
  // Desktop platforms always stay desktop, even in narrow windows or with
  // touch screens: window width is a layout breakpoint, never a device class.
  if (platform !== 'ios' && platform !== 'android' && platform !== 'harmony') return 'desktop'
  const explicit = explicitDeviceHint(hints)
  if (explicit === 'car') return 'car'
  if (explicit === 'desktop') return 'desktop'
  if (explicit === 'tablet' || explicit === 'phone') return explicit
  const hint = mobileTabletHint(platform, hints)
  if (hint !== undefined) return hint ? 'tablet' : 'phone'
  const shortSide = shortSideOf(hints)
  if (shortSide !== undefined && shortSide >= VISUAL_TABLET_MIN_SHORT_SIDE) return 'tablet'
  return 'phone'
}

/** Device category is derived from stable platform/device hints and the stable
 * short edge of the physical screen, never from the current window width. The
 * screen short edge stays the same when rotating or resizing a window. */
export function classifyVisualDevice(platform: string, hints?: VisualDeviceRuntimeHints): VisualDeviceClass {
  return classifyWithHints(platform, mergeHints(hints ?? {}))
}

export function visualDeviceScopeKey(device: string, window?: string): string {
  if (!window || window === VISUAL_DEVICE_MAIN_WINDOW) return device
  return `${device}@${window}`
}

export function normalizeVisualWindow(value: unknown): string {
  if (typeof value !== 'string') return VISUAL_DEVICE_MAIN_WINDOW
  const raw = value.trim().toLowerCase()
  if (!raw) return VISUAL_DEVICE_MAIN_WINDOW
  const alias = WINDOW_ALIASES[raw]
  if (alias) return alias
  if (raw === VISUAL_DEVICE_MAIN_WINDOW) return VISUAL_DEVICE_MAIN_WINDOW
  if (isVisualDeviceWindow(raw)) return raw
  return VISUAL_DEVICE_MAIN_WINDOW
}

export function isVisualFloatingWindowName(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const raw = value.trim().toLowerCase()
  return raw === VISUAL_DEVICE_FLOATING_WINDOW || hasOwn(WINDOW_ALIASES, raw)
}

function resolveDeviceAndWindow(rawDevice: string, rawWindow: string, rawPlatform: string, hints: VisualDeviceRuntimeHints): {readonly device: string; readonly window: string} {
  const initialWindow = rawWindow ? normalizeVisualWindow(rawWindow) : VISUAL_DEVICE_MAIN_WINDOW
  if (rawDevice === VISUAL_DEVICE_FLOATING_WINDOW) {
    return {
      device: classifyWithHints(rawPlatform, hints),
      window: rawWindow ? initialWindow : VISUAL_DEVICE_FLOATING_WINDOW
    }
  }
  const separator = rawDevice.indexOf('@')
  if (separator <= 0) return {device: rawDevice, window: initialWindow}
  const scopedDevice = rawDevice.slice(0, separator)
  const scopedWindow = rawDevice.slice(separator + 1)
  return {
    device: scopedDevice === VISUAL_DEVICE_FLOATING_WINDOW ? classifyWithHints(rawPlatform, hints) : scopedDevice,
    window: !rawWindow && scopedWindow ? normalizeVisualWindow(scopedWindow) : initialWindow
  }
}

function resolveDeviceKeys(device: string, window: string, scopeKey: string, platform: string): string[] {
  const keys: string[] = []
  if (window !== VISUAL_DEVICE_MAIN_WINDOW) keys.push(scopeKey)
  keys.push(device)
  if (platform && platform !== device && isValidVisualDeviceKey(platform) && !keys.includes(platform)) keys.push(platform)
  return keys
}

export function resolveVisualDeviceContext(input: VisualDeviceInput = {}): VisualDeviceContext {
  const rawPlatform = typeof input.platform === 'string' && input.platform.trim() ? input.platform.trim() : 'linux'
  const platform = normalizeVisualPlatform(rawPlatform)
  const hints = inputHints(input)
  const rawDevice = typeof input.device === 'string' ? input.device.trim().toLowerCase() : ''
  const rawWindow = typeof input.window === 'string' ? input.window.trim() : ''
  const resolved = resolveDeviceAndWindow(rawDevice, rawWindow, rawPlatform, hints)
  let window = resolved.window
  if (!isVisualDeviceWindow(window) && window !== VISUAL_DEVICE_MAIN_WINDOW) window = VISUAL_DEVICE_MAIN_WINDOW
  const fallbackDeviceClass = classifyWithHints(rawPlatform, hints)
  const device = !resolved.device || resolved.device === 'global' || !isValidVisualDeviceKey(resolved.device) ? fallbackDeviceClass : resolved.device
  const scopeKey = visualDeviceScopeKey(device, window)
  const keys = resolveDeviceKeys(device, window, scopeKey, platform)
  const deviceClass = isVisualDeviceClass(device) ? device : fallbackDeviceClass
  return Object.freeze({platform, device, deviceClass, window, scopeKey, keys: Object.freeze(keys)})
}

export function visualDeviceKeys(input: VisualDeviceInput): readonly string[] {
  return resolveVisualDeviceContext(input).keys
}

/** Lookup keys for device-scoped appearance values. Window-specific values can
 * inherit the device main scope, while the legacy `floating` key remains
 * readable for drafts saved before the migration. */
export function visualDeviceLookupKeys(device: string | undefined, window?: string): readonly string[] {
  if (typeof device !== 'string' || !device) return []
  const raw = device.trim()
  if (!raw) return []
  const keys: string[] = []
  const add = (key: string) => {
    if (key && !keys.includes(key)) keys.push(key)
  }
  if (raw === VISUAL_DEVICE_FLOATING_WINDOW) {
    add(raw)
    add(VISUAL_LEGACY_FLOATING_SCOPE_KEY)
    return keys
  }
  const separator = raw.indexOf('@')
  if (separator > 0) {
    const base = raw.slice(0, separator)
    add(raw)
    if (base && base !== 'global') add(base)
    return keys
  }
  if (window) {
    const normalizedWindow = normalizeVisualWindow(window)
    if (normalizedWindow !== VISUAL_DEVICE_MAIN_WINDOW && isVisualDeviceWindow(normalizedWindow)) add(visualDeviceScopeKey(raw, normalizedWindow))
  }
  add(raw)
  return keys
}
