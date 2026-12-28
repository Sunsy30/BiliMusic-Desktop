import type {DownloadRecord} from '../../domain/downloads'
import type {Track} from '../../domain/track'

export type TrackActionRowPrimary = 'play' | 'detail' | 'none'
export type TrackActionGroup = 'playback' | 'library' | 'source' | 'download' | 'edit' | 'visibility' | 'extension' | 'danger'

export type TrackExtensionCommand = {
  plugin: string
  id: string
  title: string
  icon?: unknown
}

export type TrackActionKind =
  | 'play'
  | 'play-next'
  | 'favorite'
  | 'add-to-playlist'
  | 'open-parts'
  | 'open-uploader'
  | 'replace-video'
  | 'download'
  | 'download-progress'
  | 'cancel-download'
  | 'download-manage'
  | 'retry-download'
  | 'remove-download'
  | 'edit-metadata'
  | 'edit-lyrics'
  | 'hide'
  | 'remove-linked'
  | 'remove-history'
  | 'remove-playlist'
  | 'remove-queue'

export type TrackActionCallbacks = {
  play?: () => void | Promise<void>
  playNext?: () => void | Promise<void>
  favorite?: () => void | Promise<void>
  addToPlaylist?: () => void | Promise<void>
  openUploader?: () => void | Promise<void>
  openParts?: () => void | Promise<void>
  replaceVideo?: () => void | Promise<void>
  hide?: () => void | Promise<void>
  download?: () => void | Promise<void>
  cancelDownload?: (records: readonly DownloadRecord[]) => void | Promise<void>
  manageDownloads?: () => void | Promise<void>
  removeDownload?: (records: readonly DownloadRecord[]) => void | Promise<void>
  retryDownload?: (record: DownloadRecord) => void | Promise<void>
  editMetadata?: () => void | Promise<void>
  editLyrics?: () => void | Promise<void>
  removeLinked?: () => void | Promise<void>
  deleteHistory?: () => void | Promise<void>
  removePlaylist?: () => void | Promise<void>
  removeQueue?: () => void | Promise<void>
  extension?: (plugin: string, command: string) => void | Promise<void>
}

export type TrackActionInput = {
  track: Track
  rowPrimary: TrackActionRowPrimary
  parts?: 'video' | 'episode'
  playlistId?: string
  favoritesPlaylistId?: string
  recent?: boolean
  queue?: boolean
  visibility?: {scope: string; hidden: boolean}
  linked?: {multipart: boolean; expired?: boolean}
  offline: boolean
  offlineUnavailable: boolean
  downloads?: readonly DownloadRecord[]
  downloadRecord?: DownloadRecord
  favoritePending?: boolean
  downloadBusy?: boolean
  extensionHost?: boolean
  extensionCommands?: readonly TrackExtensionCommand[]
  callbacks?: TrackActionCallbacks
}

export type TrackAction = {
  id: string
  kind: TrackActionKind | 'extension'
  label: string
  group: TrackActionGroup
  danger?: boolean
  disabled?: boolean
  extension?: TrackExtensionCommand
  records?: readonly DownloadRecord[]
}

export type TrackDownloadState = {kind: 'none'} | {kind: 'pending'; status: 'queued' | 'downloading' | 'paused'; records: DownloadRecord[]} | {kind: 'completed'; records: DownloadRecord[]} | {kind: 'invalid'; status: 'missing' | 'failed'; records: DownloadRecord[]}

export type DownloadRemovalSnapshot = {
  epoch: number
  trackKey: string
  title: string
  records: readonly {id: string; fingerprint: string}[]
}

export function trackDownloadIdentity(track: Track) {
  if (track.source.provider !== 'bilibili' || track.source.cid <= 0 || track.resolveParts) return undefined
  return `bilibili:${track.source.bvid}:${track.source.cid}`
}

function recordMatchesIdentity(record: DownloadRecord, identity: string) {
  // When the stored track is present, it is the authoritative download identity.
  // A mismatched legacy trackId must never let a record for another part/quality
  // be treated as the current row and deleted.
  if (record.track) return trackDownloadIdentity(record.track) === identity
  return record.trackId === identity
}

