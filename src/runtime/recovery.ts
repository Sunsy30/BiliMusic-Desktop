import {invoke, isTauri} from '@tauri-apps/api/core'
import {desktopPlatform, type DesktopPlatform, type WindowControl} from '../domain/windowChrome'

export type BootMode = 'normal' | 'large-screen' | 'background' | 'recovery'
export type DatabaseStatus = 'ok' | 'failed' | 'unknown'

export type BootFault = {
  module: string
  message: string
}

export type StartupBootStatus = {
  recoveryRequired: boolean
  databaseOk: boolean
  restartRequired: boolean
  databaseDeleted: boolean
  safeMode: boolean
  stage?: string | null
  code?: string | null
  detail?: string | null
  preservedDatabasePath?: string | null
  databaseStatus?: DatabaseStatus
  statusReadError?: string | null
}

export type StartupRetryResult = {
  recovered: boolean
  restartRequired: boolean
  status: StartupBootStatus
}

const EXTENSION_THEME_KEY = 'bilimusic-extension-theme'
const EXTENSION_THEME_BOOT_KEY = 'bilimusic-extension-theme-boot'
const VISUAL_STATE_STORAGE_KEYS = ['bilimusic.visual.state.v2', 'bilimusic.visual.state.v2.lock', 'bilimusic.visual.intents.v1', 'bilimusic.visual.composition.v1'] as const
const SAFE_AREA_PROVIDERS_KEY = 'bilimusic-safe-area-providers'
const EXTENSION_THEME_DATA_ATTRS = ['extensionTheme', 'extensionThemeBackgrounds', 'extensionThemeIcons', 'extensionThemeFonts', 'themePaint', 'themeMaterial', 'themeTabFill', 'wallpaper'] as const
const EXTENSION_THEME_TOKENS = [
  '--base',
  '--panel',
  '--panel-raised',
  '--line',
  '--ink',
  '--muted',
  '--cyan',
  '--extension-theme-accent-text',
  '--brand',
  '--brand-foreground',
  '--shadow-color',
  '--extension-theme-selection',
  '--extension-theme-focus',
  '--extension-theme-danger',
  '--extension-theme-warning',
  '--extension-theme-success',
  '--extension-theme-app-shade',
  '--extension-theme-player-shade',
  '--extension-theme-lyrics-shade',
  '--extension-theme-app-backdrop',
  '--extension-theme-app-color'
] as const

export function defaultStartupBootStatus(): StartupBootStatus {
  return {
    recoveryRequired: false,
    databaseOk: true,
    restartRequired: false,
    databaseDeleted: false,
    safeMode: false,
    stage: null,
    code: null,
    detail: null,
    preservedDatabasePath: null,
    databaseStatus: 'ok',
    statusReadError: null
  }
}

function startupStatusUnavailable(detail: string): StartupBootStatus {
  return {
    recoveryRequired: true,
    databaseOk: false,
    restartRequired: false,
    databaseDeleted: false,
    safeMode: false,
    stage: 'boot-status',
    code: 'status_unavailable',
    detail,
    preservedDatabasePath: null,
    databaseStatus: 'unknown',
    statusReadError: detail
  }
}

function parseStartupBootStatus(raw: unknown): StartupBootStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (typeof record.recoveryRequired !== 'boolean' || typeof record.databaseOk !== 'boolean') return null
  const optionalText = (value: unknown) => (typeof value === 'string' ? value : null)
  const optionalBoolean = (value: unknown) => (typeof value === 'boolean' ? value : false)
  return {
    recoveryRequired: record.recoveryRequired,
    databaseOk: record.databaseOk,
    restartRequired: optionalBoolean(record.restartRequired),
    databaseDeleted: optionalBoolean(record.databaseDeleted),
    safeMode: optionalBoolean(record.safeMode),
    stage: optionalText(record.stage),
    code: optionalText(record.code),
    detail: optionalText(record.detail),
    preservedDatabasePath: optionalText(record.preservedDatabasePath),
    databaseStatus: record.databaseOk ? 'ok' : 'failed',
    statusReadError: null
  }
}

export function resolveDatabaseStatus(status: StartupBootStatus): DatabaseStatus {
  if (status.statusReadError) return 'unknown'
  if (status.databaseStatus) return status.databaseStatus
  return status.databaseOk ? 'ok' : 'failed'
}

export function isRecoveredPendingRestart(status: StartupBootStatus): boolean {
  return resolveDatabaseStatus(status) === 'ok' && (status.restartRequired || status.recoveryRequired)
}

export function isRecoveryRequested(search: string): boolean {
  const params = new URLSearchParams(search)
  return params.get('recovery') === '1' || params.get('mode') === 'recovery'
}

