import {useState, type PointerEvent} from 'react'
import {Captions} from '../../shared/icons'
import type {SubtitleMode} from '../../services/subtitlePreference'

const modes = [
  {value: 'subtitles', short: '字幕', label: '字幕优先'},
  {value: 'lyrics', short: '歌词', label: '歌词优先'},
  {value: 'off', short: '关闭', label: '关闭'}
] as const

function indexAt(event: PointerEvent<HTMLDivElement>) {
  const {left, width} = event.currentTarget.getBoundingClientRect()
  return Math.max(0, Math.min(2, Math.floor(((event.clientX - left) * 3) / width)))
}

export function SubtitleModeSetting({mode, onChange}: {readonly mode: SubtitleMode; readonly onChange: (mode: SubtitleMode) => void}) {
  const [preview, setPreview] = useState<number>()
  const selected = preview ?? modes.findIndex(item => item.value === mode)
  return (
    <div className="subtitle-mode-row">
      <Captions size={18} aria-hidden="true" />
      <span>{modes[selected].label}</span>
      <div
        className="subtitle-mode-slider"
        role="group"
        aria-label="视频字幕"
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          setPreview(indexAt(event))
        }}
        onPointerMove={event => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) setPreview(indexAt(event))
        }}
        onPointerUp={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
          setPreview(undefined)
          onChange(modes[indexAt(event)].value)
        }}
        onLostPointerCapture={() => setPreview(undefined)}
        onPointerCancel={() => setPreview(undefined)}
      >
        <i aria-hidden="true" style={{transform: `translateX(${selected * 100}%)`}} />
        {modes.map(({value, short, label}, index) => (
          <button
            key={value}
            type="button"
            data-focus={`subtitle-mode-${value}`}
            aria-label={label}
            aria-pressed={mode === value}
            data-selected={selected === index}
            onKeyDown={event => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
              event.preventDefault()
              event.stopPropagation()
              const next = (selected + (event.key === 'ArrowRight' ? 1 : -1) + modes.length) % modes.length
              onChange(modes[next].value)
              event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus()
            }}
            onClick={() => onChange(value)}
          >
            {short}
          </button>
        ))}
      </div>
    </div>
  )
}
