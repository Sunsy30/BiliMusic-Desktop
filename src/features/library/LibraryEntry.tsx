import {CoverBadge} from '../../shared/CoverBadge'
import type {CSSProperties, ReactNode} from 'react'
import {useCollectionDrag} from '../collections/useCollectionDrag'
import {useRowContextMenu, type MenuPosition} from '../../shared/useRowContextMenu'
import type {Organizer} from '../../shared/useOrganizer'

// eslint-disable-next-line sonarjs/cognitive-complexity -- Shared-element visual attributes add two bounded branches to the existing entry props.
export function LibraryEntry({
  title,
  visualKey,
  titleAdornment,
  subtitle,
  cover,
  coverBadge,
  coverClassName = '',
  className = '',
  style,
  sidebar = false,
  active = false,
  dropFolderId,
  drag,
  order,
  onOpen,
  menu
}: {
  readonly style?: CSSProperties
  readonly className?: string
  readonly title: string
  readonly visualKey?: string
  readonly titleAdornment?: ReactNode
  readonly subtitle: string
  readonly coverBadge?: 'folder' | 'linked'
  readonly cover: ReactNode
  readonly coverClassName?: string
  readonly sidebar?: boolean
  readonly active?: boolean
  readonly dropFolderId?: string
  readonly drag?: {folderId: string; onMove: (folderId: string) => void}
  readonly order?: {organizer: Organizer; id: string}
  readonly onOpen: () => void
  readonly menu: (position: MenuPosition | undefined) => ReactNode
}) {
  const {position, onContextMenu} = useRowContextMenu()
  const handle = order?.organizer.handle(order.id)
  const collectionDrag = useCollectionDrag(title, handle ? undefined : drag)
  const coverClass = sidebar ? 'collection-cover' : 'playlist-card-cover'
  return (
    <div
      data-material-role={sidebar ? undefined : 'surface'}
      data-surface={sidebar ? undefined : 'card'}
      data-theme-part={sidebar ? undefined : 'card'}
      data-theme-variant={sidebar ? undefined : 'collection'}
      className={`library-entry${sidebar ? ' library-entry-sidebar' : ''} ${className}`}
      data-visual-role={visualKey ? 'container' : undefined}
      data-visual-key={visualKey}
      style={style}
      {...order?.organizer.rowProps(order.id)}
      data-collection-folder={dropFolderId}
      onContextMenu={handle ? undefined : onContextMenu}
    >
      <button
        type="button"
        data-material-role={sidebar ? 'row' : undefined}
        className={sidebar ? `collection-item${active ? ' active' : ''}` : 'playlist-card'}
        {...collectionDrag.handlers}
        data-draggable={drag && !handle ? '' : undefined}
        aria-disabled={handle ? true : undefined}
        onClick={event => {
          if (collectionDrag.consumeClick() || handle) {
            event.preventDefault()
            event.stopPropagation()
          } else onOpen()
        }}
        aria-current={active ? 'page' : undefined}
      >
        <span className={`${coverClass} ${coverClassName}`}>
          {cover}
          {coverBadge && <CoverBadge kind={coverBadge} />}
        </span>
        <span className="library-entry-copy">
          <strong data-visual-role={visualKey ? 'title' : undefined} data-visual-key={visualKey ? `${visualKey}:title` : undefined}>
            {title}
            {titleAdornment}
          </strong>
          {subtitle && <small>{subtitle}</small>}
        </span>
      </button>
      {handle ?? menu(position)}
      {collectionDrag.preview}
    </div>
  )
}
