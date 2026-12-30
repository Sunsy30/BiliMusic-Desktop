import {useEffect, useRef, useState} from 'react'
import {RangeControl} from '../../shared/RangeControl'
import {Volume2, VolumeX} from '../../shared/icons'
import {usePlayerStore} from './playerStore'

export function CompactVolumeControl() {
  const volume = usePlayerStore(state => state.volume)
  const muted = usePlayerStore(state => state.muted)
  const setVolume = usePlayerStore(state => state.setVolume)
  const displayVolume = muted ? 0 : volume
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const percent = Math.round(Math.max(0, Math.min(1, displayVolume)) * 100)
  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      trigger.current?.focus({preventScroll: true})
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', key)
    }
  }, [open])
  return (
    <div ref={root} className="compact-volume" data-visual-control="volume" data-visual-binding="volume">
      <button ref={trigger} type="button" className="ui-btn ui-btn-ghost compact-volume-toggle" aria-label={`音量 ${percent}%`} aria-expanded={open} data-focus="compact:volume" onClick={() => setOpen(value => !value)}>
        {muted ? <VolumeX size={18} aria-hidden="true" /> : <Volume2 size={18} aria-hidden="true" />}
      </button>
      {open && (
        <div className="compact-volume-panel" role="group" aria-label="紧凑播放页音量">
          <RangeControl aria-label="音量" min={0} max={1} step={0.01} value={displayVolume} onChange={event => setVolume(Number(event.target.value))} />
          <small>{percent}%</small>
        </div>
      )}
    </div>
  )
}