export function downloadRecordsForTrack(track: Track, records: readonly DownloadRecord[] = []) {
  const identity = trackDownloadIdentity(track)
  if (!identity) return []
  return records.filter(record => recordMatchesIdentity(record, identity))
}

const downloadPriority = {downloading: 0, paused: 1, queued: 2, completed: 3, missing: 4, failed: 5} as const

export function trackDownloadState(track: Track, records: readonly DownloadRecord[] = []): TrackDownloadState {
  const matches = downloadRecordsForTrack(track, records).sort((a, b) => downloadPriority[a.status] - downloadPriority[b.status])
  if (matches.length) {
    const first = matches[0]
    if (first.status === 'queued' || first.status === 'downloading' || first.status === 'paused') {
      const status = first.status
      return {kind: 'pending', status, records: matches.filter(record => record.status === status)}
    }
    if (first.status === 'completed') return {kind: 'completed', records: matches.filter(record => record.status === 'completed')}
    const status = first.status === 'failed' ? 'failed' : 'missing'
    return {kind: 'invalid', status, records: matches.filter(record => record.status === status)}
  }
  return {kind: 'none'}
}

function downloadRecordFingerprint(record: DownloadRecord) {
  return JSON.stringify([
    record.id,
    record.trackId,
    record.targetPath,
    record.status,
    record.track ? (trackDownloadIdentity(record.track) ?? record.track.id) : '',
    record.track?.id ?? null,
    record.options?.directory ?? null,
    record.options?.audioId ?? null,
    record.options?.exportFormat ?? null,
    record.options?.skipExisting ?? null
  ])
}

export function createDownloadRemovalSnapshot(track: Track, records: readonly DownloadRecord[], epoch: number): DownloadRemovalSnapshot | undefined {
  const trackKey = trackDownloadIdentity(track)
  if (!trackKey || !records.length) return undefined
  if (!records.every(record => record.status === 'completed' && recordMatchesIdentity(record, trackKey))) return undefined
  const first = records[0]
  return {
    epoch,
    trackKey,
    title: first.track?.displayTitle || first.track?.title || track.displayTitle || track.title,
    records: records.map(record => ({id: record.id, fingerprint: downloadRecordFingerprint(record)}))
  }
}

export function downloadRemovalSnapshotCurrent(snapshot: DownloadRemovalSnapshot, records: readonly DownloadRecord[]) {
  const current = records.filter(record => recordMatchesIdentity(record, snapshot.trackKey))
  if (current.length !== snapshot.records.length) return false
  const expected = new Map(snapshot.records.map(record => [record.id, record.fingerprint]))
  return current.every(record => expected.get(record.id) === downloadRecordFingerprint(record))
}

function downloadProgressLabel(status: 'queued' | 'downloading' | 'paused', records: readonly DownloadRecord[]) {
  if (status === 'paused') return '已暂停'
  if (status === 'queued') return '等待下载'
  const record = records[0]
  if (record?.totalBytes && record.totalBytes > 0) return `下载中 ${Math.min(100, Math.max(0, Math.floor((record.receivedBytes / record.totalBytes) * 100)))}%`
  return '下载中…'
}

export function selectTrackActions(input: TrackActionInput): TrackAction[] {
  const callbacks = input.callbacks ?? {}
  const seen = new Set<string>()
  const actions: TrackAction[] = []
  const dangerActions: TrackAction[] = []
  const add = (target: TrackAction[], action: TrackAction) => {
    if (seen.has(action.id)) return
    seen.add(action.id)
    target.push(action)
  }

  const downloads = selectDownloadActions(input, callbacks)
  for (const action of playbackActions(input, callbacks)) add(actions, action)
  for (const action of downloads.actions) add(actions, action)
  for (const action of editActions(input, callbacks)) add(actions, action)
  for (const action of extensionActions(input)) add(actions, action)
  for (const action of dangerActionsFor(input, callbacks, downloads.remove)) add(dangerActions, {...action, danger: true, group: 'danger'})
  return [...actions, ...dangerActions]
}

