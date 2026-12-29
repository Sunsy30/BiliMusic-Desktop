import {useEffect, useState} from 'react'
import {formatDuration} from '../../shared/time'
import {usePlayerStore} from './playerStore'

export function useSleepLabel(visible = true) {
  const {deadline, afterTrack} = usePlayerStore(state => state.sleep)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!visible || !deadline) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [visible, deadline])
  if (afterTrack) return '播完暂停'
  return deadline > 0 ? formatDuration(Math.max(0, Math.ceil((deadline - now) / 1000))) : ''
}
