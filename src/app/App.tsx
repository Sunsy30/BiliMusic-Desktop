import {useTrayGrace} from './useTrayGrace'
import {QueueSwitchNotice} from '../features/player/QueueSwitchNotice'
import {playbackClick} from '../shared/playbackClick'
import {useModalFocus} from '../shared/useModalFocus'
import {OverlayRoot} from '../shared/Frames'
import {ConfirmRemovalDialog} from '../shared/ConfirmRemovalDialog'
import {McpConfirmDialog} from '../features/mcp/McpConfirmDialog'
import {ThemeControlIcon} from '../shared/ThemeControlIcon'
import {dismissActiveBackMode, isTopOverlay} from '../shared/overlayStack'
import {useOverlayDismiss} from '../shared/useOverlayDismiss'
import {swipeAxis, trackSwipeDirection} from '../shared/gestureRelease'
import {useVerticalDismiss} from '../shared/useVerticalDismiss'
import {usePanelPresence} from '../shared/usePanelPresence'
import {usePanelReveal} from '../shared/usePanelReveal'
import {useMobilePlayerSurface} from '../features/player/useMobilePlayerSurface'
import {animatePage, usePageMotion} from '../shared/pageMotion'
import {runVisualRouteTransition} from '../features/motion/routeTransition'
import {beginNavigationGesture} from '../shared/navigationGestureHooks'
import type {VisualNavigationIntent} from '../features/motion/navigationRuntime'
import {PlayerVolumeAccessory} from '../features/player/VisualVolumeControl'
import {CompactVolumeControl} from '../features/player/CompactVolumeControl'
import {CompositionEditorDialog} from '../features/settings/PlayerCompositionSettings'
import {getVisualComposition, getVisualSelection, isBuiltinLayoutSurface, resolveVisualSurface, resolveVisualSurfaceLayout, restoreVisualBuiltinPreference, subscribeVisualComposition, subscribeVisualSelection, withOptionRegionsPreserved, type ResolvedVisualSurfaceLayout} from '../features/visual/index'
import {VisualLayoutView, type VisualHostSlots} from '../features/visual/VisualLayoutView'
import type {VisualHostCallbacks} from '../features/visual/controlRegistry'
import {ListSkeleton} from '../shared/ListSkeleton'
import {afterListMotion} from '../shared/navigationListMotion'
import {StageContent} from '../shared/StageContent'
import {useListDataDuringNavigation, useListReveal} from '../shared/useListMotion'
import {GalleryRows, WindowedRows} from '../shared/WindowedRows'
import {captureStagePreview, bindStagePreview} from './stageBackPreview'
import {focusSearch} from '../shared/focusSearch'
import {offlineUnavailable, useOfflinePlayback} from '../features/player/offlinePlayback'
import {useUpdateStore} from '../services/updates'
import {trackSubtitle} from '../domain/sourceTitle'
import {accountQueryKey} from '../services/queryKeys'
import {cancelStageScrollRestore, readStageScroll, restoreScroll} from '../shared/restoreScroll'
import {useOrganizer} from '../shared/useOrganizer'
import {useListPreferences, playlistEntity} from '../services/listPreferences'
import {rankList} from '../services/listOrdering'
import {useSyncAttention, revealSync} from '../services/syncAttention'
import {unreadPluginUpdates, usePluginStore} from '../services/pluginRegistry'
import {useFeedbackUpdates} from '../services/feedbackUpdates'
import {CreatorsView} from '../features/collections/CreatorsView'
import {createLinkedPlaylist} from '../services/desktopApi'
import {PlaylistEntry} from '../features/library/PlaylistEntry'
import {LinkedFolderView} from '../features/library/LinkedFolderView'
import type {Collection} from '../services/collections'
import {useCompactLayout, useTabletWidth} from '../shared/useCompactLayout'
import {CollectionsView, CollectionDetail} from '../features/collections/CollectionsView'
import type {CollectionResumeRequest} from '../features/collections/creatorContinuation'
import {QueueList} from '../features/player/QueueList'
import {SleepTimer} from '../features/player/SleepTimer'
import {PlaybackModeButton} from '../features/player/PlaybackModeButton'
import {PlaylistsView} from '../features/library/PlaylistsView'
import {PluginSettings} from '../features/settings/PluginSettings'
import {MyView} from '../features/settings/MyView'
import {FeedbackProvider} from '../features/settings/FeedbackSettings'
import {hydrateVisibleTracks} from '../features/sync/librarySync'
import {LyricsBackdrop} from '../features/lyrics/LyricsBackdrop'
import {setImmersiveWindow} from '../services/immersiveWindow'
import {stageVisit, type StageRestore} from '../shared/stageRestore'
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject, type SyntheticEvent} from 'react'
import {useVisibilityRules} from '../services/contentVisibility'
import {currentDisplayVersion} from '../shared/version'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'
import {UserRound, X, ArrowLeft, ArrowDownUp, Check, ChevronDown, ChevronRight, Heart, Home, Library, ListFilter, ListMusic, ListPlus, LoaderCircle, Trash2, Pause, Play, Plus, Search, SkipBack, SkipForward, Sparkles, Waves, Sun, Moon} from '../shared/icons'
import {startPlaybackOnLaunch, updatePlaybackFavorites, usePlayerStore} from '../features/player/playerStore'
import {clearPlaybackError, closeQueuePanel, getPlayerReadonlyState, openQueuePanel} from '../features/player/playerShell'
import {installWindowShortcuts} from './windowShortcuts'
import {connectMediaSession} from '../features/player/mediaSession'
import {SearchView} from '../features/search/SearchView'
import {ExtensionsSettings, PluginPageHeader} from '../features/settings/ExtensionsSettings'
import {SimpleSearchLanding} from '../features/search/SimpleSearchLanding'
import {ExploreLanding} from '../features/search/ExploreLanding'
import {ContributionIcon, ExtensionCommands, ExtensionTools, useHasExploreSlots} from '../features/plugins/Contributions'
import {PluginPermissionDialog} from '../features/plugins/PluginPermissionDialog'
import {StandardOutlet} from '../features/plugins/StandardView'
import {EmbeddedExtensionPage} from '../features/plugins/EmbeddedExtensionPage'
import {backEmbeddedView, dismissEmbeddedView, useEmbeddedExtensionView} from '../features/plugins/embeddedView'
import {EXTENSION_NAVIGATION} from '../features/plugins/workspace'
import {seasonCollection} from '../services/mediaSources'
import type {SeasonSummary} from '../domain/bilibili'
import {ScopedSearchField} from '../features/search/ScopedSearchField'
import {SearchField} from '../features/search/SearchField'
import {useSearchHistory} from '../features/search/useSearchHistory'
import {LocalMusicDialogs} from '../features/library/LocalMusicDialogs'
import {TrackLyricsDialog} from '../features/lyrics/TrackLyricsDialog'
import {useArtworkUrl} from '../shared/useArtworkUrl'
import {isLocalTrack} from '../domain/track'
import {LibraryView, MusicLibraryView} from '../features/library/LibraryView'
import {LyricsView} from '../features/lyrics/LyricsView'
import {formatDuration} from '../shared/time'
import {commandErrorMessage, createPlaylist, getVideoParts, saveLibraryTrack, FAVORITES_PLAYLIST, inDesktopShell, listPlaylists, listRecentTracks, toggleStoredFavorite} from '../services/desktopApi'
import {CopyPlaybackDiagnostics, PlaybackErrorText} from '../features/player/PlaybackError'
import {toTrack} from '../services/collectionTrack'
import {accountEpoch} from '../services/accountScope'
import {AccountControl} from '../features/account/AccountControl'
import {ImportFavorites} from '../features/library/ImportFavorites'
import {bootPlaylistImport, usePlaylistImport} from '../services/playlistImport'
import {bootDownloadQueue} from '../features/downloads/downloadBatch'
import {ActionMenu} from '../shared/ActionMenu'
import type {Playlist} from '../domain/library'
import {PlayingMark} from '../shared/PlayingMark'
import {DockGlass, ThemeBackdrop} from '../features/plugins/ThemeBackdrop'
import {Artwork} from '../shared/Artwork'
import {useThemeStore, systemThemeSupported} from '../services/theme'
import {themeActionLabel, themePreferenceLabel} from '../domain/theme'
import {ThemeSystemIcon} from '../shared/ThemeSystemIcon'
import {PlaylistButton, TrackMenuButton, TrackActionsHost} from '../features/library/TrackActions'
import {showTrackMenu} from '../features/library/trackActionStore'
import {isMobile, isOHOS} from '../services/platform'
import {PlayerProgress} from '../features/player/PlayerProgress'
import {usePlaybackChapters} from '../features/chapters/usePlaybackChapters'
import {ChapterTrigger} from '../features/chapters/ChapterTrigger'
import {SidebarResizeHandle} from '../shared/SidebarResizeHandle'
import {QueueResizeHandle} from '../shared/QueueResizeHandle'
import {MiniPlayer} from '../features/player/MiniPlayer'
import {DockVolume} from '../features/player/DockVolume'
import {DesktopTitleBar} from '../shared/DesktopTitleBar'
import {desktopChrome} from '../services/desktopWindow'
import {getMiniPlayerMode, miniPlayerSupported, setMiniPlayerMode} from '../services/immersiveWindow'
import {PictureInPicture2} from '../shared/icons'

const navigation = [
  {label: '此刻', icon: Home},
  {label: '探索', icon: Search},
  {label: '音乐库', icon: Library},
  {label: '收藏库', icon: ListMusic},
  {label: '我的', icon: UserRound}
]

// Host-owned structural classes for the built-in page trees. They reproduce
// the pre-migration DOM/CSS roles without exposing any class API to plugins.
const BUILTIN_PAGE_NODE_CLASSES: Readonly<Record<string, string>> = Object.freeze({
  'player.view': 'lyrics-view',
  'player.topbar': 'lyrics-topbar',
  'player.album': 'lyrics-album-pane',
  'player.meta': 'lyrics-track-meta',
  'player.meta_action_row': 'lyrics-meta-actions',
  'player.dock': 'player-dock',
  'player.dock_track_group': 'dock-track-group',
  'player.dock_center': 'dock-center',
  'player.dock_controls': 'dock-controls',
  'player.dock_tools': 'dock-tools'
})

const BUILTIN_BAR_NODE_CLASSES: Readonly<Record<string, string>> = Object.freeze({
  'player.bar_track_group': 'dock-track-group',
  'player.bar_track_group_lyrics': 'dock-track-group',
  'player.bar_center': 'dock-center',
  'player.bar_controls': 'dock-controls',
  'player.bar_tools': 'dock-tools'
})

function normalizeNormalSurface(resolved: ResolvedVisualSurfaceLayout | undefined): ResolvedVisualSurfaceLayout | undefined {
  if (!resolved || resolved.origin === 'builtin-default') return resolved
  let targetSurface: string | undefined
  if (resolved.target === 'layout:lyrics') targetSurface = 'lyrics'
  else if (resolved.target === 'layout:player') targetSurface = 'player'
  if (!targetSurface || targetSurface === resolved.surface) return resolved
  return {...resolved, surface: targetSurface}
}

function RetainedStagePage({active, visible = active, parked, className = '', swipe, children}: {readonly active: boolean; readonly visible?: boolean; readonly parked?: boolean; readonly className?: string; readonly swipe?: boolean; readonly children: ReactNode}) {
  const visited = useRef(false)
  useLayoutEffect(() => {
    if (active) visited.current = true
  }, [active])
  if (parked) return null
  return (
    <div className={`stage-scroll ${className}`} hidden={!active} data-main-swipe={(active && visible && swipe) || undefined}>
      {(active || visited.current) && (
        <StageContent active={active && visible} visible={visible}>
          {children}
        </StageContent>
      )}
    </div>
  )
}

