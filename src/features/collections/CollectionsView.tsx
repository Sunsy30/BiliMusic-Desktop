import {PanelTransition} from '../../shared/PanelTransition'
import {useListRows} from '../../shared/useListRows'
import {RowGroup} from '../../shared/Rows'
import {useListDataDuringNavigation, useListReveal} from '../../shared/useListMotion'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {focusSearch} from '../../shared/focusSearch'
import {accountQueryKey} from '../../services/queryKeys'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'
import {ChevronDown, ChevronRight, Folder, Search, X} from '../../shared/icons'
import {useEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {accountEpoch} from '../../services/accountScope'
import {changeCollection, listCollections, type Collection} from '../../services/collections'
import {commandErrorMessage} from '../../services/desktopApi'
import type {Playlist} from '../../domain/library'
import {rankList} from '../../services/listOrdering'
import {useListPreferences} from '../../services/listPreferences'
import {parseSeasonReference} from '../../services/mediaSources'
import {isMobile} from '../../services/platform'
import {ListSort, useListSort} from '../../shared/ListSort'
import {useCompactLayout} from '../../shared/useCompactLayout'
import {useOrganizer} from '../../shared/useOrganizer'
import {StickyListToolbar} from '../../shared/StickyListToolbar'
import {LibraryArtworkEntry} from '../library/LibraryArtworkEntry'
import {PlaylistEntry} from '../library/PlaylistEntry'
import {HubToolbar} from '../library/HubToolbar'
import {FolderEditor, FolderMenu} from './CollectionFolderControls'
import {CollectionMenu} from './CollectionMenu'
import {collectionFolderEntity, collectionItemEntity, collectionOrderEntity, orderCollectionItems} from './collectionOrdering'

const useCollections = () => useQuery({queryKey: accountQueryKey('collections'), queryFn: listCollections})

export function CollectionsView({
  hideHeading = false,
  sidebar = false,
  actionsHost,
  headingHost,
  onSearchAll,
  folderId,
  linkedFolders = [],
  onOpenFolder,
  onOpenLinked,
  onLinkedRemoved,
  onSelect,
  onFolderRemoved
}: {
  readonly sidebar?: boolean
  readonly hideHeading?: boolean
  readonly actionsHost?: HTMLElement | null
  readonly headingHost?: HTMLElement | null
  readonly onSearchAll?: () => void
  readonly folderId?: string
  readonly linkedFolders?: Playlist[]
  readonly onOpenFolder: (id: string) => void
  readonly onOpenLinked: (id: string) => void
  readonly onLinkedRemoved: (id: string) => void
  readonly onSelect: (item: Collection) => void
  readonly onFolderRemoved?: (id: string) => void
}) {
  const query = useCollections()
  const visibleCollections = useListDataDuringNavigation(query.data, folderId, !sidebar)
  const loadingCollections = query.isLoading || Boolean(query.data && !visibleCollections)
  const entriesRef = useRef<HTMLDivElement>(null)
  const client = useQueryClient()
  const [expanded, setExpanded] = useState(() => localStorage.getItem('collection-expanded') !== 'false')
  const filterInput = useRef<HTMLInputElement>(null)
  const filterTrigger = useRef<HTMLButtonElement>(null)
  const searchScope = `${accountEpoch()}:${folderId ?? 'root'}`
  const [searchState, setSearchState] = useState({scope: searchScope, open: false, filter: ''})
  const searchOpen = searchState.scope === searchScope && searchState.open
  const filter = searchState.scope === searchScope ? searchState.filter : ''
  const restoreSearchFocus = useRef(false)
  const updateSearch = (next: {open?: boolean; filter?: string}) =>
    setSearchState(previous => {
      const base = previous.scope === searchScope ? previous : {scope: searchScope, open: false, filter: ''}
      return {...base, ...next, scope: searchScope}
    })
  const closeSearch = (restoreFocus = false) => {
    restoreSearchFocus.current = restoreFocus
    updateSearch({filter: '', open: false})
  }
  useEffect(() => {
    if (searchOpen || searchState.open || !restoreSearchFocus.current) return
    restoreSearchFocus.current = false
    requestAnimationFrame(() => filterTrigger.current?.focus({preventScroll: true}))
  }, [searchOpen, searchState.open])
  const refresh = () => void client.invalidateQueries({queryKey: accountQueryKey('collections')})
  const root = folderId === undefined
  const compact = useCompactLayout()
  const preferences = useListPreferences()
  const preferenceRows = preferences.data?.preferences || []
  const listSort = useListSort(collectionOrderEntity(folderId))
  const folders = rankList(
    (visibleCollections?.folders || []).filter(f => f.scope !== 'creators'),
    preferenceRows,
    f => collectionFolderEntity(f.id)
  )
  const move = useMutation({
    mutationFn: async ({item, target}: {item: Collection; target: string}) => {
      const epoch = accountEpoch()
      await changeCollection('move', item.bvid, target)
      if (epoch === accountEpoch()) await client.invalidateQueries({queryKey: accountQueryKey('collections')})
    }
  })
  const moveError = move.error && (
    <span role="alert">
      <button type="button" className="library-toast" onClick={move.reset}>
        移动失败：{commandErrorMessage(move.error)}
      </button>
    </span>
  )
  const rawItems = visibleCollections?.items.filter(item => !item.bvid.startsWith('up:')) || []
  const needle = filter.trim().toLowerCase()
  const matches = (value: string) => value.toLowerCase().includes(needle)
  const orderValues = {dates: listSort.dates, playCounts: listSort.playCounts}
  const rootItems = root
    ? orderCollectionItems(
        rawItems.filter(item => !item.folderId),
        listSort.rule,
        preferenceRows,
        orderValues
      )
    : []
  const folderItems = root
    ? []
    : orderCollectionItems(
        rawItems.filter(item => item.folderId === folderId),
        listSort.rule,
        preferenceRows,
        orderValues
      )
  const searchItems = root && needle ? orderCollectionItems(rawItems, listSort.rule, preferenceRows, orderValues) : []
  const rootDisplayItems = needle ? searchItems : rootItems
  const displayItems = root ? rootDisplayItems : folderItems
  const visibleItems = displayItems.filter(item => matches(item.title || item.bvid))
  const folderEntries = folderItems.map(item => ({id: collectionItemEntity(item.bvid), name: item.title || item.bvid, group: 'items'}))
  const rootEntries = [...folders.map(folder => ({id: collectionFolderEntity(folder.id), name: folder.name, group: 'folders'})), ...rootItems.map(item => ({id: collectionItemEntity(item.bvid), name: item.title || item.bvid, group: 'items'}))]
  const directoryEntries = root ? rootEntries : folderEntries
  const organizerItems = needle ? [] : directoryEntries
  const organizer = useOrganizer(organizerItems, '整理收藏', {
    layout: sidebar ? 'list' : 'grid',
    manualSortEntity: collectionOrderEntity(folderId),
    scope: `collections:${root ? 'root' : folderId}`,
    themeVariant: 'toolbar'
  })
  const matchedFolders = root ? folders.filter(item => matches(item.name)) : []
  const matchedLinked = root ? linkedFolders.filter(item => matches(item.name)) : []
  const entriesInOrder = [
    ...matchedFolders.map(folder => ({id: collectionFolderEntity(folder.id), kind: 'folder' as const, folder})),
    ...matchedLinked.map(playlist => ({id: `linked:${playlist.id}`, kind: 'linked' as const, playlist})),
    ...visibleItems.map(item => ({id: collectionItemEntity(item.bvid), kind: 'item' as const, item}))
  ]
  const rendered = useListRows(
    organizer.order(entriesInOrder, entry => entry.id),
    `collections:${folderId ?? ''}`,
    {active: !sidebar || expanded, all: organizer.editing}
  )
  useListReveal(entriesRef, loadingCollections, entriesInOrder.length > 0)
  const folder = folders.find(item => item.id === folderId)
  const toggle = () =>
    setExpanded(previous => {
      localStorage.setItem('collection-expanded', String(!previous))
      return !previous
    })
  const entries = (
    <RowGroup divided={false} ref={entriesRef} className={`collection-entries${sidebar ? '' : ' library-gallery'}`} {...organizer.listProps}>
      {rendered.rows.map(entry => {
        if (entry.kind === 'folder') {
          const {folder} = entry
          const contents = rawItems.filter(item => item.folderId === folder.id)
          const onOpen = () => onOpenFolder(folder.id)
          return (
            <LibraryArtworkEntry
              gallery={!sidebar}
              coverBadge="folder"
              key={entry.id}
              title={folder.name}
              subtitle={`${contents.length} 个收藏`}
              sidebar={sidebar}
              order={{organizer, id: entry.id}}
              seasonReference={contents[0]?.bvid}
              coverUrl={contents[0]?.coverUrl}
              artwork={{fallback: <Folder aria-hidden="true" />}}
              dropFolderId={folder.id}
              onOpen={onOpen}
              menu={position => <FolderMenu folder={folder} contextPosition={position} onOpen={onOpen} onChanged={refresh} onRemoved={() => onFolderRemoved?.(folder.id)} />}
            />
          )
        }
        if (entry.kind === 'linked') {
          const {playlist} = entry
          return <PlaylistEntry key={`linked:${playlist.id}`} playlist={playlist} sidebar={sidebar} gallery={!sidebar} onOpen={() => onOpenLinked(playlist.id)} onRemoved={() => onLinkedRemoved(playlist.id)} />
        }
        const {item} = entry
        const title = item.title || `合集 ${item.bvid}`
        const onOpen = () => onSelect(item)
        const canMove = (root || !compact) && !move.isPending && folders.some(folder => folder.id !== item.folderId)
        return (
          <LibraryArtworkEntry
            gallery={!sidebar}
            key={entry.id}
            title={title}
            subtitle={item.uploaderName || (parseSeasonReference(item.bvid) ? '打开查看视频' : '打开查看分 P')}
            sidebar={sidebar}
            order={{organizer, id: entry.id}}
            seasonReference={item.bvid}
            coverUrl={item.coverUrl}
            onOpen={onOpen}
            drag={canMove && !isMobile ? {folderId: item.folderId, onMove: target => move.mutate({item, target})} : undefined}
            menu={position => <CollectionMenu item={item} contextPosition={position} onOpen={onOpen} />}
          />
        )
      })}
      {rendered.more && <div ref={rendered.tail} className="list-render-tail" aria-hidden="true" />}
    </RowGroup>
  )
  if (sidebar)
    return (
      <section className="collections-sidebar sidebar-section">
        <div className="collections-heading">
          <button type="button" className="collections-collapse" aria-expanded={expanded} onClick={toggle}>
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <span>收藏</span>
            {entriesInOrder.length > 0 && <small className="sidebar-count">{entriesInOrder.length}</small>}
          </button>
          {expanded && (
            <div className="collections-heading-actions sidebar-heading-actions library-action-rail">
              {organizer.controls}
              <FolderEditor iconOnly plusIcon action="create" disabled={organizer.editing} onDone={refresh} />
            </div>
          )}
        </div>
        {expanded && organizer.error && (
          <p className="inline-error" role="alert">
            {organizer.error}
          </p>
        )}
        {expanded && (entriesInOrder.length > 0 ? entries : !loadingCollections && <p className="sidebar-empty">暂无收藏</p>)}
        <PanelTransition>{moveError}</PanelTransition>
      </section>
    )
  const inHeader = headingHost !== undefined
  const folderTitle = folder?.name || '收藏夹'
  const searchTrigger = (
    <button
      ref={filterTrigger}
      type="button"
      className="collection-icon library-search-action"
      data-theme-part="button"
      data-theme-variant="toolbar"
      aria-label="搜索收藏合集"
      title="搜索收藏合集"
      aria-expanded={searchOpen}
      disabled={organizer.editing}
      onClick={() => {
        if (searchOpen) {
          closeSearch()
        } else focusSearch(() => updateSearch({open: true}), filterInput)
      }}
    >
      <Search size={18} />
    </button>
  )
  const sortControl = (root || folder) && <ListSort entity={collectionOrderEntity(folderId)} disabled={organizer.editing} themeVariant="toolbar" />
  const actions = (
    <div className={`collections-heading-actions hub-toolbar-actions${root ? ' library-action-rail' : ''}`}>
      {organizer.controls}
      {root && <FolderEditor iconOnly action="create" disabled={organizer.editing} onDone={refresh} />}
      {searchTrigger}
      {sortControl}
      {!root && folder && <FolderMenu themeVariant="toolbar" folder={folder} onChanged={refresh} onRemoved={() => onFolderRemoved?.(folder.id)} />}
    </div>
  )
  const compactActions = (
    <div className="collections-heading-actions collections-header-actions">
      {organizer.editing ? (
        organizer.controls
      ) : (
        <>
          {searchTrigger}
          {sortControl}
          {!root && folder && <FolderMenu themeVariant="toolbar" folder={folder} onChanged={refresh} onRemoved={() => onFolderRemoved?.(folder.id)} onOrganize={organizer.start} organizeDisabled={!organizer.canEdit} onSearchAll={onSearchAll} />}
        </>
      )}
    </div>
  )
  const searchRow = searchOpen && (
    <div className={`collections-search-row${inHeader ? ' collections-header-search-row' : ''}`}>
      <label className="collections-search detail-search">
        <Search size={16} aria-hidden="true" />
        <input
          ref={filterInput}
          aria-label="搜索收藏合集"
          placeholder="搜索合集或收藏夹"
          value={filter}
          readOnly={organizer.editing}
          onChange={event => updateSearch({filter: event.target.value})}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              return
            }
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            closeSearch(true)
          }}
        />
        {filter && (
          <button
            type="button"
            aria-label="清空合集搜索"
            onClick={() => {
              updateSearch({filter: ''})
              requestAnimationFrame(() => filterInput.current?.focus({preventScroll: true}))
            }}
          >
            <X size={16} />
          </button>
        )}
      </label>
      <button type="button" className="collections-search-cancel" aria-label="关闭合集搜索" onClick={() => closeSearch(true)}>
        取消
      </button>
    </div>
  )
  const headerContent =
    inHeader &&
    (searchOpen ? (
      searchRow
    ) : (
      <>
        <strong className="collections-page-title" title={folderTitle} data-collections-title="">
          {folderTitle}
        </strong>
        {compactActions}
      </>
    ))
  return (
    <section className="collections-view collections-embedded">
      {hideHeading && root ? (
        <HubToolbar
          className="collections-heading collections-tools-only"
          actions={actions}
          actionsHost={actionsHost}
          summary={
            visibleCollections && (
              <>
                {rawItems.length + linkedFolders.length} 项收藏{folders.length > 0 && <small> · {folders.length} 个文件夹</small>}
              </>
            )
          }
        />
      ) : root ? (
        <div className="collections-heading">
          <h3>收藏</h3>
          {actions}
        </div>
      ) : inHeader ? null : (
        <StickyListToolbar sticky={!sidebar && !root}>
          <div className="collections-heading collections-directory-heading">
            <h3 title={folder?.name || '收藏'}>{folder?.name || '收藏'}</h3>
            {actions}
          </div>
          {searchRow}
        </StickyListToolbar>
      )}
      {root && searchRow}
      {inHeader && headingHost && createPortal(headerContent, headingHost)}
      {query.error && (
        <p className="inline-error">
          {commandErrorMessage(query.error)}{' '}
          <button className="collection-flat-button" onClick={() => void query.refetch()}>
            重试
          </button>
        </p>
      )}
      {loadingCollections && <ListSkeleton wide label="正在读取收藏" />}
      {!loadingCollections && !entriesInOrder.length && <p className="collection-empty">{needle ? '没有匹配的收藏' : root ? '点击搜索结果中的书签，收藏喜欢的合集。' : '这个收藏夹还没有合集。'}</p>}
      {organizer.error && (
        <p className="inline-error" role="alert">
          {organizer.error}
        </p>
      )}
      {entries}
      <PanelTransition>{moveError}</PanelTransition>
    </section>
  )
}

export {CollectionBookmark} from './CollectionBookmark'
export {CollectionDetail} from './CollectionDetail'
export {CollectionMenu} from './CollectionMenu'
