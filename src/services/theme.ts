import {addPluginListener, Channel, invoke, isTauri} from '@tauri-apps/api/core'
import {getCurrentWindow} from '@tauri-apps/api/window'
import {flushSync} from 'react-dom'
import {create} from 'zustand'
import {nextThemePreference, parseThemePreference, resolveTheme, THEME_STORAGE_KEY, type Theme, type ThemePreference} from '../domain/theme'
import {subscribeMediaQuery} from '../shared/subscribeMediaQuery'
import {coordinateVisualThemeTransition} from './visualPriority'
import {isAndroid, isIOS, isOHOS} from './platform'

export type {Theme, ThemePreference} from '../domain/theme'

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => {ready: Promise<void>; finished: Promise<void>}
}

/** WebViews that cannot resolve the OS colour scheme answer `not all`. */
function systemQuery(): MediaQueryList | undefined {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
  try {
    return window.matchMedia('(prefers-color-scheme: dark)')
  } catch {
    return undefined
  }
}

// Android WebViews may report the activity theme or lack the media query.
// HarmonyOS ArkWeb keeps `prefers-color-scheme` light while its dark mode is off,
// so both mobile platforms read the system colour mode from the player plugin.
const usesNativeSystemTheme = isAndroid || isOHOS
let nativeSystemTheme: Theme | undefined
let systemSupported: boolean | undefined
/** Resolved once: a WebView either understands the media query for its whole life. */
export function systemThemeSupported(): boolean {
  if (usesNativeSystemTheme) return true
  if (systemSupported === undefined) {
    // iOS answers the query too: the player plugin hands the window back to the
    // OS (`overrideUserInterfaceStyle = .unspecified`) for the `system`
    // preference, so the media query and its change events report the OS again.
    const query = systemQuery()
    systemSupported = Boolean(query && query.media !== 'not all')
  }
  return systemSupported
}

function systemTheme(): Theme {
  if (nativeSystemTheme) return nativeSystemTheme
  const query = systemQuery()
  if (!query || query.media === 'not all') return usesNativeSystemTheme ? 'dark' : 'light'
  return query.matches ? 'dark' : 'light'
}

/** `system` is meaningless where the media query cannot answer, so it degrades to dark. */
function usablePreference(preference: ThemePreference): ThemePreference {
  return preference === 'system' && !systemThemeSupported() ? 'dark' : preference
}

function readPreference(): ThemePreference {
  try {
    return usablePreference(parseThemePreference(typeof localStorage === 'undefined' ? undefined : localStorage.getItem(THEME_STORAGE_KEY)))
  } catch {
    return 'dark'
  }
}

const initialPreference = readPreference()
const initialTheme: Theme = resolveTheme(initialPreference, systemTheme())
let cleanupTimer: ReturnType<typeof setTimeout> | undefined
let activeTransitionSeq = 0

function clearTransitionArtifacts() {
  if (cleanupTimer !== undefined) {
    clearTimeout(cleanupTimer)
    cleanupTimer = undefined
  }
  if (typeof document === 'undefined') return
  delete document.documentElement.dataset.themeTransition
  document.getElementById('theme-wipe-beam')?.remove()
}

/** Re-reads the OS scheme and corrects the page. Used by the media query and by the
 * desktop window hand-back, which can change the WebView scheme without a change event. */
function resyncWithSystem() {
  const state = useThemeStore.getState()
  if (state.preference !== 'system') return
  const next = systemTheme()
  if (next !== state.theme) commitTheme(next, 'system', false)
}

function applyTheme(theme: Theme, preference: ThemePreference) {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = theme
    if (!document.documentElement.dataset.extensionTheme) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#f4f6fa' : '#071019')
  }
  const light = theme === 'light' ? 1 : 0
  if (isOHOS) void invoke('plugin:ohos-player|control', {action: 'theme', value: light}).catch(() => undefined)
  else if (isAndroid) void invoke('plugin:android-player|control', {action: 'theme', value: light}).catch(() => undefined)
  else if (isIOS) {
    // The preference lets the plugin hand the window back to the OS for
    // `system`; `value` stays for compatibility with older plugin builds.
    void invoke('plugin:ios-player|control', {action: 'theme', value: light, theme: preference}).catch(() => undefined)
  } else if (isTauri()) {
    // Desktop windows take their frame colour from here; null hands it back to the OS.
    void getCurrentWindow()
      .setTheme(preference === 'system' ? null : theme)
      .then(() => {
        if (preference === 'system') resyncWithSystem()
      })
      .catch(() => undefined)
  }
}

function canAnimateTheme(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false
  if (document.visibilityState === 'hidden') return false
  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false
  return true
}

