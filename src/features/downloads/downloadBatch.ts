import {listen, type UnlistenFn} from '@tauri-apps/api/event'
import {create} from 'zustand'
import type {QueryClient} from '@tanstack/react-query'
import type {DownloadOptions as SavedOptions, DownloadRecord} from '../../domain/downloads'
import {sourceTrack} from '../../domain/importedPresentation'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {commands} from '../../services/bindings.gen'
import {inDesktopShell, setExternalDownloadActivity} from '../../services/desktopApi'
import {accountKeyAt} from '../../services/queryKeys'
import {chooseDownloadDirectory, getDownloadDirectory} from '../../services/settings'
import {requireRandomUuid} from '../../shared/randomUuid'
import type {DownloadOptions} from './downloadRequest'

type Batch = {total: number; completed: number; skipped: number; failures: string[]}
export type QueuedDownloadItem = {id: string; track: Track; options: SavedOptions}
export type DownloadQueueSnapshotPayload = {
  busy: boolean
  activeId: string | null
  queuedCount: number
  pausedCount: number
  batch: Batch | null
  enqueuedIds: string[]
}

type DownloadBatchState = {
  busy: boolean
  batch: Batch | null
  queued: QueuedDownloadItem[]
  active: QueuedDownloadItem | null
  activeId: string | null
  queuedCount: number
  pausedCount: number
  pausedId: string | null
  controlling: boolean
}

const initialState: DownloadBatchState = {
  busy: false,
  batch: null,
  queued: [],
  active: null,
  activeId: null,
  queuedCount: 0,
  pausedCount: 0,
  pausedId: null,
  controlling: false
}

export const useDownloadBatch = create<DownloadBatchState>(() => initialState)
const {getState, setState} = useDownloadBatch

let subscribedClient: QueryClient | null = null
let unlistenQueue: UnlistenFn | null = null
let listenPending: Promise<void> | null = null
let lastCompletedCount = 0

if (typeof window !== 'undefined') {
  window.addEventListener('bilimusic-account-changing', () => {
    lastCompletedCount = 0
    setExternalDownloadActivity(false)
    setState(initialState)
  })
}

const refresh = (client: QueryClient, epoch: number) => client.invalidateQueries({queryKey: accountKeyAt(epoch, 'downloads')})

function toTrackInput(raw: Track) {
  const track = sourceTrack(raw)
  return {
    id: track.id,
    bvid: track.source.bvid,
    aid: track.source.aid ?? null,
    cid: track.source.cid,
    page: track.source.page,
    sourceTitle: track.videoTitle || track.title,
    sourceTitleContext: track.sourceTitleContext ?? null,
    title: track.title,
    artist: track.artist ?? null,
    album: track.album ?? null,
    coverUrl: track.coverUrl ?? null,
    durationSeconds: track.durationSeconds,
    uploaderId: track.source.uploaderId ?? null,
    uploaderName: track.source.uploaderName ?? null
  }
}

function applyQueueSnapshot(snapshot: DownloadQueueSnapshotPayload, epoch: number) {
  if (epoch !== accountEpoch()) return
  const completed = snapshot.batch?.completed ?? 0
  if (completed > lastCompletedCount && typeof window !== 'undefined') {
    window.dispatchEvent(new Event('bilimusic-offline-files-changed'))
  }
  lastCompletedCount = completed
  setExternalDownloadActivity(snapshot.busy)
  setState({
    busy: snapshot.busy,
    activeId: snapshot.activeId,
    queuedCount: snapshot.queuedCount,
    pausedCount: snapshot.pausedCount,
    // Pausing an individual item never blocks the queue (U-11).
    pausedId: null,
    batch: snapshot.batch
      ? {
          total: snapshot.batch.total,
          completed: snapshot.batch.completed,
          skipped: snapshot.batch.skipped,
          failures: [...snapshot.batch.failures]
        }
      : null
  })
}

function ensureQueueSubscription(client: QueryClient) {
  subscribedClient = client
  if (!inDesktopShell || unlistenQueue || listenPending) return
  listenPending = listen<DownloadQueueSnapshotPayload>('download-queue-changed', event => {
    const epoch = accountEpoch()
    applyQueueSnapshot(event.payload, epoch)
    if (subscribedClient) void refresh(subscribedClient, epoch)
  })
    .then(unlisten => {
      unlistenQueue = unlisten
      return undefined
    })
    .catch(() => undefined)
    .finally(() => {
      listenPending = null
    })
}

export async function bootDownloadQueue(client: QueryClient, autoResume = false) {
  ensureQueueSubscription(client)
  if (!inDesktopShell) return
  const epoch = accountEpoch()
  try {
    const snapshot = await commands.downloadQueueStatus(autoResume)
    if (epoch !== accountEpoch()) return
    applyQueueSnapshot(snapshot, epoch)
    if (snapshot.busy || snapshot.queuedCount > 0 || snapshot.pausedCount > 0) {
      await refresh(client, epoch)
    }
  } catch {
    /* Status hydration is best-effort during shell boot. */
  }
}

