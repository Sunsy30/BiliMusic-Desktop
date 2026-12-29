import {invoke} from '@tauri-apps/api/core'
import {listen} from '../shared/documentEvents'
import {create} from 'zustand'
import {validateIconThemeDocument, type IconThemeDocument} from '../../packages/plugin-sdk/theme.mjs'

export type IconThemeSelection = {plugin: string; id: string}
export type IconThemeSource = IconThemeSelection & {version: string}
export const ICON_THEME_CHANGED = 'extension-icon-theme-changed'

export function iconThemeKey(selection: IconThemeSelection | null | undefined) {
  return selection ? `${selection.plugin}:${selection.id}` : ''
}

export const useExtensionIconTheme = create<{document?: IconThemeDocument}>(() => ({}))

export async function readExtensionIconTheme({plugin, id, version}: IconThemeSource, preview = false) {
  return validateIconThemeDocument(await invoke('extension_icon_theme', {pluginId: plugin, themeId: id, version, preview}))
}

export function createExtensionIconTheme() {
  let revision = 0
  let applied: IconThemeSource | undefined

  return {
    refresh(source?: IconThemeSource) {
      const request = ++revision
      if (!source || applied?.version !== source.version || iconThemeKey(applied) !== iconThemeKey(source)) {
        useExtensionIconTheme.setState({document: undefined})
        applied = undefined
      }
      if (!source) return
      void readExtensionIconTheme(source).then(
        document => {
          if (request !== revision) return
          applied = source
          useExtensionIconTheme.setState({document})
        },
        () => {
          if (request !== revision) return
          applied = undefined
          useExtensionIconTheme.setState({document: undefined})
        }
      )
    }
  }
}

export function installAuxiliaryIconTheme() {
  let stop: (() => void) | undefined
  const sync = () => {
    if ((window as Window & {__BM_PANEL_HIDDEN__?: boolean}).__BM_PANEL_HIDDEN__) {
      stop?.()
      stop = undefined
    } else {
      stop ??= subscribeAuxiliaryIconTheme()
    }
  }
  sync()
  window.addEventListener('bm-panel-visibility', sync)
  return () => {
    window.removeEventListener('bm-panel-visibility', sync)
    stop?.()
  }
}

function subscribeAuxiliaryIconTheme() {
  let revision = 0
  let stopped = false
  const refresh = () => {
    if (stopped) return
    const request = ++revision
    void invoke('extension_current_icon_theme')
      .then(document => (document == null ? undefined : validateIconThemeDocument(document)))
      .catch(() => undefined)
      .then(document => {
        if (!stopped && request === revision) useExtensionIconTheme.setState({document})
      })
  }
  const listener = listen(ICON_THEME_CHANGED, refresh)
  void listener.then(refresh, refresh)
  document.addEventListener('visibilitychange', refresh)
  return () => {
    stopped = true
    document.removeEventListener('visibilitychange', refresh)
    void listener.then(
      stop => stop(),
      () => undefined
    )
  }
}