function playbackActions(input: TrackActionInput, callbacks: TrackActionCallbacks): TrackAction[] {
  const {track} = input
  const playbackBlocked = input.offlineUnavailable || Boolean(input.linked?.expired && !input.offline)
  const actions: TrackAction[] = []
  if (input.rowPrimary !== 'play' && callbacks.play) actions.push({id: 'play', kind: 'play', label: '播放', group: 'playback', disabled: playbackBlocked})
  if (callbacks.playNext) actions.push({id: 'play-next', kind: 'play-next', label: '下一首播放', group: 'playback', disabled: playbackBlocked})
  if (callbacks.favorite) actions.push({id: 'favorite', kind: 'favorite', label: track.liked ? '取消喜欢' : '喜欢', group: 'library', disabled: Boolean(input.favoritePending)})
  if (callbacks.addToPlaylist) actions.push({id: 'add-to-playlist', kind: 'add-to-playlist', label: '收藏到歌单…', group: 'library'})
  if (callbacks.openParts) actions.push({id: 'open-parts', kind: 'open-parts', label: input.parts === 'video' ? '查看分 P' : '查看分集', group: 'source'})
  if (callbacks.openUploader && (input.playlistId || input.linked) && track.source.provider === 'bilibili' && track.source.bvid) {
    actions.push({id: 'open-uploader', kind: 'open-uploader', label: '查看 UP 主', group: 'source', disabled: input.offline || Boolean(track.sourceExpired || input.linked?.expired)})
  }
  if (callbacks.replaceVideo) actions.push({id: 'replace-video', kind: 'replace-video', label: '更换视频', group: 'source'})
  return actions
}

type DownloadActionResult = {actions: TrackAction[]; remove?: TrackAction}

function selectDownloadActions(input: TrackActionInput, callbacks: TrackActionCallbacks): DownloadActionResult {
  const matches = downloadRecordsForTrack(input.track, input.downloads)
  const target = input.downloadRecord
  // A row owns one exact transfer. Never fall back to a different quality or a new file.
  if (target) {
    const current = matches.find(row => row.id === target.id)
    if (!current || downloadRecordFingerprint(current) !== downloadRecordFingerprint(target)) return {actions: []}
    return singleDownloadActions(input, callbacks, current)
  }
  if (matches.length > 1) return {actions: callbacks.manageDownloads ? [{id: 'download-manage', kind: 'download-manage', label: '下载管理', group: 'download'}] : []}
  return matches.length ? singleDownloadActions(input, callbacks, matches[0]) : {actions: missingDownloadActions(input, callbacks)}
}

function singleDownloadActions(input: TrackActionInput, callbacks: TrackActionCallbacks, record: DownloadRecord): DownloadActionResult {
  const state = trackDownloadState(input.track, [record])
  if (state.kind === 'pending') return {actions: pendingDownloadActions(callbacks, state)}
  if (state.kind === 'completed') return completedDownloadActions(callbacks, state)
  const disabled = input.offline || Boolean(input.linked?.expired) || Boolean(input.track.sourceExpired)
  return {actions: callbacks.retryDownload ? [{id: 'retry-download', kind: 'retry-download', label: '重新下载', group: 'download', disabled, records: [record]}] : []}
}

function missingDownloadActions(input: TrackActionInput, callbacks: TrackActionCallbacks): TrackAction[] {
  if (!callbacks.download) return []
  return [
    {
      id: 'download',
      kind: 'download',
      label: '下载歌曲',
      group: 'download',
      disabled: input.offline || Boolean(input.linked?.expired) || Boolean(input.track.sourceExpired) || Boolean(input.downloadBusy)
    }
  ]
}

