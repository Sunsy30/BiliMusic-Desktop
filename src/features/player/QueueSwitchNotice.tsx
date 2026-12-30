import {useEffect, useLayoutEffect, useRef} from 'react'
import {createPortal} from 'react-dom'
import {ListMusic} from '../../shared/icons'
import {PanelTransition} from '../../shared/PanelTransition'
import {dismissQueueFeedback} from './playerShell'
import {usePlayerStore} from './playerStore'
import './queue-switch-notice.css'

// A switch belongs to the player session, even when a queue sheet covers the dock.
export function QueueSwitchNotice({playerOpen, hidden = false}: {readonly playerOpen: boolean; readonly hidden?: boolean}) {
  const notice = useRef<HTMLDivElement>(null)
  const feedback = usePlayerStore(state => state.queueFeedback)
  const serial = feedback?.serial
  useEffect(() => {
    if (serial === undefined) return
    const timer = window.setTimeout(() => dismissQueueFeedback(serial), 2400)
    return () => window.clearTimeout(timer)
  }, [serial])

  // Keep the original position above the controls, but escape their stacking
  // context and inert subtree while the queue is open.
  useLayoutEffect(() => {
    const element = notice.current
    if (!element || hidden || serial === undefined) return
    const dock = (playerOpen && document.querySelector('[data-queue-notice-dock]')) || document.querySelector('.app-shell > .player-dock, .large-shell > .large-dock')
    const place = () => {
      const rect = dock?.getBoundingClientRect()
      if (rect && rect.height && rect.top > element.offsetHeight + 12 && rect.top <= window.innerHeight) {
        element.style.bottom = `${window.innerHeight - rect.top + 12}px`
        element.style.left = `${rect.left + rect.width / 2}px`
      } else {
        element.style.removeProperty('bottom')
        element.style.removeProperty('left')
      }
    }
    place()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : undefined
    if (dock) observer?.observe(dock)
    window.addEventListener('resize', place)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [serial, playerOpen, hidden])

  return createPortal(
    <PanelTransition>
      {!hidden && feedback && (
        <div ref={notice} className="queue-switch-notice" role="status" aria-atomic="true">
          <ListMusic size={15} />
          <span>{feedback.title ? `已切换到 ${feedback.title}` : '已切换播放队列'}</span>
        </div>
      )}
    </PanelTransition>,
    document.body
  )
}