export function resolveBootMode(options: {search: string; largeScreen?: boolean; auxiliaryWindow?: boolean; status?: StartupBootStatus | null}): BootMode {
  if (isRecoveryRequested(options.search) || options.status?.recoveryRequired || options.status?.restartRequired) return 'recovery'
  if (options.auxiliaryWindow) return 'background'
  if (options.largeScreen) return 'large-screen'
  return 'normal'
}

export async function fetchStartupBootStatus(callInvoke: typeof invoke = invoke, desktop: boolean = isTauri()): Promise<StartupBootStatus> {
  if (!desktop) return defaultStartupBootStatus()
  try {
    const raw = await callInvoke<unknown>('startup_boot_status')
    const parsed = parseStartupBootStatus(raw)
    if (!parsed) return startupStatusUnavailable('启动状态响应格式无效')
    return parsed
  } catch (cause) {
    return startupStatusUnavailable(cause instanceof Error ? cause.message : String(cause))
  }
}

export async function retryStartupDatabaseOpen(callInvoke: typeof invoke = invoke, desktop: boolean = isTauri()): Promise<StartupRetryResult | null> {
  if (!desktop) return null
  const raw = await callInvoke<unknown>('startup_retry_database_open')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('数据库重试响应格式无效')
  const record = raw as Record<string, unknown>
  const status = parseStartupBootStatus(record.status)
  if (typeof record.recovered !== 'boolean' || typeof record.restartRequired !== 'boolean' || !status) throw new Error('数据库重试响应格式无效')
  return {recovered: record.recovered, restartRequired: record.restartRequired, status}
}

function browserStorage(): Pick<Storage, 'removeItem' | 'setItem'> | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined
  } catch {
    // Restricted WebViews can throw SecurityError even when reading the global.
    return undefined
  }
}

function clearExtensionThemeDom(root: HTMLElement | undefined) {
  if (!root) return
  if (root.dataset) {
    for (const attr of EXTENSION_THEME_DATA_ATTRS) delete root.dataset[attr]
  }
  if (root.style && typeof root.style.removeProperty === 'function') {
    for (const token of EXTENSION_THEME_TOKENS) root.style.removeProperty(token)
  }
  if (typeof root.ownerDocument?.querySelectorAll === 'function') {
    for (const node of root.ownerDocument.querySelectorAll('style[data-extension-theme-styles]')) node.remove()
  }
}

export function clearExtensionThemeBootCache(storage: Pick<Storage, 'removeItem'> | undefined = browserStorage(), root: HTMLElement | undefined = typeof document !== 'undefined' ? document.documentElement : undefined) {
  let cacheCleared = false
  if (storage) {
    try {
      storage.removeItem(EXTENSION_THEME_BOOT_KEY)
      cacheCleared = true
    } catch {
      // Restricted WebViews may block removal. Still restore the current page.
    }
  }
  clearExtensionThemeDom(root)
  return {cacheCleared}
}

export function resetExtensionThemeStorage(storage: Pick<Storage, 'removeItem' | 'setItem'> | undefined = browserStorage(), root: HTMLElement | undefined = typeof document !== 'undefined' ? document.documentElement : undefined) {
  let preferenceSaved = false
  let cacheCleared = false
  if (storage) {
    try {
      storage.setItem(EXTENSION_THEME_KEY, 'default')
      preferenceSaved = true
    } catch {
      // A full store can still allow removal of the boot cache.
    }
    try {
      storage.removeItem(EXTENSION_THEME_BOOT_KEY)
      cacheCleared = true
    } catch {
      // Restricted WebViews may block removal. Still restore the current page.
    }
  }
  clearExtensionThemeDom(root)
  return {preferenceSaved, cacheCleared}
}

export type PlaybackAppearanceResetResult = {
  readonly compositionCleared: boolean
  readonly preferenceSaved: boolean
  readonly cacheCleared: boolean
  readonly iconThemeStatus: 'reset' | 'skipped' | 'failed'
}

export async function resetPlaybackAppearanceStorage(
  options: {
    readonly storage?: Pick<Storage, 'removeItem' | 'setItem'>
    readonly root?: HTMLElement
    readonly callInvoke?: typeof invoke
    readonly desktop?: boolean
  } = {}
): Promise<PlaybackAppearanceResetResult> {
  const storage = options.storage ?? browserStorage()
  const root = options.root ?? (typeof document !== 'undefined' ? document.documentElement : undefined)
  const callInvoke = options.callInvoke ?? invoke
  const desktop = options.desktop ?? isTauri()
  let compositionCleared = false
  if (storage) {
    let allRemoved = true
    for (const key of VISUAL_STATE_STORAGE_KEYS) {
      try {
        storage.removeItem(key)
      } catch {
        allRemoved = false
      }
    }
    try {
      storage.removeItem(SAFE_AREA_PROVIDERS_KEY)
    } catch {
      // Best-effort cleanup of safe-area plugin provider cache.
    }
    compositionCleared = allRemoved
  }
  const {preferenceSaved, cacheCleared} = resetExtensionThemeStorage(storage, root)
  let iconThemeStatus: PlaybackAppearanceResetResult['iconThemeStatus'] = 'skipped'
  if (desktop) {
    try {
      await callInvoke('plugin_select_icon_theme', {selection: null})
      iconThemeStatus = 'reset'
    } catch {
      iconThemeStatus = 'failed'
    }
  }
  return {compositionCleared, preferenceSaved, cacheCleared, iconThemeStatus}
}

