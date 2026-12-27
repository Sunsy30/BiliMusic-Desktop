import {createThemeEditor} from './themePersonalization'
import {validateThemeDocument, validateWallpaperDocument} from '../../../packages/plugin-sdk/theme.mjs'
import {invoke} from '@tauri-apps/api/core'
import {subscribeMediaQuery} from '../../shared/subscribeMediaQuery'
import {createExtensionTheme, DEFAULT_EXTENSION_THEME, EXTENSION_THEME_PREFERENCE_KEY, selectExtensionTheme, THEME_SELECTION_EVENT, type ExtensionThemeSelection, type InstalledTheme, type ThemeCandidate, type ThemeDeclaration} from './theme'

declare global {
  interface Window {
    bilimusicRestoreExtensionTheme?: (mode: 'light' | 'dark', plugin?: string, themeId?: string) => true | undefined
  }
}

type Choice = {plugin: string; version: string; theme: ThemeDeclaration; pure?: boolean}
type Ports = {
  sources: () => Choice[]
  wallpaper?: () => Choice | undefined
  ready?: () => boolean
  isDisabled?: (plugin: string) => boolean
  changed: (theme?: {plugin: string; id: string}, backdrop?: 'app' | 'nowPlaying') => void
}
const id = (choice: {plugin: string; version: string; theme: {id: string}}) => `${choice.plugin}:${choice.version}:${choice.theme.id}`

