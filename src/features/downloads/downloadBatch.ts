import {create} from 'zustand'
import type {QueryClient} from '@tanstack/react-query'
import type {DownloadOptions as SavedOptions, DownloadRecord} from '../../domain/downloads'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {cancelDownload as cancelTransfer, commandErrorMessage, pauseDownload, runDownload, saveLibraryTrack} from '../../services/desktopApi'
import {accountKeyAt} from '../../services/queryKeys'
import {chooseDownloadDirectory, getDownloadDirectory} from '../../services/settings'
import type {DownloadOptions} from './downloadRequest'
import {requireRandomUuid} from '../../shared/randomUuid'

type Batch = {total: number; completed: number; skipped: number; failures: string[]}
export type QueuedDownloadItem = {id: string; track: Track; options: SavedOptions}
type DownloadBatchState = {
  busy: boolean
  batch: Batch | null
  queued: QueuedDownloadItem[]
  active: QueuedDownloadItem | null
  pausedId: string | null
  controlling: boolean
}

const initialState: DownloadBatchState = {busy: false, batch: null, queued: [], active: null, pausedId: null, controlling: false}
export const useDownloadBatch = create<DownloadBatchState>(() => initialState)
const {getState, setState} = useDownloadBatch

window.addEventListener('bilimusic-account-changing', () => setState(initialState))

const newBatch = (): Batch => ({total: 0, completed: 0, skipped: 0, failures: []})
const pendingCount = (state: DownloadBatchState) => state.queued.length + Number(Boolean(state.active))
const nextBatch = (state: DownloadBatchState) => (pendingCount(state) || state.pausedId ? (state.batch ?? newBatch()) : newBatch())
const refresh = (client: QueryClient, epoch: number) => client.invalidateQueries({queryKey: accountKeyAt(epoch, 'downloads')})

function advanceQueue(client: QueryClient, epoch: number) {
  const {active, pausedId, controlling, queued} = getState()
  if (epoch !== accountEpoch() || active || pausedId || controlling) return
  const [item, ...rest] = queued
  if (!item) {
    setState({busy: false})
    return
  }
  setState({active: item, queued: rest, busy: true})
  void transfer(item, client, epoch)
}

async function transfer(item: QueuedDownloadItem, client: QueryClient, epoch: number) {
  const current = () => epoch === accountEpoch() && getState().active === item
  try {
    const saved = await saveLibraryTrack(item.track)
    if (!current()) return
    void client.invalidateQueries({queryKey: accountKeyAt(epoch, 'library')})
    const result = await runDownload(item.id, saved, item.options)
    if (!current()) return
    setState(state => {
      if (!state.batch) return {}
      const batch = {...state.batch}
      if (result === 'paused') return {pausedId: item.id}
      if (result === 'cancelled') batch.total--
      if (result === 'completed') batch.completed++
      if (result === 'skipped') batch.skipped++
      return {batch}
    })
  } catch (cause) {
    if (current()) setState(state => (state.batch ? {batch: {...state.batch, failures: [...state.batch.failures, `${item.track.title}：${commandErrorMessage(cause)}`]}} : {}))
  } finally {
    await refresh(client, epoch)
    if (current()) {
      setState({active: null, busy: Boolean(getState().queued.length)})
      advanceQueue(client, epoch)
    }
  }
}

export async function startDownloadBatch(tracks: Track[], client: QueryClient, options: DownloadOptions) {
  const items = [...new Map(tracks.filter(track => track.source.provider === 'bilibili').map(track => [track.id, track])).values()]
  if (!items.length) return false
  const epoch = accountEpoch()
  const requiresDirectory = items.some(track => !options.retryDirectories?.[track.id])
  const directory = requiresDirectory ? options.directory || (await getDownloadDirectory()) || (await chooseDownloadDirectory()) : ''
  if ((requiresDirectory && !directory) || epoch !== accountEpoch()) return false
  const state = getState()
  const ids = new Set([state.active?.track.id, ...state.queued.map(item => item.track.id)])
  const queued = items
    .filter(track => !ids.has(track.id))
    .map(track => ({
      id: requireRandomUuid(),
      track,
      options: {
        directory: options.retryDirectories?.[track.id] || directory || '',
        audioId: options.audioId,
        exportFormat: options.exportFormat,
        skipExisting: options.skipExisting ?? false
      }
    }))
  if (!queued.length) return false
  const batch = nextBatch(state)
  setState({queued: [...state.queued, ...queued], batch: {...batch, total: batch.total + queued.length}, busy: true})
  advanceQueue(client, epoch)
  return true
}

export function removeQueuedTrack(trackId: string) {
  const {queued, active, batch} = getState()
  const remaining = queued.filter(item => item.track.id !== trackId)
  if (queued.length === remaining.length) return false
  setState({queued: remaining, busy: Boolean(active || remaining.length), batch: batch && {...batch, total: batch.total - 1}})
  return true
}

async function controlDownload(item: DownloadRecord, client: QueryClient, action: 'pause' | 'cancel') {
  if (getState().controlling) return
  const epoch = accountEpoch()
  setState({controlling: true})
  try {
    const changed = await (action === 'pause' ? pauseDownload(item.id) : cancelTransfer(item.id))
    if (epoch !== accountEpoch()) return
    if (changed && action === 'pause') setState({pausedId: item.id})
    if (changed && action === 'cancel') {
      const {pausedId, batch} = getState()
      if (pausedId === item.id) setState({pausedId: null, batch: batch && {...batch, total: batch.total - 1}})
    }
    await refresh(client, epoch)
  } finally {
    if (epoch === accountEpoch()) {
      setState({controlling: false})
      advanceQueue(client, epoch)
    }
  }
}

export const pauseActiveDownload = (item: DownloadRecord, client: QueryClient) => controlDownload(item, client, 'pause')
export const cancelDownload = (item: DownloadRecord, client: QueryClient) => controlDownload(item, client, 'cancel')

export function resumeDownload(item: DownloadRecord, client: QueryClient) {
  const state = getState()
  if (state.controlling || state.active || (state.pausedId && state.pausedId !== item.id) || !item.track || !item.options) return
  const queued = {id: item.id, track: item.track, options: item.options}
  const batch = nextBatch(state)
  const rest = state.queued.filter(entry => entry.track.id !== item.trackId)
  const total = batch.total + Number(state.pausedId !== item.id) - (state.queued.length - rest.length)
  setState({queued: [queued, ...rest], pausedId: null, busy: true, batch: {...batch, total}})
  advanceQueue(client, accountEpoch())
}

const statusOrder: Record<DownloadRecord['status'], number> = {downloading: 0, paused: 1, queued: 2, failed: 3, missing: 3, completed: 4}

export function visibleDownloadQueue(records: DownloadRecord[], queued: QueuedDownloadItem[], active: QueuedDownloadItem | null) {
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
