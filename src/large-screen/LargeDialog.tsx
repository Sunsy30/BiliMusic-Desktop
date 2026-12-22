import {useOverlayDismiss} from '../shared/useOverlayDismiss'
import {lockDialogBackground} from './dialogInert'
import {useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {X} from '../shared/icons'
import {TrustedSurface} from '../shared/trustedSurface'
import {focusable} from './focus'
import {captureBookmark, restoreView, type FocusBookmark} from './navigation'
import {DialogScrollRegion} from '../shared/DialogScrollRegion'
import type {SharedDialogInitialFocus, SharedDialogPresentation, SharedDialogScroll} from '../shared/SharedDialog'

let largeDialogSequence = 0
function nextDialogIds() {
  const id = `large-dialog-${++largeDialogSequence}`
  return {title: id + '-title', description: id + '-description'}
}

type DialogOrigin = {element: HTMLElement | null; host: HTMLElement | null; bookmark?: FocusBookmark; top: number}

export type LargeDialogProps = {
  readonly title: string
  readonly description?: string
  readonly onClose: () => void
  readonly children: ReactNode
  readonly drawer?: boolean
  readonly className?: string
  readonly layerClassName?: string
  readonly presentation?: SharedDialogPresentation
  readonly dismissible?: boolean
  readonly scroll?: SharedDialogScroll
  readonly footer?: ReactNode
  readonly initialFocus?: SharedDialogInitialFocus
  readonly onRequestClose?: () => void
  /** Host-owned page exit; independent from the plugin dismiss event and dismissible. */
  readonly onExit?: () => void
  readonly exitLabel?: string
  readonly restoreFocus?: boolean | (() => boolean)
  readonly fallbackFocus?: () => HTMLElement | null
  /** Host-protected consent or recovery surface; portals rendered inside keep the trust boundary. */
  readonly trusted?: boolean
}

function resolveTrusted(trusted: boolean | undefined, inherited: boolean) {
  return trusted ?? inherited
}

function hostTrustedAttribute(trusted: boolean) {
  return trusted ? '' : undefined
}

function resolveDismissible(value: boolean | undefined) {
  return value === undefined ? true : value
}

function resolveExitLabel(value: string | undefined) {
  return value === undefined ? '退出页面' : value
}

function enhancedExitLabel(value: string | undefined) {
  return value === undefined || value === '退出页面' ? undefined : value
}

function LargeDialogHeading({title, description, enhanced, ids}: {readonly title: string; readonly description?: string; readonly enhanced: boolean; readonly ids: {title: string; description: string}}) {
  if (description !== undefined) {
    return (
      <div className="large-dialog-heading">
        <h2 id={ids.title}>{title}</h2>
        <p id={ids.description} className="standard-dialog-description">
          {description}
        </p>
      </div>
    )
  }
  return <h2 id={enhanced ? ids.title : undefined}>{title}</h2>
}

function initialDialogTarget(panel: HTMLElement | null, initial?: SharedDialogInitialFocus): HTMLElement | null {
  if (!panel) return null
  if (initial) return initial(panel)
  return focusable(panel)[0] ?? null
}

function restoreIsAllowed(restore?: boolean | (() => boolean)) {
  return typeof restore === 'function' ? restore() : restore !== false
}

function restoreLargeDialogFocus(previous: DialogOrigin, fallbackSource?: () => HTMLElement | null) {
  const previousElement = previous.element && previous.element !== document.body && previous.element !== document.documentElement ? previous.element : null
  if (previousElement?.isConnected) {
    previousElement.focus({preventScroll: true})
    if (document.activeElement === previousElement) return
  }
  if (previous.host?.isConnected) {
    restoreView(previous.host, previous.host.querySelector<HTMLElement>('.large-main') || previous.host, previous.bookmark, previous.top, () => false)
    if (document.activeElement !== document.body) return
  }
  const fallback = fallbackSource?.()
  if (fallback?.isConnected && !fallback.closest('[inert]')) {
    if (fallback.tabIndex < 0 && !fallback.hasAttribute('tabindex')) fallback.tabIndex = -1
    fallback.focus({preventScroll: true})
    if (document.activeElement === fallback) return
  }
  document.querySelector<HTMLElement>('.large-shell [aria-current="page"]')?.focus()
}

function largeDialogBody({title, children, footerNode, bodyScroll, structured}: {readonly title: string; readonly children: ReactNode; readonly footerNode: ReactNode; readonly bodyScroll: boolean; readonly structured: boolean}): ReactNode {
  if (bodyScroll) {
    return (
      <>
        <DialogScrollRegion label={title + '内容'} initialFocus={false} className="standard-dialog-scroll">
          <div className="standard-dialog-content" data-standard-dialog-content="">
            {children}
          </div>
        </DialogScrollRegion>
        {footerNode}
      </>
    )
  }
  if (structured) {
    return (
      <>
        <div className="standard-dialog-content" data-standard-dialog-content="">
          {children}
        </div>
        {footerNode}
      </>
    )
  }
  return <>{children}</>
}

export function LargeDialog({title, description, onClose, children, drawer = false, className = '', layerClassName = '', presentation, dismissible: dismissibleProp, scroll, footer, initialFocus, onRequestClose, onExit, exitLabel: exitLabelProp, restoreFocus, fallbackFocus, trusted: trustedProp}: LargeDialogProps) {
  const inheritedTrusted = useContext(TrustedSurface)
  const trusted = resolveTrusted(trustedProp, inheritedTrusted)
  const ref = useRef<HTMLElement>(null)
  const dismissible = resolveDismissible(dismissibleProp)
  const exitLabel = resolveExitLabel(exitLabelProp)
  const enhanced = [description, presentation, dismissibleProp, scroll, footer, initialFocus, onRequestClose, onExit, enhancedExitLabel(exitLabelProp), restoreFocus, fallbackFocus, layerClassName || undefined].some(value => value !== undefined)
  const [ids] = useState(nextDialogIds)
  const requestClose = useCallback(() => {
    if (!dismissible) return
    const notify = onRequestClose ?? onClose
    notify()
  }, [dismissible, onClose, onRequestClose])
  const restoreRef = useRef(restoreFocus)
  const fallbackRef = useRef(fallbackFocus)
  const initialRef = useRef(initialFocus)
  useLayoutEffect(() => {
    restoreRef.current = restoreFocus
    fallbackRef.current = fallbackFocus
    initialRef.current = initialFocus
  })
  useOverlayDismiss(ref, true, requestClose)
  const origin = useRef<DialogOrigin | null>(null)
  useLayoutEffect(() => {
    if (!origin.current) {
      const element = document.activeElement as HTMLElement | null,
        host = element?.closest<HTMLElement>('.large-dialog,.large-shell') || null
      origin.current = {element, host, bookmark: host ? captureBookmark(host) : undefined, top: host?.querySelector('.large-main')?.scrollTop || host?.scrollTop || 0}
    }
    const root = document.getElementById('root'),
      releaseBackground = root ? lockDialogBackground(root) : undefined
    const target = initialDialogTarget(ref.current, initialRef.current)
    if (target) {
      if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1
      target.focus({preventScroll: true})
    }
    return () => {
      releaseBackground?.()
      if (restoreIsAllowed(restoreRef.current) && origin.current) restoreLargeDialogFocus(origin.current, fallbackRef.current)
    }
  }, [])
  const bodyScroll = scroll === 'body'
  const hasFooter = footer !== undefined && footer !== null
  const structured = scroll !== undefined || hasFooter
  const footerNode = hasFooter ? (
    <footer className={bodyScroll ? 'dialog-scroll-footer standard-dialog-footer' : 'standard-dialog-footer'} data-standard-dialog-footer="">
      {footer}
    </footer>
  ) : null
  const scrimClass = `large-scrim${drawer ? ' large-drawer-scrim' : ''}`
  return createPortal(
    <TrustedSurface.Provider value={trusted}>
      <div
        className={layerClassName ? `${scrimClass} ${layerClassName}` : scrimClass}
        role="presentation"
        data-host-trusted={hostTrustedAttribute(trusted)}
        onClick={e => {
          if (e.target === e.currentTarget) requestClose()
        }}
      >
        <section
          ref={ref}
          data-material-role="overlay"
          data-scroll={enhanced ? scroll : undefined}
          data-host-trusted={hostTrustedAttribute(trusted)}
          className={`large-dialog${drawer ? ' large-drawer' : ''} ${className}`}
          role="dialog"
          aria-modal="true"
          aria-label={enhanced ? undefined : title}
          aria-labelledby={enhanced ? ids.title : undefined}
          aria-describedby={enhanced && description !== undefined ? ids.description : undefined}
          tabIndex={enhanced ? -1 : undefined}
        >
          <header>
            <LargeDialogHeading title={title} description={description} enhanced={enhanced} ids={ids} />
            {onExit ? (
              <div className="standard-dialog-actions">
                {dismissible && (
                  <button type="button" className="large-icon" data-standard-dialog-close="" aria-label={`关闭${title}`} onClick={requestClose}>
                    <X />
                  </button>
                )}
                <button type="button" className="collection-flat-button standard-dialog-exit" data-standard-dialog-exit="" onClick={onExit}>
                  {exitLabel}
                </button>
              </div>
            ) : (
              dismissible && (
                <button type="button" className="large-icon" data-standard-dialog-close="" aria-label={`关闭${title}`} onClick={requestClose}>
                  <X />
                </button>
              )
            )}
          </header>
          {largeDialogBody({title, children, footerNode, bodyScroll, structured})}
        </section>
      </div>
    </TrustedSurface.Provider>,
    document.body
  )
}