export async function startDownloadBatch(tracks: Track[], client: QueryClient, options: DownloadOptions) {
  ensureQueueSubscription(client)
  const items = [...new Map(tracks.filter(track => track.source.provider === 'bilibili').map(track => [track.id, track])).values()]
  if (!items.length || !inDesktopShell) return false
  const epoch = accountEpoch()
  const requiresDirectory = items.some(track => !options.retryDirectories?.[track.id])
  const directory = requiresDirectory ? options.directory || (await getDownloadDirectory()) || (await chooseDownloadDirectory()) : ''
  if ((requiresDirectory && !directory) || epoch !== accountEpoch()) return false
  const expectedAccountSession = await commands.accountSession()
  if (epoch !== accountEpoch()) return false
  const snapshot = await commands.downloadBatchEnqueue({
    expectedAccountSession,
    items: items.map(track => ({
      downloadId: requireRandomUuid(),
      track: toTrackInput(track),
      options: {
        directory: options.retryDirectories?.[track.id] || directory || '',
        audioId: options.audioId,
        exportFormat: options.exportFormat,
        skipExisting: options.skipExisting ?? false
      }
    }))
  })
  if (epoch !== accountEpoch()) return false
  applyQueueSnapshot(snapshot, epoch)
  void client.invalidateQueries({queryKey: accountKeyAt(epoch, 'library')})
  await refresh(client, epoch)
  return snapshot.enqueuedIds.length > 0
}

export async function removeQueuedTrack(recordId: string, client?: QueryClient) {
  if (!inDesktopShell) return false
  const epoch = accountEpoch()
  const expectedAccountSession = await commands.accountSession()
  if (epoch !== accountEpoch()) return false
  const changed = await commands.downloadCancel(recordId, expectedAccountSession)
  if (epoch !== accountEpoch()) return false
  const targetClient = client ?? subscribedClient
  if (targetClient) await refresh(targetClient, epoch)
  return changed
}

async function controlDownload(item: DownloadRecord, client: QueryClient, action: 'pause' | 'cancel' | 'resume' | 'retry') {
  ensureQueueSubscription(client)
  if (!inDesktopShell || getState().controlling) return false
  const epoch = accountEpoch()
  setState({controlling: true})
  try {
    const expectedAccountSession = await commands.accountSession()
    if (epoch !== accountEpoch()) return false
    let changed = false
    if (action === 'pause') changed = await commands.downloadPause(item.id, expectedAccountSession)
    else if (action === 'cancel') changed = await commands.downloadCancel(item.id, expectedAccountSession)
    else if (action === 'resume') changed = await commands.downloadResume(item.id, expectedAccountSession)
    else changed = await commands.downloadRetry(item.id, expectedAccountSession)
    if (epoch !== accountEpoch()) return false
    const snapshot = await commands.downloadQueueStatus(false).catch(() => null)
    if (snapshot && epoch === accountEpoch()) applyQueueSnapshot(snapshot, epoch)
    await refresh(client, epoch)
    return changed
  } finally {
    if (epoch === accountEpoch()) setState({controlling: false})
  }
}

export const pauseActiveDownload = (item: DownloadRecord, client: QueryClient) => controlDownload(item, client, 'pause')
export const cancelDownload = (item: DownloadRecord, client: QueryClient) => controlDownload(item, client, 'cancel')
export const resumeDownload = (item: DownloadRecord, client: QueryClient) => controlDownload(item, client, 'resume')
export const retryFailedDownload = (item: DownloadRecord, client: QueryClient) => controlDownload(item, client, 'retry')

const statusOrder: Record<DownloadRecord['status'], number> = {downloading: 0, paused: 1, queued: 2, failed: 3, missing: 3, completed: 4}

export function visibleDownloadQueue(records: DownloadRecord[], queued: QueuedDownloadItem[] = [], active: QueuedDownloadItem | null = null) {
  const pending = active ? [active, ...queued] : queued
  const pendingIds = new Set(pending.map(item => item.id))
  const byId = new Map(records.map(record => [record.id, record]))
  const pendingRecords = pending.map((item): DownloadRecord => {
    const stored = byId.get(item.id)
    if (stored && (item === active || stored.status !== 'paused')) return stored
    return {
      id: item.id,
      trackId: item.track.id,
      track: item.track,
      targetPath: item.options.directory,
      status: 'queued',
      receivedBytes: 0
    }
  })
  return [...pendingRecords, ...records.filter(record => !pendingIds.has(record.id))].sort((a, b) => statusOrder[a.status] - statusOrder[b.status])
}
