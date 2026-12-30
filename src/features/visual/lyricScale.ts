import {useSyncExternalStore} from 'react'
import {getVisualComposition, resolveVisualLyricScale, subscribeVisualComposition} from './composition'
import {getVisualSelection, subscribeVisualSelection} from './host'

/** Subscribe to the host selection and composition stores so rendered lyrics
 * follow the same scoped public parameter as the editor preview. */
export function useVisualLyricScale(): number {
  const snapshot = useSyncExternalStore(subscribeVisualSelection, getVisualSelection, getVisualSelection)
  const composition = useSyncExternalStore(subscribeVisualComposition, getVisualComposition, getVisualComposition)
  return resolveVisualLyricScale(snapshot, composition)
}

/** Resolve lyric line font-size with Safari 13.0 (`min`/`max`) and Chrome 66
 * (`px`) fallbacks when CSS `clamp()` is unavailable. */
export function lyricLineFontSize(scale: number, mobile: boolean, compact: boolean): string | undefined {
  if (scale <= 1) return undefined
  if (mobile && compact) return `calc(19px * ${scale})`
  const maxPx = mobile ? 29 : 30
  const max = `${maxPx}px`
  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
    if (CSS.supports('font-size', 'clamp(1px, 1vw, 2px)')) return `calc(clamp(20px, 2.3vw, ${max}) * ${scale})`
    if (CSS.supports('font-size', 'min(max(1px, 1vw), 2px)')) return `calc(min(max(20px, 2.3vw), ${max}) * ${scale})`
  }
  const viewportWidth = typeof window === 'undefined' ? 0 : window.innerWidth
  const basePx = viewportWidth > 0 ? Math.max(20, Math.min(maxPx, viewportWidth * 0.023)) : 20
  return `${Number((basePx * scale).toFixed(2))}px`
}
