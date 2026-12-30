import {useStageState, type StageRestore} from '../../shared/stageRestore'
import {resolveSelectedTracks} from './linkedSelection'
import {TrackTrimDialog} from '../player/TrackTrimDialog'
import {ConfirmRemovalDialog} from '../../shared/ConfirmRemovalDialog'
import {BatchMatchButton} from './BatchMatchButton'
import {LinkedMatchButton} from './LinkedMatchControls'
import {useSelectionOperation} from './useSelectionOperation'
import {useContext, useEffect, useRef, useState} from 'react'
import {FloatingListAction, FloatingListActions} from '../../shared/FloatingListActions'
import {Download, EyeOff, FolderPlus, ListPlus, SkipForward, Trash2} from '../../shared/icons'
import {registerBackMode} from '../../shared/overlayStack'
import {ListActivity, StageVisible} from '../../shared/useListMotion'
import type {Track} from '../../domain/track'
import {useDownloadBatch} from '../downloads/downloadBatch'
import {chooseDownload} from '../downloads/downloadRequest'
import {downloadSelectionMessage, prepareDownloadSelection} from '../downloads/downloadSelection'
import type {ResolveSelectedTracks} from './linkedSelection'
import {playbackIntent, usePlayerStore} from '../player/playerStore'
import {chooseTrackPlaylist} from './trackActionStore'

