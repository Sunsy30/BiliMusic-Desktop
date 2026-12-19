import type {MouseEvent as ReactMouseEvent, ReactNode} from 'react'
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

export function RowGroup({as = 'div', divided = true, className: extraClassName, children, 'aria-label': ariaLabel}: {readonly as?: 'div' | 'ul'; readonly divided?: boolean; readonly className?: string; readonly children: ReactNode; readonly 'aria-label'?: string}) {
  if (as === 'ul') {
    return (
      <ul className={classes('ui-row-group', extraClassName)} data-divided={divided ? undefined : 'false'} aria-label={ariaLabel}>
        {children}
      </ul>
    )
  }
  return (
    <div className={classes('ui-row-group', extraClassName)} data-divided={divided ? undefined : 'false'} role={ariaLabel ? 'group' : undefined} aria-label={ariaLabel}>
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
  media,
  title,
  subtitle,
  meta,
  duration,
  actions,
  onClick,
  onContextMenu,
  ariaLabel,
  focusId,
  disabled,
  selected,
  current,
  className: extraClassName
}: {
  readonly media?: ReactNode
  readonly title: ReactNode
  readonly subtitle?: ReactNode
  readonly meta?: ReactNode
  readonly duration?: ReactNode
  readonly actions?: ReactNode
  readonly onClick?: () => void
  readonly onContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>) => void
  readonly ariaLabel?: string
  readonly focusId?: string
  readonly disabled?: boolean
  readonly selected?: boolean
  readonly current?: boolean
  readonly className?: string
}) {
  const body = (
    <>
      {media && <span className="ui-media-row-media">{media}</span>}
      <span className="ui-media-row-copy">
        <strong className="ui-media-row-title" title={typeof title === 'string' ? title : undefined}>
          {title}
        </strong>
        {subtitle && (
          <span className="ui-media-row-description" title={typeof subtitle === 'string' ? subtitle : undefined}>
            {subtitle}
          </span>
        )}
        {meta && <span className="ui-media-row-meta">{meta}</span>}
      </span>
      {duration !== undefined && duration !== null && <span className="ui-media-row-duration">{duration}</span>}
    </>
  )
  return (
    <div className={classes('ui-media-row', extraClassName)} data-ui-row="media" data-material-role="row" data-selected={selected ? 'true' : undefined} data-current-row={current ? 'true' : undefined}>
      {onClick ? (
        <button type="button" className="ui-media-row-main" aria-label={ariaLabel} data-focus={focusId} disabled={disabled} onContextMenu={onContextMenu} onClick={onClick}>
          {body}
        </button>
      ) : (
        <div className="ui-media-row-main">{body}</div>
      )}
      {actions && <div className="ui-media-row-tail ui-tail-actions">{actions}</div>}
    </div>
  )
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
    <article className={classes('ui-card-item', extraClassName)} role="listitem" data-ui-row="card" data-material-role="surface" data-surface="card" data-selected={selected ? 'true' : undefined}>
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
