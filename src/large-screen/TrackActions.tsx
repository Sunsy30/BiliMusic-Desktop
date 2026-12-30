import {ConfirmRemovalDialog} from '../shared/ConfirmRemovalDialog'
import {useVisibilityRules} from '../services/contentVisibility'
import {saveVisibility, useContentVisibility} from '../services/contentVisibility'
import {trackHidden, visibilityChange} from '../domain/contentVisibility'
import {accountQueryKey} from '../services/queryKeys'
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {Captions, Download, Eye, EyeOff, Heart, Link2, ListMusic, ListPlus, ListVideo, LoaderCircle, Pencil, Play, Puzzle, RefreshCw, RotateCw, Sparkles, Trash2, UserRound, X} from '../shared/icons'
import type {DownloadRecord} from '../domain/downloads'
import type {Collection} from '../services/collections'
import {useTrackUploader} from '../features/library/useTrackUploader'
import type {Track} from '../domain/track'
import type {IconReference} from '../../packages/plugin-sdk/sdk.mjs'
import {FAVORITES_PLAYLIST_ID, removeTrackFromPlaylist, addTrackToPlaylist, changeLinkedVideo, getVideoParts, listPlaylists, saveLibraryTrack, commandErrorMessage, listDownloads, removeDownloads} from '../services/desktopApi'
import {offlineUnavailable, useOfflinePlayback} from '../features/player/offlinePlayback'
import {usePlayerStore} from '../features/player/playerStore'
import {playlistCapabilities} from '../features/library/playlistSelection'
import {cancelDownload, removeQueuedTrack, useDownloadBatch, visibleDownloadQueue} from '../features/downloads/downloadBatch'
import {chooseDownload} from '../features/downloads/downloadRequest'
import {downloadSelectionMessage, prepareDownloadSelection} from '../features/downloads/downloadSelection'
import {accountEpoch} from '../services/accountScope'
import {LargeDialog} from './LargeDialog'
import {LargeLyricSearch} from './LyricSearch'
import {MetadataDialog} from '../features/library/MetadataDialog'
import {prepareEditableTrack} from '../features/library/editableTrack'
import {ContributionIcon} from '../features/plugins/Contributions'
import {executeExtension, hasExtensionHost, useDesktopExtensions} from '../features/plugins/host'
import {createDownloadRemovalSnapshot, downloadRemovalSnapshotCurrent, selectTrackActions, selectedTrackAction, type DownloadRemovalSnapshot, type TrackAction, type TrackActionCallbacks, type TrackActionInput, type TrackActionRowPrimary} from '../features/library/trackActionModel'
import {useTrackAutoMatch} from '../features/library/useTrackAutoMatch'

export type LinkedTrackActions = {folderId: number; openParts: () => void; remove: () => void}

const actionAvailable = () => undefined

function when<T>(condition: boolean, value: T): T | undefined {
  return condition ? value : undefined
}

function defaultRowPrimary(track: Track, queue: boolean, linked: LinkedTrackActions | undefined, partsAvailable: boolean, visibilityScope: string | undefined): TrackActionRowPrimary {
  if (queue) return 'play'
  if (linked) return partsAvailable ? 'detail' : 'play'
  if (visibilityScope?.startsWith('season:') && ((track.partCount ?? 0) > 1 || track.resolveParts)) return 'detail'
  return 'play'
}

