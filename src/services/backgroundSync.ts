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
type Report = {library?: SyncOutcome; libraryError?: string; statistics: boolean; statisticsError?: string}

// Lifecycle bridge only. Rust owns cadence, dirty deadlines, backoff and both domains.
export function startBackgroundSync(client: QueryClient, onLibrary: (outcome: SyncOutcome, epoch: number) => Promise<void> = async () => {}) {
  let stopped = false,
    switching = false
  const stale = (epoch: number) => stopped || switching || epoch !== accountEpoch()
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
  const run = async (hint: Hint) => {
    if (stopped || switching || document.hidden) return
    const epoch = accountEpoch()
    try {
      const report = await invoke<Report>('sync_background', {hint, bulkImport: ['matching', 'saving', 'waiting'].includes(usePlaylistImport.getState().job?.state || '')})
      if (stale(epoch)) return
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
      }
    } catch (error) {
      if (!stale(epoch)) reportSyncError('library', true, error)
      // No retry loop here. The next lifecycle hint/heartbeat reaches the Rust policy.
    } finally {
      if (!stopped && !switching && epoch !== accountEpoch()) void run('foreground')
    }
  }
  const changing = () => {
    switching = true
    clearSyncAttention()
  }
  const changed = () => {
    switching = false
    void run('configured')
  }
  const configured = () => void run('configured')
  const statistics = () => void run('statistics')
  const data = () => void run('data')
  const online = () => void run('online')
  const foreground = () => {
    if (!document.hidden) void run('foreground')
  }
  // The heartbeat performs local admission only; it does not imply any WebDAV request.
  const interval = window.setInterval(() => void run('tick'), 1_000)
  window.addEventListener('bilimusic-account-changing', changing)
  window.addEventListener('bilimusic-account-changed', changed)
  window.addEventListener('bilimusic-sync-configured', configured)
  window.addEventListener('bilimusic-statistics-sync-requested', statistics)
  window.addEventListener('bilimusic-data-changed', data)
  window.addEventListener('online', online)
  document.addEventListener('visibilitychange', foreground)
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
    window.clearInterval(interval)
    window.removeEventListener('bilimusic-account-changing', changing)
    window.removeEventListener('bilimusic-account-changed', changed)
    window.removeEventListener('bilimusic-sync-configured', configured)
    window.removeEventListener('bilimusic-statistics-sync-requested', statistics)
    window.removeEventListener('bilimusic-data-changed', data)
    window.removeEventListener('online', online)
    document.removeEventListener('visibilitychange', foreground)
  }
}
