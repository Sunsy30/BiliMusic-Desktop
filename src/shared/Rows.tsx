import type {HTMLAttributes, MouseEvent as ReactMouseEvent, MouseEventHandler, ReactNode, Ref} from 'react'
import './rows.css'

function classes(...values: Array<string | false | undefined>) {
  return values.filter(Boolean).join(' ')
}

function Heading({level, id, children}: {readonly level: 1 | 2 | 3; readonly id?: string; readonly children: ReactNode}) {
  if (level === 1) return <h1 id={id}>{children}</h1>
  if (level === 3) return <h3 id={id}>{children}</h3>
  return <h2 id={id}>{children}</h2>
}

export function PageHeader({
  title,
  leading,
  subtitle,
  actions,
  headingId,
  headingLevel = 2,
  className: extraClassName
}: {
  readonly title: ReactNode
  readonly leading?: ReactNode
  readonly subtitle?: ReactNode
  readonly actions?: ReactNode
  readonly headingId?: string
  readonly headingLevel?: 1 | 2 | 3
  readonly className?: string
}) {
  return (
    <header className={classes('ui-page-header', extraClassName)} data-ui-page-header="">
      <div className="ui-page-header-lead">
        {leading}
        <div className="ui-page-header-copy">
          <Heading level={headingLevel} id={headingId}>
            {title}
          </Heading>
          {subtitle && <p>{subtitle}</p>}
        </div>
      </div>
      {actions && <div className="ui-page-header-actions ui-tail-actions">{actions}</div>}
    </header>
  )
}

type RowGroupProps = {
  readonly as?: 'div' | 'ul'
  readonly divided?: boolean
  readonly plain?: boolean
  readonly className?: string
  readonly children: ReactNode
  readonly ref?: Ref<HTMLDivElement | HTMLUListElement>
} & Omit<HTMLAttributes<HTMLElement>, 'children' | 'className' | 'ref'>

export function RowGroup({as = 'div', divided = true, plain = false, className: extraClassName, children, ref, 'aria-label': ariaLabel, ...rest}: RowGroupProps) {
  const className = plain ? extraClassName : classes('ui-row-group', extraClassName)
  const attributes = {...rest, ...(ariaLabel ? {'aria-label': ariaLabel, ...(as === 'div' && !rest.role ? {role: 'group'} : {})} : {})}
  if (as === 'ul') {
    return (
      <ul ref={ref as Ref<HTMLUListElement>} className={className} data-divided={divided ? undefined : 'false'} {...attributes}>
        {children}
      </ul>
    )
  }
  return (
    <div ref={ref as Ref<HTMLDivElement>} className={className} data-divided={divided ? undefined : 'false'} {...attributes}>
      {children}
    </div>
  )
}

export function CompactRow({as = 'div', title, description, tail, className: extraClassName}: {readonly as?: 'div' | 'li'; readonly title: ReactNode; readonly description?: ReactNode; readonly tail?: ReactNode; readonly className?: string}) {
  const content = (
    <>
      <span className="ui-compact-row-copy">
        <strong className="ui-compact-row-title">{title}</strong>
        {description && <span className="ui-compact-row-description">{description}</span>}
      </span>
      {tail && <span className="ui-compact-row-tail">{tail}</span>}
    </>
  )
  const className = classes('ui-compact-row', extraClassName)
  return as === 'li' ? (
    <li className={className} data-ui-row="compact">
      {content}
    </li>
  ) : (
    <div className={className} data-ui-row="compact">
      {content}
    </div>
  )
}

