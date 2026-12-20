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
