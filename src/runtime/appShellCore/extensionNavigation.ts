import {useEffect, useLayoutEffect, useRef} from 'react'
import type {SeasonSummary} from '../../domain/bilibili'
import {EXTENSION_NAVIGATION} from '../../features/plugins/workspace'

export type ExtensionNavigationTarget = {readonly kind: 'search'; readonly query: string} | {readonly kind: 'playlist'; readonly id: string} | {readonly kind: 'collection'; readonly collection: SeasonSummary} | {readonly kind: 'account'}

export type ExtensionNavigationHandlers = {
  readonly onSearch: (query: string) => void
  readonly onPlaylist: (id: string) => void
  readonly onCollection: (collection: SeasonSummary) => void
  readonly onAccount: () => void
}

export function dispatchExtensionNavigationTarget(target: ExtensionNavigationTarget | null | undefined, handlers: ExtensionNavigationHandlers): boolean {
  if (!target || typeof target !== 'object') return false
  switch (target.kind) {
    case 'search':
      handlers.onSearch(target.query)
      return true
    case 'playlist':
      handlers.onPlaylist(target.id)
      return true
    case 'collection':
      handlers.onCollection(target.collection)
      return true
    case 'account':
      handlers.onAccount()
      return true
    default:
      return false
  }
}

/**
 * Shared headless listener for plugin `workspace.open` / `workspace.showActions`
 * navigation events across standard and large-screen shells.
 */
export function useExtensionNavigation(handlers: ExtensionNavigationHandlers): void {
  const latest = useRef(handlers)
  useLayoutEffect(() => {
    latest.current = handlers
  })
  useEffect(() => {
    const handle = (event: Event) => {
      const target = (event as CustomEvent<ExtensionNavigationTarget>).detail
      dispatchExtensionNavigationTarget(target, latest.current)
    }
    window.addEventListener(EXTENSION_NAVIGATION, handle)
    return () => window.removeEventListener(EXTENSION_NAVIGATION, handle)
  }, [])
}
