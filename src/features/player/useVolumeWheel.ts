import {useCallback} from 'react'
import {usePlayerStore} from './playerStore'
import {stepVolumeFromWheel} from './volumeWheel'

export function useVolumeWheel() {
  return useCallback((element: GlobalEventHandlers | null) => {
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return
      const {volume, muted, setVolume} = usePlayerStore.getState()
      const effective = muted ? 0 : volume
      const next = stepVolumeFromWheel(effective, event.deltaY)
      if (next === null) return
      event.preventDefault()
      if (next !== effective) setVolume(next)
    }
    // A native, non-passive listener can cancel Chromium's default scrolling.
    element.addEventListener('wheel', onWheel, {passive: false})
    return () => element.removeEventListener('wheel', onWheel)
  }, [])
}