export async function enablePluginSafeMode(callInvoke: typeof invoke = invoke, desktop: boolean = isTauri(), storage: Pick<Storage, 'removeItem'> | undefined = browserStorage(), root: HTMLElement | undefined = typeof document !== 'undefined' ? document.documentElement : undefined): Promise<boolean> {
  if (!desktop) return false
  await callInvoke('extension_set_safe_mode', {enabled: true})
  clearExtensionThemeBootCache(storage, root)
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof Event === 'function') {
    window.dispatchEvent(new Event('bilimusic-plugin-safe-mode-changed'))
  }
  return true
}

function currentRecoveryWindowLabel(): string {
  const internals = (globalThis as {__TAURI_INTERNALS__?: {metadata?: {currentWindow?: {label?: string}}}}).__TAURI_INTERNALS__
  return internals?.metadata?.currentWindow?.label || 'main'
}

export function isDesktopRecoveryEnvironment(): boolean {
  if (typeof document !== 'undefined' && document.documentElement?.dataset) {
    const platform = document.documentElement.dataset.platform
    if (platform === 'android' || platform === 'ios' || platform === 'ohos') return false
    if (platform === 'desktop') return true
    if (document.documentElement.dataset.layout === 'mobile') return false
  }
  if (typeof navigator !== 'undefined') {
    return !/Android|iPhone|iPad|iPod|OpenHarmony|HarmonyOS/i.test(navigator.userAgent)
  }
  return true
}

export function detectRecoveryDesktopPlatform(): DesktopPlatform {
  return desktopPlatform(typeof navigator === 'undefined' ? '' : navigator.userAgent)
}

export function hasNativeRecoveryWindow(desktop: boolean = isTauri()): boolean {
  if (!desktop) return false
  const internals = (globalThis as {__TAURI_INTERNALS__?: {metadata?: {currentWindow?: {label?: string}}}}).__TAURI_INTERNALS__
  return Boolean(internals?.metadata?.currentWindow)
}

export async function readRecoveryWindowMaximized(callInvoke: typeof invoke = invoke, desktop: boolean = isTauri()): Promise<boolean> {
  if (!desktop) return false
  const result = await callInvoke<unknown>('plugin:window|is_maximized', {label: currentRecoveryWindowLabel()})
  return result === true
}

const WINDOW_CONTROL_COMMANDS: Readonly<Record<WindowControl, string>> = Object.freeze({
  minimize: 'plugin:window|minimize',
  'toggle-maximize': 'plugin:window|toggle_maximize',
  close: 'plugin:window|close'
})

export async function controlRecoveryWindow(action: WindowControl, callInvoke: typeof invoke = invoke, desktop: boolean = isTauri()): Promise<boolean> {
  if (!desktop) return false
  await callInvoke(WINDOW_CONTROL_COMMANDS[action], {label: currentRecoveryWindowLabel()})
  return true
}

export function buildRecoverySummary(status: StartupBootStatus, faults: readonly BootFault[] = []): string {
  const databaseState = resolveDatabaseStatus(status)
  const readError = status.statusReadError ?? status.detail
  let databaseLine = '数据库状态：打开失败（原库已保留，未自动清理）'
  if (databaseState === 'ok') {
    databaseLine = '数据库状态：正常'
  } else if (databaseState === 'unknown') {
    databaseLine = '数据库状态：状态读取失败' + (readError ? '（' + readError + '）' : '')
  }
  const lines = ['BiliMusic 启动恢复摘要', databaseLine, `插件安全模式：${status.safeMode ? '已开启' : '未开启'}`]
  if (isRecoveredPendingRestart(status)) lines.push('启动状态：数据库已恢复，需完全退出后重新打开')
  if (status.stage || status.code) lines.push(`阶段 / 错误码：${status.stage ?? '-'} / ${status.code ?? '-'}`)
  if (status.preservedDatabasePath) lines.push(`已保留数据库路径：${status.preservedDatabasePath}`)
  if (status.detail && databaseState !== 'unknown') lines.push(`错误摘要：${status.detail}`)
  if (faults.length) {
    lines.push('隔离的启动异常：')
    for (const fault of faults) lines.push(`- ${fault.module}: ${fault.message}`)
  }
  return lines.join('\n')
}
