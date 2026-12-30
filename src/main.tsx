import './shared/runtimeCompatibility'
import {retryOnceUnlessBiliPaused} from './services/biliRequestStatus'
import './styles/components/content-visibility.css'
import {installAuxiliaryIconTheme} from './services/extensionIconTheme'
import {installTextScale} from './services/textScale'
import {installListDivider} from './services/listDivider'
import {RecoveryShell} from './runtime/RecoveryShell'
import {clearExtensionThemeBootCache, fetchStartupBootStatus, resetExtensionThemeStorage, resolveBootMode} from './runtime/recovery'
import {StrictMode, useEffect, type ReactNode} from 'react'
import {installStartupDiagnostics} from './services/diagnostics'
import {createRoot} from 'react-dom/client'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {isAndroid, isIOS, isOHOS, isMobile} from './services/platform'
import {installOHOSWindowInsets} from './services/immersiveWindow'
import {primeOHOSBundleName} from './services/ohosBundleName'
import {installOverlayBack} from './shared/overlayStack'
import {installMobileKeyboard} from './shared/mobileKeyboard'
import {installMobileGestures} from './shared/mobileGestures'
import {ViewportProvider} from './shared/ViewportProvider'
import './styles/global.css'
import './styles/theme.css'
import './styles/safe-area.css'
import './styles/mobile.css'
import './styles/immersive.css'
import './styles/comments.css'
import './features/video/video-description.css'

document.documentElement.dataset.platform = isOHOS ? 'ohos' : isIOS ? 'ios' : isAndroid ? 'android' : 'desktop'
document.documentElement.dataset.layout = isMobile ? 'mobile' : 'desktop'
installMobileGestures()
installListDivider()
installMobileKeyboard()
installOverlayBack()
if (isOHOS) primeOHOSBundleName()
const windowLayoutReady = isOHOS ? installOHOSWindowInsets() : undefined

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: retryOnceUnlessBiliPaused,
      refetchOnWindowFocus: false
    }
  }
})

const floatingMode = new URLSearchParams(location.search).get('window')
const floating = !isMobile && (floatingMode === 'lyrics' || floatingMode === 'lyrics-unlock')
const pluginLyrics = !isMobile && floatingMode === 'plugin-lyrics'
const tray = !isMobile && floatingMode === 'tray'
if (tray) {
  document.documentElement.dataset.auxWindow = 'tray'
  document.getElementById('app-bootstrap')?.remove()
}
if (pluginLyrics) document.getElementById('app-bootstrap')?.remove()
const diagnoseReady = !floating && !pluginLyrics && !tray ? installStartupDiagnostics() : undefined
function DiagnosticBoot() {
  useEffect(() => {
    diagnoseReady?.()
  }, [])
  return null
}
const stopTextScale = installTextScale()
import.meta.hot?.dispose(stopTextScale)
let stopRuntime: (() => void) | undefined
let stopAuxiliaryIcons: (() => void) | undefined
let stopTimelineConsole: (() => void) | undefined
if (import.meta.env.DEV) {
  void import('./services/operationTimelineConsole').then(module => {
    stopTimelineConsole = module.installOperationTimelineConsole()
    return stopTimelineConsole
  })
}
import.meta.hot?.dispose(() => {
  stopAuxiliaryIcons?.()
  stopRuntime?.()
  stopTimelineConsole?.()
})

async function mount() {
  const auxiliaryWindow = floating || pluginLyrics || tray
  const status = auxiliaryWindow ? undefined : await fetchStartupBootStatus()
  const mode = resolveBootMode({search: auxiliaryWindow ? '' : location.search, auxiliaryWindow, status})
  if (mode === 'recovery' && status) {
    resetExtensionThemeStorage()
    document.getElementById('app-bootstrap')?.remove()
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <RecoveryShell status={status} />
      </StrictMode>
    )
    return
  }
  if (status?.safeMode) clearExtensionThemeBootCache()
  stopAuxiliaryIcons = mode === 'background' ? installAuxiliaryIconTheme() : undefined
  let windowContent: ReactNode
  if (mode === 'background') {
    const {installAccountQueryScope} = await import('./services/queryKeys')
    stopRuntime = installAccountQueryScope(queryClient)
    if (tray) {
      const {TrayPlayer} = await import('./features/player/TrayPlayer')
      windowContent = <TrayPlayer />
    } else if (floatingMode === 'lyrics-unlock') {
      const {FloatingLyricsUnlockWindow} = await import('./features/lyrics/FloatingLyricsUnlockWindow')
      windowContent = <FloatingLyricsUnlockWindow />
    } else {
      const {FloatingLyricsWindow, PluginLyricsWindow} = await import('./features/lyrics/FloatingLyricsWindow')
      windowContent = pluginLyrics ? <PluginLyricsWindow /> : <FloatingLyricsWindow />
    }
  } else {
    const [{PageBackdrop}, {PageThemeBackdrop}, {SubtitleController}, {App}, {installMainWindowRuntime}, {installNavigationVisualRuntime}] = await Promise.all([
      import('./shared/MobilePage'),
      import('./features/plugins/ThemeBackdrop'),
      import('./features/lyrics/useBiliSubtitles'),
      import('./app/App'),
      import('./app/mainWindowRuntime'),
      import('./features/motion/navigationRuntime')
    ])
    const visualNavigationRuntime = installNavigationVisualRuntime()
    import.meta.hot?.dispose(visualNavigationRuntime.stop)
    stopRuntime = installMainWindowRuntime(queryClient)
    windowContent = (
      <>
        <SubtitleController />
        <PageBackdrop.Provider value={<PageThemeBackdrop />}>
          <App />
        </PageBackdrop.Provider>
        <DiagnosticBoot />
      </>
    )
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ViewportProvider>
        <QueryClientProvider client={queryClient}>{windowContent}</QueryClientProvider>
      </ViewportProvider>
    </StrictMode>
  )
}

if (windowLayoutReady) void windowLayoutReady.then(() => void mount())
else void mount()

import './styles/collections.css'
import './shared/video-result.css'
import './shared/actionable-error-banner.css'
import './styles/downloads.css'

import './styles/mobile-pages.css'

import './styles/media-features.css'

import './styles/queue.css'
import './styles/playlist-import.css'

import './styles/recommendations.css'
import './styles/mini-player.css'
import './styles/playback-cache.css'
import './styles/search-suggestions.css'
import './styles/editor-polish.css'

import './styles/list-toolbar.css'

import './styles/interaction-motion.css'
import './styles/visual-motion.css'
import './styles/tablet.css'
import './styles/controls.css'
import './styles/components/time-stepper.css'
import './features/chapters/chapters.css'
import './features/comments/chapterEditor.css'

import './features/settings/diagnostics.css'

// Reserve the desktop window controls' space after applying the page layouts.
import './styles/desktop-titlebar.css'
import './styles/extension-theme.css'
import './styles/theme-material.css'
import './styles/material-roles.css'
import './styles/visual-composition.css'

import './shared/viewport.css'