export function useTrackSelection(tracks: Track[], visit?: StageRestore) {
  const [selecting, setSelecting] = useStageState(visit, 'selecting', () => false)
  const [ids, setIds] = useStageState(visit, 'ids', () => new Set())
  const selected = tracks.filter(track => ids.has(track.id))
  const toggle = (id: string) =>
    setIds(existing => {
      const next = new Set(existing)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const exit = () => {
    setSelecting(false)
    setIds(new Set())
  }
  const stageVisible = useContext(StageVisible)
  const listActive = useContext(ListActivity)
  const visibleRef = useRef(stageVisible && listActive)
  visibleRef.current = stageVisible && listActive
  const exitRef = useRef(exit)
  exitRef.current = exit
  useEffect(() => {
    if (!selecting) return
    return registerBackMode(
      () => visibleRef.current,
      () => exitRef.current()
    )
  }, [selecting])
  return {
    selecting,
    ids,
    selected,
    toggle,
    exit,
    forget: (removed: string[]) => {
      const exclude = new Set(removed)
      setIds(existing => new Set([...existing].filter(id => !tracks.some(track => track.id === id && exclude.has(track.source.bvid)))))
    },
    enter: () => setSelecting(true),
    all: () => setIds(selected.length === tracks.length ? new Set() : new Set(tracks.map(track => track.id)))
  }
}

function trimResolver(tracks: Track[]) {
  return tracks.some(t => t.source.provider === 'bilibili' && (t.resolveParts || !t.source.cid)) ? resolveSelectedTracks : undefined
}

export function BatchTrackActions({
  selection,
  total,
  allSelected,
  selectionStatus,
  toolbarClass = 'track-selection-controls',
  resolveTracks,
  allowNewTracks = false,
  onRemove,
  onDelete,
  onHide,
  onMatched,
  downloadScope,
  allowAutoMatch = false,
  linkedFolderId,
  onChoosePlaylist = chooseTrackPlaylist,
  themeVariant
}: {
  readonly themeVariant?: 'toolbar'
  readonly selection: Pick<ReturnType<typeof useTrackSelection>, 'selected' | 'all' | 'exit'>
  readonly allSelected?: boolean
  readonly selectionStatus?: string
  readonly toolbarClass?: string
  readonly resolveTracks?: ResolveSelectedTracks
  readonly allowNewTracks?: boolean
  readonly total: number
  readonly allowAutoMatch?: boolean
  readonly linkedFolderId?: number
  readonly onChoosePlaylist?: (tracks: Track[]) => void
  readonly downloadScope?: string
  readonly onHide?: (tracks: Track[]) => Promise<void>
  readonly onRemove?: (tracks: Track[]) => Promise<void>
  readonly onDelete?: (tracks: Track[]) => void
  readonly onMatched?: (ids: ReadonlySet<string>) => void
}) {
  const {selected, all, exit} = selection
  const downloading = useDownloadBatch(state => state.busy)
  const [trimTracks, setTrimTracks] = useState<Track[]>()
  const [message, setMessage] = useState('')
  const {busy: removing, run} = useSelectionOperation(setMessage, linkedFolderId)
  const [confirmRemove, setConfirmRemove] = useState<Track[]>()
  const openTrim = (tracks: Track[], failed: number) => {
    if (failed || !tracks.length) setMessage('部分曲目无法读取，请调整选择后重试')
    else setTrimTracks(tracks)
  }
  const openDownload = async (tracks: Track[], failed: number, current: () => boolean) => {
    const result = await prepareDownloadSelection(tracks, downloadScope, current)
    if (!result || !current()) return
    chooseDownload(result.tracks)
    setMessage(downloadSelectionMessage(failed + result.failed, result.tracks.length))
  }
  const apply = (target: 'trim' | 'queue' | 'playlist' | 'download') =>
    run(current => {
      const intent = playbackIntent()
      const resolve = resolveTracks ?? (target === 'trim' ? trimResolver(selected) : undefined)
      const applyResolved = (resolved: Awaited<ReturnType<ResolveSelectedTracks>>) => {
        if (!resolved || !current()) return
        const {tracks, failed} = resolved
        if (target === 'trim') return openTrim(tracks, failed)
        if (target === 'download') return openDownload(tracks, failed, current)
        if (tracks.length) {
          if (target === 'playlist') onChoosePlaylist(tracks)
          else if (intent === playbackIntent()) {
            usePlayerStore.getState().playNext(tracks)
            setMessage(`已将 ${tracks.length} 首设为下一首播放`)
          }
        }
        if (failed) setMessage(`${failed} 个视频未能读取可用分 P`)
      }
      return resolve ? resolve(selected, current).then(applyResolved) : applyResolved({tracks: selected, failed: 0})
    })
  return (
    <>
      <div className={toolbarClass} role="group" aria-label="曲目选择">
        <button className="ui-btn ui-btn-ghost" {...(themeVariant ? {'data-theme-part': 'button', 'data-theme-variant': themeVariant} : {})} data-focus="batch-select-all" onClick={all} disabled={removing}>
          {(allSelected ?? (total > 0 && selected.length === total)) ? '取消全选' : '全选'}
        </button>
        <span role="status">{selectionStatus ?? `已选 ${selected.length} 首`}</span>
        <button className="ui-btn ui-btn-ghost track-selection-done" {...(themeVariant ? {'data-theme-part': 'button', 'data-theme-variant': themeVariant} : {})} data-focus="batch-selection-done" onClick={exit} disabled={removing}>
          完成
        </button>
      </div>
      {selected.length > 0 && (
        <FloatingListActions label="曲目批量操作" status={message} themeVariant={themeVariant}>
          <FloatingListAction label="下一首播放" short="下一首" icon={<ListPlus />} disabled={removing} onClick={() => void apply('queue')} />
          <FloatingListAction label="加入歌单" short="加歌单" icon={<FolderPlus />} disabled={removing} onClick={() => void apply('playlist')} />
          <FloatingListAction label="跳过片头片尾" short="片头尾" icon={<SkipForward />} data-focus="batch-trim" disabled={removing} onClick={() => void apply('trim')} />
          {selected.some(track => track.source.provider === 'bilibili') && <FloatingListAction label="下载所选" short="下载" icon={<Download />} disabled={downloading || removing} onClick={() => void apply('download')} />}
          {linkedFolderId ? <LinkedMatchButton folderId={linkedFolderId} tracks={selected} /> : allowAutoMatch && <BatchMatchButton floating tracks={selected} onMatched={onMatched} allowNewTracks={allowNewTracks} resolveTracks={resolveTracks} disabled={removing} />}
          {onHide && (
            <FloatingListAction
              label="隐藏所选"
              short="隐藏"
              icon={<EyeOff />}
              disabled={removing}
              onClick={() => {
                void run(() => onHide(selected))
              }}
            />
          )}
          {onRemove && <FloatingListAction danger label="移除所选" short="移除" icon={<Trash2 />} disabled={removing} onClick={() => setConfirmRemove(selected)} />}
          {onDelete && <FloatingListAction danger label="删除" short="删除" icon={<Trash2 />} disabled={removing} onClick={() => onDelete(selected)} />}
        </FloatingListActions>
      )}
      {trimTracks && <TrackTrimDialog tracks={trimTracks} onClose={() => setTrimTracks(undefined)} />}
      {confirmRemove && onRemove && (
        <ConfirmRemovalDialog
          title="从当前歌单移除"
          confirmLabel="移除所选"
          onClose={() => setConfirmRemove(undefined)}
          onConfirm={async current => {
            await onRemove(confirmRemove)
            if (current()) exit()
          }}
        >
          从当前歌单移除已选的 {confirmRemove.length} 首歌曲？
        </ConfirmRemovalDialog>
      )}
    </>
  )
}
