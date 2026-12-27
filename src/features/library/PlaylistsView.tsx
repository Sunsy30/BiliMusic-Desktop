import {useListDataDuringNavigation, useListReveal} from '../../shared/useListMotion'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {useListRows} from '../../shared/useListRows'
import {RowGroup} from '../../shared/Rows'
import {useRef, useState} from 'react'
import {useListPreferences, playlistEntity} from '../../services/listPreferences'
import {rankList} from '../../services/listOrdering'
import {useOrganizer, type Organizer} from '../../shared/useOrganizer'
import {CreatorsView} from '../collections/CreatorsView'
import {Plus} from '../../shared/icons'
import {CollectionsView} from '../collections/CollectionsView'
import type {Playlist} from '../../domain/library'
import type {Collection} from '../../services/collections'
import {SwipeTabPages} from '../../shared/SwipeTabPages'
import {PlaylistEntry} from './PlaylistEntry'
import {ImportPlaylistButton} from './ImportFavorites'
import {HubToolbar} from './HubToolbar'
import {useCompactLayout} from '../../shared/useCompactLayout'
import {isMobile} from '../../services/platform'
import {commandErrorMessage} from '../../services/desktopApi'

const tabs = [
  {id: 'playlists', label: '歌单'},
  {id: 'collections', label: '收藏'},
  {id: 'creators', label: '关注'}
] as const

export function PlaylistsView({
  playlists,
  loading,
  error,
  retrying,
  onRetry,
  onOpen,
  onRemoved,
  onCreate,
  onImport,
  onCollectionOpen,
  onOpenFolder,
  onOpenCreatorFolder,
  section,
  onSectionChange
}: {
  readonly playlists: Playlist[]
  readonly loading?: boolean
  readonly error?: unknown
  readonly retrying?: boolean
  readonly onRetry?: () => void
  readonly onOpen: (id: string) => void
  readonly onRemoved: (id: string) => void
  readonly onCreate: () => void
  readonly onImport: () => void
  readonly onCollectionOpen: (item: Collection) => void
  readonly onOpenFolder: (id: string) => void
  readonly onOpenCreatorFolder: (id: string) => void
  readonly section: 'playlists' | 'collections' | 'creators'
  readonly onSectionChange: (section: 'playlists' | 'collections' | 'creators') => void
}) {
  const compact = useCompactLayout()
  const tabletWide = isMobile && !compact
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null)
  const preferences = useListPreferences()
  const visible = useListDataDuringNavigation(loading ? undefined : playlists, 'playlists')
  const ordered = rankList(visible || [], preferences.data?.preferences || [], playlistEntity)
  const organizer = useOrganizer(
    ordered.map(item => ({id: playlistEntity(item), name: item.name})),
    '整理歌单',
    {layout: 'grid', themeVariant: 'toolbar'}
  )
  const failed = Boolean(error)
  return (
    <section className="playlists-view listening-library">
      <SwipeTabPages
        tabs={tabs}
        value={section}
        onChange={onSectionChange}
        idPrefix="hub"
        panelId="listening-panel"
        label="个人音乐收藏"
        className="listening-tabs"
        tabActions={tabletWide && <div className="hub-tab-actions" ref={setHeaderActions} />}
        renderPanel={(pane, active) => {
          let actionsHost: HTMLDivElement | null | undefined
          if (tabletWide) actionsHost = active ? headerActions : null
          if (pane === 'creators') return <CreatorsView followed actionsHost={actionsHost} onOpen={onCollectionOpen} onOpenFolder={onOpenCreatorFolder} />
          if (pane === 'collections') return <CollectionsView hideHeading actionsHost={actionsHost} onOpenFolder={onOpenFolder} onOpenLinked={onOpen} onLinkedRemoved={onRemoved} onSelect={onCollectionOpen} />
          return (
            <>
              <HubToolbar
                className="listening-tools"
                summary={visible && `${visible.length} 个歌单`}
                actionsHost={actionsHost}
                actions={
                  <div className="hub-toolbar-actions library-action-rail">
                    {organizer.controls}
                    <button type="button" className="collection-icon library-create-action" data-theme-part="button" data-theme-variant="toolbar" aria-label="新建歌单" disabled={organizer.editing} onClick={onCreate}>
                      <Plus size={18} />
                    </button>
                    <ImportPlaylistButton disabled={organizer.editing} onClick={onImport} />
                  </div>
                }
              />
              {organizer.error && (
                <p className="inline-error" role="alert">
                  {organizer.error}
                </p>
              )}
              {failed && (
                <p className="inline-error" role="alert">
                  {commandErrorMessage(error, '歌单读取失败，请稍后重试')}
                  {onRetry && (
                    <>
                      {' '}
                      <button type="button" className="collection-flat-button" disabled={retrying} onClick={onRetry}>
                        {retrying ? '正在重试…' : '重试'}
                      </button>
                    </>
                  )}
                </p>
              )}
              <PlaylistGrid playlists={organizer.order(ordered, playlistEntity)} organizer={organizer} active={active} loading={!visible} failed={failed} onOpen={onOpen} onRemoved={onRemoved} />
            </>
          )
        }}
      />
    </section>
  )
}

function PlaylistGrid({playlists, organizer, loading, active, failed, onOpen, onRemoved}: {readonly playlists: Playlist[]; readonly loading: boolean; readonly active: boolean; readonly failed: boolean; readonly organizer: Organizer; readonly onOpen: (id: string) => void; readonly onRemoved: (id: string) => void}) {
  const root = useRef<HTMLDivElement>(null)
  const rendered = useListRows(playlists, 'playlists', {active, all: organizer.editing})
  useListReveal(root, loading, playlists.length > 0, active)
  if (loading) return <ListSkeleton label="正在读取歌单" />
  if (!playlists.length) return failed ? null : <p className="collection-empty">还没有歌单，点击右上角新建或导入。</p>
  return (
    <RowGroup divided={false} ref={root} className="playlist-grid library-gallery" {...organizer.listProps}>
      {rendered.rows.map(playlist => (
        <PlaylistEntry gallery key={playlist.id} playlist={playlist} order={{organizer, id: playlistEntity(playlist)}} onOpen={() => onOpen(playlist.id)} onRemoved={() => onRemoved(playlist.id)} />
      ))}
      {rendered.more && <div ref={rendered.tail} className="list-render-tail" aria-hidden="true" />}
    </RowGroup>
  )
}