export function MediaRow({
  as = 'div',
  media,
  title,
  subtitle,
  meta,
  details,
  duration,
  actions,
  onClick,
  onContextMenu,
  onRootContextMenu,
  onRootDoubleClick,
  ariaLabel,
  focusId,
  disabled,
  selected,
  current,
  className: extraClassName,
  rootRef,
  rootData,
  mainClassName,
  mediaClassName,
  copyClassName,
  durationClassName,
  actionsClassName,
  actionsSlots
}: {
  readonly as?: 'div' | 'article'
  readonly media?: ReactNode
  readonly title: ReactNode
  readonly subtitle?: ReactNode
  readonly meta?: ReactNode
  readonly details?: ReactNode
  readonly duration?: ReactNode
  readonly actions?: ReactNode
  readonly onClick?: () => void
  readonly onContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>) => void
  readonly onRootContextMenu?: MouseEventHandler<HTMLElement>
  readonly onRootDoubleClick?: MouseEventHandler<HTMLElement>
  readonly ariaLabel?: string
  readonly focusId?: string
  readonly disabled?: boolean
  readonly selected?: boolean
  readonly current?: boolean
  readonly className?: string
  readonly rootRef?: Ref<HTMLElement>
  readonly rootData?: Record<string, string | number | boolean | undefined>
  readonly mainClassName?: string
  readonly mediaClassName?: string
  readonly copyClassName?: string
  readonly durationClassName?: string
  readonly actionsClassName?: string
  readonly actionsSlots?: number
}) {
  const body = (
    <>
      {media && <span className={classes('ui-media-row-media', mediaClassName)}>{media}</span>}
      <span className={classes('ui-media-row-copy', copyClassName)}>
        <strong className="ui-media-row-title" title={typeof title === 'string' ? title : undefined}>
          {title}
        </strong>
        {subtitle && (
          <span className="ui-media-row-description" title={typeof subtitle === 'string' ? subtitle : undefined}>
            {subtitle}
          </span>
        )}
        {meta && <span className="ui-media-row-meta">{meta}</span>}
        {details && <span className="ui-media-row-details">{details}</span>}
      </span>
      {duration !== undefined && duration !== null && <span className={classes('ui-media-row-duration', durationClassName)}>{duration}</span>}
    </>
  )
  const content = (
    <>
      {onClick ? (
        <button type="button" className={classes('ui-media-row-main', mainClassName)} aria-label={ariaLabel} data-focus={focusId} disabled={disabled} onContextMenu={onContextMenu} onClick={onClick}>
          {body}
        </button>
      ) : (
        <div className={classes('ui-media-row-main', mainClassName)}>{body}</div>
      )}
      {actions && (
        <div className={classes('ui-media-row-tail', 'ui-tail-actions', actionsClassName)} data-slots={actionsSlots}>
          {actions}
        </div>
      )}
    </>
  )
  const rootProps = {
    ref: rootRef as Ref<HTMLDivElement>,
    className: classes('ui-media-row', extraClassName),
    'data-ui-row': 'media',
    'data-theme-part': 'track-row',
    'data-material-role': 'row',
    'data-selected': selected ? 'true' : undefined,
    'data-current-row': current ? 'true' : undefined,
    onContextMenu: onRootContextMenu,
    onDoubleClick: onRootDoubleClick,
    ...rootData
  }
  return as === 'article' ? <article {...rootProps}>{content}</article> : <div {...rootProps}>{content}</div>
}

export function CardList({label, className: extraClassName, children}: {readonly label?: string; readonly className?: string; readonly children: ReactNode}) {
  return (
    <div className={classes('ui-card-list', extraClassName)} data-ui-card-list="" role="list" aria-label={label}>
      {children}
    </div>
  )
}

export function CardItem({
  media,
  title,
  description,
  actions,
  onClick,
  ariaLabel,
  focusId,
  selected,
  className: extraClassName
}: {
  readonly media?: ReactNode
  readonly title: ReactNode
  readonly description?: ReactNode
  readonly actions?: ReactNode
  readonly onClick?: () => void
  readonly ariaLabel?: string
  readonly focusId?: string
  readonly selected?: boolean
  readonly className?: string
}) {
  const body = (
    <>
      {media && <span className="ui-card-item-media">{media}</span>}
      <span className="ui-card-item-copy">
        <strong className="ui-card-item-title" title={typeof title === 'string' ? title : undefined}>
          {title}
        </strong>
        {description && <span className="ui-card-item-description">{description}</span>}
      </span>
    </>
  )
  return (
    <article className={classes('ui-card-item', extraClassName)} role="listitem" data-ui-row="card" data-material-role="surface" data-surface="card" data-theme-part="card" data-theme-variant="item" data-selected={selected ? 'true' : undefined}>
      {onClick ? (
        <button type="button" className="ui-card-item-main" aria-label={ariaLabel} data-focus={focusId} onClick={onClick}>
          {body}
        </button>
      ) : (
        <div className="ui-card-item-main">{body}</div>
      )}
      {actions && <div className="ui-card-item-actions ui-tail-actions">{actions}</div>}
    </article>
  )
}
