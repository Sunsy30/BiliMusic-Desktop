import {popupOrigin} from '../../shared/popupOrigin'
import {PanelTransition} from '../../shared/PanelTransition'
import {HistoryDeleteDialog} from './HistoryDeleteDialog'
import {ConfirmRemovalDialog} from '../../shared/ConfirmRemovalDialog'
import {isTopOverlay} from '../../shared/overlayStack'
import {useOverlayDismiss} from '../../shared/useOverlayDismiss'
import {offlineUnavailable, useOfflinePlayback} from '../player/offlinePlayback'
import {trackHidden, visibilityChange} from '../../domain/contentVisibility'
import {useContentVisibility, saveVisibility, useVisibilityRules} from '../../services/contentVisibility'
import {accountQueryKey} from '../../services/queryKeys'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {ContributionIcon} from '../plugins/Contributions'
import {executeExtension, hasExtensionHost, useDesktopExtensions} from '../plugins/host'
import {Captions, Download, Eye, EyeOff, FolderPlus, Heart, ListMusic, ListVideo, LoaderCircle, Pencil, Play, Puzzle, RefreshCw, RotateCw, Sparkles, Trash2, UserRound, X} from '../../shared/icons'
import {useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import type {IconReference} from '../../../packages/plugin-sdk/sdk.mjs'
import type {DownloadRecord} from '../../domain/downloads'
import type {Collection} from '../../services/collections'
import {useTrackUploader} from './useTrackUploader'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage, FAVORITES_PLAYLIST_ID, listDownloads, removeDownloads, removeTrackFromPlaylist, saveLibraryTrack} from '../../services/desktopApi'
import {DownloadDialogHost} from '../downloads/DownloadDialog'
import {cancelDownload, removeQueuedTrack, useDownloadBatch, visibleDownloadQueue} from '../downloads/downloadBatch'
import {chooseDownload} from '../downloads/downloadRequest'
import {downloadSelectionMessage, prepareDownloadSelection} from '../downloads/downloadSelection'
import {TrackLyricsDialog} from '../lyrics/TrackLyricsDialog'
import {usePlayerStore} from '../player/playerStore'
import {MetadataDialog} from './MetadataDialog'
import {PlaylistPicker} from './PlaylistPicker'
import {prepareEditableTrack} from './editableTrack'
import {chooseTrackPlaylist, useTrackActions} from './trackActionStore'
import {createDownloadRemovalSnapshot, downloadRemovalSnapshotCurrent, selectTrackActions, selectedTrackAction, type DownloadRemovalSnapshot, type TrackAction, type TrackActionCallbacks, type TrackActionInput} from './trackActionModel'
import {useTrackAutoMatch} from './useTrackAutoMatch'

export {PlaylistButton, TrackMenuButton} from './TrackMenuButton'

type OpenMenu = NonNullable<ReturnType<typeof useTrackActions.getState>['menu']>
const actionAvailable = () => undefined

function actionIcon(action: TrackAction): ReactNode {
  if (action.extension) {
    if (action.extension.icon && typeof action.extension.icon === 'object') return <ContributionIcon plugin={action.extension.plugin} icon={action.extension.icon as IconReference} size={15} />
    return <Puzzle size={15} />
  }
  switch (action.kind) {
    case 'play':
      return <Play size={15} />
    case 'play-next':
      return <ListMusic size={15} />
    case 'favorite':
      return <Heart size={15} fill={action.label === '取消喜欢' ? 'currentColor' : 'none'} />
    case 'add-to-playlist':
      return <FolderPlus size={15} />
    case 'open-parts':
      return <ListVideo size={15} />
    case 'open-uploader':
      return <UserRound size={15} />
    case 'replace-video':
      return <RefreshCw size={15} />
    case 'download':
    case 'download-manage':
      return <Download size={15} />
    case 'download-progress':
      return <LoaderCircle size={15} />
    case 'cancel-download':
      return <X size={15} />
    case 'retry-download':
      return <RotateCw size={15} />
    case 'edit-metadata':
      return <Pencil size={15} />
    case 'edit-lyrics':
      return <Captions size={15} />
    case 'hide':
      return action.label === '恢复显示' ? <Eye size={15} /> : <EyeOff size={15} />
    case 'remove-download':
    case 'remove-linked':
    case 'remove-history':
    case 'remove-playlist':
    case 'remove-queue':
      return <Trash2 size={15} />
    default:
      return <Sparkles size={15} />
  }
}

