import {isTopOverlay} from './overlayStack'
import {usePanelReveal} from './usePanelReveal'
import {TrustedSurface} from './trustedSurface'
import {useModalFocus} from './useModalFocus'
import {Dialog, OverlayRoot} from './Frames'
import {DialogScrollRegion} from './DialogScrollRegion'
import {useOverlayDismiss} from './useOverlayDismiss'
import {useVerticalDismiss} from './useVerticalDismiss'
import {createPortal} from 'react-dom'
import {useCallback, useLayoutEffect, useRef, useState, type ReactNode} from 'react'
import {useCompactLayout} from './useCompactLayout'
import {X} from './icons'

type DialogPresentation = 'auto' | 'dialog' | 'sheet'
type DialogScroll = 'body' | 'panel'
type DialogScrollLayout = {label: string; footer: ReactNode}
type DialogFocusHandler = (panel: HTMLElement) => HTMLElement | null

let dialogSequence = 0
function nextDialogIds() {
  const id = `dialog-${++dialogSequence}`
  return {title: id + '-title', description: id + '-description'}
}

function closeLockAttributes(locked: boolean | undefined) {
  return {'aria-disabled': locked ? ('true' as const) : undefined, 'data-action-locked': locked || undefined}
}

function canDragDialogSheet(sheet: boolean, closing: boolean, dismissible: boolean, locked: boolean | undefined) {
  return sheet && !closing && dismissible && !locked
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

function usesSheet(presentation: DialogPresentation | undefined, compact: boolean, mobileSheet: boolean) {
  if (presentation === 'dialog') return false
  if (presentation === 'sheet') return true
  if (presentation === 'auto') return compact
  return mobileSheet && compact
}

function focusOptions(initialFocus?: DialogFocusHandler, restoreFocus?: boolean | (() => boolean), fallbackFocus?: () => HTMLElement | null) {
  if (initialFocus === undefined && restoreFocus === undefined && fallbackFocus === undefined) return undefined
  return {resolveInitial: initialFocus, restore: restoreFocus, fallback: fallbackFocus}
}

function DialogHeading({title, description, enhanced, ids}: {readonly title: string; readonly description?: string; readonly enhanced: boolean; readonly ids: {title: string; description: string}}) {
  if (description !== undefined) {
    return (
      <div className="standard-dialog-heading">
        <h3 id={ids.title}>{title}</h3>
        <p id={ids.description} className="standard-dialog-description">
          {description}
        </p>
      </div>
    )
  }
  return <h3 id={enhanced ? ids.title : undefined}>{title}</h3>
}

function layerClassNames(sheet: boolean, stacked: boolean, scrollLayer: boolean, presentation: DialogPresentation | undefined, layerClassName: string) {
  return ['dialog-backdrop collection-dialog-layer', sheet && 'collection-dialog-sheet-layer', stacked && 'collection-dialog-stacked-layer', scrollLayer && 'dialog-scroll-layer', presentation === 'dialog' && 'standard-dialog-force-dialog', layerClassName].filter(Boolean).join(' ')
}

function panelClassNames(className: string, sheet: boolean, scrollLayer: boolean) {
  return ['collection-dialog', className, sheet && 'collection-dialog-mobile-sheet', scrollLayer && 'dialog-scroll-panel'].filter(Boolean).join(' ')
}

export function CollectionDialog({
  title,
  description,
  onClose,
  children,
  className = '',
  trusted = false,
  mobileSheet = false,
  presentation,
  stacked = false,
  canClose,
  scrollLayout,
  dismissible: dismissibleProp,
  closeLocked,
  scroll,
  footer,
  initialFocus,
  onRequestClose,
  onExit,
  exitLabel: exitLabelProp,
  restoreFocus,
  fallbackFocus,
  raise = true,
  layerClassName = ''
}: {
  trusted?: boolean
  mobileSheet?: boolean
  presentation?: DialogPresentation
  stacked?: boolean
  scrollLayout?: DialogScrollLayout
  dismissible?: boolean
  closeLocked?: boolean
  scroll?: DialogScroll
  footer?: ReactNode
  initialFocus?: DialogFocusHandler
  onRequestClose?: () => void
  onExit?: () => void
  exitLabel?: string
  restoreFocus?: boolean | (() => boolean)
  fallbackFocus?: () => HTMLElement | null
  raise?: boolean
  layerClassName?: string
  title: string
  description?: string
  className?: string
  canClose?: () => boolean
  onClose: () => void
  children: ReactNode
}) {
  const compact = useCompactLayout()
  const dismissible = resolveDismissible(dismissibleProp)
  const exitLabel = resolveExitLabel(exitLabelProp)
  const sheet = usesSheet(presentation, compact, mobileSheet)
  const enhanced = [description, presentation, dismissibleProp, closeLocked, scroll, footer, initialFocus, onRequestClose, onExit, enhancedExitLabel(exitLabelProp), restoreFocus, fallbackFocus, layerClassName || undefined].some(value => value !== undefined)
  const layer = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLElement>(null)
  const [closing, setClosing] = useState(false)
  usePanelReveal(panel, !closing)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const recoveryFrame = useRef<number | undefined>(undefined)
  const onCloseRef = useRef(onClose)
  const onRequestCloseRef = useRef(onRequestClose)
  const canCloseRef = useRef(canClose)
  const dismissibleRef = useRef(dismissible)
  const closeLockedRef = useRef(Boolean(closeLocked))
  useLayoutEffect(() => {
    onCloseRef.current = onClose
    onRequestCloseRef.current = onRequestClose
    canCloseRef.current = canClose
    dismissibleRef.current = dismissible
    closeLockedRef.current = Boolean(closeLocked)
  })
  const [ids] = useState(nextDialogIds)
  const canDismiss = () => dismissibleRef.current && !closeLockedRef.current && (!canCloseRef.current || canCloseRef.current())
  const requestClose = useCallback(() => {
    if (!canDismiss()) return
    if (onRequestCloseRef.current) {
      onRequestCloseRef.current()
      return
    }
    if (closeTimer.current !== undefined || recoveryFrame.current !== undefined) return
    const notifyClose = () => {
      recoveryFrame.current = requestAnimationFrame(() => {
        recoveryFrame.current = undefined
        if (layer.current) setClosing(false)
      })
      onCloseRef.current()
    }
    const reduced = typeof window === 'undefined' || typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduced) {
      notifyClose()
      return
    }
    setClosing(true)
    closeTimer.current = setTimeout(() => {
      closeTimer.current = undefined
      // A dialog can become busy while the closing animation runs; staying mounted is better than
      // unmounting after the task is already running and cannot report its result.
      if (!canDismiss()) {
        setClosing(false)
        return
      }
      notifyClose()
    }, 155)
  }, [])
  useLayoutEffect(
    () => () => {
      if (closeTimer.current !== undefined) clearTimeout(closeTimer.current)
      if (recoveryFrame.current !== undefined) cancelAnimationFrame(recoveryFrame.current)
      closeTimer.current = undefined
      recoveryFrame.current = undefined
    },
    []
  )
  const bodyScroll = !scrollLayout && scroll === 'body'
  const scrollLayer = Boolean(scrollLayout) || bodyScroll
  const hasFooter = footer !== undefined && footer !== null
  const drag = useVerticalDismiss(panel, canDragDialogSheet(sheet, closing, dismissible, closeLocked), requestClose)
  useOverlayDismiss(layer, true, requestClose, raise)
  useModalFocus(layer, true, undefined, focusOptions(initialFocus, restoreFocus, fallbackFocus))
  // Rotation swaps the header close button and the sheet handle. Keep focus
  // on surviving controls, and leave initial focus to useModalFocus.
  const previousSheet = useRef(sheet)
  useLayoutEffect(() => {
    const changed = previousSheet.current !== sheet
    previousSheet.current = sheet
    const element = layer.current
    if (!changed || closing || !element || !isTopOverlay(element) || document.activeElement !== document.body) return
    panel.current?.querySelector<HTMLButtonElement>('[data-standard-dialog-close]:enabled')?.focus({preventScroll: true})
  }, [sheet, closing])
  const layerClasses = layerClassNames(sheet, stacked, scrollLayer, presentation, layerClassName)
  const panelClasses = panelClassNames(className, sheet, scrollLayer)
  return createPortal(
    <OverlayRoot
      mode={sheet ? 'sheet' : 'dialog'}
      ref={layer}
      data-closing={closing || undefined}
      className={layerClasses}
      role="presentation"
      onMouseDown={e => {
        if (e.target === e.currentTarget) requestClose()
      }}
    >
      <TrustedSurface.Provider value={trusted}>
        <Dialog
          mode={sheet ? 'sheet' : 'dialog'}
          inert={closing}
          data-host-trusted={trusted ? '' : undefined}
          ref={panel}
          data-dialog-motion=""
          data-closing={closing || undefined}
          data-scroll={enhanced ? scroll : undefined}
          className={panelClasses}
          role="dialog"
          aria-modal="true"
          aria-label={enhanced ? undefined : title}
          aria-labelledby={enhanced ? ids.title : undefined}
          aria-describedby={enhanced && description !== undefined ? ids.description : undefined}
          tabIndex={enhanced ? -1 : undefined}
        >
          {sheet && dismissible && (
            <button type="button" className="collection-sheet-handle" data-standard-dialog-close="" aria-label={`收起${title}`} {...closeLockAttributes(closeLocked)} {...drag}>
              <span />
            </button>
          )}
          <header>
            <DialogHeading title={title} description={description} enhanced={enhanced} ids={ids} />
            {onExit ? (
              <div className="standard-dialog-actions">
                {!sheet && dismissible && (
                  <button type="button" className="collection-icon" data-standard-dialog-close="" aria-label="关闭" {...closeLockAttributes(closeLocked)} onClick={requestClose}>
                    <X size={19} />
                  </button>
                )}
                <button type="button" className="collection-flat-button standard-dialog-exit" data-standard-dialog-exit="" onClick={onExit}>
                  {exitLabel}
                </button>
              </div>
            ) : (
              !sheet &&
              dismissible && (
                <button type="button" className="collection-icon" data-standard-dialog-close="" aria-label="关闭" {...closeLockAttributes(closeLocked)} onClick={requestClose}>
                  <X size={19} />
                </button>
              )
            )}
          </header>
          {dialogBody({title, children, footer, hasFooter, scrollLayout, bodyScroll, scroll})}
        </Dialog>
      </TrustedSurface.Provider>
    </OverlayRoot>,
    document.body
  )
}