function pendingDownloadActions(callbacks: TrackActionCallbacks, state: Extract<TrackDownloadState, {kind: 'pending'}>): TrackAction[] {
  const actions: TrackAction[] = [
    {
      id: 'download-progress',
      kind: 'download-progress',
      label: downloadProgressLabel(state.status, state.records),
      group: 'download',
      disabled: true,
      records: state.records
    }
  ]
  if (callbacks.cancelDownload && state.records.length === 1)
    actions.push({
      id: 'cancel-download',
      kind: 'cancel-download',
      label: state.status === 'downloading' ? '取消下载' : '移除下载任务',
      group: 'download',
      records: state.records
    })
  else if (callbacks.manageDownloads && state.records.length > 1) actions.push({id: 'download-manage', kind: 'download-manage', label: '下载管理', group: 'download'})
  return actions
}

function completedDownloadActions(callbacks: TrackActionCallbacks, state: Extract<TrackDownloadState, {kind: 'completed'}>): DownloadActionResult {
  const actions: TrackAction[] = []
  if (callbacks.manageDownloads) actions.push({id: 'download-manage', kind: 'download-manage', label: '下载管理', group: 'download'})
  if (callbacks.removeDownload)
    return {
      actions,
      remove: {
        id: 'remove-download',
        kind: 'remove-download',
        label: '删除文件',
        group: 'danger',
        records: state.records
      }
    }
  return {actions}
}

function editActions(input: TrackActionInput, callbacks: TrackActionCallbacks): TrackAction[] {
  const editBlocked = Boolean(input.linked?.expired) || Boolean(input.track.sourceExpired)
  const actions: TrackAction[] = []
  if (callbacks.editMetadata) actions.push({id: 'edit-metadata', kind: 'edit-metadata', label: '编辑歌曲信息', group: 'edit', disabled: editBlocked})
  if (callbacks.editLyrics) actions.push({id: 'edit-lyrics', kind: 'edit-lyrics', label: '匹配或更换歌词', group: 'edit', disabled: editBlocked})
  if (callbacks.hide && input.visibility) actions.push({id: 'hide', kind: 'hide', label: visibilityActionLabel(input.visibility), group: 'visibility'})
  return actions
}

function visibilityActionLabel(visibility: NonNullable<TrackActionInput['visibility']>) {
  if (visibility.hidden) return '恢复显示'
  return visibility.scope.startsWith('season:') ? '在此合集中隐藏' : '隐藏此分 P'
}

function extensionActions(input: TrackActionInput): TrackAction[] {
  if (input.extensionHost === false || !input.extensionCommands?.length) return []
  return input.extensionCommands.map(command => ({
    id: `extension:${command.plugin}:${command.id}`,
    kind: 'extension' as const,
    label: command.title,
    group: 'extension' as const,
    extension: command
  }))
}

function dangerActionsFor(input: TrackActionInput, callbacks: TrackActionCallbacks, removeDownload?: TrackAction): TrackAction[] {
  const actions: TrackAction[] = []
  if (callbacks.removeQueue && input.queue) actions.push({id: 'remove-queue', kind: 'remove-queue', label: '移出队列', group: 'danger'})
  if (callbacks.removeLinked && input.linked) actions.push({id: 'remove-linked', kind: 'remove-linked', label: '从 B 站收藏夹移除', group: 'danger'})
  if (callbacks.deleteHistory && input.recent) actions.push({id: 'remove-history', kind: 'remove-history', label: '删除播放记录', group: 'danger'})
  if (callbacks.removePlaylist && input.playlistId && input.playlistId !== input.favoritesPlaylistId) actions.push({id: 'remove-playlist', kind: 'remove-playlist', label: '移出歌单', group: 'danger'})
  if (removeDownload) actions.push(removeDownload)
  return actions
}

export function selectedTrackAction(input: TrackActionInput, id: string, displayed?: readonly TrackAction[]) {
  const latest = selectTrackActions(input).find(action => action.id === id)
  if (displayed && latest?.records) {
    const before = displayed.find(action => action.id === id)?.records
    if (!before || before.length !== latest.records.length || latest.records.some((row, i) => downloadRecordFingerprint(row) !== downloadRecordFingerprint(before[i]))) return undefined
  }
  return latest
}
