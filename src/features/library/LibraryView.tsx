import {TrackNumber} from './TrackNumber'
import {LocalMusicView} from './LocalMusicView'
import {PanelTransition} from '../../shared/PanelTransition'
import {playbackClick} from '../../shared/playbackClick'
import {LocateCurrentButton} from '../../shared/LocateCurrentButton'
import {WindowedRows} from '../../shared/WindowedRows'
import {afterListMotion} from '../../shared/navigationListMotion'
import {useListDataDuringNavigation, useListReveal} from '../../shared/useListMotion'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {ActionableErrorBanner} from '../../shared/ActionableErrorBanner'
import {offlineUnavailable, useOfflinePlayback} from '../player/offlinePlayback'
import {trackSubtitle} from '../../domain/sourceTitle'
import {accountQueryKey} from '../../services/queryKeys'
import {accountEpoch} from '../../services/accountScope'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {Heart, Library, ListChecks, ListPlus, Play} from '../../shared/icons'
import {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react'
import type {Track} from '../../domain/track'
import {commandErrorMessage, FAVORITES_PLAYLIST_ID, listLibraryTracks, listPlaylistTracks, listRecentTracks, removeTrackFromPlaylist, removeTracksFromPlaylist, reorderPlaylist, toggleStoredFavorite} from '../../services/desktopApi'
import {createPortal} from 'react-dom'
import type {Playlist} from '../../domain/library'
import {playlistTrackTitle, sortPlaylistTracks, sortTracks} from '../../services/listOrdering'
import {playlistEntity} from '../../services/listPreferences'
import {resolvePlaylistResume, usePlaylistProgress} from '../../services/playlistProgress'
import {hydrateSourceTitles} from '../player/sourceTitles'
import {hydrateVisibleTracks} from '../sync/librarySync'
import {ActionMenu} from '../../shared/ActionMenu'
import {Artwork} from '../../shared/Artwork'
import {ListBackToTop} from '../../shared/ListBackToTop'
import {useOrganizer} from '../../shared/useOrganizer'
import {ListSearch, matchesTrackSearch} from '../../shared/ListSearch'
import {ListSort, useListSort} from '../../shared/ListSort'
import {PlayingMark} from '../../shared/PlayingMark'
import {findScrollRoot} from '../../shared/scrollLayout'
import type {TabOption} from '../../shared/SegmentedTabs'
import {formatTrackDuration} from '../../shared/time'
import {useCompactLayout} from '../../shared/useCompactLayout'
import {useLocateCurrentRow} from '../../shared/useLocateCurrentRow'
import {StickyListToolbar} from '../../shared/StickyListToolbar'
import {SwipeTabPages} from '../../shared/SwipeTabPages'
import {DownloadsView} from '../downloads/DownloadsView'
import {usePlayerStore} from '../player/playerStore'
import {trackListEntry} from '../player/listPlayback'
import {PlaylistMenu} from './PlaylistEntry'
import {showTrackMenu} from './trackActionStore'
import {TrackMenuButton} from './TrackMenuButton'
import {BatchTrackActions, useTrackSelection} from './useTrackSelection'
import {TrackSelectionSlot, TrackSelectionToolbar} from './TrackSelectionToolbar'
import {useImportedPlaylist} from './useImportedPlaylist'
import {HistoryDeleteDialog} from './HistoryDeleteDialog'
import {ReplacementDialog} from './ReplacementDialog'
import {PlaylistDuplicateReview, usePlaylistDuplicateNotice} from './PlaylistDuplicates'
import {canEditPlaylistTracks} from './playlistEditing'
import type {ImportedEntry, ImportedEntriesSnapshot} from '../../domain/importedEntry'

export type LibraryTab = 'saved' | 'recent' | 'downloads' | 'local'
const libraryTabs: TabOption<LibraryTab>[] = [
  {id: 'saved', label: '已收藏'},
  {id: 'recent', label: '最近播放'},
  {id: 'downloads', label: '下载'},
  {id: 'local', label: '本地音乐'}
]
const trackIdentity = (track: Track) => track.id

export function MusicLibraryView({tab, onTabChange, fill, active = true}: {readonly tab: LibraryTab; readonly onTabChange: (tab: LibraryTab) => void; readonly fill?: boolean; readonly active?: boolean}) {
  return (
    <div className="music-library">
      <SwipeTabPages
        tabs={libraryTabs}
        value={tab}
        onChange={onTabChange}
        idPrefix="library-tab"
        panelId="music-library-panel"
        label="音乐库视图"
        className="library-tabs"
        fill={fill}
        renderPanel={(pane, selected) => {
          const visible = active && selected
          if (pane === 'local') return <LocalMusicView active={visible} fill={fill} />
          if (pane === 'downloads') return <DownloadsView active={visible} fill={fill} />
          return <LibraryView fill={fill} recent={pane === 'recent'} active={visible} />
        }}
      />
    </div>
  )
}

export function LibraryView({
  fill,
  recent = false,
  active = true,
  playlist,
  onPlaylistDeleted,
  onRematchImported,
  onPreviewLyrics,
  lyricsPresent
}: {
  readonly fill?: boolean
  readonly recent?: boolean
  readonly active?: boolean
  readonly playlist?: Playlist
  readonly onPlaylistDeleted?: () => void
  readonly onRematchImported?: (playlist: Playlist) => void
  readonly onPreviewLyrics?: () => void
  readonly lyricsPresent?: boolean
}) {
  const client = useQueryClient()
  const compact = useCompactLayout()
  const applyListPlayback = usePlayerStore(state => state.applyListPlayback)
  const offline = useOfflinePlayback()
  const playNext = usePlayerStore(state => state.playNext)
  const updatePlayerTrack = usePlayerStore(state => state.updateTrack)
  const tracks = useQuery({queryKey: accountQueryKey('library', recent ? 'recent' : 'saved', playlist?.id), queryFn: () => (playlist ? listPlaylistTracks(playlist.id) : recent ? listRecentTracks() : listLibraryTracks(false, true))})
  const trackRows = useListDataDuringNavigation(tracks.data, recent ? 'recent' : playlist?.id)
  const loadingTracks = tracks.isLoading || Boolean(tracks.data && !trackRows)
  const imported = useImportedPlaylist(playlist)
  const [replacement, setReplacement] = useState<ImportedEntry>()
  const [replaceTrack, setReplaceTrack] = useState<Track>()
  const currentId = usePlayerStore(state => state.current?.id)
  const grid = useRef<HTMLDivElement>(null)
  const scope = `${accountEpoch()}:${playlist?.id ?? (recent ? 'recent' : 'saved')}`
  const [filterState, setFilterState] = useState({scope, value: ''})
  const filter = filterState.scope === scope ? filterState.value : ''
  const scrollAnchor = useRef<{scope: string; top: number} | undefined>(undefined)
  const pendingScroll = useRef<'top' | 'restore' | undefined>(undefined)
  const changeFilter = (value: string) => {
    const previous = filter.trim()
    const next = value.trim()
    if (!previous && next) {
      const root = findScrollRoot(grid.current)
      if (root) scrollAnchor.current = {scope, top: root.scrollTop}
      pendingScroll.current = 'top'
    } else if (previous && !next) {
      pendingScroll.current = scrollAnchor.current?.scope === scope ? 'restore' : undefined
    }
    setFilterState({scope, value})
  }
  useLayoutEffect(() => {
    const pending = pendingScroll.current
    pendingScroll.current = undefined
    if (!pending) return
    const root = findScrollRoot(grid.current)
    if (pending === 'top') {
      if (filter.trim()) {
        if (root) root.scrollTop = 0
      } else {
        scrollAnchor.current = undefined
      }
      return
    }
    const anchor = scrollAnchor.current
    scrollAnchor.current = undefined
    if (!filter.trim() && root && anchor?.scope === scope) root.scrollTop = anchor.top
  }, [filter, scope])
  const playlistKey = playlist ? playlistEntity(playlist) : undefined
  const sortEntity = playlistKey ?? 'view:saved'
  const playlistSource = useMemo(() => (playlist && playlistKey ? {kind: 'playlist' as const, title: playlist.name, playlistKey} : undefined), [playlist, playlistKey])
  const savedProgress = usePlaylistProgress(state => (playlistKey ? state.entries[playlistKey] : undefined))
  const listSort = useListSort(sortEntity)
  const isFavorites = playlist?.id === FAVORITES_PLAYLIST_ID
  const editable = canEditPlaylistTracks(playlist)
  const sortedTracks = useMemo(
    () => (playlist ? sortPlaylistTracks(trackRows || [], listSort.rule, listSort.dates, listSort.playCounts, imported.byTrack, editable) : sortTracks(trackRows || [], recent ? 'source:asc' : listSort.rule, listSort.dates, listSort.playCounts)),
    [trackRows, playlist, recent, listSort.rule, listSort.dates, listSort.playCounts, imported.byTrack, editable]
  )
  const visibleTracks = useMemo(() => {
    if (!filter.trim()) return sortedTracks
    return sortedTracks.filter(track => {
      const song = imported.byTrack.get(track.id)?.song
      return matchesTrackSearch(track, filter) || Boolean(song && `${song.title} ${song.artists.join(' ')} ${song.album || ''}`.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()))
    })
  }, [sortedTracks, imported.byTrack, filter])
  const resumeTrack = useMemo(() => {
    if (filter.trim() || !playlist) return undefined
    return resolvePlaylistResume(visibleTracks, savedProgress, track => !offlineUnavailable(track, offline))
  }, [filter, playlist, visibleTracks, savedProgress, offline])
  let playLabel = '播放全部'
  if (filter.trim()) playLabel = '播放搜索结果'
  else if (resumeTrack) playLabel = '继续播放'
  const playTitle = resumeTrack ? `继续播放 · ${resumeTrack.title}` : playLabel
  const playVisible = () =>
    applyListPlayback({
      entries: visibleTracks.map(track => trackListEntry(track)),
      selection: resumeTrack ? {kind: 'track', trackId: resumeTrack.id} : {kind: 'first'},
      source: playlistSource
    })
  const playSortedTrack = (source: Track) => {
    const refIndex = sortedTracks.indexOf(source)
    const index = refIndex >= 0 ? refIndex : sortedTracks.findIndex(item => item.id === source.id)
    if (index < 0) return Promise.resolve(null)
    return applyListPlayback({
      entries: sortedTracks.map(item => trackListEntry(item)),
      selection: {kind: 'index', index},
      source: playlistSource
    })
  }
  useListReveal(grid, loadingTracks, visibleTracks.length > 0, active)
  const selection = useTrackSelection(visibleTracks)
  const lastScope = useRef(scope)
  useLayoutEffect(() => {
    if (lastScope.current === scope) return
    lastScope.current = scope
    setReplaceTrack(undefined)
    scrollAnchor.current = undefined
    pendingScroll.current = undefined
    selection.exit()
  }, [scope])
  const [historyDelete, setHistoryDelete] = useState<Track[]>()
  const [deleteNotice, setDeleteNotice] = useState('')
  const [favoriteError, setFavoriteError] = useState('')
  const [favoriteOverrides, setFavoriteOverrides] = useState<Record<string, boolean>>({})
  const [favoritePending, setFavoritePending] = useState<Set<string>>(() => new Set())
  useEffect(() => {
    if (!active || !trackRows?.length) return
    return afterListMotion(() => {
      const unknownDurations = trackRows.filter(track => !track.durationSeconds)
      const knownDurations = trackRows.filter(track => track.durationSeconds > 0)
      void hydrateSourceTitles(
        [...unknownDurations, ...knownDurations].map(track => track.id),
        client
      ).catch(() => undefined)
      void hydrateVisibleTracks(trackRows, client).catch(() => undefined)
    })
  }, [trackRows, client, active])
  const refresh = () => Promise.all([client.invalidateQueries({queryKey: accountQueryKey('library')}), client.invalidateQueries({queryKey: accountQueryKey('playlists')}), client.invalidateQueries({queryKey: accountQueryKey('home-recent')})])
  const organizer = useOrganizer(editable && !filter.trim() ? visibleTracks.map(track => ({id: track.id, name: playlistTrackTitle(track)})) : [], '整理曲目', {
    scope,
    themeVariant: 'toolbar',
    expected: trackRows?.map(track => track.id),
    saveOrder: async (expected, ordered) => {
      const epoch = accountEpoch()
      await reorderPlaylist(playlist!.id, expected, ordered)
      if (epoch !== accountEpoch()) return
      await Promise.all([refresh(), client.invalidateQueries({queryKey: accountQueryKey('list-preferences')})])
    }
  })
  const displayTracks = organizer.order(visibleTracks, track => track.id)
  const playingIndex = playlist ? displayTracks.findIndex(track => track.id === currentId) : -1
  const locateCurrent = useLocateCurrentRow(grid, Boolean(playlist) && active, playingIndex >= 0 ? currentId : undefined)
  const duplicates = usePlaylistDuplicateNotice(editable && active ? playlist!.id : undefined, trackRows ?? [])
  const replaced = (snapshot: ImportedEntriesSnapshot) => {
    const epoch = accountEpoch(),
      entryId = replacement?.entryId
    client.setQueryData(accountQueryKey('imported-entries', playlist?.id), snapshot)
    setReplacement(undefined)
    void refresh().then(() =>
      requestAnimationFrame(() => {
        if (epoch !== accountEpoch()) return
        const row = [...document.querySelectorAll<HTMLElement>('[data-import-entry]')].find(el => el.dataset.importEntry === entryId)
        row?.querySelector<HTMLButtonElement>('[aria-label="歌曲操作"]')?.focus({preventScroll: true})
      })
    )
  }
  const toggleFavorite = async (track: Track) => {
    if (favoritePending.has(track.id)) return
    const epoch = accountEpoch()
    const previous = favoriteOverrides[track.id] ?? track.liked
    setFavoriteOverrides(value => ({...value, [track.id]: !previous}))
    setFavoritePending(value => new Set(value).add(track.id))
    setFavoriteError('')
    try {
      let liked = false
      if (isFavorites && previous) await removeTrackFromPlaylist(FAVORITES_PLAYLIST_ID, track.id)
      else liked = await toggleStoredFavorite(track.id)
      if (epoch !== accountEpoch()) return
      setFavoriteOverrides(value => ({...value, [track.id]: liked}))
      updatePlayerTrack({...track, liked})
      await refresh()
      if (epoch !== accountEpoch()) return
      setFavoriteOverrides(value => {
        const copy = {...value}
        delete copy[track.id]
        return copy
      })
    } catch (cause) {
      if (epoch !== accountEpoch()) return
      setFavoriteOverrides(value => ({...value, [track.id]: previous}))
      setFavoriteError(`收藏失败，已恢复原状态：${commandErrorMessage(cause)}`)
    } finally {
      setFavoritePending(value => {
        if (epoch !== accountEpoch()) return value
        const copy = new Set(value)
        copy.delete(track.id)
        return copy
      })
    }
  }
  return (
    <section className={`library-view${playlist ? '' : ' library-tab-content'}`} data-track-selecting={selection.selected.length > 0 || undefined}>
      <header>
        <div>
          <span className="eyebrow">YOUR COLLECTION</span>
          <h2>{playlist?.name || (recent ? '最近播放' : '已收藏')}</h2>
          <p>{playlist ? `${playlist.trackCount} 首歌曲 · ${playlist.isSystem ? '默认歌单，可在歌曲的更多操作中取消喜欢。' : '本地歌单'}` : recent ? '按最近一次播放整理，播放历史不会自动加入收藏。' : '收藏喜欢的歌曲，或将歌曲加入歌单，统一整理在这里。'}</p>
        </div>
      </header>

      <StickyListToolbar sticky={!fill}>
        <TrackSelectionToolbar
          selecting={selection.selecting}
          actions={
            <BatchTrackActions
              allowAutoMatch
              themeVariant="toolbar"
              selection={selection}
              total={visibleTracks.length}
              onMatched={ids => {
                void duplicates.review(ids).catch(() => undefined)
              }}
              onDelete={recent ? selected => setHistoryDelete(selected) : undefined}
              onRemove={
                playlist
                  ? async selected => {
                      const epoch = accountEpoch()
                      await removeTracksFromPlaylist(
                        playlist.id,
                        selected.map(track => track.id)
                      )
                      if (epoch !== accountEpoch()) return
                      if (isFavorites) selected.forEach(track => updatePlayerTrack({...track, liked: false}))
                      await refresh()
                    }
                  : undefined
              }
            />
          }
        >
          <div className={`library-list-toolbar${compact ? ' library-list-toolbar-compact' : ''}`}>
            <div className="collection-actions">
              <button className="collection-primary" data-theme-part="button" data-theme-variant="primary" aria-label={playTitle} title={playTitle} disabled={!visibleTracks.some(track => !offlineUnavailable(track, offline))} onClick={() => void playVisible()}>
                <Play size={16} />
                <span>{playLabel}</span>
              </button>
              <button type="button" className="collection-flat-button library-select-action" data-theme-part="button" data-theme-variant="toolbar" aria-label="多选" title="多选" data-focus="library-multiselect" disabled={organizer.editing || !visibleTracks.length} onClick={selection.enter}>
                <ListChecks size={16} />
                <span>多选</span>
              </button>
              {!compact && (
                <button data-theme-part="button" data-theme-variant="toolbar" disabled={!visibleTracks.length} onClick={() => playNext(visibleTracks)}>
                  <ListPlus size={16} />
                  下一首播放
                </button>
              )}
            </div>
            <div className="library-toolbar-icons">
              <LocateCurrentButton playingIndex={playingIndex} onLocate={locateCurrent} themeVariant="toolbar" />
              {!recent && !organizer.editing && <ListSort entity={sortEntity} customOrder={editable} themeVariant="toolbar" />}
              {editable && organizer.controls}
              <ListSearch key={scope} query={filter} onChange={changeFilter} count={visibleTracks.length} disabled={organizer.editing} />
              {playlist ? (
                <PlaylistMenu
                  playlist={playlist}
                  themeVariant="toolbar"
                  disabled={organizer.editing}
                  onRemoved={onPlaylistDeleted}
                  missingCount={imported.missing.length}
                  onRematch={imported.missing.length && onRematchImported ? () => onRematchImported(playlist) : undefined}
                  onFindDuplicates={editable ? () => duplicates.setOpen(true) : undefined}
                  listActions={
                    compact
                      ? {
                          playLabel,
                          play: () => {
                            void playVisible()
                          },
                          playNext: () => playNext(visibleTracks),
                          disabled: !visibleTracks.length
                        }
                      : undefined
                  }
                />
              ) : (
                compact && (
                  <ActionMenu sheet label="列表操作" triggerAttributes={{'data-theme-variant': 'toolbar'}}>
                    {close => (
                      <button
                        disabled={!visibleTracks.length}
                        onClick={() => {
                          close()
                          playNext(visibleTracks)
                        }}
                      >
                        <ListPlus size={16} />
                        下一首播放
                      </button>
                    )}
                  </ActionMenu>
                )
              )}
            </div>
          </div>
        </TrackSelectionToolbar>
      </StickyListToolbar>
      {duplicates.count > 0 && (
        <button type="button" className="collection-flat-button playlist-duplicate-notice" disabled={organizer.editing} onClick={() => duplicates.setOpen(true)}>
          可能重复 · 查看 {duplicates.count} 组
        </button>
      )}

      {filter.trim() && !visibleTracks.length && Boolean(tracks.data?.length) && <p className="collection-empty">没有匹配的音乐</p>}
      {favoriteError && <p className="inline-error">{favoriteError}</p>}
      {typeof document !== 'undefined' &&
        createPortal(
          <PanelTransition>
            {deleteNotice && (
              <button type="button" className="library-toast" aria-live="polite" onClick={() => setDeleteNotice('')}>
                {deleteNotice}
              </button>
            )}
          </PanelTransition>,
          document.body
        )}
      {organizer.error && (
        <p className="inline-error" role="alert">
          {organizer.error}
        </p>
      )}
      <div data-virtual-scroll={fill || undefined}>
        {loadingTracks && <ListSkeleton label="正在读取歌曲" />}
        {tracks.isError && <ActionableErrorBanner error={tracks.error} context={{feature: '读取资料库', domain: 'library'}} onRetry={() => void tracks.refetch()} />}
        {trackRows?.length === 0 && (
          <LibraryEmpty
            title={isFavorites ? '还没有喜欢的歌曲' : playlist ? '歌单还是空的' : recent ? '还没有播放记录' : '还没有收藏的歌曲'}
            detail={isFavorites ? '点击歌曲旁的红心，或通过“加入歌单”添加到我喜欢。' : playlist ? '通过歌曲菜单把歌曲加入这里。' : recent ? '播放过的歌曲会出现在这里。' : '点击红心，或把歌曲加入歌单后，它会出现在这里。'}
          />
        )}
        {Boolean(trackRows?.length) && (
          <WindowedRows key={scope} rows={displayTracks} identity={trackIdentity} className="library-grid" container={grid} attributes={organizer.listProps} pinnedKey={organizer.pinnedKey} rowGroup estimate={compact ? 72 : 68}>
            {(source, index, measure) => {
              const track = favoriteOverrides[source.id] === undefined ? source : {...source, liked: favoriteOverrides[source.id]}
              const unavailable = offlineUnavailable(track, offline)
              const playTrack = unavailable ? undefined : playbackClick(() => void playSortedTrack(source))
              const entry = imported.byTrack.get(track.id)
              const originalSong = track.titleOverridden ? undefined : entry?.song
              const rowActions = {
                recentHistory: recent,
                favorite: isFavorites && track.liked ? () => toggleFavorite(track) : undefined,
                favoritePending: favoritePending.has(track.id),
                replaceVideo: editable ? () => (entry ? setReplacement(entry) : setReplaceTrack(track)) : undefined
              }
              return (
                <article
                  {...measure}
                  data-theme-part="track-row"
                  data-row-id={track.id}
                  data-material-role="row"
                  className={selection.selecting ? 'library-track selecting' : 'library-track playing-row'}
                  {...organizer.rowProps(track.id)}
                  data-offline-unavailable={unavailable || undefined}
                  data-import-entry={entry?.entryId}
                  data-current-row={currentId === track.id ? track.id : undefined}
                  data-selected={selection.ids.has(track.id) ? 'true' : undefined}
                  key={track.id}
                  onDoubleClick={event => {
                    if (selection.selecting || unavailable || (event.target as Element).closest('button, a, input, label, [role="button"]')) {
                      return
                    }
                    void playSortedTrack(source)
                  }}
                  onContextMenu={event => {
                    if (!selection.selecting && !organizer.editing) showTrackMenu(event, track, playlist?.id, sortedTracks, rowActions)
                  }}
                >
                  <TrackNumber index={index} />
                  <button
                    className="library-art"
                    disabled={unavailable && !selection.selecting}
                    onClick={selection.selecting ? () => selection.toggle(track.id) : playbackClick(() => void playSortedTrack(source), 'button')}
                    aria-label={`${selection.selecting ? '选择' : '播放'} ${track.title}`}
                    aria-pressed={selection.selecting ? selection.ids.has(track.id) : undefined}
                  >
                    {originalSong?.coverUrl || track.coverUrl ? <Artwork variant="thumbnail" src={originalSong?.coverUrl || track.coverUrl} adaptAspect /> : <span className={`tone-${index % 4}`} />}
                    <i>
                      <Play fill="currentColor" />
                    </i>
                    {currentId === track.id && <PlayingMark />}
                  </button>
                  <button
                    type="button"
                    className="library-copy"
                    data-playback-space-pointer={(!selection.selecting && !unavailable) || undefined}
                    aria-current={currentId === track.id ? 'true' : undefined}
                    aria-pressed={selection.selecting ? selection.ids.has(track.id) : undefined}
                    disabled={!selection.selecting && unavailable}
                    tabIndex={selection.selecting ? -1 : undefined}
                    onClick={selection.selecting ? () => selection.toggle(track.id) : playTrack}
                  >
                    <strong>{playlistTrackTitle(track, entry?.song)}</strong>
                    <small>
                      {originalSong ? originalSong.artists.join(' / ') || '歌手未知' : trackSubtitle(track)}
                      {originalSong?.album || track.album ? ` · ${originalSong?.album || track.album}` : ''}
                    </small>
                  </button>
                  <span className="library-duration">{formatTrackDuration(track.durationSeconds)}</span>
                  <TrackSelectionSlot selecting={selection.selecting} checked={selection.ids.has(track.id)} title={track.title} onSelect={() => selection.toggle(track.id)}>
                    <div className="library-track-actions ui-tail-actions">
                      <button className={track.liked ? 'icon-action liked' : 'icon-action'} aria-busy={favoritePending.has(track.id)} onClick={() => void toggleFavorite(track)} aria-label={track.liked ? '取消喜欢' : '添加喜欢'}>
                        <Heart size={17} fill={track.liked ? 'currentColor' : 'none'} />
                      </button>
                      {organizer.handle(track.id, 'icon-action') ?? <TrackMenuButton track={track} playlistId={playlist?.id} tracks={sortedTracks} actions={rowActions} />}
                    </div>
                  </TrackSelectionSlot>
                </article>
              )
            }}
          </WindowedRows>
        )}
      </div>
      {active && playlist && !organizer.editing && <ListBackToTop key={playlist.id} />}
      {replacement && imported.data && <ReplacementDialog entry={replacement} session={imported.data.session} currentTrack={tracks.data?.find(t => t.id === replacement.trackId)} onSaved={replaced} onClose={() => setReplacement(undefined)} />}
      {replaceTrack && playlist && (
        <ReplacementDialog
          playlistId={playlist.id}
          currentTrack={replaceTrack}
          onSaved={() => {
            setReplaceTrack(undefined)
            void refresh()
          }}
          onClose={() => setReplaceTrack(undefined)}
        />
      )}
      {duplicates.open && active && playlist && (
        <PlaylistDuplicateReview
          playlistId={playlist.id}
          hidden={lyricsPresent}
          onPreviewLyrics={onPreviewLyrics}
          onClose={() => duplicates.setOpen(false)}
          onRemoved={() => {
            duplicates.clear()
            void refresh()
          }}
        />
      )}
      {historyDelete && active && !playlist && (
        <HistoryDeleteDialog
          tracks={historyDelete}
          onClose={() => setHistoryDelete(undefined)}
          onDeleted={() => {
            setHistoryDelete(undefined)
            selection.exit()
            setDeleteNotice(`已删除 ${historyDelete.length} 首歌曲的播放记录`)
            void refresh()
          }}
        />
      )}
    </section>
  )
}

function LibraryEmpty({title, detail}: {readonly title: string; readonly detail: string}) {
  return (
    <div className="library-empty">
      <span>
        <Library />
      </span>
      <h3>{title}</h3>
      <p>{detail}</p>
    </div>
  )
}

export {MetadataDialog} from './MetadataDialog'
export {PlaylistPicker} from './PlaylistPicker'
