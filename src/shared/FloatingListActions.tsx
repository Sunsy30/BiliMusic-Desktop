import {createPortal} from 'react-dom'
import {Children, createContext, useCallback, useContext, useState, type ComponentPropsWithoutRef, type ReactNode} from 'react'
import {ListActivity} from './useListMotion'
import './floating-list-actions.css'

const StatusTarget = createContext<HTMLElement | null>(null)
const ListToolbarVariant = createContext<'toolbar' | undefined>(undefined)

export function FloatingListActions({label, status, children, themeVariant}: {readonly label: string; readonly status?: ReactNode; readonly children: ReactNode; readonly themeVariant?: 'toolbar'}) {
  const active = useContext(ListActivity)
  const [target, setTarget] = useState<Element>()
  const [statusTarget, setStatusTarget] = useState<HTMLElement | null>(null)
  const anchor = useCallback((node: HTMLSpanElement | null) => {
    if (node) setTarget(node.closest('.mobile-page, .app-shell, .large-shell') ?? document.body)
  }, [])
  const actions = Children.toArray(children)
  const panel = (
    <StatusTarget.Provider value={statusTarget}>
      <ListToolbarVariant.Provider value={themeVariant}>
        <div className="floating-list-actions">
          <div className="floating-list-action-group" data-wrap={actions.length >= 6 ? '' : undefined} role="group" aria-label={label}>
            {actions}
          </div>
          <aside className="floating-list-action-status" ref={setStatusTarget} />
          {statusTarget && status && createPortal(<span role="status">{status}</span>, statusTarget)}
        </div>
      </ListToolbarVariant.Provider>
    </StatusTarget.Provider>
  )
  return (
    <>
      <span ref={anchor} hidden />
      {active && target && createPortal(panel, target)}
      {active && typeof document === 'undefined' && panel}
    </>
  )
}

export function FloatingListActionStatus({children}: {readonly children: ReactNode}) {
  const target = useContext(StatusTarget)
  return target && createPortal(children, target)
}

type ActionProps = Omit<ComponentPropsWithoutRef<'button'>, 'children' | 'aria-label'> & {readonly label: string; readonly short: string; readonly icon: ReactNode; readonly danger?: boolean}

export function FloatingListAction({label, short, icon, danger, title = label, ...props}: Readonly<ActionProps>) {
  const inheritedVariant = useContext(ListToolbarVariant)
  const variant = inheritedVariant ? (danger ? 'danger' : inheritedVariant) : undefined
  return (
    <button {...props} type="button" className={danger ? 'ui-btn ui-btn-ghost action-danger' : 'ui-btn ui-btn-ghost'} data-theme-part={variant ? 'button' : undefined} data-theme-variant={variant} aria-label={label} title={title}>
      {icon}
      <span className="floating-action-full" aria-hidden="true">
        {label}
      </span>
      <span className="floating-action-short" aria-hidden="true">
        {short}
      </span>
    </button>
  )
}
