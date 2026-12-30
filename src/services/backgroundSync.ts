import {firstHostDocument, rustDocument} from '../shared/documentSession'
import {isIOS} from './platform'
import {accountQueryKey} from './queryKeys'
import {usePlaylistImport} from './playlistImport'
import {invoke} from '@tauri-apps/api/core'
import type {QueryClient} from '@tanstack/react-query'
import type {SyncOutcome} from './sync'
import {accountEpoch} from './accountScope'
import {clearSyncAttention, reportSyncOutcome, reportSyncError} from './syncAttention'

type Hint = 'tick' | 'data' | 'foreground' | 'online' | 'statistics' | 'configured'
type Report = {
  library?: SyncOutcome
  libraryError?: string
  statistics: boolean
  statisticsError?: string
  nextDueMs?: number | null
}

const HINT_PRIORITY: Record<Hint, number> = {
  tick: 0,
  foreground: 1,
  online: 2,
  statistics: 3,
  data: 4,
  configured: 5
}
const MIN_WAKE_DELAY_MS = 1_000
const MAX_WAKE_DELAY_MS = 24 * 60 * 60 * 1_000

function isRedundantInFlightHint(hint: Hint, activeHint: Hint | null): boolean {
  if (hint === 'tick') return true
  if (hint === 'foreground') return activeHint === 'configured' || activeHint === 'foreground'
  if (hint === 'online') return activeHint === 'configured' || activeHint === 'online'
  return false
}

function mergePendingHint(current: Hint | null, incoming: Hint): Hint {
  if (!current || HINT_PRIORITY[incoming] > HINT_PRIORITY[current]) return incoming
  return current
}

// Event-driven lifecycle bridge with single-flight coalescing and zero idle polling.
// Rust owns cadence, dirty deadlines, backoff and both domains, returning `nextDueMs`
// only when a future single-shot wake is actually needed.
export function startBackgroundSync(client: QueryClient, onLibrary: (outcome: SyncOutcome, epoch: number) => Promise<void> = async () => {}) {
  let stopped = false,
    switching = false,
    wakeTimer: number | null = null,
    inFlightEpoch: number | null = null,
    inFlightHint: Hint | null = null,
    pendingHint: Hint | null = null
  const stale = (epoch: number) => stopped || switching || epoch !== accountEpoch()
  const clearWake = () => {
    if (wakeTimer !== null) {
      window.clearTimeout(wakeTimer)
      wakeTimer = null
    }
  }
  const scheduleWake = (delayMs: number | null | undefined) => {
    clearWake()
    if (stopped || switching || document.hidden) return
    if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) return
    const clamped = Math.min(Math.max(Math.ceil(delayMs), MIN_WAKE_DELAY_MS), MAX_WAKE_DELAY_MS)
    wakeTimer = window.setTimeout(() => {
      wakeTimer = null
      void run('tick')
    }, clamped)
  }
  const applyLibrary = async (library: SyncOutcome, epoch: number) => {
    reportSyncOutcome(library)
    await onLibrary(library, epoch)
    if (stale(epoch)) return
    window.dispatchEvent(new Event('bilimusic-library-synced'))
    await client.invalidateQueries({queryKey: accountQueryKey('sync-status')})
    if (stale(epoch) || library.conflicts.length) return
    const partial = library.importError || library.visibilityError || library.chaptersError || library.favoriteOrderError
    window.dispatchEvent(new CustomEvent('bilimusic-sync-status', {detail: partial ? '部分资料待同步' : ''}))
  }
  const applyReport = async (report: Report, epoch: number) => {
    if (report.statistics || report.statisticsError) await client.invalidateQueries({queryKey: accountQueryKey('listening-statistics')})
    if (stale(epoch)) return
    if (report.statistics) reportSyncError('statistics', false)
    if (report.statisticsError) reportSyncError('statistics', true, report.statisticsError)
    if (report.library) {
      await applyLibrary(report.library, epoch)
      if (stale(epoch)) return
    }
    if (report.libraryError) {
      reportSyncError('library', true, report.libraryError)
      window.dispatchEvent(new CustomEvent('bilimusic-sync-status', {detail: '同步暂未完成，请到设置中查看或手动重试'}))
      await client.invalidateQueries({queryKey: accountQueryKey('sync-status')})
      if (stale(epoch)) return
    }
    scheduleWake(report.nextDueMs)
  }
  const finishFlight = (epoch: number) => {
    const isCurrentFlight = inFlightEpoch === epoch
    if (isCurrentFlight) {
      inFlightEpoch = null
      inFlightHint = null
    }
    if (stopped || switching) return
    if (epoch !== accountEpoch()) {
      if (inFlightEpoch !== accountEpoch()) {
        pendingHint = null
        void run('foreground')
      }
      return
    }
    if (isCurrentFlight && !document.hidden && pendingHint) {
      const next = pendingHint
      pendingHint = null
      void run(next)
    }
  }
  const run = async (hint: Hint) => {
    if (stopped || switching || document.hidden) return
    const epoch = accountEpoch()
    if (inFlightEpoch === epoch) {
      if (!isRedundantInFlightHint(hint, inFlightHint)) pendingHint = mergePendingHint(pendingHint, hint)
      return
    }
    clearWake()
    inFlightEpoch = epoch
    inFlightHint = hint
    try {
      const report = await invoke<Report>('sync_background', {hint, bulkImport: ['matching', 'saving', 'waiting'].includes(usePlaylistImport.getState().job?.state || '')})
      if (!stale(epoch)) await applyReport(report, epoch)
    } catch (error) {
      clearWake()
      if (!stale(epoch)) reportSyncError('library', true, error)
      // No retry loop here. The next real lifecycle event reaches the Rust policy.
    } finally {
      finishFlight(epoch)
    }
  }
  const changing = () => {
    switching = true
    pendingHint = null
    clearWake()
    clearSyncAttention()
  }
  const changed = () => {
    switching = false
    pendingHint = null
    clearWake()
    void run('configured')
  }
  const configured = () => void run('configured')
  const statistics = () => void run('statistics')
  const data = () => void run('data')
  const online = () => void run('online')
  const visibility = () => {
    if (document.hidden) clearWake()
    else void run('foreground')
  }
  window.addEventListener('bilimusic-account-changing', changing)
  window.addEventListener('bilimusic-account-changed', changed)
  window.addEventListener('bilimusic-sync-configured', configured)
  window.addEventListener('bilimusic-statistics-sync-requested', statistics)
  window.addEventListener('bilimusic-data-changed', data)
  window.addEventListener('online', online)
  document.addEventListener('visibilitychange', visibility)
  // A new app session retries a prior conflict/auth block once, preserving backoff and rate limits.
  if (isIOS || rustDocument()) {
    const epoch = accountEpoch()
    void firstHostDocument().then(first => {
      if (stale(epoch)) return undefined
      return run(first ? 'configured' : 'foreground')
    })
  } else void run('configured')
  return () => {
    stopped = true
    pendingHint = null
    clearWake()
    window.removeEventListener('bilimusic-account-changing', changing)
    window.removeEventListener('bilimusic-account-changed', changed)
    window.removeEventListener('bilimusic-sync-configured', configured)
    window.removeEventListener('bilimusic-statistics-sync-requested', statistics)
    window.removeEventListener('bilimusic-data-changed', data)
    window.removeEventListener('online', online)
    document.removeEventListener('visibilitychange', visibility)
  }
}