function dialogBody({
  title,
  children,
  footer,
  hasFooter,
  scrollLayout,
  bodyScroll,
  scroll
}: {
  readonly title: string
  readonly children: ReactNode
  readonly footer: ReactNode
  readonly hasFooter: boolean
  readonly scrollLayout?: DialogScrollLayout
  readonly bodyScroll: boolean
  readonly scroll?: DialogScroll
}): ReactNode {
  if (scrollLayout) {
    return (
      <>
        <DialogScrollRegion label={scrollLayout.label} initialFocus>
          {children}
        </DialogScrollRegion>
        <footer className="dialog-scroll-footer">{scrollLayout.footer}</footer>
      </>
    )
  }
  if (bodyScroll) {
    return (
      <>
        <DialogScrollRegion label={title + '内容'} initialFocus={false} className="standard-dialog-scroll">
          <div className="standard-dialog-content" data-standard-dialog-content="">
            {children}
          </div>
        </DialogScrollRegion>
        {hasFooter && (
          <footer className="dialog-scroll-footer standard-dialog-footer" data-standard-dialog-footer="">
            {footer}
          </footer>
        )}
      </>
    )
  }
  if (hasFooter || scroll === 'panel') {
    return (
      <>
        <div className="standard-dialog-content" data-standard-dialog-content="">
          {children}
        </div>
        {hasFooter && (
          <footer className="standard-dialog-footer" data-standard-dialog-footer="">
            {footer}
          </footer>
        )}
      </>
    )
  }
  return <>{children}</>
}
