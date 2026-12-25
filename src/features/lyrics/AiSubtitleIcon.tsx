import {Check, LoaderCircle, Minus} from '../../shared/icons'

export function AiSubtitleIcon({active, busy = false, manual = false}: {readonly active: boolean; readonly busy?: boolean; readonly manual?: boolean}) {
  const Status = active ? Check : Minus
  return (
    <span className="ai-subtitle-icon" data-enabled={active} aria-hidden="true">
      <span>{manual ? '字' : 'AI'}</span>
      <i>{busy ? <LoaderCircle className="spin" /> : <Status />}</i>
    </span>
  )
}