/** Applies a resolved theme with the light/dark wipe, or instantly when it cannot animate. */
function commitTheme(next: Theme, preference: ThemePreference, animate: boolean) {
  const previous = useThemeStore.getState().theme
  if (!animate || previous === next || !canAnimateTheme()) {
    clearTransitionArtifacts()
    applyTheme(next, preference)
    useThemeStore.setState({theme: next, preference})
    return
  }
  const applyDirect = () => {
    clearTransitionArtifacts()
    applyTheme(next, preference)
    useThemeStore.setState({theme: next, preference})
  }
  let outcome: 'handled' | 'busy' | 'unhandled' = 'unhandled'
  try {
    outcome = coordinateVisualThemeTransition({
      target: next,
      animate: true,
      apply: applyDirect
    })
  } catch {
    outcome = 'unhandled'
  }
  if (outcome === 'handled') return
  if (outcome === 'busy') {
    // Navigation owns the visual foreground. Apply the requested theme once
    // without a second document snapshot transition.
    applyDirect()
    return
  }
  const seq = ++activeTransitionSeq
  clearTransitionArtifacts()
  const doc = document as ViewTransitionDocument
  const finish = () => {
    if (seq === activeTransitionSeq) clearTransitionArtifacts()
  }
  if (typeof doc.startViewTransition === 'function') {
    document.documentElement.dataset.themeTransition = next
    try {
      let beam: HTMLDivElement | undefined
      const transition = doc.startViewTransition(() => {
        beam = document.createElement('div')
        beam.id = 'theme-wipe-beam'
        beam.className = 'theme-wipe-beam'
        beam.dataset.target = next
        beam.setAttribute('aria-hidden', 'true')
        document.body?.appendChild(beam)
        applyTheme(next, preference)
        flushSync(() => useThemeStore.setState({theme: next, preference}))
      })
      void transition.ready?.then(
        () => {
          if (beam) beam.style.opacity = '0'
        },
        () => undefined
      )
      void transition.finished.then(finish, finish)
      cleanupTimer = setTimeout(finish, 900)
      return
    } catch {
      clearTransitionArtifacts()
    }
  }
  document.documentElement.dataset.themeTransition = 'fallback'
  applyTheme(next, preference)
  useThemeStore.setState({theme: next, preference})
  cleanupTimer = setTimeout(finish, 320)
}

export const useThemeStore = create<{theme: Theme; preference: ThemePreference; setTheme: (preference: ThemePreference) => void; cycleTheme: () => void}>((set, get) => ({
  theme: initialTheme,
  preference: initialPreference,
  setTheme: requested => {
    const preference = usablePreference(requested)
    try {
      localStorage.setItem(THEME_STORAGE_KEY, preference)
    } catch {
      /* Theme can still change when storage is unavailable. */
    }
    set({preference})
    commitTheme(resolveTheme(preference, systemTheme()), preference, true)
  },
  cycleTheme: () => get().setTheme(nextThemePreference(get().preference, systemThemeSupported()))
}))

applyTheme(initialTheme, initialPreference)

// Android WebViews may report the activity theme or lack the media query entirely.
// HarmonyOS ArkWeb answers the query, but keeps it light while the WebView dark
// mode is off, so both read the system colour mode from the player plugin.
// Subscribe before reading the initial value so configuration changes stay covered.
if (usesNativeSystemTheme) {
  type SystemThemeResult = {theme?: Theme} | null
  const applyNativeTheme = (result: SystemThemeResult) => {
    const theme = result?.theme
    if (theme !== 'light' && theme !== 'dark') return
    nativeSystemTheme = theme
    resyncWithSystem()
  }
  const plugin = isOHOS ? 'ohos-player' : 'android-player'
  // HarmonyOS has no plugin-listener bridge: native updates arrive through a
  // Tauri Channel, the same transport as playback state.
  const subscribeNativeTheme = async (): Promise<() => void> => {
    if (isOHOS) {
      const channel = new Channel<SystemThemeResult>()
      channel.onmessage = applyNativeTheme
      await invoke('plugin:ohos-player|observe_system_theme', {handler: channel})
      return () => {
        channel.onmessage = () => undefined
      }
    }
    const listener = await addPluginListener<SystemThemeResult>('android-player', 'system-theme', applyNativeTheme)
    return () => {
      void listener.unregister().catch(() => undefined)
    }
  }
  let stopNativeTheme: () => void = () => undefined
  const listening = subscribeNativeTheme().then(stop => {
    stopNativeTheme = stop
  }, () => undefined)
  void listening
    .then(() => invoke<SystemThemeResult>(`plugin:${plugin}|control`, {action: 'systemTheme'}))
    .then(result => {
      if (!nativeSystemTheme) applyNativeTheme(result)
    })
    .catch(() => undefined)
  import.meta.hot?.dispose(() => stopNativeTheme())
} else if (systemThemeSupported()) {
  const query = systemQuery()
  if (query) subscribeMediaQuery(query, resyncWithSystem)
}
