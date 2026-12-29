import {Clock3} from '../../shared/icons'
import {useSleepLabel} from './useSleepLabel'

export function SleepBadge({label, inline, onOpen}: {readonly label: string; readonly inline?: boolean; readonly onOpen?: () => void}) {
  if (inline)
    return (
      <span className="visual-sleep-status">
        <Clock3 size={13} aria-hidden="true" />
        {label}
      </span>
    )
  const content = (
    <span>
      <Clock3 size={14} aria-hidden="true" />
      {label}
    </span>
  )
  return onOpen ? (
    <button type="button" className="lyrics-sleep-status" onClick={onOpen} aria-label={`定时暂停 · ${label}`}>
      {content}
    </button>
  ) : (
    <span className="lyrics-sleep-status">{content}</span>
  )
}

export function SleepStatus({onOpen, inline}: {readonly onOpen?: () => void; readonly inline?: boolean}) {
  const label = useSleepLabel()
  if (!label) return onOpen ? <span className="lyrics-topbar-status">正在播放</span> : null
  if (inline || onOpen) return <SleepBadge label={label} inline={inline} onOpen={onOpen} />
  return (
    <span className="large-sleep-status">
      <Clock3 size={15} />
      {label}
    </span>
  )
}
