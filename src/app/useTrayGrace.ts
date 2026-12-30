import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {audioCommand, backgroundScope, desktopAvailable} from '../features/player/desktopOutput'
import {accountEpoch} from '../services/accountScope'
import {usePluginStore} from '../services/pluginRegistry'
import {sameOwner, sameViewOwner, saveForeground, type Checkpoint} from '../runtime/backgroundHandoff'
import {trayGrace} from '../runtime/trayGrace'

const currentDocument = () => (window as Window & {__BM_DOCUMENT__?: string}).__BM_DOCUMENT__

export function useTrayGrace(ready: boolean, route: string, search: string | (() => string), scroll: () => HTMLElement | null | undefined, isInteractive?: () => boolean) {
  const [saved, setSaved] = useState<Checkpoint>()
  const read = useRef<() => Checkpoint | undefined>(() => undefined)
  const last = useRef<Checkpoint | undefined>(undefined)
  const parked = !!saved && ready && sameOwner(saved, backgroundScope())
  if (saved && !parked) setSaved(undefined)
  useLayoutEffect(() => {
    read.current = () => {
      const scope = backgroundScope()
      const stage = scroll()
      if (!scope || !ready || !stage) return
      return saveForeground(scope, {
        route,
        search: typeof search === 'function' ? search() : search,
        anchor: stage.scrollTop,
        interactive: Boolean(isInteractive?.()) || !!document.querySelector('[aria-modal="true"]:not([aria-hidden="true"]),dialog[open],[role="menu"],[contenteditable="true"]:focus,textarea:focus,input:focus'),
        // External playlist import and batch downloads now execute as Rust
        // SQLite-backed background jobs, so a collapsed background job does
        // not require pinning the foreground WebView during tray handoff.
        editing: false,
        video: !!(document.pictureInPictureElement || document.querySelector('video')),
        plugin: !!usePluginStore.getState().permissionConsent || !!document.querySelector('iframe')
      })
    }
    if (parked) last.current = saved
    else {
      const prior = last.current
      last.current = undefined
      if (prior && sameViewOwner(prior, {epoch: accountEpoch(), document: currentDocument(), route})) {
        const stage = scroll()
        if (stage) stage.scrollTop = prior.anchor
      }
    }
  })
  useEffect(() => {
    if (parked) window.dispatchEvent(new Event('memorypressure'))
  }, [parked])
  useEffect(() => {
    if (!desktopAvailable) return
    const {wake, hide} = trayGrace(
      () => read.current(),
      ticket => audioCommand<boolean>({action: 'parkView', ...ticket}),
      setSaved
    )
    const close = (e: Event) => hide((e as CustomEvent<number>).detail)
    const visible = () => {
      if (!document.hidden) wake()
    }
    const events = ['focus', 'bm-main-recall', 'bilimusic-account-changing', 'bilimusic-desktop-owner', 'pagehide', 'bm-document-ready']
    window.addEventListener('bm-main-tray', close)
    document.addEventListener('visibilitychange', visible)
    for (const e of events) window.addEventListener(e, wake)
    return () => {
      window.removeEventListener('bm-main-tray', close)
      document.removeEventListener('visibilitychange', visible)
      for (const e of events) window.removeEventListener(e, wake)
      wake()
    }
  }, [])
  return parked
}