function actionIcon(action: TrackAction): ReactNode {
  if (action.extension) {
    if (action.extension.icon && typeof action.extension.icon === 'object') return <ContributionIcon plugin={action.extension.plugin} icon={action.extension.icon as IconReference} size={20} />
    return <Puzzle size={20} />
  }
  switch (action.kind) {
    case 'play':
      return <Play />
    case 'play-next':
      return <ListMusic />
    case 'favorite':
      return <Heart fill={action.label === '取消喜欢' ? 'currentColor' : 'none'} />
    case 'add-to-playlist':
      return <ListPlus />
    case 'open-parts':
      return <ListVideo />
    case 'open-uploader':
      return <UserRound />
    case 'replace-video':
      return <RefreshCw />
    case 'download':
    case 'download-manage':
      return <Download />
    case 'download-progress':
      return <LoaderCircle />
    case 'cancel-download':
      return <X />
    case 'retry-download':
      return <RotateCw />
    case 'edit-metadata':
      return <Pencil />
    case 'edit-lyrics':
      return <Captions />
    case 'hide':
      return action.label === '恢复显示' ? <Eye /> : <EyeOff />
    case 'remove-download':
    case 'remove-linked':
    case 'remove-history':
    case 'remove-playlist':
    case 'remove-queue':
      return <Trash2 />
    default:
      return <Sparkles />
  }
}

