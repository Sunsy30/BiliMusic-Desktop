import {placeMenu, useMenuTrigger} from './uiAdapter'
import {useModalFocus} from './useModalFocus'
import {useOverlayDismiss} from './useOverlayDismiss'
import {usePanelPresence} from './usePanelPresence'
import {usePanelReveal} from './usePanelReveal'
import {useVerticalDismiss} from './useVerticalDismiss'
import {TrustedSurface} from './trustedSurface'
import {useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject} from 'react'
import {createPortal} from 'react-dom'
import {useCompactLayout} from './useCompactLayout'
import {MoreHorizontal, X} from './icons'
import {isMobile} from '../services/platform'

// Menu items are the actionable entries inside the panel. Header controls,
// the sheet handle and explicit dismiss buttons stay out of roving arrows so
// keyboard users move through options only.
function menuButtons(menu: HTMLElement | null) {
  if (!menu) return []
  return [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')].filter(button => !button.closest('header') && !button.matches('[data-menu-dismiss], .touch-sheet-handle'))
}

type DragHandleProps = ReturnType<typeof useVerticalDismiss>
type OverlayRole = 'menu' | 'dialog' | 'listbox'

function activeTriggerText(triggerText: ReactNode) {
  if (triggerText === undefined || triggerText === null || triggerText === false || triggerText === '') return undefined
  return triggerText
}

function resolveSheet(floating: boolean, touchSheet: boolean, sheet: boolean, compact: boolean) {
  return !floating && (touchSheet || ((sheet || isMobile) && compact))
}

function resolveOverlayRole(panel: boolean, panelRole?: OverlayRole): OverlayRole {
  return panelRole ?? (panel ? 'dialog' : 'menu')
}

function resolveModalFocus(open: boolean, isSheet: boolean, panelPresent: boolean, floating: boolean) {
  return (open || (isSheet && panelPresent)) && (isSheet || floating)
}

function panelClass(panelClassName: string, isSheet: boolean, floating: boolean) {
  return `action-menu-panel ${panelClassName}${isSheet ? ' action-menu-sheet' : ''}${floating ? ' action-menu-floating-panel' : ''}`
}

function scrimClass(isSheet: boolean, floating: boolean) {
  if (isSheet) return 'action-sheet-scrim'
  return `action-menu-no-scrim${floating ? ' action-menu-floating-scrim' : ''}`
}

function focusMenuItems(event: {key: string; target: EventTarget | null; preventDefault: () => void}, menu: HTMLElement | null) {
  const key = event.key
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key) || (event.target as HTMLElement).matches('input,select,textarea')) return
  event.preventDefault()
  const buttons = menuButtons(menu)
  if (!buttons.length) return
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  let next = 0
  if (key === 'End') next = buttons.length - 1
  else if (key === 'ArrowDown' || key === 'ArrowUp') {
    if (index < 0) next = key === 'ArrowDown' ? 0 : buttons.length - 1
    else next = (index + (key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
  }
  buttons[next]?.focus()
}

function dismissesOnPointer(event: PointerEvent, menu: HTMLElement | null, trigger: HTMLElement | null) {
  if (menu?.contains(event.target as Node) || trigger?.contains(event.target as Node)) return false
  // The scrim consumes the complete gesture, including its later click.
  return !(event.target as HTMLElement).closest('.action-menu-no-scrim, .action-sheet-scrim')
}

function dismissesOnScroll(event: Event, trigger: HTMLElement | null) {
  const scroller = event.target
  // Dismiss only when scrolling moves this menu's anchor. Automatic lyric
  // scrolling must not close a menu attached to the fixed page header.
  if (scroller === document || scroller === window) return true
  return scroller instanceof Element && Boolean(trigger) && scroller.contains(trigger)
}

function useAnchoredPlacement({
  menu,
  trigger,
  position,
  isSheet,
  floating,
  matchTriggerWidth
}: {
  readonly menu: RefObject<HTMLDivElement | null>
  readonly trigger: RefObject<HTMLButtonElement | null>
  readonly position: {left: number; top: number; anchorTop?: number} | null
  readonly isSheet: boolean
  readonly floating: boolean
  readonly matchTriggerWidth: boolean
}) {
  useLayoutEffect(() => {
    const element = menu.current
    if (!element || !position || isSheet || floating) return
    let release: (() => void) | undefined
    const place = () => {
      release?.()
      release = placeMenu({trigger: trigger.current, panel: element, anchor: position, matchWidth: Boolean(matchTriggerWidth)})
    }
    place()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : undefined
    observer?.observe(element)
    if (!observer) window.addEventListener('resize', place)
    window.addEventListener('bilimusic-viewport', place)
    return () => {
      release?.()
      observer?.disconnect()
      if (!observer) window.removeEventListener('resize', place)
      window.removeEventListener('bilimusic-viewport', place)
    }
  }, [position, isSheet, floating, matchTriggerWidth, menu, trigger])
}

function useMenuDismissEffect({
  position,
  touch,
  isSheet,
  floating,
  menu,
  trigger,
  close
}: {
  readonly position: {left: number; top: number; anchorTop?: number} | null
  readonly touch: boolean
  readonly isSheet: boolean
  readonly floating: boolean
  readonly menu: RefObject<HTMLDivElement | null>
  readonly trigger: RefObject<HTMLButtonElement | null>
  readonly close: () => void
}) {
  useEffect(() => {
    if (!position) return
    const dismiss = (event: PointerEvent) => {
      if (dismissesOnPointer(event, menu.current, trigger.current)) close()
    }
    const scroll = (event: Event) => {
      if (dismissesOnScroll(event, trigger.current)) close()
    }
    document.addEventListener('pointerdown', dismiss)
    if (!touch) window.addEventListener('resize', close)
    window.addEventListener('scroll', scroll, true)
    const panel = menu.current
    const items = menuButtons(panel)
    ;(items[0] ?? menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus({preventScroll: true})
    return () => {
      if (!isSheet && !floating && (!document.activeElement || document.activeElement === document.body || panel?.contains(document.activeElement))) {
        trigger.current?.focus({preventScroll: true})
      }
      document.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', scroll, true)
    }
  }, [position, touch, isSheet, floating, menu, trigger, close])
}

function ActionMenuHeading({floating, touch, isSheet, heading, headingId, label, drag, close}: {readonly floating: boolean; readonly touch: boolean; readonly isSheet: boolean; readonly heading?: string; readonly headingId?: string; readonly label: string; readonly drag: DragHandleProps; readonly close: () => void}) {
  return (
    <>
      {floating && (
        <header className="action-menu-floating-heading">
          <span id={heading ? headingId : undefined}>{heading ?? label}</span>
          <button type="button" aria-label="关闭设置" onClick={close}>
            <X size={18} />
          </button>
        </header>
      )}
      {touch ? (
        <header className="touch-sheet-header">
          <button type="button" className="touch-sheet-handle" aria-label="收起设置" {...drag}>
            <span />
          </button>
          <div>
            <strong id={heading ? headingId : undefined}>{heading ?? label}</strong>
            <button type="button" aria-label="关闭设置" onClick={close}>
              <X size={18} />
            </button>
          </div>
        </header>
      ) : (
        isSheet && (
          <div id={heading ? headingId : undefined} className="action-sheet-heading">
            {heading ?? label}
          </div>
        )
      )}
    </>
  )
}

function ActionMenuIntro({isSheet, floating, description, descriptionId, heading, headingId}: {readonly isSheet: boolean; readonly floating: boolean; readonly description?: string; readonly descriptionId?: string; readonly heading?: string; readonly headingId?: string}) {
  return (
    <>
      {(isSheet || floating) && description && (
        <div id={descriptionId} className="action-menu-description action-menu-sheet-description">
          {description}
        </div>
      )}
      {!isSheet && !floating && (heading || description) && (
        <div className="action-menu-intro">
          {heading && (
            <div id={headingId} className="action-menu-title">
              {heading}
            </div>
          )}
          {description && (
            <div id={descriptionId} className="action-menu-description">
              {description}
            </div>
          )}
        </div>
      )}
    </>
  )
}

function ActionMenuOverlay({
  open,
  isSheet,
  panelPresent,
  touch,
  floating,
  portal,
  menu,
  panelClassName,
  overlayRole,
  label,
  heading,
  description,
  headingId,
  descriptionId,
  drag,
  close,
  trusted,
  children
}: {
  readonly open: boolean
  readonly isSheet: boolean
  readonly panelPresent: boolean
  readonly touch: boolean
  readonly floating: boolean
  readonly portal: RefObject<HTMLDivElement | null>
  readonly menu: RefObject<HTMLDivElement | null>
  readonly panelClassName: string
  readonly overlayRole: OverlayRole
  readonly label: string
  readonly heading?: string
  readonly description?: string
  readonly headingId?: string
  readonly descriptionId?: string
  readonly drag: DragHandleProps
  readonly close: () => void
  readonly trusted: boolean
  readonly children: (close: () => void) => ReactNode
}) {
  if (!open && !panelPresent) return null
  return createPortal(
    <div ref={portal} className="action-menu-portal" inert={!open} aria-hidden={!open || undefined} data-sheet-open={(open && isSheet) || undefined} data-host-trusted={trusted ? '' : undefined}>
      <div className={scrimClass(isSheet, floating)} role="presentation" onClick={close} />
      <div
        ref={menu}
        data-material-role="overlay"
        data-theme-part="menu"
        data-theme-variant={isSheet ? 'sheet' : 'actions'}
        data-overflow-panel
        data-touch-sheet={touch || undefined}
        className={panelClass(panelClassName, isSheet, floating)}
        role={overlayRole}
        aria-label={heading ? undefined : label}
        aria-labelledby={heading ? headingId : undefined}
        aria-describedby={description ? descriptionId : undefined}
        aria-modal={touch || undefined}
        onKeyDown={event => focusMenuItems(event, menu.current)}
      >
        <ActionMenuHeading floating={floating} touch={touch} isSheet={isSheet} heading={heading} headingId={headingId} label={label} drag={drag} close={close} />
        <ActionMenuIntro isSheet={isSheet} floating={floating} description={description} descriptionId={descriptionId} heading={heading} headingId={headingId} />
        {touch ? <div className="touch-sheet-body">{children(close)}</div> : children(close)}
        {isSheet && !touch && (
          <button type="button" data-menu-dismiss onClick={close}>
            取消
          </button>
        )}
      </div>
    </div>,
    document.body
  )
}

export function ActionMenu({
  panelClassName = '',
  label = '更多操作',
  panel = false,
  panelRole,
  triggerClassName = '',
  matchTriggerWidth = false,
  sheet = false,
  touchSheet = false,
  floating = false,
  disabled,
  icon,
  heading,
  description,
  triggerText,
  triggerFocus,
  triggerAttributes,
  contextPosition,
  onOpenChange,
  children
}: {
  readonly panelClassName?: string
  readonly label?: string
  readonly panel?: boolean
  readonly panelRole?: OverlayRole
  readonly triggerClassName?: string
  readonly matchTriggerWidth?: boolean
  readonly sheet?: boolean
  readonly touchSheet?: boolean
  readonly floating?: boolean
  readonly disabled?: boolean
  readonly icon?: ReactNode
  readonly heading?: string
  readonly description?: string
  readonly triggerText?: ReactNode
  readonly triggerFocus?: string
  readonly triggerAttributes?: Readonly<Record<string, string | undefined>>
  readonly contextPosition?: {left: number; top: number; nonce: number}
  readonly onOpenChange?: (open: boolean) => void
  readonly children: (close: () => void) => ReactNode
}) {
  const trusted = useContext(TrustedSurface)
  const compact = useCompactLayout()
  const isSheet = resolveSheet(floating, touchSheet, sheet, compact)
  const touch = isSheet && touchSheet
  const overlayRole = resolveOverlayRole(panel, panelRole)
  const [position, setPosition] = useState<{left: number; top: number; anchorTop?: number} | null>(null)
  const open = Boolean(position)
  const panelPresent = usePanelPresence(open, isSheet ? 150 : 110)
  const generatedId = useId()
  const headingId = heading ? `${generatedId}-heading` : undefined
  const descriptionId = description ? `${generatedId}-description` : undefined
  const visibleTriggerText = activeTriggerText(triggerText)
  useEffect(() => {
    onOpenChange?.(open)
    return () => {
      if (open) onOpenChange?.(false)
    }
  }, [open, onOpenChange])
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const portal = useRef<HTMLDivElement>(null)
  const close = useCallback(() => setPosition(null), [])
  const activation = useMenuTrigger(
    trigger,
    () => {
      if (position) {
        close()
        return
      }
      const rect = trigger.current?.getBoundingClientRect()
      if (rect) setPosition({left: rect.right, top: rect.bottom + 6, anchorTop: rect.top})
    },
    Boolean(disabled)
  )
  usePanelReveal(menu, open)
  useOverlayDismiss(portal, open, close, true)
  const drag = useVerticalDismiss(menu, touch && open, close)
  useEffect(() => {
    if (contextPosition) setPosition(contextPosition)
  }, [contextPosition])
  useAnchoredPlacement({menu, trigger, position, isSheet, floating, matchTriggerWidth})
  // Keep the modal layer registered until the retained sheet finishes exiting so
  // focus restoration runs after React removes the closing portal instead of
  // letting the selection restore fall back to the detached sheet body.
  const modalOpen = resolveModalFocus(open, isSheet, panelPresent, floating)
  useModalFocus(portal, modalOpen)
  useMenuDismissEffect({position, touch, isSheet, floating, menu, trigger, close})
  const triggerThemeVariant = triggerAttributes?.['data-theme-variant'] ?? 'plain'
  return (
    <>
      <button
        ref={trigger}
        type="button"
        {...activation}
        className={`action-menu-trigger ${triggerClassName}`.trim()}
        data-theme-part="button"
        aria-label={label}
        title={label}
        aria-haspopup={overlayRole}
        aria-expanded={open}
        data-focus={triggerFocus}
        data-icon-only={visibleTriggerText === undefined || undefined}
        {...triggerAttributes}
        data-theme-variant={triggerThemeVariant}
      >
        {icon ?? (visibleTriggerText === undefined ? <MoreHorizontal size={20} /> : null)}
        {visibleTriggerText !== undefined && <span className="action-menu-trigger-text">{visibleTriggerText}</span>}
      </button>
      <ActionMenuOverlay
        open={open}
        isSheet={isSheet}
        panelPresent={panelPresent}
        touch={touch}
        floating={floating}
        portal={portal}
        menu={menu}
        panelClassName={panelClassName}
        overlayRole={overlayRole}
        label={label}
        heading={heading}
        description={description}
        headingId={headingId}
        descriptionId={descriptionId}
        drag={drag}
        close={close}
        trusted={trusted}
      >
        {children}
      </ActionMenuOverlay>
    </>
  )
}