export function App() {
  useVisibilityRules()
  useEffect(() => {
    void startPlaybackOnLaunch().catch(() => undefined)
  }, [])
  useEffect(() => {
    document.getElementById('app-bootstrap')?.remove()
  }, [])
  const compact = useCompactLayout()
  const updateAvailable = useUpdateStore(state => state.result?.status === 'available')
  const syncAttention = useSyncAttention(state => state.library || state.statistics)
  const pluginUnread = usePluginStore(unreadPluginUpdates) > 0
  const feedbackUnread = useFeedbackUpdates(state => state.unreadIds.size > 0)
  const myNavigationLabel = ['我的', syncAttention, updateAvailable && '有新版本', feedbackUnread && '反馈有新进展', pluginUnread && '插件有更新'].filter(Boolean).join('，')
  const [searchSlot, setSearchSlot] = useState<HTMLDivElement | null>(null)
  const [playlistsExpanded, setPlaylistsExpanded] = useState(() => localStorage.getItem('playlists-expanded') !== 'false')
  const [sleepTimerOpen, setSleepTimerOpen] = useState(false)
  const searchInput = useRef<HTMLInputElement>(null)
  const [selectedCollection, setSelectedCollection] = useState<Collection | null>(null)
  const [collectionResume, setCollectionResume] = useState<CollectionResumeRequest>()
  const [collectionSearch, setCollectionSearch] = useState('')

  const [hubSection, setHubSection] = useState<'playlists' | 'collections' | 'creators'>('playlists')
  const [directoryHeadingHost, setDirectoryHeadingHost] = useState<HTMLDivElement | null>(null)
  const contentScroll = useRef<HTMLDivElement>(null)
  const stageFrame = useRef<HTMLDivElement>(null)
  const activeStageScroll = () => stageFrame.current?.querySelector<HTMLElement>(':scope > .stage-scroll:not([hidden])')
  const previewHost = useRef<HTMLDivElement>(null)
  const searchReturn = useRef<ReturnType<typeof captureStagePreview>>(undefined)
  const extensionsReturn = useRef<{preview: ReturnType<typeof captureStagePreview>; scroll: number}>(undefined)
  const pluginListReturn = useRef<{preview: ReturnType<typeof captureStagePreview>; scroll: number; focusId: string}>(undefined)
  const settingsScroll = useRef<HTMLDivElement>(null)
  const pluginScroll = useRef<HTMLDivElement>(null)
  const stagePreview = () => (isMobile ? captureStagePreview(stageFrame.current) : undefined)
  const [visit, setVisit] = useState<StageRestore>(stageVisit)
  const collectionHistory = useRef<{visit?: StageRestore; item: Collection | null; scroll: number; lyrics: boolean; search: string; preview?: ReturnType<typeof captureStagePreview>}[]>([])
  const libraryReturn = useRef<{nav: string; preview?: ReturnType<typeof captureStagePreview>} | null>(null)
  const pendingCollectionScroll = useRef<number | undefined>(undefined)
  const cancelCollectionScroll = useRef<(() => void) | undefined>(undefined)
  const scrollCollection = (top: number) => {
    pendingCollectionScroll.current = top
  }
  useLayoutEffect(() => {
    const top = pendingCollectionScroll.current
    const scroller = top === undefined ? undefined : activeStageScroll()
    if (top === undefined || !scroller) return
    pendingCollectionScroll.current = undefined
    cancelCollectionScroll.current?.()
    cancelStageScrollRestore(scroller)
    if (top === 0) scroller.scrollTop = 0
    cancelCollectionScroll.current = top > 0 ? restoreScroll(scroller, top) : undefined
  })
  useEffect(() => () => cancelCollectionScroll.current?.(), [])
  const [activeNav, setBaseNav] = useState('此刻')
  const navigateStage = useCallback((intent: VisualNavigationIntent, update: () => void, shared = true) => {
    runVisualRouteTransition({intent, update, sourceRoot: () => stageFrame.current, targetRoot: () => stageFrame.current, shared})
  }, [])
  const setActiveNav = useCallback(
    (nav: string, intent: VisualNavigationIntent = 'push') => {
      dismissEmbeddedView(false)
      navigateStage(intent, () => setBaseNav(nav))
    },
    [navigateStage]
  )
  const [lyricsOpen, setLyricsOpen] = useState(false)
  const [searchFocused, setSearchFocused] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [rematchPlaylist, setRematchPlaylist] = useState<Playlist>()
  const resetCollection = () => {
    collectionHistory.current = []
    setSelectedCollection(null)
    setCollectionResume(undefined)
    setCollectionSearch('')
  }
  const openCollection = (item: Collection, origin?: 'lyrics' | 'collection', resume?: CollectionResumeRequest) => {
    const scroll = readStageScroll(activeStageScroll())
    if (origin) {
      const focused = document.activeElement
      const focus = focused && contentScroll.current?.contains(focused) ? (focused.getAttribute('data-focus') ?? focused.getAttribute('aria-label') ?? undefined) : undefined
      visit.save({focus})
      collectionHistory.current.push({visit, item: selectedCollection, scroll, lyrics: origin === 'lyrics', search: selectedCollection ? collectionSearch : '', preview: stagePreview()})
    } else {
      collectionHistory.current = [{item: null, scroll: collectionHistory.current[0]?.scroll ?? scroll, lyrics: false, search: '', preview: collectionHistory.current[0]?.preview ?? stagePreview()}]
    }
    navigateStage('push', () => {
      if (origin === 'lyrics') setLyricsOpen(false)
      setVisit(stageVisit())
      setSelectedCollection(item)
      setCollectionResume(resume)
      setCollectionSearch('')
      scrollCollection(0)
    })
  }
  const closeCollection = () => {
    const origin = collectionHistory.current.pop()
    navigateStage('back', () => {
      setVisit(origin?.visit ?? stageVisit())
      setSelectedCollection(origin?.item ?? null)
      setCollectionResume(undefined)
      setCollectionSearch(origin?.search ?? '')
      if (origin?.lyrics && usePlayerStore.getState().current) setLyricsOpen(true)
      // Do not let the pixel-based resize observer overwrite a restored
      // virtual row anchor when the creator catalog arrives asynchronously.
      const returning = origin?.visit
      const position = returning?.creatorTab === 'seasons' && !(origin?.search || returning.creatorSearch) ? returning.seasonPosition : returning?.videoPosition
      if (position) cancelCollectionScroll.current?.()
      else scrollCollection(origin?.scroll ?? 0)
    })
  }
  useLayoutEffect(() => {
    const focus = visit.focus
    if (!focus) return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return
        const key = CSS.escape(focus)
        contentScroll.current?.querySelector<HTMLElement>(`[data-focus="${key}"],[aria-label="${key}"]`)?.focus({preventScroll: true})
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [visit, selectedCollection])
  useEffect(() => {
    const clear = () => {
      resetCollection()
      setActiveNav('此刻')
      setImportOpen(false)
      setRematchPlaylist(undefined)
      setSleepTimerOpen(false)
      setLyricsOpen(false)
      libraryReturn.current = null
      searchReturn.current = undefined
      setVisit(stageVisit())
      extensionsReturn.current = undefined
      pluginListReturn.current = undefined
    }
    window.addEventListener('bilimusic-account-changing', clear)
    return () => window.removeEventListener('bilimusic-account-changing', clear)
  }, [])
  const embeddedView = useEmbeddedExtensionView(state => state.current)
  const embeddedOrigin = useRef<{view: string; collection: Collection | null} | undefined>(undefined)
  const embeddedActive = Boolean(embeddedView && (embeddedOrigin.current?.view !== embeddedView.view || selectedCollection === embeddedOrigin.current.collection || !selectedCollection))
  useLayoutEffect(() => {
    if (!embeddedView) {
      const returned = Boolean(embeddedOrigin.current)
      embeddedOrigin.current = undefined
      const destination = returned && activeStageScroll()
      if (destination) {
        const animation = animatePage(destination, 'switch', isMobile)
        return () => animation?.cancel()
      }
      return
    }
    embeddedOrigin.current = {view: embeddedView.view, collection: selectedCollection}
    searchInput.current?.blur()
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the embedded view must clear the search focus in the same layout pass; deferring it would flash the focused field.
    setSearchFocused(false)
  }, [embeddedView])
  const [feedbackLoginRequested, requestFeedbackLogin] = useState(false)
  const [libraryTab, setLibraryTab] = useState<'saved' | 'recent' | 'downloads' | 'local'>('saved')
  const [query, setQuery] = useState('')
  const [submittedQuery, setSubmittedQuery] = useState('')
  const searchScroll = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (searchScroll.current) {
      cancelStageScrollRestore(searchScroll.current)
      searchScroll.current.scrollTop = 0
    }
  }, [submittedQuery])
  const [duplicatePreview, setDuplicatePreview] = useState(false)
  const [miniMode, setMiniMode] = useState(false)
  const chapters = usePlaybackChapters(lyricsOpen && !miniMode)
  const [fullscreenLayout, setFullscreenLayout] = useState<'compact' | 'wide' | null>(null)
  // The native rotation can cross the layout breakpoint. Keep the same
  // LyricsView and video element until full screen has been dismissed.
  const compactPlayer = isMobile && (fullscreenLayout ? fullscreenLayout === 'compact' : compact)
  const tabletPlayer = useTabletWidth() && isMobile
  const setVideoFullscreen = useCallback(
    (enabled: boolean) => {
      setFullscreenLayout(enabled ? (compactPlayer ? 'compact' : 'wide') : null)
    },
    [compactPlayer]
  )
  useEffect(() => {
    if (!lyricsOpen || miniMode) setFullscreenLayout(null)
  }, [lyricsOpen, miniMode])
  const mobilePlayer = useMobilePlayerSurface(compactPlayer, lyricsOpen && !miniMode, tabletPlayer)
  const immersivePresent = usePanelPresence(lyricsOpen && !miniMode && !compactPlayer, tabletPlayer ? 224 : isMobile ? 160 : 210)
  const lyricsPresent = compactPlayer ? mobilePlayer.present : immersivePresent
  useEffect(() => {
    if (!lyricsOpen && !lyricsPresent) setDuplicatePreview(false)
  }, [lyricsOpen, lyricsPresent])
  const [compositionEditorOpen, setCompositionEditorOpen] = useState(false)
  const [compositionEditorTarget, setCompositionEditorTarget] = useState<string>()
  const openCompositionEditor = useCallback((target?: string) => {
    setCompositionEditorTarget(target)
    setCompositionEditorOpen(true)
  }, [])
  const closeCompositionEditor = useCallback(() => {
    setCompositionEditorOpen(false)
    setCompositionEditorTarget(undefined)
  }, [])
  const visualSelection = useSyncExternalStore(subscribeVisualSelection, getVisualSelection, getVisualSelection)
  const visualComposition = useSyncExternalStore(subscribeVisualComposition, getVisualComposition, getVisualComposition)
  const visualSurfaces = useMemo(() => {
    return {
      compact: compactPlayer ? resolveVisualSurfaceLayout(visualSelection, visualComposition, 'compact-player') : undefined,
      normal: normalizeNormalSurface(resolveVisualSurfaceLayout(visualSelection, visualComposition, ['layout:lyrics', 'layout:player'], isMobile ? 'lyrics' : 'player')),
      mini: resolveVisualSurface(visualSelection, visualComposition, ['layout:mini-player'], 'mini-player'),
      miniWindow: resolveVisualSurfaceLayout(visualSelection, visualComposition, 'mini-player-window'),
      bar: resolveVisualSurfaceLayout(visualSelection, visualComposition, 'player-bar')
    }
  }, [compactPlayer, visualSelection, visualComposition])
  const compactLayout = visualSurfaces.compact
  const normalSurfaceLayout = visualSurfaces.normal
  const miniLayout = visualSurfaces.mini
  const miniWindowLayout = visualSurfaces.miniWindow
  const [resetRequest, setResetRequest] = useState<{revision: number} | null>(null)
  const confirmPlayerReset = async () => {
    const selection = getVisualSelection()
    if (!resetRequest || selection.revision !== resetRequest.revision) throw new Error('搭配已变化，请重新确认')
    const result = await restoreVisualBuiltinPreference({
      target: 'preset',
      device: selection.device,
      ...(selection.window ? {window: selection.window} : {}),
      expectedSelectionRevision: resetRequest.revision
    })
    if (!result.ok) throw new Error('未能恢复默认搭配，请重试')
  }
  const desktopLyrics = !isMobile && immersivePresent
  const desktopLyricsSurface = useRef<HTMLDivElement>(null)
  usePanelReveal(desktopLyricsSurface, lyricsOpen && !miniMode)
  const desktopLyricsVisualOpen = useRef(false)
  useEffect(() => {
    const open = lyricsOpen && !compactPlayer && !miniMode
    if (desktopLyricsVisualOpen.current === open) return
    desktopLyricsVisualOpen.current = open
    if (compactPlayer || miniMode) return
    const element = desktopLyricsSurface.current
    if (!element) return
    const session = beginNavigationGesture({
      kind: 'player',
      intent: open ? 'open' : 'close',
      role: 'player.surface',
      interactive: false,
      shared: false,
      source: element,
      target: element,
      targetContent: element.querySelector<HTMLElement>('.lyrics-view') ?? undefined,
      sourceDecoration: element.querySelector<HTMLElement>('.player-dock') ?? undefined,
      reducedMotion: typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      durationMs: 210
    })
    if (!session) return
    session.markCommitted()
    session.settle(true, {durationMs: 210, easing: 'cubic-out', release: true, restoreFocus: false, restoreScroll: false})
  }, [lyricsOpen, compactPlayer, miniMode])
  const lyricsTrigger = useRef<HTMLElement>(null)
  const showLyrics = (trigger: HTMLElement, restoreFocus = true) => {
    lyricsTrigger.current = restoreFocus ? trigger : null
    setLyricsOpen(true)
  }
  useLayoutEffect(() => {
    if (lyricsPresent) return
    if (lyricsTrigger.current?.isConnected && !lyricsTrigger.current.closest('[inert]') && (document.activeElement === document.body || document.activeElement === null)) {
      lyricsTrigger.current.focus({preventScroll: true})
    }
    lyricsTrigger.current = null
  }, [lyricsPresent])
  const [miniBusy, setMiniBusy] = useState(false)
  const [windowReady, setWindowReady] = useState(!miniPlayerSupported)
  const miniRestoreLyrics = useRef(false)
  const miniChanging = useRef(false)
  const [creatingPlaylist, setCreatingPlaylist] = useState(false)
  const createDialog = useRef<HTMLDivElement>(null)
  useModalFocus(createDialog, creatingPlaylist)
  useOverlayDismiss(createDialog, creatingPlaylist, () => setCreatingPlaylist(false))
  const [playlistName, setPlaylistName] = useState('')
  const [createLinked, setCreateLinked] = useState(false)
  const [actionError, setActionError] = useState('')
  const importJobState = usePlaylistImport(value => value.job?.state)
  const importRunning = importJobState === 'matching' || importJobState === 'waiting' || importJobState === 'saving'
  const [favoritePending, setFavoritePending] = useState(false)
  const favoriteRequests = useRef(new Map<string, {epoch: number; desired: boolean}>())
  const dockGesture = useRef<{id: number; startX: number; startY: number; startedAt: number; group: HTMLElement; axis?: ReturnType<typeof swipeAxis>} | null>(null)
  const suppressDockClick = useRef(false)
  const dockSwitch = useRef<{from: string; direction: number; expires: number} | undefined>(undefined)
  const [dockSwipePhase, setDockSwipePhase] = useState<'idle' | 'dragging' | 'enter-left' | 'enter-right'>('idle')
  const themePreference = useThemeStore(state => state.preference)
  const cycleTheme = useThemeStore(state => state.cycleTheme)
  const systemSupported = systemThemeSupported()
  const queryClient = useQueryClient()
  useEffect(() => {
    const refresh = () => {
      void queryClient.invalidateQueries({queryKey: accountQueryKey('playlists')})
      void queryClient.invalidateQueries({queryKey: accountQueryKey('library')})
    }
    window.addEventListener('bilimusic-import-updated', refresh)
    return () => window.removeEventListener('bilimusic-import-updated', refresh)
  }, [queryClient])
  const {history: searchHistory, onClear: clearHistory, clearing: clearingHistory} = useSearchHistory()
  const playlists = useQuery({queryKey: accountQueryKey('playlists'), queryFn: listPlaylists})
  const offline = useOfflinePlayback()
  const homeTracks = useQuery({queryKey: accountQueryKey('home-recent'), queryFn: listRecentTracks})
  useEffect(
    () =>
      afterListMotion(() => {
        void hydrateVisibleTracks(homeTracks.data, queryClient).catch(() => undefined)
      }),
    [homeTracks.data, queryClient]
  )
  const createList = useMutation({
    mutationFn: (name: string) => (createLinked ? createLinkedPlaylist(name) : createPlaylist(name)),
    onSuccess: playlist => {
      void queryClient.invalidateQueries({queryKey: accountQueryKey('playlists')})
      setActiveNav(`playlist:${playlist.id}`)
      setCreatingPlaylist(false)
      setPlaylistName('')
      setCreateLinked(false)
    }
  })
  const displayPreferences = useListPreferences()
  const allPlaylists = rankList(playlists.data || [FAVORITES_PLAYLIST], displayPreferences.data?.preferences || [], playlistEntity)
  const sidebarOrganizer = useOrganizer(
    allPlaylists.map(item => ({id: playlistEntity(item), name: item.name})),
    '整理歌单',
    {themeVariant: 'toolbar'}
  )
  const activePlaylist = allPlaylists.find(playlist => activeNav === `playlist:${playlist.id}`)
  const activeFolder = activeNav.startsWith('collections:') ? activeNav.slice('collections:'.length) : undefined
  const activeCreatorFolder = activeNav.startsWith('creator-folder:') ? activeNav.slice('creator-folder:'.length) : undefined
  const libraryDetail = activeNav.startsWith('playlist:') || activeFolder !== undefined || activeCreatorFolder !== undefined
  const searchActive = activeNav === '探索' && !selectedCollection && !embeddedActive
  const hasExploreSlots = useHasExploreSlots()
  const searchLabel = '搜索'
  let pageHeading = activeNav
  if (selectedCollection) pageHeading = selectedCollection.bvid.startsWith('up:') ? 'UP 主详情' : '合集详情'
  else if (activePlaylist) pageHeading = activePlaylist.name
  else if (activeCreatorFolder !== undefined) pageHeading = '关注文件夹'
  else if (activeFolder !== undefined) pageHeading = '收藏夹'
  else if (searchActive) pageHeading = searchLabel
  const exploreLandingActive = searchActive && !submittedQuery
  const basePageVisible = !selectedCollection && !embeddedActive
  const homeActive = basePageVisible && (activeNav === '此刻' || (compact && activeNav === '收藏库'))
  const hubActive = basePageVisible && !compact && activeNav === '收藏库'
  const musicActive = basePageVisible && activeNav === '音乐库'
  const creatorsActive = basePageVisible && activeNav === '关注'
  const settingsActive = basePageVisible && activeNav === '我的'
  const settingsRetained = settingsActive || (Boolean(embeddedView) && activeNav === '我的')
  useEffect(() => {
    if (settingsActive && feedbackLoginRequested) requestFeedbackLogin(false)
  }, [settingsActive, feedbackLoginRequested])
  const pluginId = activeNav.startsWith('plugin:') ? activeNav.slice('plugin:'.length) : undefined
  const extensionsSelected = activeNav === '插件' || activeNav === '插件设置' || Boolean(pluginId)
  const extensionsActive = basePageVisible && extensionsSelected
  const detailActive = !embeddedActive && (Boolean(selectedCollection) || libraryDetail)
  const pageAccount = accountEpoch()
  useEffect(() => {
    void bootDownloadQueue(queryClient, !offline.offline)
    void bootPlaylistImport().catch(() => undefined)
  }, [queryClient, pageAccount, offline.offline])
  const recentHomeActive = homeActive && !compact
  const recentHomeTracks = useListDataDuringNavigation(homeTracks.data, 'home-recent', true, recentHomeActive)
  const loadingRecentHome = homeTracks.isLoading || Boolean(homeTracks.data && !recentHomeTracks)
  const recentHomeTable = useRef<HTMLDivElement>(null)
  useListReveal(recentHomeTable, loadingRecentHome, Boolean(recentHomeTracks?.length), recentHomeActive)
  const pageKey = embeddedActive ? `extension-view:${embeddedView?.view}` : selectedCollection ? `collection:${selectedCollection.bvid}` : searchActive ? `search:${submittedQuery}` : activeNav
  const pageDepth = Number(libraryDetail) + Number(Boolean(pluginId)) + Number(extensionsActive || (activeNav === '探索' && Boolean(submittedQuery))) + (selectedCollection ? collectionHistory.current.length : 0) + Number(Boolean(embeddedView))
  const backPreview =
    selectedCollection && !embeddedActive ? collectionHistory.current.at(-1)?.preview : libraryDetail ? libraryReturn.current?.preview : extensionsActive ? (pluginId ? pluginListReturn.current?.preview : extensionsReturn.current?.preview) : searchActive && submittedQuery ? searchReturn.current : undefined
  useLayoutEffect(() => {
    if (previewHost.current) return bindStagePreview(previewHost.current, backPreview)
  }, [backPreview])
  usePageMotion(isMobile ? stageFrame : extensionsActive ? pluginScroll : searchActive ? searchScroll : contentScroll, pageKey, pageDepth, isMobile, undefined, pageDepth > 0 && !embeddedActive)
  useLayoutEffect(() => {
    const settings = settingsScroll.current
    if (!settingsActive || !settings || !extensionsReturn.current) return
    cancelStageScrollRestore(settings)
    settings.scrollTop = extensionsReturn.current.scroll
    extensionsReturn.current = undefined
    settings.querySelector<HTMLButtonElement>('.extension-settings-entry')?.focus({preventScroll: true})
  }, [settingsActive])
  useLayoutEffect(() => {
    const scroller = pluginScroll.current
    if (!extensionsActive || !scroller) return
    if (pluginId) {
      cancelStageScrollRestore(scroller)
      scroller.scrollTop = 0
      document.getElementById('plugin-detail-title')?.focus({preventScroll: true})
      return
    }
    const previous = pluginListReturn.current
    if (!previous) return
    pluginListReturn.current = undefined
    cancelStageScrollRestore(scroller)
    scroller.scrollTop = previous.scroll
    const target = document.getElementById(previous.focusId) ?? scroller.querySelector<HTMLElement>('.plugin-tabs button[aria-pressed="true"]')
    target?.focus({preventScroll: true})
  }, [extensionsActive, pluginId])
  const navIsActive = (label: string) => activeNav === label || (extensionsActive && label === '我的') || (libraryDetail && label === (compact ? '此刻' : '收藏库'))
  useEffect(resetCollection, [activeNav])

  const openLibraryPage = (nav: string) => {
    resetCollection()
    setLyricsOpen(false)
    if (nav === activeNav) return
    if (!libraryDetail) {
      const origin = activeNav === '探索' ? (compact ? '此刻' : '收藏库') : activeNav
      libraryReturn.current = {nav: origin, preview: stagePreview()}
    }
    navigateStage('push', () => {
      dismissEmbeddedView(false)
      setBaseNav(nav)
      scrollCollection(0)
    })
  }
  const closeLibraryPage = () => {
    const origin = libraryReturn.current
    libraryReturn.current = null
    navigateStage('back', () => {
      dismissEmbeddedView(false)
      setBaseNav(origin?.nav || (compact ? '此刻' : '收藏库'))
    })
  }
  const openPlaylist = (id: string) => openLibraryPage(`playlist:${id}`)
  const openFolder = (id: string) => openLibraryPage(`collections:${id}`)
  const openCreatorFolder = (id: string) => openLibraryPage(`creator-folder:${id}`)
  const playlistRemoved = (id: string) => {
    if (activeNav === `playlist:${id}`) closeLibraryPage()
  }
  const folderRemoved = (id: string) => {
    if (activeFolder === id) closeLibraryPage()
  }
  const hub = (
    <PlaylistsView
      playlists={playlists.data ?? []}
      loading={playlists.isLoading}
      error={playlists.error}
      retrying={playlists.isFetching}
      onRetry={() => void playlists.refetch()}
      onOpen={openPlaylist}
      onRemoved={playlistRemoved}
      onCreate={() => setCreatingPlaylist(true)}
      onImport={() => setImportOpen(true)}
      onCollectionOpen={openCollection}
      onOpenFolder={openFolder}
      onOpenCreatorFolder={openCreatorFolder}
      section={hubSection}
      onSectionChange={setHubSection}
    />
  )
  const current = usePlayerStore(state => state.current)
  const currentCover = useArtworkUrl(current?.coverUrl)
  const playingArtist = chapters.song?.artist ?? (current ? trackSubtitle(current) : '')
  const playingSummary = current?.album && !chapters.song ? `${playingArtist} · ${current.album}` : playingArtist
  useEffect(() => {
    if (!inDesktopShell || current?.source.provider !== 'bilibili' || current.partCount || current.resolveParts) return
    const epoch = accountEpoch()
    let cancelled = false
    void getVideoParts(current.source.bvid)
      .then(async detail => {
        const part = detail.parts.find(part => part.cid === current.source.cid)
        if (!part || cancelled || epoch !== accountEpoch()) return
        const canonical = toTrack(detail, part)
        const stored = await saveLibraryTrack({...canonical, artist: current.artist, album: current.album})
        if (cancelled || epoch !== accountEpoch() || usePlayerStore.getState().current?.id !== current.id) return
        usePlayerStore.getState().updateTrack({...stored, videoTitle: canonical.videoTitle, partCount: canonical.partCount})
        void queryClient.invalidateQueries({queryKey: accountQueryKey('library')})
        void queryClient.invalidateQueries({queryKey: accountQueryKey('home-recent')})
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [current?.id, current?.partCount, current?.resolveParts, queryClient])
  const status = usePlayerStore(state => state.status)
  const queueOpen = usePlayerStore(state => state.queueOpen)
  const [queueSorting, setQueueSorting] = useState(false)
  const queueSheet = isMobile && compact
  const queuePresent = usePanelPresence(queueOpen, 220)
  const queuePanel = useRef<HTMLElement>(null)
  const [queueLocateHost, setQueueLocateHost] = useState<HTMLSpanElement | null>(null)
  const queueTrigger = useRef<HTMLButtonElement>(null)
  const closeQueue = () => closeQueuePanel()
  const queueDrag = useVerticalDismiss(queuePanel, queueOpen && queueSheet, closeQueue)
  useOverlayDismiss(queuePanel, queueOpen && !miniMode, closeQueue)
  useEffect(() => {
    if (!queueOpen || miniMode || !queueSorting) return
    const exitQueueSorting = (event: Event) => {
      if (event.defaultPrevented || !isTopOverlay(queuePanel.current)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      setQueueSorting(false)
    }
    window.addEventListener('bilimusic-back', exitQueueSorting, true)
    return () => window.removeEventListener('bilimusic-back', exitQueueSorting, true)
  }, [queueOpen, miniMode, queueSorting])
  useLayoutEffect(() => {
    if (!queueOpen || !queueSheet || miniMode) return
    const opener = document.activeElement
    queuePanel.current?.querySelector('button')?.focus({preventScroll: true})
    return () => {
      requestAnimationFrame(() => {
        if (getPlayerReadonlyState().queueOpen || document.activeElement !== document.body) return
        const target = opener instanceof HTMLElement && opener.isConnected && opener !== document.body ? opener : queueTrigger.current
        if (!target?.closest('[inert]')) target?.focus({preventScroll: true})
      })
    }
  }, [queueOpen, queueSheet, miniMode])
  useEffect(() => {
    if (!queueOpen || queueSheet || miniMode) return
    const outside = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (event.button !== 0 || target?.closest('.queue-drawer, .queue-control, .player-dock, [aria-modal="true"], [role="menu"], .action-menu-panel, .track-context-menu')) return
      closeQueuePanel()
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [queueOpen, queueSheet, miniMode])
  const queue = usePlayerStore(state => state.occurrences?.entries ?? state.queue)
  useLayoutEffect(() => {
    if (!queueOpen || queue.length < 2) setQueueSorting(false)
  }, [queueOpen, queue.length])
  const queueSource = usePlayerStore(state => state.queueSource)
  const queueReversed = usePlayerStore(state => state.queueReversed)
  const reverseQueue = usePlayerStore(state => state.reverseQueue)
  const toggle = usePlayerStore(state => state.toggle)
  const toggleQueue = usePlayerStore(state => state.toggleQueue)
  const next = usePlayerStore(state => state.next)
  const previous = usePlayerStore(state => state.previous)
  const [confirmQueueClear, setConfirmQueueClear] = useState(false)
  const clearQueue = usePlayerStore(state => state.clearQueue)
  const playbackError = usePlayerStore(state => state.error)
  useEffect(() => {
    if (!miniPlayerSupported) return
    let cancelled = false
    void getMiniPlayerMode()
      .then(active => {
        if (!cancelled) {
          setMiniMode(active)
          setWindowReady(true)
        }
      })
      .catch(error => {
        if (!cancelled) {
          setActionError(commandErrorMessage(error))
          setWindowReady(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])
  useEffect(() => {
    if (miniMode) document.documentElement.dataset.miniPlayer = 'true'
    else delete document.documentElement.dataset.miniPlayer
    return () => {
      delete document.documentElement.dataset.miniPlayer
    }
  }, [miniMode])
  const changeMiniMode = async (enabled: boolean, lyrics = false, queue = false) => {
    if (miniChanging.current || !windowReady) return false
    miniChanging.current = true
    setMiniBusy(true)
    setActionError('')
    try {
      if (enabled) miniRestoreLyrics.current = lyricsOpen
      const active = await setMiniPlayerMode(enabled)
      setMiniMode(active)
      if (active) setLyricsOpen(false)
      else {
        setLyricsOpen(lyrics || (!queue && miniRestoreLyrics.current))
        if (queue) openQueuePanel()
      }
      return active === enabled
    } catch (cause) {
      setActionError(commandErrorMessage(cause))
      return false
    } finally {
      miniChanging.current = false
      setMiniBusy(false)
    }
  }

  const openSearch = (value?: string, keepInputFocus = false, intent: VisualNavigationIntent = 'push') => {
    if (value !== undefined) {
      if (!value.trim()) searchReturn.current = undefined
      else if (searchActive && !submittedQuery) searchReturn.current = stagePreview()
    }
    navigateStage(intent, () => {
      resetCollection()
      dismissEmbeddedView(false)
      setBaseNav('探索')
      setLyricsOpen(false)
      if (value !== undefined) {
        setQuery(value)
        setSubmittedQuery(value.trim())
        setSearchFocused(keepInputFocus)
      }
    })
  }
  useEffect(() => {
    const navigate = (event: Event) => {
      const target = (event as CustomEvent<{kind: 'search'; query: string} | {kind: 'playlist'; id: string} | {kind: 'collection'; collection: SeasonSummary} | {kind: 'account'}>).detail
      if (target.kind === 'search') openSearch(target.query)
      if (target.kind === 'playlist') openPlaylist(target.id)
      if (target.kind === 'collection') openCollection(seasonCollection(target.collection), embeddedActive && selectedCollection ? 'collection' : undefined)
      if (target.kind === 'account') {
        resetCollection()
        setLyricsOpen(false)
        setActiveNav('我的')
      }
    }
    window.addEventListener(EXTENSION_NAVIGATION, navigate)
    return () => window.removeEventListener(EXTENSION_NAVIGATION, navigate)
  })
  const openSearchInput = () => {
    // iOS only shows the keyboard when focus happens within the original tap.
    focusSearch(() => openSearch(), searchInput)
  }
  const openExtensions = (page = '插件') => {
    pluginListReturn.current = undefined
    extensionsReturn.current = {preview: stagePreview(), scroll: settingsScroll.current?.scrollTop ?? 0}
    setActiveNav(page)
  }
  const openPlugin = (id: string, origin: HTMLButtonElement) => {
    pluginListReturn.current = {preview: stagePreview(), scroll: pluginScroll.current?.scrollTop ?? 0, focusId: origin.id}
    setActiveNav(`plugin:${id}`)
  }
  const closeExtensionsPage = () => setActiveNav(pluginId ? '插件' : '我的', 'back')
  const runSearch = (value: string) => {
    const normalized = value.trim()
    if (!normalized) {
      openSearch('')
      return
    }
    openSearch(normalized)
    queryClient.setQueryData<string[]>(accountQueryKey('search-history'), (existing = []) => [normalized, ...existing.filter(item => item !== normalized)].slice(0, 30))
  }
  const submitSearch = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedCollection) runSearch(query)
  }
  const toggleCurrentFavorite = async (expectedId = current?.id) => {
    const latest = usePlayerStore.getState().current
    const epoch = accountEpoch()
    if (!latest || isLocalTrack(latest) || latest.id !== expectedId || pageAccount !== epoch) return
    const id = latest.id
    const desired = !latest.liked
    const requests = favoriteRequests.current
    const pending = requests.get(id)
    const apply = (liked: boolean) => updatePlaybackFavorites(new Map([[id, liked]]))
    apply(desired)
    if (pending?.epoch === epoch) {
      pending.desired = desired
      return
    }
    const request = {epoch, desired}
    requests.set(id, request)
    setFavoritePending(true)
    let confirmed = latest.liked
    try {
      while (request.desired !== confirmed) {
        const requested = request.desired
        confirmed = inDesktopShell ? await toggleStoredFavorite(id) : requested
        if (epoch !== accountEpoch() || requests.get(id) !== request) return
        if (request.desired === requested) {
          apply(confirmed)
          break
        }
      }
      void Promise.all([queryClient.invalidateQueries({queryKey: accountQueryKey('library')}), queryClient.invalidateQueries({queryKey: accountQueryKey('home-recent')}), queryClient.invalidateQueries({queryKey: accountQueryKey('playlists')})])
    } catch (error) {
      if (epoch !== accountEpoch() || requests.get(id) !== request) return
      apply(confirmed)
      setActionError(`收藏失败，已恢复原状态：${commandErrorMessage(error)}`)
    } finally {
      if (requests.get(id) === request) {
        requests.delete(id)
        setFavoritePending([...requests.values()].some(item => item.epoch === accountEpoch()))
      }
    }
  }
  const favoriteToggle = useRef<(id: string) => void>(() => {})
  useEffect(() => {
    favoriteToggle.current = id => {
      void toggleCurrentFavorite(id)
    }
  })
  useEffect(() => {
    const toggle = (event: Event) => {
      favoriteToggle.current((event as CustomEvent<string>).detail)
    }
    window.addEventListener('bilimusic-favorite-toggle', toggle)
    return () => window.removeEventListener('bilimusic-favorite-toggle', toggle)
  }, [])
  useEffect(connectMediaSession, [])
  useEffect(() => {
    if (!isMobile || !windowReady || miniMode) return
    void setImmersiveWindow(lyricsOpen, tabletPlayer).catch(error => setActionError(commandErrorMessage(error)))
  }, [lyricsOpen, miniMode, windowReady, tabletPlayer])
  useEffect(() => {
    const refreshRecent = () => {
      void queryClient.invalidateQueries({queryKey: accountQueryKey('home-recent')})
      void queryClient.invalidateQueries({queryKey: accountQueryKey('library', 'recent')})
    }
    window.addEventListener('bilimusic-recent-changed', refreshRecent)
    return () => window.removeEventListener('bilimusic-recent-changed', refreshRecent)
  }, [queryClient])
  useLayoutEffect(() => {
    const pending = dockSwitch.current
    if (!pending || current?.id === pending.from) return
    dockSwitch.current = undefined
    if (current && !dockGesture.current && performance.now() < pending.expires) {
      setDockSwipePhase(pending.direction < 0 ? 'enter-left' : 'enter-right')
    }
  }, [current?.id])

  const startDockSwipe = (event: ReactPointerEvent<HTMLElement>) => {
    suppressDockClick.current = false
    const target = event.target as Element
    const group = event.currentTarget.querySelector<HTMLDivElement>('.dock-track-group')
    if (!isMobile || !current || dockGesture.current || !event.isPrimary || event.button !== 0 || event.pointerType === 'mouse' || !group || target.closest('button:not(.dock-track),input,[role="slider"]')) return
    dockGesture.current = {id: event.pointerId, startX: event.clientX, startY: event.clientY, startedAt: event.timeStamp, group}
    // Keep capture on the original target. Moving it to the wrapper emits
    // lostpointercapture on the pressed button during the same gesture.
    target.setPointerCapture(event.pointerId)
    setDockSwipePhase('idle')
  }
  const moveDockSwipe = (event: ReactPointerEvent<HTMLElement>) => {
    const gesture = dockGesture.current
    if (gesture?.id !== event.pointerId) return
    const dx = event.clientX - gesture.startX
    const dy = event.clientY - gesture.startY
    if (!gesture.axis) {
      gesture.axis = swipeAxis(dx, dy)
      if (!gesture.axis) return
      if (gesture.axis === 'horizontal') setDockSwipePhase('dragging')
    }
    if (gesture.axis === 'horizontal') gesture.group.style.setProperty('--dock-drag-x', `${Math.max(-96, Math.min(96, dx * 0.82))}px`)
  }
  const settleDockSwipe = (event: ReactPointerEvent<HTMLElement>, commit: boolean, expires: number) => {
    const gesture = dockGesture.current
    if (gesture?.id !== event.pointerId) return
    dockGesture.current = null
    gesture.group.style.removeProperty('--dock-drag-x')
    const dx = event.clientX - gesture.startX,
      dy = event.clientY - gesture.startY
    const elapsed = event.timeStamp - gesture.startedAt
    const axis = gesture.axis ?? swipeAxis(dx, dy)
    suppressDockClick.current = Boolean(axis)
    const direction = commit && axis === 'horizontal' ? trackSwipeDirection(dx, elapsed) : 0
    setDockSwipePhase('idle')
    if (direction && current) dockSwitch.current = {from: current.id, direction, expires}
    if (direction < 0) void next()
    else if (direction > 0) void previous()
  }
  useEffect(installWindowShortcuts, [])

  useEffect(() => {
    const back = (event: Event) => {
      if (event.defaultPrevented || miniMode) return
      if (importOpen) {
        event.preventDefault()
        setImportOpen(false)
        setRematchPlaylist(undefined)
        return
      }
      if (lyricsOpen) {
        event.preventDefault()
        setLyricsOpen(false)
        return
      }
      if (searchFocused) {
        event.preventDefault()
        searchInput.current?.blur()
        setSearchFocused(false)
        return
      }
      if (dismissActiveBackMode()) {
        event.preventDefault()
        return
      }
      if (selectedCollection && !embeddedActive) {
        event.preventDefault()
        closeCollection()
        return
      }
      if (embeddedActive) {
        event.preventDefault()
        navigateStage('back', () => backEmbeddedView(true))
        return
      }
      if (libraryDetail) {
        event.preventDefault()
        closeLibraryPage()
        return
      }
      if (isOHOS) {
        const settings = settingsActive ? settingsScroll.current : extensionsActive ? pluginScroll.current : null
        const disclosures = Array.from(settings?.querySelectorAll<HTMLDetailsElement>('details[open]') ?? []).filter(disclosure => !disclosure.closest('[hidden]'))
        const focused = document.activeElement?.closest<HTMLDetailsElement>('details[open]')
        const disclosure = focused && disclosures.includes(focused) ? focused : disclosures.at(-1)
        if (disclosure) {
          event.preventDefault()
          disclosure.open = false
          if (disclosure === focused) disclosure.querySelector('summary')?.focus({preventScroll: true})
          return
        }
      }
      if (extensionsActive) {
        event.preventDefault()
        closeExtensionsPage()
        return
      }
      if (activeNav === '探索' && submittedQuery) {
        event.preventDefault()
        openSearch('', false, 'back')
        return
      }
      if (activeNav !== '此刻') {
        event.preventDefault()
        setActiveNav('此刻', 'back')
      }
    }
    window.addEventListener('bilimusic-back', back)
    return () => window.removeEventListener('bilimusic-back', back)
  }, [lyricsOpen, importOpen, searchFocused, libraryDetail, selectedCollection, submittedQuery, activeNav, settingsActive, extensionsActive, pluginId, miniMode, embeddedActive])

  const browseInert = lyricsPresent
  // Leave the outgoing surface in place throughout opening and swipe-down gestures.
  const [lyricsDragging, setLyricsDragging] = useState(false)
  const [covered, setCovered] = useState(false)
  useLayoutEffect(() => {
    if (!lyricsOpen || lyricsDragging) {
      setCovered(false)
      return
    }
    const timer = setTimeout(() => setCovered(true), 320)
    return () => clearTimeout(timer)
  }, [lyricsOpen, lyricsDragging])
  const parked = useTrayGrace(
    homeActive && !detailActive && !miniMode && !lyricsOpen && !lyricsPresent && !queueOpen && !queueSorting && !importOpen && !compositionEditorOpen && !sleepTimerOpen && !searchFocused && !!current && isLocalTrack(current) && isBuiltinLayoutSurface(visualSurfaces.bar),
    activeNav,
    query,
    activeStageScroll
  )
  const stageVisible = !parked && !miniMode && !(lyricsOpen && lyricsPresent && covered)
  const wideTabletDock = tabletPlayer && !compactPlayer
  const layoutCallbacks = {
    onBack: () => setLyricsOpen(false),
    onExpand: () => setLyricsOpen(false),
    onQueue: () => usePlayerStore.getState().toggleQueue(),
    onFavorite: () => void toggleCurrentFavorite(),
    favoritePending
  }
  type BuiltinDockMode = 'desktop' | 'wide' | 'compact'
  type LayoutPresentationMap = {
    readonly slots?: VisualHostSlots
    readonly nodeClasses?: Readonly<Record<string, string>>
    readonly nodeAttributes?: Readonly<Record<string, Readonly<Record<string, string | number | boolean | undefined>>>>
    readonly nodeRefs?: Readonly<Record<string, RefObject<HTMLElement | null>>>
    readonly preserveOptionRegions?: readonly string[]
    readonly callbacks?: Partial<VisualHostCallbacks>
  }
  const renderVisualLayout = (surface: ResolvedVisualSurfaceLayout, className: string | undefined, options: LayoutPresentationMap = {}) => (
    <VisualLayoutView
      snapshot={surface.snapshot ?? visualSelection}
      layout={surface.layout}
      layoutRef={surface.layoutRef}
      layoutEntry={surface.entry}
      origin={surface.origin}
      surface={surface.surface}
      params={surface.params}
      appearance={surface.appearance}
      composition={visualComposition}
      override={surface.override}
      slots={options.slots}
      nodeClasses={options.nodeClasses}
      nodeAttributes={options.nodeAttributes}
      nodeRefs={options.nodeRefs}
      preserveOptionRegions={options.preserveOptionRegions}
      callbacks={options.callbacks ? {...layoutCallbacks, ...options.callbacks} : layoutCallbacks}
      chapters={chapters.items}
      progressEndControl={isMobile && !tabletPlayer && chapters.items.length > 0 ? <ChapterTrigger model={chapters} variant="time" /> : undefined}
      onCustomize={surface.entry.kind === 'plugin' ? () => openCompositionEditor(surface.target) : undefined}
      onReset={surface.entry.kind === 'plugin' ? () => setResetRequest({revision: surface.snapshot?.revision ?? visualSelection.revision}) : undefined}
      className={className}
    />
  )
  const dockPreviousButton = () => (
    <button data-visual-control="previous" data-visual-binding="previous" data-playback-space-pointer aria-label="上一首" onClick={() => void previous()}>
      <ThemeControlIcon slot="previous">
        <SkipBack size={19} fill="currentColor" />
      </ThemeControlIcon>
    </button>
  )
  const dockPlayButton = () => (
    <button
      data-theme-part="button"
      data-theme-variant="playback"
      data-visual-control="playPause"
      data-visual-binding="playPause"
      data-playback-space-pointer
      data-playback-toggle
      aria-label={status === 'playing' || status === 'buffering' || status === 'resolving' ? '暂停' : '播放'}
      className="play-toggle"
      onClick={() => void toggle()}
    >
      {status === 'playing' || status === 'buffering' || status === 'resolving' ? (
        <ThemeControlIcon slot="pause">
          <Pause fill="currentColor" />
        </ThemeControlIcon>
      ) : (
        <ThemeControlIcon slot="play">
          <Play fill="currentColor" />
        </ThemeControlIcon>
      )}
    </button>
  )
  const dockNextButton = () => (
    <button data-visual-control="next" data-visual-binding="next" data-playback-space-pointer aria-label="下一首" onClick={() => void next()}>
      <ThemeControlIcon slot="next">
        <SkipForward size={19} fill="currentColor" />
      </ThemeControlIcon>
    </button>
  )
  const dockQueueButton = (attachRef: boolean) => (
    <button ref={attachRef ? queueTrigger : undefined} data-visual-control="queue" data-visual-binding="queue" className={queueOpen ? 'queue-control active' : 'queue-control'} aria-label="播放队列" aria-expanded={queueOpen} onClick={toggleQueue}>
      <ThemeControlIcon slot="queue">
        <ListMusic size={18} />
      </ThemeControlIcon>
    </button>
  )
  const dockCollapseButton = (mode: BuiltinDockMode) => (
    <button
      type="button"
      className="dock-track"
      data-visual-control="collapse"
      data-visual-binding="collapse"
      onClick={event => {
        if (event.detail && suppressDockClick.current) {
          suppressDockClick.current = false
          return
        }
        setLyricsOpen(false)
      }}
      disabled={!current}
      aria-expanded={lyricsOpen}
      aria-label={duplicatePreview ? '返回查重' : '收起歌词'}
      onContextMenu={event => {
        if (current) showTrackMenu(event, current, undefined, undefined, {rowPrimary: 'none'})
      }}
    >
      {mode === 'desktop' && (
        <>
          <span className="dock-cover-frame" data-theme-part="cover-frame" data-theme-variant="dock">
            <Artwork variant="thumbnail" src={current?.coverUrl} className="dock-cover" adaptAspect visualRole="artwork" visualKey={current ? `track:${current.id}` : undefined} />
          </span>
          <span className="dock-track-copy">
            <strong>{chapters.song?.title || current?.title || '尚未播放'}</strong>
            <small>{current ? playingArtist : '从音乐库选择歌曲'}</small>
          </span>
        </>
      )}
      <span className="dock-lyrics-collapse" aria-hidden="true">
        <ChevronDown size={16} />
        <span>{duplicatePreview ? '返回查重' : '收起歌词'}</span>
      </span>
    </button>
  )
  const buildLyricsDockAttributes = (mode: BuiltinDockMode, tabletPlayer: boolean): Record<string, string | boolean | undefined> =>
    mode === 'wide'
      ? {
          'data-dock-crossfade': tabletPlayer ? true : undefined,
          'data-dock-lyrics-open': true,
          'data-wide-tablet-dock': tabletPlayer ? true : undefined
        }
      : mode === 'compact'
        ? {'data-tablet-lyrics-dock': tabletPlayer ? true : undefined}
        : {}

  const builtinDockSlots = (mode: BuiltinDockMode): VisualHostSlots => {
    const phoneChapters = isMobile && !tabletPlayer && chapters.items.length > 0
    const progress = <PlayerProgress chapters={chapters.items} endControl={phoneChapters ? <ChapterTrigger model={chapters} variant="time" /> : undefined} />
    const common: VisualHostSlots = {
      mode: <PlaybackModeButton />,
      queue: dockQueueButton(true),
      progress,
      lyrics_toggle: null,
      volume: mode === 'compact' ? <CompactVolumeControl /> : <DockVolume />,
      commands: !isMobile && current ? <ExtensionCommands placement="player.toolbar" getSelection={() => ({tracks: [current]})} /> : null
    }
    if (mode === 'compact') {
      return {
        ...common,
        previous: dockPreviousButton(),
        primary: dockPlayButton(),
        next: dockNextButton()
      }
    }
    return {
      ...common,
      collapse: dockCollapseButton(mode),
      transport: (
        <>
          {dockPreviousButton()}
          {dockPlayButton()}
          {dockNextButton()}
        </>
      )
    }
  }
  const renderPlayerLayout = (surface: ResolvedVisualSurfaceLayout, className: string | undefined, mode: BuiltinDockMode) => {
    const builtinPage = isBuiltinLayoutSurface(surface)
    return (
      <LyricsView
        open={lyricsOpen}
        duplicatePreview={duplicatePreview}
        chapters={chapters}
        fullscreenRequested={fullscreenLayout !== null}
        setVideoFullscreen={setVideoFullscreen}
        motionSurface={compactPlayer ? mobilePlayer.ref : undefined}
        onSwipeChange={isMobile ? setLyricsDragging : undefined}
        onSwipeRelease={compactPlayer ? (offset, dismissed) => mobilePlayer.releaseDismiss(offset, dismissed) : undefined}
        inert={queueSheet && queueOpen}
        onMiniPlayer={miniPlayerSupported ? () => void changeMiniMode(true) : undefined}
        onOpenSleepTimer={() => setSleepTimerOpen(true)}
        onClose={() => setLyricsOpen(false)}
        onFavorite={() => void toggleCurrentFavorite()}
        favoritePending={favoritePending}
        onOpenCollection={item => openCollection(item, 'lyrics')}
        layoutSurface={mode === 'compact' ? 'compact-player' : 'player'}
        onCustomizeComposition={surface.entry.kind === 'builtin' ? () => openCompositionEditor(surface.target) : undefined}
        renderLayout={(lyricSlots, presentation) => {
          const buttonCallbacks = {
            ...(lyricSlots.renderPageMenu ? {renderPageMenu: lyricSlots.renderPageMenu} : {}),
            ...(lyricSlots.renderActions ? {renderActions: lyricSlots.renderActions} : {}),
            ...(lyricSlots.actionHandlers ? {actionHandlers: lyricSlots.actionHandlers} : {}),
            ...(lyricSlots.actionStates ? {actionStates: lyricSlots.actionStates} : {})
          }
          // External layouts can request the app label and menu independently of built-in page chrome.
          if (!builtinPage) return renderVisualLayout(surface, className, {slots: {lyrics: lyricSlots.lyrics, top: <strong>BiliMusic</strong>, actions: lyricSlots.pageMenu, playbackStatus: lyricSlots.playbackStatus}, callbacks: {...buttonCallbacks, renderActions: undefined}})
          const nodeClasses = {
            ...BUILTIN_PAGE_NODE_CLASSES,
            ...(mode === 'compact' ? {} : {'player.dock_track_group': `dock-track-group dock-swipe-${dockSwipePhase}`}),
            ...(presentation?.nodeClasses ?? {})
          }
          const dockAttributes = buildLyricsDockAttributes(mode, tabletPlayer)
          const nodeAttributes = {
            ...(presentation?.nodeAttributes ?? {}),
            'player.dock': {...dockAttributes, 'data-queue-notice-dock': lyricsOpen || undefined, inert: queueSheet && queueOpen ? true : undefined},
            ...(mode === 'compact' ? {} : {'player.dock_track_group': {'data-dock-track': 'lyrics'}})
          }
          const preserveOptionRegions = presentation?.videoActive ? ['player.cover'] : undefined
          const renderedSurface = preserveOptionRegions ? withOptionRegionsPreserved(surface, preserveOptionRegions) : surface
          return renderVisualLayout(renderedSurface, className, {
            slots: {...builtinDockSlots(mode), ...lyricSlots, playbackStatus: null},
            nodeClasses,
            nodeAttributes,
            nodeRefs: presentation?.nodeRefs ?? {},
            preserveOptionRegions,
            callbacks: buttonCallbacks
          })
        }}
      />
    )
  }
  const barTrackButton = (showCollapse: boolean, control: 'title' | 'collapse' = 'title') => (
    <button
      className="dock-track"
      data-visual-control={control}
      data-visual-binding={control}
      onClick={event => {
        if (event.detail && suppressDockClick.current) {
          suppressDockClick.current = false
          return
        }
        if (lyricsOpen) setLyricsOpen(false)
        else showLyrics(event.currentTarget, !compactPlayer || event.detail === 0)
      }}
      disabled={!current}
      aria-expanded={lyricsOpen}
      aria-label={lyricsOpen ? (duplicatePreview ? '返回查重' : '收起歌词') : '打开歌词'}
    >
      {!(wideTabletDock && showCollapse) && (
        <>
          <span className="dock-cover-frame" data-theme-part="cover-frame" data-theme-variant="dock">
            <Artwork variant="thumbnail" src={current?.coverUrl} className="dock-cover" adaptAspect visualRole="artwork" visualKey={current ? `track:${current.id}` : undefined} />
          </span>
          <span className="dock-track-copy">
            <strong>{chapters.song?.title || current?.title || '尚未播放'}</strong>
            <small>{current ? playingArtist : '从音乐库选择歌曲'}</small>
          </span>
        </>
      )}
      <span className="dock-lyrics-collapse" aria-hidden="true">
        <ChevronDown size={16} />
        <span>{duplicatePreview ? '返回查重' : '收起歌词'}</span>
      </span>
    </button>
  )
  const barHeartButton = () =>
    isLocalTrack(current) ? null : (
      <button
        className={current?.liked ? 'dock-heart liked' : 'dock-heart'}
        data-visual-control="favorite"
        data-visual-binding="favorite"
        disabled={!current}
        aria-busy={favoritePending}
        aria-label={current?.liked ? '取消喜欢当前歌曲' : '喜欢当前歌曲'}
        aria-pressed={Boolean(current?.liked)}
        onClick={() => void toggleCurrentFavorite()}
      >
        <Heart size={19} fill={current?.liked ? 'currentColor' : 'none'} />
      </button>
    )
  const renderDock = () => {
    const detailDock = isMobile && !compactPlayer && lyricsOpen
    const browseDock = true
    const phoneChapters = detailDock && isMobile && !tabletPlayer && chapters.items.length > 0
    const barInactive = miniMode || browseInert || (queueSheet && queueOpen)
    const barSurface = visualSurfaces.bar
    const barBuiltin = isBuiltinLayoutSurface(barSurface)
    const attachQueueRef = isMobile ? !compactPlayer || !lyricsOpen : !desktopLyrics
    const barSlots: VisualHostSlots = {
      title: barTrackButton(false),
      favorite: barHeartButton(),
      collapse: wideTabletDock ? (
        <>
          {barTrackButton(true, 'collapse')}
          {barHeartButton()}
        </>
      ) : null,
      mode: <PlaybackModeButton />,
      transport: (
        <>
          {dockPreviousButton()}
          {dockPlayButton()}
          {dockNextButton()}
        </>
      ),
      lyrics_toggle: null,
      queue: dockQueueButton(attachQueueRef),
      progress: <PlayerProgress chapters={detailDock ? chapters.items : undefined} endControl={phoneChapters ? <ChapterTrigger model={chapters} variant="time" /> : undefined} />,
      toolbar: isMobile ? <div id="lyrics-dock-actions" className="lyrics-dock-actions" inert={wideTabletDock && !lyricsOpen} /> : undefined,
      volume: <DockVolume />,
      commands: !isMobile && current ? <ExtensionCommands placement="player.toolbar" getSelection={() => ({tracks: [current]})} /> : undefined
    }
    const barNodeClasses = barBuiltin
      ? {
          ...BUILTIN_BAR_NODE_CLASSES,
          'player.bar_track_group': `dock-track-group dock-swipe-${dockSwipePhase}`,
          'player.bar_track_group_lyrics': `dock-track-group dock-swipe-${dockSwipePhase}`
        }
      : undefined
    const barNodeAttributes = barBuiltin
      ? {
          'player.bar_track_group': {'data-dock-track': 'browse', inert: wideTabletDock && lyricsOpen ? true : undefined},
          'player.bar_track_group_lyrics': {'data-dock-track': 'lyrics', inert: !lyricsOpen ? true : undefined}
        }
      : undefined
    return (
      <footer
        className="player-dock"
        data-mini-dock={compactPlayer || undefined}
        data-dock-crossfade={(browseDock && (!isMobile || tabletPlayer)) || undefined}
        data-dock-lyrics-open={(browseDock && lyricsOpen) || undefined}
        data-wide-tablet-dock={(browseDock && wideTabletDock) || undefined}
        inert={barInactive}
        onPointerDown={startDockSwipe}
        onPointerMove={moveDockSwipe}
        onPointerUp={event => settleDockSwipe(event, true, performance.now() + 1200)}
        onPointerCancel={event => settleDockSwipe(event, false, 0)}
        onLostPointerCapture={event => settleDockSwipe(event, false, 0)}
        onAnimationEnd={event => {
          const target = event.target
          if (target instanceof Element && target.classList.contains('dock-track-group')) setDockSwipePhase('idle')
        }}
        onContextMenu={event => {
          if (current && (event.target as Element).closest('.dock-track-group')) showTrackMenu(event, current, undefined, undefined, {rowPrimary: 'none'})
        }}
      >
        {barSurface ? (
          <VisualLayoutView
            snapshot={barSurface.snapshot ?? visualSelection}
            layout={barSurface.layout}
            layoutRef={barSurface.layoutRef}
            layoutEntry={barSurface.entry}
            origin={barSurface.origin}
            surface={barSurface.surface}
            params={barSurface.params}
            appearance={barSurface.appearance}
            override={barSurface.override}
            hostLayout={barBuiltin ? (isMobile ? 'mobile' : 'desktop') : undefined}
            inactive={barInactive}
            slots={barBuiltin ? barSlots : undefined}
            nodeClasses={barBuiltin ? barNodeClasses : undefined}
            nodeAttributes={barBuiltin ? barNodeAttributes : undefined}
            callbacks={layoutCallbacks}
            chapters={detailDock ? chapters.items : undefined}
            progressEndControl={phoneChapters ? <ChapterTrigger model={chapters} variant="time" /> : undefined}
            className={barBuiltin ? 'builtin-bar-layout' : 'external-bar-layout'}
          />
        ) : null}
      </footer>
    )
  }

  return (
    <FeedbackProvider
      onLogin={() => {
        resetCollection()
        setLyricsOpen(false)
        setActiveNav('我的')
        requestFeedbackLogin(true)
      }}
    >
      {desktopChrome && !miniMode && <DesktopTitleBar />}
      <ExtensionTools />
      <PluginPermissionDialog />
      <QueueSwitchNotice playerOpen={lyricsOpen} hidden={miniMode} />
      <div hidden={miniMode} className={`app-shell ${queueOpen ? 'queue-visible' : ''} ${desktopLyrics ? 'desktop-lyrics-present' : immersivePresent && !compactPlayer ? 'lyrics-immersive frame-browser' : ''}`}>
        <ThemeBackdrop cover={currentCover} />
        {isMobile && <DockGlass />}
        {isMobile && immersivePresent && !compactPlayer && <LyricsBackdrop cover={currentCover} className="immersive-backdrop" open={lyricsOpen} />}
        <aside inert={browseInert || (queueSheet && queueOpen)} className="rail" aria-label="主导航" data-theme-part="sidebar" data-theme-variant="rail">
          <button
            className="brand-mark"
            aria-label="BiliMusic 首页"
            onClick={() => {
              resetCollection()
              setActiveNav('此刻')
            }}
          >
            <Waves size={23} strokeWidth={2.5} />
          </button>
          <nav className="rail-nav">
            {navigation
              .filter(item => !compact || (item.label !== '收藏库' && item.label !== '关注'))
              .map(({label, icon: Icon}) => (
                <button
                  className={navIsActive(label) ? 'rail-button active' : 'rail-button'}
                  key={label}
                  onClick={() => {
                    libraryReturn.current = null
                    if (label === '探索') {
                      openSearch()
                      return
                    }
                    setActiveNav(label, 'tab')
                    if (label === '我的' && syncAttention) {
                      revealSync()
                    }
                    resetCollection()
                    setLyricsOpen(false)
                  }}
                  title={label === '探索' ? searchLabel : label}
                  aria-label={label === '我的' ? myNavigationLabel : label === '探索' ? searchLabel : label}
                  aria-current={navIsActive(label) ? 'page' : undefined}
                >
                  <Icon size={20} />
                  {label === '我的' && syncAttention && (
                    <span className="sync-nav-warning" aria-hidden="true">
                      !
                    </span>
                  )}
                  {label === '我的' && (pluginUnread || feedbackUnread || (updateAvailable && !syncAttention)) && <span className="update-nav-dot" data-alongside-warning={Boolean(syncAttention) || undefined} aria-hidden="true" />}
                  <span className="mobile-nav-label">{label === '探索' ? searchLabel : label}</span>
                </button>
              ))}
          </nav>
        </aside>

        <aside inert={browseInert || (queueSheet && queueOpen)} id="library-navigation" className="library-panel" data-material-role="surface" aria-label="收藏库导航" data-theme-part="sidebar" data-theme-variant="library">
          <header className="library-brand">
            <h1>BiliMusic</h1>
          </header>
          <section className="sidebar-section">
            <div className="section-heading">
              <button
                className="sidebar-collapse"
                aria-expanded={playlistsExpanded}
                onClick={() =>
                  setPlaylistsExpanded(value => {
                    localStorage.setItem('playlists-expanded', String(!value))
                    return !value
                  })
                }
              >
                {playlistsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>歌单</span>
                <small className="sidebar-count">{allPlaylists.length}</small>
              </button>
              <div className="sidebar-heading-actions library-action-rail" hidden={!playlistsExpanded}>
                {sidebarOrganizer.controls}
                <ActionMenu disabled={sidebarOrganizer.editing} panelClassName="sidebar-add-menu" label={importRunning ? '查看导入进度' : '新建或导入歌单'} icon={importRunning ? <LoaderCircle size={15} className="spin" /> : <Plus size={16} />} triggerAttributes={{'data-theme-variant': 'toolbar'}}>
                  {close => (
                    <>
                      <button
                        role="menuitem"
                        onClick={() => {
                          close()
                          setCreatingPlaylist(true)
                        }}
                      >
                        <Plus size={16} />
                        <span>
                          <strong>新建歌单</strong>
                          <small>创建本地或同步 B 站收藏夹</small>
                        </span>
                      </button>
                      <button
                        role="menuitem"
                        onClick={() => {
                          close()
                          setImportOpen(true)
                        }}
                      >
                        <ListPlus size={16} />
                        <span>
                          <strong>{importRunning ? '查看导入进度' : '导入歌单'}</strong>
                          <small>B 站收藏夹、在线歌单或本地</small>
                        </span>
                      </button>
                    </>
                  )}
                </ActionMenu>
              </div>
            </div>

            {playlistsExpanded && sidebarOrganizer.error && (
              <p className="inline-error" role="alert">
                {sidebarOrganizer.error}
              </p>
            )}
            {playlistsExpanded && (
              <GalleryRows rows={sidebarOrganizer.order(allPlaylists, playlistEntity)} identity={playlistEntity} pinnedKey={sidebarOrganizer.pinnedKey} attributes={sidebarOrganizer.listProps} className="collection-list" estimate={48}>
                {playlist => <PlaylistEntry key={playlist.id} playlist={playlist} sidebar order={{organizer: sidebarOrganizer, id: playlistEntity(playlist)}} active={activeNav === `playlist:${playlist.id}`} onOpen={() => openPlaylist(playlist.id)} onRemoved={() => playlistRemoved(playlist.id)} />}
              </GalleryRows>
            )}
          </section>
          <CollectionsView sidebar onOpenFolder={openFolder} onOpenLinked={openPlaylist} onLinkedRemoved={playlistRemoved} onSelect={openCollection} onFolderRemoved={folderRemoved} />
          <CreatorsView
            followed
            sidebar
            onOpen={openCollection}
            onOpenFolder={openCreatorFolder}
            onFolderRemoved={id => {
              if (activeCreatorFolder === id) closeLibraryPage()
            }}
          />
          <div className="library-footer">
            <Sparkles size={16} /> 独立音乐空间 · {currentDisplayVersion}
          </div>
        </aside>
        {!compact && <SidebarResizeHandle tablet={isMobile} />}

        <main inert={browseInert || (queueSheet && queueOpen)} className="content-stage" data-dock-underlay={(isMobile && !embeddedActive && !extensionsActive && !detailActive) || undefined} data-stage-route={pageKey} data-edge-back={isMobile && backPreview ? '' : undefined}>
          {isMobile && <div className="stage-back-preview" ref={previewHost} aria-hidden="true" inert />}
          <div ref={stageFrame} className="stage-route-frame" data-edge-track>
            {embeddedActive && embeddedView ? (
              <header className="topbar recommendation-topbar">
                <button type="button" aria-label="返回上一页" onClick={() => navigateStage('back', () => backEmbeddedView(true))}>
                  <ArrowLeft size={19} />
                </button>
                <h1 className="embedded-extension-heading">
                  {embeddedView.decoration && <ContributionIcon {...embeddedView.decoration} size={20} />}
                  {embeddedView.title}
                </h1>
                {embeddedView.standard && <div className="standard-search-slot" ref={setSearchSlot} />}
              </header>
            ) : extensionsActive ? (
              <PluginPageHeader pluginId={pluginId} settings={activeNav === '插件设置'} onBack={closeExtensionsPage} onError={setActionError} />
            ) : (
              <form className={`topbar ${searchActive ? 'searching' : ''}${exploreLandingActive ? ' explore-topbar' : ''}${selectedCollection ? ' scoped-content-search' : ''}${activeFolder !== undefined ? ' collections-folder-topbar' : ''}`} onSubmit={submitSearch}>
                <div className="mobile-page-heading">
                  {(libraryDetail || selectedCollection) && (
                    <button type="button" aria-label="返回上一页" onClick={selectedCollection ? closeCollection : closeLibraryPage}>
                      <ArrowLeft size={18} />
                    </button>
                  )}
                  {activeFolder !== undefined ? <div className="mobile-page-heading-slot" ref={compact ? setDirectoryHeadingHost : undefined} /> : <strong title={pageHeading}>{pageHeading}</strong>}
                </div>
                {exploreLandingActive ? (
                  <h1 className="explore-topbar-title">搜索</h1>
                ) : (
                  <div className="history-buttons">
                    <button
                      type="button"
                      disabled={!selectedCollection && !libraryDetail && activeNav === '此刻'}
                      aria-label={libraryDetail || selectedCollection || (searchActive && submittedQuery) ? '返回上一页' : '返回主页'}
                      onClick={selectedCollection ? closeCollection : libraryDetail ? closeLibraryPage : searchActive && submittedQuery ? () => openSearch('', false, 'back') : () => setActiveNav('此刻', 'back')}
                    >
                      <ArrowLeft size={18} />
                    </button>
                  </div>
                )}
                {selectedCollection ? (
                  <ScopedSearchField className="collection-topbar-search" creator={selectedCollection.bvid.startsWith('up:')} value={collectionSearch} onChange={setCollectionSearch} />
                ) : (
                  <>
                    <SearchField
                      inputRef={searchInput}
                      value={query}
                      focused={searchFocused}
                      history={exploreLandingActive && hasExploreSlots ? [] : searchHistory}
                      onFocus={() => {
                        setSearchFocused(true)
                        resetCollection()
                        setActiveNav('探索', 'tab')
                      }}
                      onBlur={() => setSearchFocused(false)}
                      onChange={value => {
                        setQuery(value)
                        if (!value.trim()) setSubmittedQuery('')
                      }}
                      onSearch={runSearch}
                      onClear={() => openSearch('', true)}
                      onClearHistory={clearHistory}
                    />
                  </>
                )}

                {!selectedCollection && activeFolder === undefined && (
                  <button className="mobile-search-entry" type="button" aria-label="搜索歌曲" onClick={openSearchInput}>
                    <Search size={20} />
                  </button>
                )}
                <div className="topbar-actions">
                  {miniPlayerSupported && (
                    <button type="button" aria-label="迷你播放器" title="迷你播放器 · 置顶悬浮" disabled={miniBusy || !windowReady} onClick={() => void changeMiniMode(true)}>
                      <PictureInPicture2 size={19} />
                    </button>
                  )}
                  <button type="button" className="theme-toggle" aria-label={themeActionLabel(themePreference, systemSupported)} title={`${themeActionLabel(themePreference, systemSupported)}（当前${themePreferenceLabel(themePreference)}）`} onClick={() => cycleTheme()}>
                    {themePreference === 'light' ? <Sun size={19} /> : themePreference === 'dark' ? <Moon size={19} /> : <ThemeSystemIcon size={19} />}
                  </button>
                  <AccountControl />
                </div>
              </form>
            )}

            <StandardOutlet searchSlot={searchSlot} current={embeddedActive && embeddedView?.standard ? embeddedView.view : undefined} />
            {embeddedActive && embeddedView && !embeddedView.standard && <EmbeddedExtensionPage key={embeddedView.view} view={embeddedView} sidePanel={!isMobile && queuePresent ? queuePanel : undefined} blocked={miniMode || lyricsPresent || (isMobile && queuePresent)} />}
            <div className="stage-scroll" ref={searchScroll} hidden={!searchActive}>
              <StageContent active={stageVisible && searchActive}>
                {!hasExploreSlots ? !submittedQuery && <SimpleSearchLanding onSearch={runSearch} /> : <ExploreLanding active={exploreLandingActive} history={searchHistory} onClearHistory={clearHistory} clearingHistory={clearingHistory} onSearch={runSearch} />}
                {submittedQuery && <SearchView key={submittedQuery} query={submittedQuery} active={searchActive} onCollectionOpen={openCollection} />}
              </StageContent>
            </div>
            <div className="stage-scroll" ref={contentScroll} hidden={!detailActive}>
              {selectedCollection && (
                <div key={selectedCollection.bvid} className="collection-route">
                  <StageContent active={stageVisible && detailActive}>
                    <CollectionDetail item={selectedCollection} visit={visit} onBack={closeCollection} hideBack active={stageVisible && detailActive} resumeRequest={collectionResume} searchQuery={collectionSearch} onOpenCollection={(item, resume) => openCollection(item, 'collection', resume)} />
                  </StageContent>
                </div>
              )}
              <div hidden={Boolean(selectedCollection)}>
                <StageContent key={activeNav} active={stageVisible && detailActive && !selectedCollection}>
                  {activeCreatorFolder !== undefined ? (
                    <CreatorsView key={activeCreatorFolder} followed folderId={activeCreatorFolder} onOpen={openCollection} onOpenFolder={openCreatorFolder} onFolderRemoved={closeLibraryPage} />
                  ) : activeFolder !== undefined ? (
                    <CollectionsView key={activeFolder} folderId={activeFolder} headingHost={compact ? directoryHeadingHost : undefined} onSearchAll={openSearchInput} onOpenFolder={openFolder} onOpenLinked={openPlaylist} onLinkedRemoved={playlistRemoved} onSelect={openCollection} onFolderRemoved={folderRemoved} />
                  ) : activePlaylist?.biliFolderId ? (
                    <LinkedFolderView key={activePlaylist.id} playlist={{...activePlaylist, biliFolderId: activePlaylist.biliFolderId}} onUnlink={closeLibraryPage} />
                  ) : activePlaylist ? (
                    <LibraryView
                      key={activePlaylist.id}
                      playlist={activePlaylist}
                      active={!selectedCollection && detailActive}
                      lyricsPresent={lyricsOpen || lyricsPresent}
                      onPreviewLyrics={() => {
                        setDuplicatePreview(true)
                        setLyricsOpen(true)
                      }}
                      onPlaylistDeleted={closeLibraryPage}
                      onRematchImported={playlist => {
                        const job = usePlaylistImport.getState().job
                        setRematchPlaylist(job?.playlistId === playlist.id && job.state !== 'done' ? undefined : playlist)
                        setImportOpen(true)
                      }}
                    />
                  ) : (
                    libraryDetail && <ListSkeleton label="正在读取歌单" />
                  )}
                </StageContent>
              </div>
            </div>
            <RetainedStagePage parked={parked} key={`home:${pageAccount}`} active={homeActive} visible={stageVisible && homeActive} swipe>
              <section className="hero" data-material-role="surface" data-surface="featured" data-theme-part="card" data-theme-variant="featured">
                {currentCover && (
                  <div className="hero-ambient" aria-hidden="true">
                    <img src={currentCover.replace(/^(?:http:)?\/\//, 'https://')} alt="" decoding="async" referrerPolicy="no-referrer" />
                  </div>
                )}
                <div className="hero-copy">
                  <div className="hero-summary">
                    <span className="eyebrow coral">{current ? 'NOW PLAYING' : 'YOUR MUSIC SPACE'}</span>
                    <h2 data-visual-role="title" data-visual-key={current ? `track-title:${current.id}` : undefined}>
                      {chapters.song?.title || current?.title || '你的音乐，从这里开始'}
                    </h2>
                    <p>{current ? playingSummary : '搜索 B 站音乐，收藏喜欢的分 P，整理自己的歌单。'}</p>
                  </div>
                  <button
                    className="primary-action"
                    data-theme-part="button"
                    data-theme-variant="primary"
                    data-playback-toggle
                    onClick={() => {
                      if (current) void toggle()
                      else if (homeTracks.data?.[0]) void usePlayerStore.getState().playFromList(homeTracks.data, homeTracks.data[0].id)
                      else openSearchInput()
                    }}
                  >
                    {status === 'playing' ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" />}
                    {current ? (status === 'playing' ? '暂停播放' : '继续聆听') : homeTracks.data?.length ? '继续聆听' : '开始探索'}
                  </button>
                </div>
                {current && (
                  <button className="hero-cover-button" data-theme-part="cover-frame" onClick={event => showLyrics(event.currentTarget, !compactPlayer || event.detail === 0)} aria-label="查看当前歌曲歌词">
                    <Artwork src={current.coverUrl} adaptAspect visualRole="artwork" visualKey={`track:${current.id}`} />
                  </button>
                )}
              </section>

              {compact ? (
                hub
              ) : (
                <>
                  <section className="quick-actions home-quick-actions">
                    <button onClick={openSearchInput}>
                      <span className="quick-icon coral-bg">
                        <Sparkles />
                      </span>
                      <span>
                        <strong>探索音乐</strong>
                        <small>寻找下一首歌</small>
                      </span>
                      <ChevronRight />
                    </button>
                    <button
                      onClick={() => {
                        openSearch('放松 纯音乐')
                      }}
                    >
                      <span className="quick-icon cyan-bg">
                        <Waves />
                      </span>
                      <span>
                        <strong>此刻放松</strong>
                        <small>搜索舒缓旋律</small>
                      </span>
                      <ChevronRight />
                    </button>
                    <button onClick={() => setActiveNav('音乐库')}>
                      <span className="quick-icon blue-bg">
                        <ListMusic />
                      </span>
                      <span>
                        <strong>我的音乐</strong>
                        <small>回到你的收藏</small>
                      </span>
                      <ChevronRight />
                    </button>
                  </section>

                  <section className="tracks-section">
                    <header>
                      <div>
                        <span className="eyebrow">RECENTLY PLAYED</span>
                        <h3>最近听过的声音</h3>
                      </div>
                      <button
                        onClick={() => {
                          setLibraryTab('recent')
                          setActiveNav('音乐库')
                        }}
                      >
                        查看全部 <ChevronRight size={16} />
                      </button>
                    </header>
                    {loadingRecentHome ? (
                      <ListSkeleton label="正在读取最近播放" />
                    ) : (
                      <div className="track-table" role="table" ref={recentHomeTable}>
                        <div className="track-row table-head" role="row">
                          <span>#</span>
                          <span>歌曲</span>
                          <span>歌手</span>
                          <span>专辑</span>
                          <span>时长</span>
                          <span />
                        </div>
                        <WindowedRows rows={recentHomeTracks ?? []} identity={track => track.id}>
                          {(track, index, measure) => {
                            const isCurrent = current?.id === track.id
                            return (
                              <div
                                {...measure}
                                className="track-row playing-row"
                                data-theme-part="track-row"
                                data-visual-role="container"
                                data-visual-key={`track-row:${track.id}`}
                                data-offline-unavailable={offlineUnavailable(track, offline) || undefined}
                                data-current-row={isCurrent ? track.id : undefined}
                                role="row"
                                tabIndex={-1}
                                key={track.id}
                                onDoubleClick={event => {
                                  if (offlineUnavailable(track, offline) || (event.target as Element).closest('button, a, input')) {
                                    return
                                  }
                                  void usePlayerStore.getState().playFromList(homeTracks.data || [], track.id)
                                }}
                                onContextMenu={event => showTrackMenu(event, track, undefined, homeTracks.data, {recentHistory: true})}
                              >
                                <button className="row-play" disabled={offlineUnavailable(track, offline)} onClick={playbackClick(() => void usePlayerStore.getState().playFromList(homeTracks.data || [], track.id), 'button')} aria-current={isCurrent ? 'true' : undefined} aria-label={`播放 ${track.title}`}>
                                  {isCurrent ? (
                                    <PlayingMark />
                                  ) : (
                                    <>
                                      <span>{index + 1}</span>
                                      <Play className="hover-play" size={15} fill="currentColor" />
                                    </>
                                  )}
                                </button>
                                <span className="track-title">
                                  <button className="home-cover-button" disabled={offlineUnavailable(track, offline)} onClick={playbackClick(() => void usePlayerStore.getState().playFromList(homeTracks.data || [], track.id), 'button')} aria-label={`播放 ${track.title} 封面`}>
                                    <Artwork variant="thumbnail" src={track.coverUrl} className="mini-cover" adaptAspect visualRole="artwork" visualKey={`track:${track.id}`} />
                                  </button>
                                  <strong data-visual-role="title" data-visual-key={`track-title:${track.id}`}>
                                    {track.title}
                                  </strong>
                                </span>
                                <span>{track.artist || '歌手未知'}</span>
                                <span>{track.album || '专辑未知'}</span>
                                <span>{formatDuration(track.durationSeconds)}</span>
                                <div className="row-actions">
                                  <PlaylistButton track={track} />
                                  <TrackMenuButton track={track} tracks={homeTracks.data} actions={{recentHistory: true}} />
                                </div>
                              </div>
                            )
                          }}
                        </WindowedRows>
                        {recentHomeTracks?.length === 0 && <div className="home-tracks-empty">播放过的歌曲会出现在这里</div>}
                      </div>
                    )}
                  </section>
                </>
              )}
            </RetainedStagePage>
            {!compact && (
              <RetainedStagePage key={`hub:${pageAccount}`} active={hubActive} visible={stageVisible && hubActive} swipe>
                {hub}
              </RetainedStagePage>
            )}
            <RetainedStagePage key={`music:${pageAccount}`} active={musicActive} visible={stageVisible && musicActive} className={isMobile ? 'library-stage-pager' : undefined}>
              <MusicLibraryView tab={libraryTab} onTabChange={setLibraryTab} fill={isMobile} active={musicActive} />
            </RetainedStagePage>
            <RetainedStagePage key={`creators:${pageAccount}`} active={creatorsActive} visible={stageVisible && creatorsActive}>
              <CreatorsView followed onOpen={openCollection} onOpenFolder={openCreatorFolder} />
            </RetainedStagePage>
            <div className="stage-scroll" ref={settingsScroll} hidden={!settingsActive}>
              {settingsRetained && (
                <StageContent active={settingsActive && stageVisible}>
                  <MyView loginRequested={feedbackLoginRequested} onOpenExtensions={() => openExtensions()} onOpenPluginSettings={() => openExtensions('插件设置')} />
                </StageContent>
              )}
            </div>
            {extensionsSelected && (
              <div className={pluginId ? 'stage-scroll plugin-detail-stage' : 'stage-scroll'} ref={pluginScroll} hidden={!extensionsActive}>
                <StageContent active={extensionsActive && stageVisible}>{activeNav === '插件设置' ? <PluginSettings compact={isMobile} /> : <ExtensionsSettings visible={extensionsActive} pluginId={pluginId} onOpenPlugin={openPlugin} />}</StageContent>
              </div>
            )}
          </div>
        </main>

        {queueSheet && <div className="queue-sheet-backdrop" aria-hidden="true" onClick={queueOpen ? closeQueue : undefined} />}
        <aside
          ref={queuePanel}
          id="playback-queue"
          role={queueSheet ? 'dialog' : undefined}
          aria-label="播放队列"
          aria-modal={(queueSheet && queueOpen) || undefined}
          data-material-role="overlay"
          className={`queue-drawer${queueSheet ? ' queue-sheet' : ''}`}
          data-theme-part="sidebar"
          data-theme-variant="queue"
          aria-hidden={!queueOpen}
          inert={!queueOpen}
          {...(queueSheet
            ? {
                onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
                  if (event.key !== 'Tab' || !isTopOverlay(queuePanel.current)) return
                  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
                  const next = event.shiftKey ? buttons.at(-1) : buttons[0]
                  if ((document.activeElement ?? undefined) !== (event.shiftKey ? buttons[0] : buttons.at(-1))) return
                  event.preventDefault()
                  next?.focus()
                }
              }
            : {})}
        >
          {!isMobile && <QueueResizeHandle />}
          {queueSheet && (
            <button type="button" className="queue-sheet-handle" aria-label="收起播放队列" {...queueDrag}>
              <span />
            </button>
          )}
          <header>
            <div>
              <span className="eyebrow coral">播放队列 · {queue.length}</span>
              <h3 className="queue-heading-title">{queueSource?.kind === 'video' && queue.length > 1 ? '视频选集' : queueSource?.kind === 'season' || queueSource?.kind === 'recommendation' ? queueSource.title : '接下来'}</h3>
            </div>
            <div className="queue-header-actions inline-action-group">
              <span className="queue-locate-host" ref={setQueueLocateHost} />
              {queue.length > 1 && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost inline-action"
                  data-theme-part="button"
                  data-theme-variant="toolbar"
                  aria-pressed={queueSorting}
                  aria-label={queueSorting ? '完成整理' : '整理播放队列'}
                  title={queueSorting ? '完成整理' : '整理播放队列'}
                  onClick={() => setQueueSorting(value => !value)}
                >
                  {queueSorting ? <Check /> : <ListFilter />}
                </button>
              )}
              <button
                type="button"
                className="ui-btn ui-btn-ghost inline-action"
                data-theme-part="button"
                data-theme-variant="toolbar"
                disabled={queueSorting || queue.length < 2}
                onClick={reverseQueue}
                aria-pressed={queueReversed}
                aria-label={queueReversed ? '恢复原序' : '倒序播放'}
                title={queueReversed ? '恢复原序' : '倒序播放'}
              >
                <ArrowDownUp />
              </button>
              <button type="button" className="ui-btn ui-btn-ghost inline-action" data-theme-part="button" data-theme-variant="toolbar" disabled={queueSorting || !queue.length} onClick={() => setConfirmQueueClear(true)} aria-label="清空队列">
                <Trash2 />
              </button>
              <button type="button" className="ui-btn ui-btn-ghost inline-action" data-theme-part="button" data-theme-variant="toolbar" onClick={toggleQueue} aria-label="收起队列">
                {queueSheet ? <ChevronDown /> : <X />}
              </button>
            </div>
          </header>
          <div className="now-card" data-material-role="surface" data-surface="featured">
            <Artwork src={current?.coverUrl} className="now-art" visualRole="artwork" visualKey={current ? `track:${current.id}` : undefined} />
            <div className="now-meta">
              <div>
                <strong>{chapters.song?.title || current?.title || '尚未播放'}</strong>
                <small>{current ? playingArtist : '选择一首歌开始'}</small>
              </div>
              {!isLocalTrack(current) && (
                <button className={current?.liked ? 'icon-action liked' : 'icon-action'} aria-label={current?.liked ? '取消喜欢当前歌曲' : '喜欢当前歌曲'} aria-pressed={Boolean(current?.liked)} onClick={() => void toggleCurrentFavorite()} disabled={!current}>
                  <Heart size={19} fill={current?.liked ? 'currentColor' : 'none'} />
                </button>
              )}
            </div>
          </div>
          <QueueList open={queueOpen} visible={queuePresent} sorting={queueSorting} locateHost={queueLocateHost} />
        </aside>

        {resetRequest && (
          <ConfirmRemovalDialog title="恢复默认搭配？" confirmLabel="恢复默认" onClose={() => setResetRequest(null)} onConfirm={confirmPlayerReset}>
            当前设备的播放布局、小组件、特效和搭配参数将恢复默认。已安装的搭配可在「我的 → 播放搭配」中重新选择并应用。
          </ConfirmRemovalDialog>
        )}
        {confirmQueueClear && (
          <ConfirmRemovalDialog title="清空播放队列" confirmLabel="清空队列" onClose={() => setConfirmQueueClear(false)} onConfirm={clearQueue}>
            清空当前播放队列？正在播放的歌曲会继续播放。
          </ConfirmRemovalDialog>
        )}
        <McpConfirmDialog />
        {!parked && !(isMobile && immersivePresent && !compactPlayer && isBuiltinLayoutSurface(normalSurfaceLayout)) && renderDock()}
        {desktopLyrics && (
          <div ref={desktopLyricsSurface} className="desktop-lyrics-surface lyrics-immersive" inert={!lyricsOpen}>
            <LyricsBackdrop cover={currentCover} className="immersive-backdrop" />
            {normalSurfaceLayout ? renderPlayerLayout(normalSurfaceLayout, isBuiltinLayoutSurface(normalSurfaceLayout) ? 'desktop-player-layout builtin-page-layout' : 'desktop-player-layout', 'desktop') : null}
          </div>
        )}
        {mobilePlayer.present && (
          <div ref={mobilePlayer.ref} data-player-moving="" className="mobile-player-surface lyrics-immersive" inert={!lyricsOpen || (queueSheet && queueOpen)}>
            <LyricsBackdrop cover={currentCover} className="immersive-backdrop" />
            {compactLayout ? renderPlayerLayout(compactLayout, isBuiltinLayoutSurface(compactLayout) ? 'builtin-page-layout builtin-compact-layout' : undefined, 'compact') : null}
          </div>
        )}
        {(playbackError || actionError) && (
          <div className="playback-error" role="alert">
            {playbackError ? <PlaybackErrorText issue={playbackError} /> : <span>{actionError}</span>}
            <div className="playback-issue-actions">
              {playbackError && status === 'error' && current && <button onClick={() => void toggle()}>重试</button>}
              {playbackError && <CopyPlaybackDiagnostics issue={playbackError} track={current} />}
              <button
                onClick={() => {
                  setActionError('')
                  clearPlaybackError()
                }}
              >
                关闭
              </button>
            </div>
          </div>
        )}
        <SleepTimer open={sleepTimerOpen} onClose={() => setSleepTimerOpen(false)} />
        {compositionEditorOpen && <CompositionEditorDialog onClose={closeCompositionEditor} {...(compositionEditorTarget ? {initialTarget: compositionEditorTarget} : {})} />}
        {isMobile &&
          immersivePresent &&
          !compactPlayer &&
          normalSurfaceLayout &&
          (isBuiltinLayoutSurface(normalSurfaceLayout) ? (
            renderPlayerLayout(normalSurfaceLayout, 'builtin-page-layout builtin-wide-player-layout', 'wide')
          ) : (
            <div className="mobile-player-surface" style={{'--player-offset': '0px'} as CSSProperties}>
              {renderPlayerLayout(normalSurfaceLayout, undefined, 'wide')}
            </div>
          ))}
        {importOpen && (
          <ImportFavorites
            key={rematchPlaylist?.id || 'import'}
            reviewPlaylist={rematchPlaylist}
            onImported={id => {
              setImportOpen(false)
              setRematchPlaylist(undefined)
              setHubSection('playlists')
              libraryReturn.current = {nav: compact ? '此刻' : '收藏库'}
              setActiveNav(`playlist:${id}`)
              scrollCollection(0)
            }}
            onViewCollections={() => {
              setImportOpen(false)
              resetCollection()
              libraryReturn.current = null
              setHubSection('collections')
              setActiveNav(compact ? '此刻' : '收藏库')
              scrollCollection(0)
            }}
            onLogin={() => {
              setImportOpen(false)
              setRematchPlaylist(undefined)
              resetCollection()
              setLyricsOpen(false)
              setActiveNav('我的')
            }}
            onClose={() => {
              setImportOpen(false)
              setRematchPlaylist(undefined)
            }}
          />
        )}
        {creatingPlaylist && (
          <OverlayRoot
            ref={createDialog}
            className="dialog-backdrop"
            role="presentation"
            onMouseDown={e => {
              if (e.target === e.currentTarget) setCreatingPlaylist(false)
            }}
          >
            <form
              className="playlist-create-dialog"
              role="dialog"
              aria-modal="true"
              aria-label="新建歌单"
              onSubmit={e => {
                e.preventDefault()
                if (playlistName.trim()) createList.mutate(playlistName)
              }}
            >
              <header>
                <h3>新建歌单</h3>
                <button type="button" aria-label="关闭" onClick={() => setCreatingPlaylist(false)}>
                  <X size={18} />
                </button>
              </header>
              {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the new-playlist dialog focuses its name field when it opens */}
              <input autoFocus aria-label="歌单名称" maxLength={createLinked ? 40 : 80} value={playlistName} onChange={e => setPlaylistName(e.target.value)} placeholder="歌单名称" />
              <label className="create-linked-option">
                <input type="checkbox" checked={createLinked} disabled={createList.isPending} onChange={event => setCreateLinked(event.target.checked)} />
                <span>
                  与 B 站收藏夹同步<small>在 B 站账号下新建私密收藏夹</small>
                </span>
              </label>
              {createList.isError && <p className="inline-error">{commandErrorMessage(createList.error)}</p>}
              <button disabled={createList.isPending || !playlistName.trim()}>创建歌单</button>
            </form>
          </OverlayRoot>
        )}
        <LocalMusicDialogs lyrics={(track, onClose) => <TrackLyricsDialog track={track} onClose={onClose} />} />
        <TrackActionsHost
          onOpenUploader={openCollection}
          onOpenDownloads={() => {
            setLibraryTab('downloads')
            setActiveNav('音乐库')
          }}
        />
      </div>
      {miniMode && (
        <MiniPlayer
          busy={miniBusy}
          onRestore={(lyrics, queue) => void changeMiniMode(false, lyrics, queue)}
          onFavorite={() => void toggleCurrentFavorite()}
          favoritePending={favoritePending}
          onError={cause => setActionError(commandErrorMessage(cause))}
          volumeAccessory={PlayerVolumeAccessory}
          layoutSurface={miniLayout}
          windowSurface={miniWindowLayout}
        />
      )}
      {miniMode && (actionError || playbackError) && (
        <div className="mini-player-error" role="alert">
          <span>{actionError || playbackError?.message}</span>
          {playbackError && !actionError && <CopyPlaybackDiagnostics issue={playbackError} track={current} beforeFeedback={() => changeMiniMode(false)} />}
          <button
            onClick={() => {
              setActionError('')
              clearPlaybackError()
            }}
            aria-label="关闭提示"
          >
            <X size={12} />
          </button>
        </div>
      )}
    </FeedbackProvider>
  )
}