export function DownloadListButton({tracks, visibilityScope}: {readonly tracks: Track[]; readonly visibilityScope?: string}) {
  const busy = useDownloadBatch(s => s.busy)
  const [preparing, setPreparing] = useState(false),
    [error, setError] = useState('')
  return (
    <>
      <button
        disabled={busy || preparing || !tracks.length}
        aria-label="下载这个列表"
        onClick={() =>
          void (async () => {
            const epoch = accountEpoch()
            setPreparing(true)
            setError('')
            try {
              const result = await prepareDownloadSelection(tracks, visibilityScope)
              if (!result || epoch !== accountEpoch()) return
              chooseDownload(result.tracks)
              setError(downloadSelectionMessage(result.failed, result.tracks.length))
            } catch (e) {
              if (epoch === accountEpoch()) setError(commandErrorMessage(e))
            } finally {
              if (epoch === accountEpoch()) setPreparing(false)
            }
          })()
        }
      >
        <Download />
        {busy || preparing ? '准备下载…' : '下载'}
      </button>
      {error && (
        <p className="large-error" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

export function LargeTrackActions({
  track,
  playlistId,
  onClose,
  onFavorite,
  queue = false,
  visibilityScope,
  replaceVideo,
  linked,
  onDeleteHistory,
  rowPrimary,
  onOpenUploader,
  onOpenDownloads,
  onNotify
}: {
  readonly onDeleteHistory?: () => void
  readonly replaceVideo?: () => void
  readonly visibilityScope?: string
  readonly playlistId?: string
  readonly track: Track
  readonly onClose: () => void
  readonly onFavorite: (track: Track) => Promise<void>
  readonly queue?: boolean
  readonly linked?: LinkedTrackActions
  readonly rowPrimary?: TrackActionRowPrimary
  readonly onOpenUploader?: (item: Collection) => void
  readonly onOpenDownloads?: () => void
  readonly onNotify?: (message: string) => void
}) {
  const offlineState = useOfflinePlayback()
  const unavailable = offlineUnavailable(track, offlineState)
  const visibilityRules = useVisibilityRules()
  useDesktopExtensions(state => state.extensions)
  const queued = useDownloadBatch(state => state.queued)
  const activeDownload = useDownloadBatch(state => state.active)
  const downloadBatchBusy = useDownloadBatch(state => state.busy)
  const [page, setPage] = useState<'menu' | 'playlists'>('menu'),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const [removing, setRemoving] = useState(false)
  const [downloadRemoval, setDownloadRemoval] = useState<DownloadRemovalSnapshot>()
  const [editor, setEditor] = useState<{track: Track; lyrics: boolean}>()
  const editRequest = useRef(0)
  const operationRef = useRef(0)
  const active = useRef(true)
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => {
    onCloseRef.current = onClose
  })
  const close = useCallback(() => {
    if (!active.current) return
    active.current = false
    onCloseRef.current()
  }, [])
  const client = useQueryClient(),
    epoch = accountEpoch()
  const hasDeleteHistory = Boolean(onDeleteHistory)
  const actionToken = useMemo(() => ({track, playlistId, visibilityScope, queue, linked, replaceVideo, rowPrimary, hasDeleteHistory, epoch}), [track, playlistId, visibilityScope, queue, linked, replaceVideo, rowPrimary, hasDeleteHistory, epoch])
  const latestActionToken = useRef(actionToken)
  const {openUploader, pending: uploaderPending} = useTrackUploader(actionToken, {
    onOpen: onOpenUploader,
    close,
    onError: setError,
    isCurrent: () => active.current && latestActionToken.current === actionToken
  })
  const previousActionToken = useRef(actionToken)
  useLayoutEffect(() => {
    latestActionToken.current = actionToken
    if (previousActionToken.current === actionToken) return
    previousActionToken.current = actionToken
    active.current = true
    ++editRequest.current
    ++operationRef.current
    setPage('menu')
    setBusy(false)
    setError('')
    setRemoving(false)
    setDownloadRemoval(undefined)
    setEditor(undefined)
  }, [actionToken])
  useEffect(() => {
    active.current = true
    const invalidate = () => {
      ++editRequest.current
      ++operationRef.current
    }
    const clear = () => {
      invalidate()
      setPage('menu')
      setBusy(false)
      setError('')
      setRemoving(false)
      setDownloadRemoval(undefined)
      setEditor(undefined)
      close()
    }
    window.addEventListener('bilimusic-account-changing', clear)
    return () => {
      active.current = false
      invalidate()
      window.removeEventListener('bilimusic-account-changing', clear)
    }
  }, [close])
  const downloadsQuery = useQuery({
    queryKey: accountQueryKey('downloads'),
    queryFn: listDownloads,
    networkMode: 'always',
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    refetchInterval: query => (downloadBatchBusy || query.state.data?.some(item => item.status === 'queued' || item.status === 'downloading') ? 1000 : false)
  })
  const downloads = useMemo(() => visibleDownloadQueue(downloadsQuery.data ?? [], queued, activeDownload), [downloadsQuery.data, queued, activeDownload])
  const playlists = useQuery({queryKey: accountQueryKey('playlists'), queryFn: listPlaylists, enabled: page === 'playlists' || Boolean(linked)})
  const canRemoveLinked = Boolean(linked && playlists.data?.some(item => item.biliFolderId === linked.folderId && !item.biliReadOnly))
  const detail = useQuery({queryKey: ['video-detail', epoch, track.source.bvid], queryFn: () => getVideoParts(track.source.bvid), enabled: (page === 'playlists' || (Boolean(linked) && !unavailable)) && !track.partCount, retry: false})
  const multipart = (track.partCount ?? detail.data?.parts.length ?? 0) > 1
  const linkedExpired = Boolean(linked && track.sourceExpired)
  const partsAvailable = Boolean(linked && (multipart || (!detail.data && !track.partCount)))
  const effectiveRowPrimary: TrackActionRowPrimary = rowPrimary ?? defaultRowPrimary(track, queue, linked, partsAvailable, visibilityScope)
  const multipartCard = multipart && (track.resolveParts === true || (!playlistId && (Boolean(linked) || effectiveRowPrimary === 'detail')))
  const actionTrack = multipartCard ? {...track, resolveParts: true} : track
  const canEdit = !multipartCard && (!track.resolveParts || (Boolean(linked) && Boolean(track.partCount || detail.data)))
  const canFavorite = !multipartCard && !track.resolveParts && (playlistId !== FAVORITES_PLAYLIST_ID || track.liked)
  const capabilities = playlistCapabilities({items: [actionTrack.resolveParts ? {kind: 'video', bvid: actionTrack.source.bvid, title: actionTrack.title} : {kind: 'track', track: actionTrack}]}, {[track.source.bvid]: track.partCount || detail.data?.parts.length || 0})
  const refresh = () => {
    void client.invalidateQueries({queryKey: accountQueryKey('library')})
    void client.invalidateQueries({queryKey: accountQueryKey('home-recent')})
    void client.invalidateQueries({queryKey: accountQueryKey('playlists')})
  }
  const autoMatch = useTrackAutoMatch(refresh)
  const run = async (fn: () => Promise<unknown>) => {
    if (!active.current || epoch !== accountEpoch() || latestActionToken.current !== actionToken) return
    const operation = ++operationRef.current
    const current = () => active.current && epoch === accountEpoch() && latestActionToken.current === actionToken && operation === operationRef.current
    setError('')
    setBusy(true)
    try {
      await fn()
      if (current()) close()
    } catch (e) {
      if (current()) setError(commandErrorMessage(e))
    } finally {
      if (active.current && epoch === accountEpoch() && operation === operationRef.current) setBusy(false)
    }
  }
  const edit = async (lyrics: boolean) => {
    if (!active.current || epoch !== accountEpoch() || latestActionToken.current !== actionToken) return
    const operation = ++editRequest.current
    const current = () => active.current && epoch === accountEpoch() && latestActionToken.current === actionToken && operation === editRequest.current
    setError('')
    setBusy(true)
    try {
      const saved = await prepareEditableTrack(track, current)
      if (saved && current()) setEditor({track: lyrics ? saved : {...saved, importedEntry: track.importedEntry}, lyrics})
    } catch (cause) {
      if (current()) setError(commandErrorMessage(cause))
    } finally {
      if (active.current && epoch === accountEpoch() && operation === editRequest.current) setBusy(false)
    }
  }
  const playFromMenu = () => {
    const target = actionTrack.source.cid > 0 && !actionTrack.resolveParts ? actionTrack : {...actionTrack, resolveParts: true}
    void usePlayerStore.getState().playFromList([target], target.id)
    close()
  }
  const changeFavorite = async () => {
    if (playlistId !== FAVORITES_PLAYLIST_ID) return onFavorite(track)
    await removeTrackFromPlaylist(FAVORITES_PLAYLIST_ID, track.id)
    if (epoch !== accountEpoch()) return
    usePlayerStore.getState().updateTrack({...track, liked: false})
    refresh()
  }
  const buildAvailability = (): TrackActionCallbacks => ({
    play: actionAvailable,
    playNext: actionAvailable,
    favorite: when(canFavorite, actionAvailable),
    addToPlaylist: actionAvailable,
    openUploader,
    openParts: when(partsAvailable, actionAvailable),
    replaceVideo: when(Boolean(replaceVideo), actionAvailable),
    download: when(track.source.provider === 'bilibili', actionAvailable),
    cancelDownload: actionAvailable,
    retryDownload: actionAvailable,
    removeDownload: actionAvailable,
    editMetadata: when(canEdit, actionAvailable),
    editLyrics: when(canEdit, actionAvailable),
    hide: when(Boolean(visibilityScope), actionAvailable),
    removeLinked: when(canRemoveLinked, actionAvailable),
    deleteHistory: when(Boolean(onDeleteHistory), actionAvailable),
    removePlaylist: when(Boolean(playlistId && playlistId !== FAVORITES_PLAYLIST_ID), actionAvailable),
    removeQueue: when(queue, actionAvailable),
    extension: actionAvailable,
    manageDownloads: when(Boolean(onOpenDownloads), actionAvailable)
  })
  const buildCallbacks = (): TrackActionCallbacks => {
    const callbacks: TrackActionCallbacks = {
      play: playFromMenu,
      playNext: () => {
        usePlayerStore.getState().playNext([actionTrack])
        close()
      },
      favorite: when(canFavorite, () => run(changeFavorite)),
      addToPlaylist: () => setPage('playlists'),
      openUploader,
      openParts: when(partsAvailable, () => {
        close()
        linked?.openParts()
      }),
      replaceVideo: when(Boolean(replaceVideo), () => {
        close()
        replaceVideo?.()
      }),
      download: when(
        track.source.provider === 'bilibili',
        () =>
          void run(async () => {
            const result = await prepareDownloadSelection([actionTrack], visibilityScope)
            if (!result || !active.current || latestActionToken.current !== actionToken || epoch !== accountEpoch()) return
            if (!result.tracks.length) throw Error(downloadSelectionMessage(result.failed, 0))
            chooseDownload(result.tracks)
          })
      ),
      cancelDownload: records => {
        const target = records[0]
        if (!target) return
        const latestBatch = useDownloadBatch.getState()
        if (latestBatch.queued.some(item => item.id === target.id)) void removeQueuedTrack(target.id, client)
        else void cancelDownload(target, client).catch(cause => (epoch === accountEpoch() ? setError(commandErrorMessage(cause)) : undefined))
        close()
      },
      retryDownload: record => {
        if (epoch !== accountEpoch()) return
        close()
        chooseDownload([track], undefined, record.status === 'failed' ? {[record.trackId]: record.options?.directory || record.targetPath.replace(/[\\/][^\\/]+$/, '')} : undefined)
      },
      removeDownload: records => {
        if (!records.length) return
        const snapshot = createDownloadRemovalSnapshot(track, records, accountEpoch())
        if (!snapshot) {
          void client.invalidateQueries({queryKey: accountQueryKey('downloads')})
          setError('下载记录已变化，已刷新，请重新确认')
          return
        }
        setDownloadRemoval(snapshot)
      },
      editMetadata: when(canEdit, () => void edit(false)),
      editLyrics: when(canEdit, () => void edit(true)),
      hide: when(Boolean(visibilityScope), async () => {
        const scope = visibilityScope!
        const hidden = trackHidden(actionTrack, scope, useContentVisibility.getState().rules)
        const current = () => active.current && epoch === accountEpoch() && latestActionToken.current === actionToken
        try {
          await saveVisibility([visibilityChange(actionTrack, scope, !hidden)])
          if (current()) close()
        } catch (cause) {
          if (current()) setError(commandErrorMessage(cause))
        }
      }),
      removeLinked: when(canRemoveLinked, () => {
        close()
        linked?.remove()
      }),
      deleteHistory: when(Boolean(onDeleteHistory), () => {
        close()
        onDeleteHistory?.()
      }),
      removePlaylist: when(Boolean(playlistId && playlistId !== FAVORITES_PLAYLIST_ID), () => {
        setRemoving(true)
      }),
      removeQueue: when(queue, () => {
        usePlayerStore.getState().removeFromQueue(track.id)
        close()
      }),
      extension: (plugin, command) => {
        if (epoch !== accountEpoch()) return
        close()
        void executeExtension(plugin, {command}, {tracks: [track]}).catch(() => undefined)
      }
    }
    if (onOpenDownloads)
      callbacks.manageDownloads = () => {
        close()
        onOpenDownloads()
      }
    return callbacks
  }
  const buildInput = (callbacks: TrackActionCallbacks, reactiveDownloads?: readonly DownloadRecord[]): TrackActionInput => {
    const liveOffline = useOfflinePlayback.getState()
    const rules = useContentVisibility.getState().rules || visibilityRules
    const batch = useDownloadBatch.getState()
    const liveDownloads = reactiveDownloads ?? visibleDownloadQueue(client.getQueryData<DownloadRecord[]>(accountQueryKey('downloads')) ?? downloadsQuery.data ?? [], batch.queued, batch.active)
    const liveExtensions = hasExtensionHost ? useDesktopExtensions.getState().extensions : []
    const commands = liveExtensions.flatMap(({manifest}) => (manifest.contributes?.commands ?? []).filter(command => command.placements?.includes('track.context')).map(command => ({plugin: manifest.id, id: command.id, title: command.title, icon: command.icon})))
    const visibility = visibilityScope ? {scope: visibilityScope, hidden: trackHidden(actionTrack, visibilityScope, rules)} : undefined
    return {
      track: actionTrack,
      rowPrimary: effectiveRowPrimary,
      parts: 'video',
      playlistId,
      favoritesPlaylistId: FAVORITES_PLAYLIST_ID,
      recent: Boolean(onDeleteHistory),
      queue,
      visibility,
      linked: linked ? {multipart, expired: linkedExpired} : undefined,
      offline: liveOffline.offline,
      offlineUnavailable: offlineUnavailable(actionTrack, liveOffline),
      downloads: liveDownloads,
      favoritePending: busy,
      downloadBusy: batch.busy,
      extensionHost: hasExtensionHost,
      extensionCommands: commands,
      callbacks
    }
  }
  const input = buildInput(buildAvailability(), downloads)
  const actions = selectTrackActions(input)
  const execute = (id: string) => {
    if (uploaderPending) return
    if (!active.current || latestActionToken.current !== actionToken) return
    if (epoch !== accountEpoch()) {
      close()
      return
    }
    const latestInput = buildInput(buildCallbacks())
    const action = selectedTrackAction(latestInput, id, actions)
    if (!action || action.disabled) return
    if (!active.current || latestActionToken.current !== actionToken || epoch !== accountEpoch()) return
    const callbacks = latestInput.callbacks ?? {}
    if (action.extension) {
      void callbacks.extension?.(action.extension.plugin, action.extension.id)
      return
    }
    switch (action.kind) {
      case 'play':
        return void callbacks.play?.()
      case 'play-next':
        return void callbacks.playNext?.()
      case 'favorite':
        return void callbacks.favorite?.()
      case 'add-to-playlist':
        return void callbacks.addToPlaylist?.()
      case 'open-uploader':
        return void callbacks.openUploader?.()
      case 'open-parts':
        return void callbacks.openParts?.()
      case 'replace-video':
        return void callbacks.replaceVideo?.()
      case 'download':
        return void callbacks.download?.()
      case 'cancel-download':
        return void callbacks.cancelDownload?.(action.records ?? [])
      case 'download-manage':
        return void callbacks.manageDownloads?.()
      case 'retry-download':
        return action.records?.[0] && void callbacks.retryDownload?.(action.records[0])
      case 'remove-download':
        return void callbacks.removeDownload?.(action.records ?? [])
      case 'edit-metadata':
        return void callbacks.editMetadata?.()
      case 'edit-lyrics':
        return void callbacks.editLyrics?.()
      case 'hide':
        return void callbacks.hide?.()
      case 'remove-linked':
        return void callbacks.removeLinked?.()
      case 'remove-history':
        return void callbacks.deleteHistory?.()
      case 'remove-playlist':
        return void callbacks.removePlaylist?.()
      case 'remove-queue':
        return void callbacks.removeQueue?.()
    }
  }
  const extensionCount = actions.filter(action => action.group === 'extension').length
  const menuButtons: ReactNode[] = []
  let extensionHeading = false
  for (const action of actions) {
    if (action.group === 'extension' && extensionCount > 1 && !extensionHeading) {
      extensionHeading = true
      menuButtons.push(
        <p key="extension-commands-heading" className="large-action-group-label" role="presentation">
          扩展命令
        </p>
      )
    }
    menuButtons.push(
      <button key={action.id} data-focus={action.kind === 'open-uploader' ? 'track-open-uploader' : undefined} type="button" className={action.danger ? 'action-danger' : undefined} disabled={action.disabled || uploaderPending} onClick={() => execute(action.id)}>
        {actionIcon(action)}
        {action.kind === 'open-uploader' && uploaderPending ? '正在读取 UP 主…' : action.label}
      </button>
    )
  }
  if (editor?.lyrics) return <LargeLyricSearch track={editor.track} onClose={close} />
  if (editor)
    return (
      <MetadataDialog
        track={editor.track}
        onClose={close}
        onAutoMatch={() => {
          const target = editor.track
          void (async () => {
            const notice = await autoMatch.run(target)
            if (!active.current || epoch !== accountEpoch()) return
            if (notice) onNotify?.(notice.message)
            close()
          })()
        }}
        autoMatching={autoMatch.matching.has(editor.track.id)}
        autoMatchDisabled={offlineUnavailable(editor.track, offlineState) || Boolean(editor.track.sourceExpired)}
        onSaved={saved => {
          if (!active.current || epoch !== accountEpoch()) return
          usePlayerStore.getState().updateTrack(saved)
          refresh()
          close()
        }}
        renderDialog={(body, closeEditor) => (
          <LargeDialog title="编辑歌曲信息" className="large-metadata-editor" onClose={closeEditor}>
            {body}
          </LargeDialog>
        )}
      />
    )
  return (
    <LargeDialog title={page === 'menu' ? track.displayTitle || track.title : '收藏到歌单'} onClose={close}>
      {removing && playlistId && (
        <ConfirmRemovalDialog
          title="移出歌单"
          confirmLabel="移除歌曲"
          onClose={() => setRemoving(false)}
          onConfirm={async current => {
            if (!active.current || epoch !== accountEpoch() || !current()) return
            await removeTrackFromPlaylist(playlistId, track.id)
            if (!active.current || epoch !== accountEpoch() || !current()) return
            await Promise.all(['library', 'playlists', 'home-recent'].map(key => client.invalidateQueries({queryKey: accountQueryKey(key)})))
            if (active.current && epoch === accountEpoch() && current()) close()
          }}
        >
          从当前歌单移除「{track.displayTitle || track.title}」？歌曲仍会保留在其他歌单和音乐库中。
        </ConfirmRemovalDialog>
      )}
      {downloadRemoval && (
        <ConfirmRemovalDialog
          title="删除文件"
          confirmLabel="删除"
          onClose={() => setDownloadRemoval(undefined)}
          onConfirm={async current => {
            const snapshot = downloadRemoval
            const session = snapshot.epoch
            if (!active.current || session !== accountEpoch() || !current()) return
            let latest: DownloadRecord[]
            try {
              latest = await listDownloads()
            } catch (cause) {
              if (active.current && session === accountEpoch() && current()) throw Error(commandErrorMessage(cause, '读取下载记录失败，请重试'))
              return
            }
            if (!active.current || session !== accountEpoch() || !current()) return
            if (!downloadRemovalSnapshotCurrent(snapshot, latest)) {
              await client.invalidateQueries({queryKey: accountQueryKey('downloads')})
              if (active.current && session === accountEpoch() && current()) setError('下载记录已变化，已刷新，请重新确认')
              return
            }
            const result = await removeDownloads(snapshot.records.map(record => record.id))
            if (session === accountEpoch()) await client.invalidateQueries({queryKey: accountQueryKey('downloads')})
            if (!active.current || session !== accountEpoch() || !current()) return
            if (result.failed.length) throw Error(commandErrorMessage(result.failed[0].message, '删除下载失败，请重试'))
            setDownloadRemoval(undefined)
          }}
        >
          删除「{downloadRemoval.title}」的下载文件和下载记录？歌单和收藏不受影响。
        </ConfirmRemovalDialog>
      )}
      <div className="large-action-list">
        {page === 'menu' ? (
          <>
            {menuButtons}
            {downloadsQuery.error && <p role="alert">{commandErrorMessage(downloadsQuery.error)}</p>}
          </>
        ) : (
          <>
            {playlists.data
              ?.filter(p => (p.biliFolderId ? capabilities.linked && !p.biliReadOnly : capabilities.local))
              .map(p => (
                <button
                  key={p.id}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const saved = await saveLibraryTrack(track)
                      if (!active.current || latestActionToken.current !== actionToken || epoch !== accountEpoch()) return
                      if (p.biliFolderId) {
                        await changeLinkedVideo(p.biliFolderId, track.source.bvid, true)
                      } else {
                        await addTrackToPlaylist(p.id, saved.id)
                      }
                      await client.invalidateQueries({queryKey: accountQueryKey('playlists')})
                      await client.invalidateQueries({queryKey: accountQueryKey('library')})
                    })
                  }
                >
                  {p.biliFolderId ? <Link2 /> : <ListMusic />}
                  {p.name}
                </button>
              ))}
            {playlists.isPending && <p role="status">正在读取歌单…</p>}
            {(playlists.error || detail.error) && <p role="alert">{commandErrorMessage(playlists.error || detail.error)}</p>}
            <button onClick={() => setPage('menu')}>返回歌曲操作</button>
          </>
        )}
        {error && (
          <p className="large-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </LargeDialog>
  )
}