function nextMenuIndex(currentIndex: number, length: number, step: number) {
  if (currentIndex < 0) return step < 0 ? length - 1 : 0
  return (currentIndex + step + length) % length
}

function focusRelativeMenuButton(panel: HTMLElement | null, step: number) {
  if (!panel) return
  const buttons = [...panel.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
  if (!buttons.length) {
    panel.focus({preventScroll: true})
    return
  }
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  buttons[nextMenuIndex(index, buttons.length, step)]?.focus({preventScroll: true})
}

export function TrackActionsHost({onOpenDownloads, onOpenUploader}: {readonly onOpenUploader?: (item: Collection) => void; readonly onOpenDownloads?: () => void} = {}) {
  const offlineState = useOfflinePlayback()
  const {menu, adding} = useTrackActions()
  useVisibilityRules()
  useDesktopExtensions(state => state.extensions)
  const queued = useDownloadBatch(state => state.queued)
  const activeDownload = useDownloadBatch(state => state.active)
  const downloadBusy = useDownloadBatch(state => state.busy)
  const [editing, setEditing] = useState<Track | null>(null)
  const [matching, setMatching] = useState<Track | null>(null)
  const [error, setError] = useState('')
  const [historyTrack, setHistoryTrack] = useState<Track>()
  const [removal, setRemoval] = useState<{playlistId: string; track: Track}>()
  const [downloadRemoval, setDownloadRemoval] = useState<DownloadRemovalSnapshot>()
  const element = useRef<HTMLDivElement>(null)
  const menuLayer = useRef<HTMLDivElement>(null)
  const editRequest = useRef(0)
  const client = useQueryClient()
  const downloadsQuery = useQuery({
    queryKey: accountQueryKey('downloads'),
    queryFn: listDownloads,
    networkMode: 'always',
    enabled: Boolean(menu),
    refetchOnMount: 'always',
    refetchOnWindowFocus: menu ? 'always' : false,
    refetchInterval: query => (menu && (downloadBusy || query.state.data?.some(item => item.status === 'queued' || item.status === 'downloading')) ? 1000 : false)
  })
  const downloads = useMemo(() => visibleDownloadQueue(downloadsQuery.data ?? [], queued, activeDownload), [downloadsQuery.data, queued, activeDownload])
  useEffect(() => {
    const clear = () => {
      ++editRequest.current
      useTrackActions.setState({menu: null, adding: null})
      setEditing(null)
      setHistoryTrack(undefined)
      setRemoval(undefined)
      setDownloadRemoval(undefined)
      setMatching(null)
    }
    window.addEventListener('bilimusic-account-changing', clear)
    return () => {
      ++editRequest.current
      window.removeEventListener('bilimusic-account-changing', clear)
    }
  }, [])
  const closeMenu = () => useTrackActions.setState({menu: null})
  const {openUploader, pending: uploaderPending} = useTrackUploader(menu, {
    onOpen: onOpenUploader,
    close: closeMenu,
    isCurrent: () => useTrackActions.getState().menu === menu,
    onError: message => {
      closeMenu()
      setError(message)
    }
  })
  useOverlayDismiss(menuLayer, Boolean(menu), closeMenu, true)
  useEffect(() => {
    if (!menu) return
    const trapTab = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.defaultPrevented || !menuLayer.current || !isTopOverlay(menuLayer.current)) return
      const panel = element.current
      if (!panel) return
      event.preventDefault()
      event.stopPropagation()
      focusRelativeMenuButton(panel, event.shiftKey ? -1 : 1)
    }
    window.addEventListener('keydown', trapTab, true)
    return () => window.removeEventListener('keydown', trapTab, true)
  }, [menu])
  useLayoutEffect(() => {
    const panel = element.current
    if (!panel || !menu) return
    const previous = document.activeElement
    const viewport = window.visualViewport
    const place = () => {
      const left = viewport?.offsetLeft ?? 0
      const top = viewport?.offsetTop ?? 0
      const width = viewport?.width ?? window.innerWidth
      const height = viewport?.height ?? window.innerHeight
      panel.style.left = `${Math.max(left + 8, Math.min(menu.x, left + width - panel.offsetWidth - 8))}px`
      panel.style.top = `${Math.max(top + 8, Math.min(menu.y, top + height - panel.offsetHeight - 8))}px`
      panel.style.transformOrigin = popupOrigin(menu.x, menu.y, panel.offsetLeft, panel.offsetTop, panel.offsetWidth, panel.offsetHeight)
    }
    place()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : undefined
    observer?.observe(panel)
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    window.addEventListener('resize', place)
    panel.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({preventScroll: true})
    return () => {
      observer?.disconnect()
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
      window.removeEventListener('resize', place)
      if (previous instanceof HTMLElement && previous.isConnected && !previous.closest('[inert]')) previous.focus({preventScroll: true})
    }
  }, [menu])
  const refresh = () => {
    void client.invalidateQueries({queryKey: accountQueryKey('library')})
    void client.invalidateQueries({queryKey: accountQueryKey('home-recent')})
    void client.invalidateQueries({queryKey: accountQueryKey('playlists')})
  }
  const autoMatch = useTrackAutoMatch(refresh)
  const edit = async (track: Track, lyrics = false, requireSingle = false) => {
    const epoch = accountEpoch(),
      request = ++editRequest.current
    const current = () => epoch === accountEpoch() && request === editRequest.current
    useTrackActions.setState({menu: null})
    try {
      const saved = requireSingle ? await prepareEditableTrack(track, current) : await saveLibraryTrack(track)
      if (!saved || !current()) return
      if (lyrics) setMatching(saved)
      else setEditing({...saved, importedEntry: track.importedEntry})
    } catch (cause) {
      if (current()) setError(commandErrorMessage(cause))
    }
  }
  const download = async (track: Track, scope: string | undefined, allParts: boolean) => {
    closeMenu()
    if (!allParts) {
      chooseDownload([track])
      return
    }
    const epoch = accountEpoch()
    try {
      const target = (track.partCount ?? 0) > 1 || track.source.cid <= 0 ? {...track, resolveParts: true} : track
      const result = await prepareDownloadSelection([target], scope)
      if (!result || epoch !== accountEpoch()) return
      if (result.tracks.length) chooseDownload(result.tracks)
      const message = downloadSelectionMessage(result.failed, result.tracks.length)
      if (message) setError(message)
    } catch (cause) {
      if (epoch === accountEpoch()) setError(commandErrorMessage(cause))
    }
  }
  const buildAvailability = (menuValue: OpenMenu): TrackActionCallbacks => {
    const track = menuValue.track
    const linked = menuValue.linkedVideo
    const multipartCard = Boolean(linked?.multipart || menuValue.videoCard?.multipart)
    return {
      play: actionAvailable,
      playNext: actionAvailable,
      addToPlaylist: actionAvailable,
      download: track.source.provider === 'bilibili' ? actionAvailable : undefined,
      removeDownload: actionAvailable,
      retryDownload: actionAvailable,
      cancelDownload: actionAvailable,
      editMetadata: !multipartCard ? actionAvailable : undefined,
      editLyrics: menuValue.editLyrics && !multipartCard ? actionAvailable : undefined,
      hide: menuValue.visibilityScope ? actionAvailable : undefined,
      openUploader,
      openParts: menuValue.openParts ? actionAvailable : undefined,
      replaceVideo: menuValue.replaceVideo ? actionAvailable : undefined,
      removeLinked: linked?.onRemove ? actionAvailable : undefined,
      deleteHistory: menuValue.recentHistory ? actionAvailable : undefined,
      removePlaylist: menuValue.playlistId && menuValue.playlistId !== FAVORITES_PLAYLIST_ID ? actionAvailable : undefined,
      favorite: menuValue.favorite && !multipartCard ? actionAvailable : undefined,
      extension: actionAvailable,
      manageDownloads: onOpenDownloads && !menuValue.removeDownload ? actionAvailable : undefined
    }
  }
  const buildCallbacks = (menuValue: OpenMenu): TrackActionCallbacks => {
    const track = menuValue.track
    const linked = menuValue.linkedVideo
    const videoCard = Boolean(linked || menuValue.videoCard)
    const multipartCard = Boolean(linked?.multipart || menuValue.videoCard?.multipart)
    const callbacks: TrackActionCallbacks = {
      play: () => {
        if (menuValue.play) menuValue.play()
        else if (menuValue.tracks?.length) void usePlayerStore.getState().playFromList(menuValue.tracks, track.id)
        else void usePlayerStore.getState().play(track)
        useTrackActions.setState({menu: null})
      },
      playNext: () => {
        if (menuValue.playNext) menuValue.playNext()
        else usePlayerStore.getState().playNext([track])
        useTrackActions.setState({menu: null})
      },
      addToPlaylist: () => chooseTrackPlaylist([track]),
      download: track.source.provider === 'bilibili' ? () => void download(track, menuValue.visibilityScope, videoCard) : undefined,
      removeDownload: records => {
        if (menuValue.removeDownload) {
          if (menuValue.epoch !== undefined && menuValue.epoch !== accountEpoch()) return
          closeMenu()
          menuValue.removeDownload()
        } else if (records.length) {
          const snapshot = createDownloadRemovalSnapshot(track, records, accountEpoch())
          if (!snapshot) {
            void client.invalidateQueries({queryKey: accountQueryKey('downloads')})
            setError('下载记录已变化，已刷新，请重新确认')
            return
          }
          setDownloadRemoval(snapshot)
          closeMenu()
        }
      },
      retryDownload: record => {
        const epoch = accountEpoch()
        closeMenu()
        if (epoch !== accountEpoch()) return
        chooseDownload([track], undefined, record.status === 'failed' ? {[record.trackId]: record.options?.directory || record.targetPath.replace(/[\\/][^\\/]+$/, '')} : undefined)
      },
      cancelDownload: records => {
        const epoch = accountEpoch()
        const target = records[0]
        if (!target) return
        const latestBatch = useDownloadBatch.getState()
        if (latestBatch.queued.some(item => item.id === target.id)) void removeQueuedTrack(target.id, client)
        else void cancelDownload(target, client).catch(cause => (epoch === accountEpoch() ? setError(commandErrorMessage(cause)) : undefined))
        closeMenu()
      },
      editMetadata: !multipartCard ? () => void edit(track, false, videoCard) : undefined,
      editLyrics: menuValue.editLyrics && !multipartCard ? () => void edit(track, true, videoCard) : undefined,
      hide: menuValue.visibilityScope
        ? async () => {
            const scope = menuValue.visibilityScope!
            const epoch = accountEpoch()
            const hidden = trackHidden(track, scope, useContentVisibility.getState().rules)
            try {
              await saveVisibility([visibilityChange(track, scope, !hidden)])
            } catch (cause) {
              if (epoch === accountEpoch()) setError(commandErrorMessage(cause))
            }
          }
        : undefined,
      openUploader,
      openParts: menuValue.openParts
        ? () => {
            const openParts = menuValue.openParts
            useTrackActions.setState({menu: null})
            openParts?.()
          }
        : undefined,
      replaceVideo: menuValue.replaceVideo
        ? () => {
            const replace = menuValue.replaceVideo
            useTrackActions.setState({menu: null})
            replace?.()
          }
        : undefined,
      removeLinked: linked?.onRemove
        ? () => {
            closeMenu()
            linked.onRemove?.()
          }
        : undefined,
      deleteHistory: menuValue.recentHistory
        ? () => {
            setHistoryTrack(track)
            closeMenu()
          }
        : undefined,
      removePlaylist:
        menuValue.playlistId && menuValue.playlistId !== FAVORITES_PLAYLIST_ID
          ? () => {
              setRemoval({playlistId: menuValue.playlistId!, track})
              closeMenu()
            }
          : undefined,
      favorite:
        menuValue.favorite && !multipartCard
          ? () => {
              closeMenu()
              return menuValue.favorite?.()
            }
          : undefined,
      extension: (plugin, command) => {
        if (menuValue.epoch !== undefined && menuValue.epoch !== accountEpoch()) return
        closeMenu()
        void executeExtension(plugin, {command}, {tracks: [track]}).catch(() => undefined)
      }
    }
    if (onOpenDownloads && !menuValue.removeDownload)
      callbacks.manageDownloads = () => {
        closeMenu()
        onOpenDownloads()
      }
    return callbacks
  }
  const buildInput = (menuValue: OpenMenu, callbacks: TrackActionCallbacks, reactiveDownloads?: readonly DownloadRecord[]): TrackActionInput => {
    const track = menuValue.track
    const rules = useContentVisibility.getState().rules
    const liveOffline = useOfflinePlayback.getState()
    const batch = useDownloadBatch.getState()
    const liveDownloads = reactiveDownloads ?? visibleDownloadQueue(client.getQueryData<DownloadRecord[]>(accountQueryKey('downloads')) ?? downloadsQuery.data ?? [], batch.queued, batch.active)
    const liveExtensions = hasExtensionHost ? useDesktopExtensions.getState().extensions : []
    const commands = liveExtensions.flatMap(({manifest}) => (manifest.contributes?.commands ?? []).filter(command => command.placements?.includes('track.context')).map(command => ({plugin: manifest.id, id: command.id, title: command.title, icon: command.icon})))
    const linked = menuValue.linkedVideo
    const linkedExpired = Boolean(linked && track.sourceExpired)
    const visibility = menuValue.visibilityScope ? {scope: menuValue.visibilityScope, hidden: trackHidden(track, menuValue.visibilityScope, rules)} : undefined
    return {
      track,
      rowPrimary: menuValue.rowPrimary ?? 'play',
      parts: menuValue.linkedVideo ? 'video' : 'episode',
      playlistId: menuValue.playlistId,
      favoritesPlaylistId: FAVORITES_PLAYLIST_ID,
      recent: menuValue.recentHistory,
      visibility,
      linked: linked ? {multipart: linked.multipart, expired: linkedExpired} : undefined,
      offline: liveOffline.offline,
      offlineUnavailable: offlineUnavailable(track, liveOffline),
      downloads: liveDownloads,
      downloadRecord: menuValue.downloadRecord,
      favoritePending: menuValue.favoritePending,
      downloadBusy: batch.busy,
      extensionHost: hasExtensionHost,
      extensionCommands: commands,
      callbacks
    }
  }
  const input = menu ? buildInput(menu, buildAvailability(menu), downloads) : undefined
  const actions = input ? selectTrackActions(input) : []
  const execute = (id: string) => {
    if (uploaderPending) return
    if (!menu) return
    const liveMenu = useTrackActions.getState().menu
    if (!liveMenu || liveMenu !== menu || liveMenu.token !== menu.token) return
    if (menu.epoch !== undefined && menu.epoch !== accountEpoch()) {
      useTrackActions.setState({menu: null})
      return
    }
    const latestInput = buildInput(menu, buildCallbacks(menu))
    const latest = selectedTrackAction(latestInput, id, actions)
    if (!latest || latest.disabled) return
    const current = useTrackActions.getState().menu
    if (!current || current !== menu || current.token !== menu.token) return
    if (latest.kind === 'open-uploader') return void latestInput.callbacks?.openUploader?.()
    useTrackActions.setState({menu: null})
    if (latest.extension) {
      const extension = latest.extension
      if (menu.epoch !== undefined && menu.epoch !== accountEpoch()) return
      void latestInput.callbacks?.extension?.(extension.plugin, extension.id)
      return
    }
    const callbacks = latestInput.callbacks ?? {}
    switch (latest.kind) {
      case 'play':
        return void callbacks.play?.()
      case 'play-next':
        return void callbacks.playNext?.()
      case 'favorite':
        return void callbacks.favorite?.()
      case 'add-to-playlist':
        return void callbacks.addToPlaylist?.()
      case 'open-parts':
        return void callbacks.openParts?.()
      case 'replace-video':
        return void callbacks.replaceVideo?.()
      case 'download':
        return void callbacks.download?.()
      case 'cancel-download':
        return void callbacks.cancelDownload?.(latest.records ?? [])
      case 'download-manage':
        return void callbacks.manageDownloads?.()
      case 'retry-download':
        return latest.records?.[0] && void callbacks.retryDownload?.(latest.records[0])
      case 'remove-download':
        return void callbacks.removeDownload?.(latest.records ?? [])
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
        <p key="extension-commands-heading" className="track-menu-group-label" role="presentation">
          扩展命令
        </p>
      )
    }
    menuButtons.push(
      <button key={action.id} type="button" role="menuitem" className={[action.danger ? 'action-danger' : '', action.kind === 'download-progress' ? 'track-menu-progress' : ''].filter(Boolean).join(' ') || undefined} disabled={action.disabled || uploaderPending} onClick={() => execute(action.id)}>
        {actionIcon(action)}
        {action.kind === 'open-uploader' && uploaderPending ? '正在读取 UP 主…' : action.label}
      </button>
    )
  }
  return createPortal(
    <>
      <PanelTransition>
        {menu && (
          <div className="track-menu-layer" ref={menuLayer}>
            <div
              className="track-menu-scrim"
              role="presentation"
              onClick={event => {
                event.stopPropagation()
                closeMenu()
              }}
              onContextMenu={event => {
                event.preventDefault()
                event.stopPropagation()
                const layer = menuLayer.current
                const {clientX, clientY, screenX, screenY} = event
                let underlying: Element | null = null
                if (layer && typeof document.elementsFromPoint === 'function') {
                  underlying = document.elementsFromPoint(clientX, clientY).find(node => !layer.contains(node)) ?? null
                } else if (layer && typeof document.elementFromPoint === 'function') {
                  const scrim = event.currentTarget
                  const prevLayerPointerEvents = layer.style.pointerEvents
                  const prevScrimPointerEvents = scrim.style.pointerEvents
                  layer.style.pointerEvents = 'none'
                  scrim.style.pointerEvents = 'none'
                  try {
                    underlying = document.elementFromPoint(clientX, clientY)
                  } finally {
                    layer.style.pointerEvents = prevLayerPointerEvents
                    scrim.style.pointerEvents = prevScrimPointerEvents
                  }
                }
                closeMenu()
                if (underlying && (!layer || !layer.contains(underlying))) {
                  underlying.dispatchEvent(
                    new MouseEvent('contextmenu', {
                      bubbles: true,
                      cancelable: true,
                      clientX,
                      clientY,
                      screenX,
                      screenY,
                      button: 2,
                      buttons: 2
                    })
                  )
                }
              }}
            />
            <div
              ref={element}
              className="track-context-menu"
              role="menu"
              aria-label="歌曲操作"
              tabIndex={-1}
              onContextMenu={event => event.preventDefault()}
              onKeyDown={event => {
                if (event.defaultPrevented) return
                if (event.key === 'Tab') {
                  event.preventDefault()
                  event.stopPropagation()
                  focusRelativeMenuButton(element.current, event.shiftKey ? -1 : 1)
                  return
                }
                const buttons = [...(element.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
                if (event.key === 'Home') {
                  event.preventDefault()
                  buttons[0]?.focus({preventScroll: true})
                  return
                }
                if (event.key === 'End') {
                  event.preventDefault()
                  buttons.at(-1)?.focus({preventScroll: true})
                  return
                }
                if (!['ArrowDown', 'ArrowUp'].includes(event.key)) {
                  return
                }
                event.preventDefault()
                focusRelativeMenuButton(element.current, event.key === 'ArrowDown' ? 1 : -1)
              }}
            >
              <small>{menu.track.title}</small>
              {menuButtons}
            </div>
          </div>
        )}
      </PanelTransition>
      {historyTrack && (
        <HistoryDeleteDialog
          tracks={[historyTrack]}
          onClose={() => setHistoryTrack(undefined)}
          onDeleted={() => {
            setHistoryTrack(undefined)
            refresh()
          }}
        />
      )}
      {removal && (
        <ConfirmRemovalDialog
          title="移出歌单"
          confirmLabel="移除歌曲"
          onClose={() => setRemoval(undefined)}
          onConfirm={async current => {
            await removeTrackFromPlaylist(removal.playlistId, removal.track.id)
            if (current()) refresh()
          }}
        >
          从当前歌单移除「{removal.track.displayTitle || removal.track.title}」？歌曲仍会保留在其他歌单和音乐库中。
        </ConfirmRemovalDialog>
      )}
      {downloadRemoval && (
        <ConfirmRemovalDialog
          title="删除文件"
          confirmLabel="删除"
          onClose={() => setDownloadRemoval(undefined)}
          onConfirm={async current => {
            const snapshot = downloadRemoval
            const epoch = snapshot.epoch
            if (epoch !== accountEpoch() || !current()) return
            let latest: DownloadRecord[]
            try {
              latest = await listDownloads()
            } catch (cause) {
              if (epoch === accountEpoch() && current()) throw Error(commandErrorMessage(cause, '读取下载记录失败，请重试'))
              return
            }
            if (epoch !== accountEpoch() || !current()) return
            if (!downloadRemovalSnapshotCurrent(snapshot, latest)) {
              await client.invalidateQueries({queryKey: accountQueryKey('downloads')})
              if (epoch === accountEpoch() && current()) setError('下载记录已变化，已刷新，请重新确认')
              return
            }
            const result = await removeDownloads(snapshot.records.map(record => record.id))
            if (epoch === accountEpoch()) await client.invalidateQueries({queryKey: accountQueryKey('downloads')})
            if (epoch !== accountEpoch() || !current()) return
            if (result.failed.length) throw Error(commandErrorMessage(result.failed[0].message, '删除下载失败，请重试'))
          }}
        >
          删除「{downloadRemoval.title}」的下载文件和下载记录？歌单和收藏不受影响。
        </ConfirmRemovalDialog>
      )}
      <DownloadDialogHost />
      {adding && <PlaylistPicker selection={adding} onClose={() => useTrackActions.setState({adding: null})} />}
      {editing && (
        <MetadataDialog
          track={editing}
          onClose={() => setEditing(null)}
          onAutoMatch={() => {
            const target = editing
            setEditing(null)
            void autoMatch.run(target)
          }}
          autoMatching={autoMatch.matching.has(editing.id)}
          autoMatchDisabled={offlineUnavailable(editing, offlineState) || Boolean(editing.sourceExpired)}
          onSaved={track => {
            usePlayerStore.getState().updateTrack(track)
            setEditing(null)
            refresh()
          }}
        />
      )}
      {matching && <TrackLyricsDialog key={matching.id} track={matching} onClose={() => setMatching(null)} />}
      <PanelTransition>
        {error && (
          <button className="library-toast" aria-live="assertive" onClick={() => setError('')}>
            {error}
          </button>
        )}
      </PanelTransition>
      <PanelTransition>
        {autoMatch.notice && (
          <button type="button" className="library-toast track-auto-match-toast" aria-label={autoMatch.notice.message} data-tone={autoMatch.notice.tone} onClick={autoMatch.dismiss}>
            <span role={autoMatch.notice.tone === 'error' ? 'alert' : 'status'}>{autoMatch.notice.message}</span>
          </button>
        )}
      </PanelTransition>
    </>,
    document.body
  )
}
