import {desktopAvailable, desktopOutput} from './desktopOutput'
import {observeListeningSeek} from './listeningSeek'
import {isLocalTrackId} from '../../domain/track'
import {invoke} from '@tauri-apps/api/core'
import {isMobile} from '../../services/platform'
import {inDesktopShell} from '../../services/desktopApi'
import {randomUuid} from '../../shared/randomUuid'
import {playbackClock, usePlayerStore} from './playerStore'

export function startListeningStatistics() {
  if (!inDesktopShell || isMobile) return
  if (!desktopAvailable) return pageStatistics()
  let dispose: ReturnType<typeof pageStatistics>
  function select() {
    dispose?.()
    dispose = desktopOutput ? undefined : pageStatistics()
  }
  select()
  window.addEventListener('bilimusic-desktop-owner', select)
  return () => {
    window.removeEventListener('bilimusic-desktop-owner', select)
    dispose?.()
  }
}
function pageStatistics() {
  let sessionId = randomUuid()
  if (!sessionId) return
  let scope: string | undefined,
    generation = 0,
    last = performance.now(),
    current = usePlayerStore.getState(),
    seconds = 0,
    position = playbackClock()
  const loadScope = async () => {
    const gen = ++generation
    const value = await invoke<string>('account_session')
    if (gen === generation) scope = value
  }
  void loadScope().catch(() => undefined)
  const flush = () => {
    const id = current.current?.id,
      value = seconds,
      expected = scope
    seconds = 0
    if (id && !isLocalTrackId(id) && value > 0 && expected !== undefined && sessionId) void invoke('listening_record', {scope: expected, trackId: id, seconds: Math.min(300, value), observedAt: Date.now(), sessionId}).catch(() => undefined)
  }
  const tick = () => {
    const now = performance.now(),
      nextPosition = playbackClock()
    if (current.status === 'playing') {
      const elapsed = (now - last) / 1000
      const advanced = (nextPosition - position) / current.rate
      if (advanced >= 0 && advanced <= elapsed + 0.5) seconds += Math.min(elapsed, advanced)
    }
    last = now
    position = nextPosition
  }
  const stopSeeking = observeListeningSeek(target => {
    tick()
    flush()
    position = target
  })
  const unsubscribe = usePlayerStore.subscribe(next => {
    if (next.current?.id !== current.current?.id || next.status !== current.status || next.rate !== current.rate) {
      tick()
      flush()
      if (next.current?.id !== current.current?.id || next.status === 'resolving') {
        sessionId = randomUuid()
      }
      current = next
      last = performance.now()
      position = playbackClock()
    }
  })
  const timer = window.setInterval(() => {
    tick()
    if (seconds >= 15) flush()
  }, 1000)
  const accountChanged = () => {
    void loadScope().catch(() => undefined)
  }
  const pageHidden = () => {
    tick()
    flush()
  }
  const accountChanging = () => {
    generation++
    seconds = 0
    scope = undefined
    last = performance.now()
    position = playbackClock()
  }
  window.addEventListener('bilimusic-account-changed', accountChanged)
  window.addEventListener('pagehide', pageHidden)
  window.addEventListener('bilimusic-account-changing', accountChanging)
  return () => {
    stopSeeking()
    unsubscribe()
    window.clearInterval(timer)
    window.removeEventListener('bilimusic-account-changed', accountChanged)
    window.removeEventListener('pagehide', pageHidden)
    window.removeEventListener('bilimusic-account-changing', accountChanging)
    pageHidden()
    accountChanging()
  }
}
