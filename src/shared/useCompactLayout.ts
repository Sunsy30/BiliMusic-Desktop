import {useEffect, useState} from 'react'
import {isLargeScreen} from '../services/platform'
import {subscribeMediaQuery} from './subscribeMediaQuery'

export const COMPACT_LAYOUT_QUERY = '(max-width: 960px)'

export function compactLayoutMatches(matches: boolean, largeScreen = isLargeScreen) {
  return !largeScreen && matches
}

/** Snapshot of the same viewport compact decision used by App.tsx. */
export function currentCompactLayout(): boolean {
  if (isLargeScreen || typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') return compactLayoutMatches(window.matchMedia(COMPACT_LAYOUT_QUERY).matches)
  return window.innerWidth <= 960
}

export function useCompactLayout() {
  const [matches, setMatches] = useState(() => currentCompactLayout())
  useEffect(() => {
    if (isLargeScreen || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(COMPACT_LAYOUT_QUERY)
    const update = () => setMatches(compactLayoutMatches(query.matches))
    const unsubscribe = subscribeMediaQuery(query, update)
    update()
    return unsubscribe
  }, [])
  return matches
}

export function useTabletWidth() {
  return useLayoutWidth('(min-width: 640px)')
}

function useLayoutWidth(media: string, enabled = true) {
  const [matches, setMatches] = useState(() => enabled && window.matchMedia(media).matches)
  useEffect(() => {
    if (!enabled) return
    const query = window.matchMedia(media)
    const update = () => setMatches(query.matches)
    const unsubscribe = subscribeMediaQuery(query, update)
    update()
    return unsubscribe
  }, [media, enabled])
  return enabled && matches
}
