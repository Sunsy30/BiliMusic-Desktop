import {TrackTrimDialog} from '../player/TrackTrimDialog'
import type {Track} from '../../domain/track'
import {FloatingListAction, FloatingListActions} from '../../shared/FloatingListActions'
import {useEffect, useRef, useState} from 'react'
import {useQueryClient} from '@tanstack/react-query'
import {Check, ListChecks, SkipForward, Trash2} from '../../shared/icons'
import type {DownloadRecord} from '../../domain/downloads'
import {downloadTitle} from '../../domain/downloadDirectories'
import {BatchMatchButton} from '../library/BatchMatchButton'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage, removeDownloads} from '../../services/desktopApi'
import {accountKeyAt} from '../../services/queryKeys'
import './download-removal.css'

export const canRetryDownload = (record: DownloadRecord) => record.status === 'failed' || record.status === 'missing'
export const canRemoveDownload = (record: DownloadRecord) => record.status === 'completed' || canRetryDownload(record)

type PendingRemoval = {records: DownloadRecord[]; epoch: number; batch: boolean}

export function useDownloadRemoval(records: DownloadRecord[], scope?: string) {
  const client = useQueryClient()
  const [selecting, setSelecting] = useState(false)
  const [ids, setIds] = useState<Set<string>>(() => new Set())
  const [pending, setPending] = useState<PendingRemoval>()
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState('')
  const [failures, setFailures] = useState<{id: string; message: string}[]>([])
  const inFlight = useRef<PendingRemoval | undefined>(undefined)
  const eligible = records.filter(canRemoveDownload)
  const selected = eligible.filter(record => ids.has(record.id))

  useEffect(() => {
    const reset = () => {
      inFlight.current = undefined
      setSelecting(false)
      setIds(new Set())
      setPending(undefined)
      setRemoving(false)
      setError('')
      setFailures([])
    }
    window.addEventListener('bilimusic-account-changing', reset)
    return () => {
      inFlight.current = undefined
      window.removeEventListener('bilimusic-account-changing', reset)
    }
  }, [])

  const [previousScope, setPreviousScope] = useState(scope)
  if (previousScope !== scope) {
    setPreviousScope(scope)
    setSelecting(false)
    setIds(new Set())
    if (!removing) setPending(undefined)
  }

  const request = (items: DownloadRecord[], batch = false) => {
    if (inFlight.current || !items.length) return
    setError('')
    setFailures([])
    setPending({records: items, epoch: accountEpoch(), batch})
  }
  const cancel = () => {
    if (!inFlight.current) setPending(undefined)
  }
  const confirm = async () => {
    if (!pending || pending.epoch !== accountEpoch() || inFlight.current) return
    inFlight.current = pending
    setRemoving(true)
    setError('')
    setFailures([])
    const current = () => inFlight.current === pending && accountEpoch() === pending.epoch
    try {
      const result = await removeDownloads(pending.records.map(record => record.id))
      await client.invalidateQueries({queryKey: accountKeyAt(pending.epoch, 'downloads')})
      if (!current()) return
      if (result.failed.length) {
        const remaining = new Set(result.failed.map(failure => failure.id))
        setPending({...pending, records: pending.records.filter(record => remaining.has(record.id))})
        if (pending.batch) setIds(remaining)
        setFailures(result.failed)
      } else {
        setPending(undefined)
        if (pending.batch) {
          setIds(new Set())
          setSelecting(false)
        }
      }
    } catch (cause) {
      if (current()) setError(commandErrorMessage(cause, '删除下载失败，请重试'))
    } finally {
      if (current()) {
        inFlight.current = undefined
        setRemoving(false)
      }
    }
  }
  return {
    selecting,
    selectedCount: selected.length,
    eligibleCount: eligible.length,
    selected,
    ids,
    pending,
    removing,
    error,
    failures,
    toggle(id: string) {
      if (inFlight.current) return
      setIds(previous => {
        const next = new Set(previous)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    },
    toggleGroup(items: DownloadRecord[]) {
      if (inFlight.current) return
      const group = items.filter(canRemoveDownload).map(record => record.id)
      setIds(previous => {
        const next = new Set(previous)
        const clear = group.every(id => previous.has(id))
        for (const id of group) {
          if (clear) next.delete(id)
          else next.add(id)
        }
        return next
      })
    },
    toggleAll: () => setIds(new Set(selected.length === eligible.length ? [] : eligible.map(record => record.id))),
    enter: () => setSelecting(true),
    finish: () => {
      setSelecting(false)
      setIds(new Set())
    },
    request,
    requestSelected: () => request(selected, true),
    canClose: () => !inFlight.current,
    cancel,
    confirm
  }
}

type Removal = ReturnType<typeof useDownloadRemoval>

function DownloadTrim({tracks, floating = false, disabled}: {readonly tracks: Track[]; readonly floating?: boolean; readonly disabled: boolean}) {
  const [snapshot, setSnapshot] = useState<Track[]>()
  const action = {disabled, 'data-focus': 'download-trim', onClick: () => setSnapshot(tracks)}
  return (
    <>
      {floating ? (
        <FloatingListAction {...action} label="跳过片头片尾" short="片头尾" icon={<SkipForward />} />
      ) : (
        <button type="button" className="ui-btn ui-btn-ghost" {...action}>
          跳过片头片尾
        </button>
      )}
      {snapshot && <TrackTrimDialog tracks={snapshot} onClose={() => setSnapshot(undefined)} />}
    </>
  )
}

export function DownloadSelectionControls({removal, onMatched, actions}: {readonly removal: Removal; readonly onMatched?: () => void; readonly actions?: React.ReactNode}) {
  const {selecting, eligibleCount, selectedCount, removing, selected} = removal
  const matchableTracks = selected.flatMap(record => (record.status === 'completed' && record.track ? [record.track] : []))
  if (!eligibleCount && !selecting) return null
  return (
    <div className="download-selection-controls">
      {selecting && (
        <>
          <button type="button" className="collection-flat-button" onClick={removal.toggleAll} disabled={!eligibleCount || removing}>
            {eligibleCount > 0 && selectedCount === eligibleCount ? '取消全选' : '全选'}
          </button>
          <span role="status">已选 {selectedCount} 项</span>
          <button type="button" className="collection-flat-button action-danger" disabled={!selectedCount || removing} onClick={removal.requestSelected}>
            <Trash2 size={15} aria-hidden="true" />
            删除所选
          </button>
          {actions}
          {matchableTracks.length > 0 && <DownloadTrim tracks={matchableTracks} disabled={removing} />}
          <BatchMatchButton tracks={matchableTracks} onMatched={onMatched} />
        </>
      )}
      <button type="button" className={selecting ? 'collection-flat-button download-selection-done' : 'collection-flat-button'} data-focus="download-selection" disabled={removing} onClick={selecting ? removal.finish : removal.enter}>
        {!selecting && <ListChecks size={16} aria-hidden="true" />}
        {selecting ? '完成' : '多选'}
      </button>
    </div>
  )
}

export function DownloadSelectionBar({removal, onMatched, children}: {readonly removal: Removal; readonly onMatched: () => void; readonly children?: React.ReactNode}) {
  const matchable = removal.selected.flatMap(record => (record.status === 'completed' && record.track ? [record.track] : []))
  return (
    <FloatingListActions label="下载批量操作" themeVariant="toolbar">
      <FloatingListAction danger label="删除所选" short="删除" icon={<Trash2 />} disabled={!removal.selectedCount || removal.removing} onClick={removal.requestSelected} />
      {children}
      {matchable.length > 0 && <DownloadTrim floating tracks={matchable} disabled={removal.removing} />}
      <BatchMatchButton floating tracks={matchable} onMatched={onMatched} />
    </FloatingListActions>
  )
}

export function DownloadSelectButton({record, removal}: {readonly record: DownloadRecord; readonly removal: Removal}) {
  const checked = removal.ids.has(record.id)
  return (
    <button
      type="button"
      className="download-select-button"
      role="checkbox"
      data-focus={`select-download-${record.id}`}
      aria-label={`选择 ${downloadTitle(record)}`}
      aria-checked={checked}
      disabled={removal.removing}
      onClick={event => {
        event.stopPropagation()
        removal.toggle(record.id)
      }}
    >
      <span className="download-check" aria-hidden="true">
        {checked && <Check size={13} strokeWidth={3} />}
      </span>
    </button>
  )
}

export function DownloadRemovalDetails({removal, keepsExportedFiles}: {readonly removal: Removal; readonly keepsExportedFiles: boolean}) {
  const {pending, error, failures} = removal
  if (!pending) return null
  const single = !pending.batch ? pending.records[0] : undefined
  const completed = pending.records.some(record => record.status === 'completed')
  return (
    <>
      {single ? <p className="download-removal-name">{downloadTitle(single)}</p> : <p>删除选中的 {pending.records.length} 项下载？</p>}
      <p>
        {completed ? '删除下载记录和可确认的离线副本。旧版下载、被替换的文件和同名歌词会保留。' : '仅移除下载记录。'}
        {completed && (keepsExportedFiles ? '已导出的文件不受影响。' : '歌单和收藏不受影响。')}
      </p>
      {error && (
        <p role="alert" className="inline-error">
          {error}
        </p>
      )}
      {failures.length > 0 && (
        <div className="download-removal-failures" role="alert">
          <p>{failures.length} 项未能删除，可重试。</p>
          <ul>
            {[...new Set(failures.map(failure => commandErrorMessage(failure.message, '删除下载失败，请重试')))].map(message => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  )
}