export function installExtensionAppearance({sources, wallpaper, ready = () => true, isDisabled, changed}: Ports) {
  const root = document.documentElement
  const theme = createExtensionTheme(root, document)
  const forcedColors = window.matchMedia('(forced-colors: active)')
  const reducedTransparency = window.matchMedia('(prefers-reduced-transparency: reduce)')
  const moreContrast = window.matchMedia('(prefers-contrast: more)')
  const filters = typeof CSS !== 'undefined' && (CSS.supports('backdrop-filter', 'blur(1px)') || CSS.supports('-webkit-backdrop-filter', 'blur(1px)'))
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  let preference = ''
  try {
    preference = localStorage.getItem(EXTENSION_THEME_PREFERENCE_KEY) ?? ''
  } catch {
    // The current theme can still be changed without storage.
  }
  let [preferredPlugin, preferredId] = preference.split(':')
  let enabled: Map<string, boolean> | undefined
  let applied: ThemeCandidate | undefined
  let request: {key: string} | undefined
  let disposed = false
  let backdrop: ThemeCandidate | undefined
  let pendingBackdrop: Choice | undefined

  const mode = () => (root.dataset.theme === 'light' ? 'light' : 'dark')
  const orientation = window.matchMedia('(orientation: portrait)')
  // Paint a gesture immediately, coalesce the more expensive native and
  // plugin notifications. Cover-source changes still mount/unmount promptly.
  let notify: ReturnType<typeof setTimeout> | undefined
  const editor = createThemeEditor(() => {
    const before = theme.backdropSource
    if (!render(applied)) return
    clearTimeout(notify)
    if (before !== theme.backdropSource) metricsChanged()
    else notify = setTimeout(metricsChanged, 180)
  })
  function prefer(plugin: string, themeId = '') {
    preferredPlugin = plugin
    preferredId = themeId
    try {
      localStorage.setItem(EXTENSION_THEME_PREFERENCE_KEY, [plugin, themeId].join(':'))
    } catch {
      // Keep the in-memory preference.
    }
  }

  function profile() {
    if (moreContrast.matches || forcedColors.matches) return 'off'
    if (!filters || root.dataset.layout === 'large' || reducedTransparency.matches) return 'static'
    return root.dataset.platform === 'android' ? 'android' : 'standard'
  }
  function render(candidate: ThemeCandidate | undefined) {
    const selection = editor.selection(backdrop, mode())
    const material = selection && reducedTransparency.matches ? 'off' : profile()
    return theme.apply(candidate, forcedColors.matches, material, selection, orientation.matches ? 'portrait' : 'landscape')
  }
  function apply(candidate: ThemeCandidate | undefined, force: boolean) {
    applied = candidate
    if (render(candidate) || force) {
      clearTimeout(notify)
      metricsChanged()
    }
  }

  function restoreBootPalette(target?: Choice) {
    if (forcedColors.matches) {
      theme.clear()
      return
    }
    const mode = root.dataset.theme === 'light' ? 'light' : 'dark'
    try {
      if (window.bilimusicRestoreExtensionTheme?.(mode, target?.plugin, target?.theme.id)) return
    } catch {
      // Storage can become unavailable between boot and plugin initialization.
    }
    theme.clear()
  }

  function rememberChoices(choices: Choice[], explicit: boolean) {
    const current = new Map(choices.map(item => [item.plugin, Boolean(item.pure)]))
    // A package upgraded from a theme to a background tool must no longer
    // shadow the remaining installed themes, including on a cold start.
    if (!explicit && preferredPlugin && preferredPlugin === wallpaper?.()?.plugin && !current.has(preferredPlugin)) {
      prefer(choices.find(item => item.pure)?.plugin ?? DEFAULT_EXTENSION_THEME)
    }
    const previous = enabled
    const added = previous && choices.filter(item => !previous.has(item.plugin))
    const newTheme = added && (added.find(item => item.pure) ?? (preferredPlugin !== DEFAULT_EXTENSION_THEME && !choices.some(item => item.pure) ? added[0] : undefined))
    if (!explicit && newTheme && newTheme.plugin !== preferredPlugin) prefer(newTheme.plugin)
    else if (!explicit && previous?.get(preferredPlugin) && !current.has(preferredPlugin) && isDisabled?.(preferredPlugin)) prefer(DEFAULT_EXTENSION_THEME)
    enabled = current
    if (!preferredPlugin) {
      const initialTheme = choices.find(item => item.pure)
      if (initialTheme) prefer(initialTheme.plugin)
    }
    return current
  }

  function refresh(force = true, explicit = false) {
    if (!ready()) return preferredPlugin === DEFAULT_EXTENSION_THEME ? apply(undefined, force) : restoreBootPalette()
    refreshWallpaper()
    const choices = sources()
    const current = rememberChoices(choices, explicit)
    if (explicit && preferredPlugin !== DEFAULT_EXTENSION_THEME && !current.has(preferredPlugin)) {
      request = undefined
      return
    }
    const eligible = choices.filter(choice => !preferredPlugin || choice.plugin === preferredPlugin)
    const target = selectExtensionTheme(eligible, preferredPlugin, preferredId)
    if (!target) {
      request = undefined
      apply(undefined, force)
      return
    }

    if (preferredId && preferredId !== target.theme.id) prefer(target.plugin, target.theme.id)
    const key = id(target)
    const appliedKey = applied && id(applied)
    if (appliedKey === key) {
      request = undefined
      apply(applied, force)
      return
    }
    if (applied && !choices.some(choice => id(choice) === appliedKey)) {
      apply(undefined, force)
    }
    if (applied || backdrop) apply(applied, false)
    else restoreBootPalette(target)
    if (request?.key === key) return

    const currentRequest = {key}
    request = currentRequest
    void loadTheme(target, currentRequest)
  }

  async function loadTheme(target: Choice, currentRequest: {key: string}) {
    try {
      const document = await invoke<InstalledTheme>('extension_theme', {pluginId: target.plugin, version: target.version, themeId: target.theme.id})
      if (disposed || request !== currentRequest) return
      if (document.id !== target.theme.id) return
      // Failed candidates must not replace a still-authorized appearance.
      validateThemeDocument(document.document)
      apply({...target, theme: document}, true)
    } catch (error) {
      if (request === currentRequest && error && typeof error === 'object' && 'code' in error && error.code === 'not_found') apply(undefined, true)
    } finally {
      if (request === currentRequest) request = undefined
    }
  }

  // Wallpaper ownership is orthogonal to the theme picker and boot palette.
  // Replacing a theme cannot cancel an in-flight wallpaper load (or vice versa).
  function dropWallpaper() {
    pendingBackdrop = undefined
    backdrop = undefined
    editor.close()
  }
  function invalidateWallpaper(ids: Set<string>) {
    const owner = pendingBackdrop ?? backdrop
    if (!owner || !ids.has(owner.plugin)) return
    dropWallpaper()
    apply(applied, true)
  }
  function refreshWallpaper() {
    const choice = wallpaper?.()
    const existing = pendingBackdrop ?? backdrop
    if (existing && choice && id(existing) === id(choice)) return
    if (existing) dropWallpaper()
    if (!choice) return
    pendingBackdrop = {...choice}
    void loadWallpaper(pendingBackdrop)
  }
  async function loadWallpaper(choice: Choice) {
    try {
      const resource = await invoke<InstalledTheme>('extension_theme', {pluginId: choice.plugin, version: choice.version, themeId: choice.theme.id})
      if (pendingBackdrop !== choice || resource.id !== choice.theme.id) return
      const doc = validateWallpaperDocument(resource.document)
      const owner = {...choice, title: choice.theme.title, theme: resource}
      let failed = false
      const raw = await editor.load(owner).catch(() => {
        failed = true
      })
      if (pendingBackdrop !== choice) return
      backdrop = owner
      editor.activate(owner, doc, mode(), raw, failed)
      apply(applied, true)
    } catch {
      // A damaged or revoked wallpaper must never roll back the active theme.
      if (pendingBackdrop === choice) dropWallpaper()
    } finally {
      if (pendingBackdrop === choice) pendingBackdrop = undefined
    }
  }
  let repaint: ReturnType<typeof setTimeout> | undefined
  function resized() {
    if (!backdrop || profile() !== 'static') return
    clearTimeout(repaint)
    repaint = setTimeout(() => apply(applied, false), 130)
  }
  window.addEventListener('resize', resized)
  const observer = new MutationObserver(() => refresh())
  observer.observe(root, {attributes: true, attributeFilter: ['data-theme', 'data-layout', 'data-platform']})
  const preferences = [orientation, forcedColors, reducedTransparency, moreContrast].map(query => subscribeMediaQuery(query, () => refresh()))
  const metricsChanged = () => changed(applied && {plugin: applied.plugin, id: applied.theme.id}, theme.backdropSource)
  const stopReducedMotion = subscribeMediaQuery(reducedMotion, metricsChanged)
  window.addEventListener('bilimusic-text-scale', metricsChanged)
  const choose = (event: Event) => {
    const choice = (event as CustomEvent<ExtensionThemeSelection>).detail
    if (!choice) return
    prefer(choice.plugin, choice.themeId)
    refresh(true, true)
  }
  window.addEventListener(THEME_SELECTION_EVENT, choose)

  return {
    refresh,
    invalidateWallpaper,
    stop() {
      disposed = true
      clearTimeout(notify)
      request = undefined
      dropWallpaper()
      clearTimeout(repaint)
      window.removeEventListener('resize', resized)
      observer.disconnect()
      for (const stop of preferences) stop()
      stopReducedMotion()
      window.removeEventListener('bilimusic-text-scale', metricsChanged)
      window.removeEventListener(THEME_SELECTION_EVENT, choose)
      theme.clear()
    }
  }
}
