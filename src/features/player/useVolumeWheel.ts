import {useCallback} from 'react'
import {usePlayerStore} from './playerStore'
import {stepVolumeFromWheel} from './volumeWheel'

export function useVolumeWheel() {
  return useCallback((element: GlobalEventHandlers | null) => {
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return
      const {volume, setVolume} = usePlayerStore.getState()
      const next = stepVolumeFromWheel(volume, event.deltaY)
      if (next === null) return
      event.preventDefault()
      if (next !== volume) setVolume(next)
    }
    // A native, non-passive listener can cancel Chromium's default scrolling.
    element.addEventListener('wheel', onWheel, {passive: false})
    return () => element.removeEventListener('wheel', onWheel)
  }, [])
}
