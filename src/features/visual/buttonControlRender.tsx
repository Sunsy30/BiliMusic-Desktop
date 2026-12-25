import type {ReactNode} from 'react'
import {Download, FolderPlus, MessageCircle, MoreHorizontal, Plus, RefreshCw, Share, SlidersHorizontal} from '../../shared/icons'
import {VisualHostControl} from '../player/VisualHostControl'
import type {VisualHostCallbacks} from './controlRegistry'
import {buttonActionHostControlId, buttonActionLabel, isButtonExtraAction, type ButtonActionId, type ButtonExtraActionId} from './buttonBindingsModel'
import type {ResolvedButtonPosition} from './buttonBindings'

export type ButtonDataAttributes = Readonly<Record<string, string | undefined>>

export type VisualButtonSlotAppearance = {
  readonly isPrimarySlot: boolean
  readonly isPlainMenuSlot: boolean
  readonly className: string
  readonly themeVariant: 'ghost' | 'plain'
  readonly slotControl: string
}

function defaultHostControlClassName(compact: boolean, primarySlot: boolean, plainSlot: boolean): string {
  if (plainSlot) return 'ui-btn visual-host-control visual-host-control-plain'
  const base = compact ? 'ui-btn ui-btn-ghost visual-host-control visual-host-control-compact' : 'ui-btn ui-btn-ghost visual-host-control'
  return primarySlot ? `${base} visual-host-play` : base
}

/** Resolve position-owned appearance from the slot identity, never from the mounted action. */
function resolveButtonSlotAppearance(position: ResolvedButtonPosition, compact: boolean): VisualButtonSlotAppearance {
  const isPrimarySlot = position.subSlot === 'playPause' || position.defaultAction === 'playPause'
  const isPlainMenuSlot = position.kind === 'menu-trigger'
  const themeVariant: 'ghost' | 'plain' = isPlainMenuSlot ? 'plain' : 'ghost'
  return {
    isPrimarySlot,
    isPlainMenuSlot,
    className: defaultHostControlClassName(compact, isPrimarySlot, isPlainMenuSlot),
    themeVariant,
    slotControl: position.defaultAction ?? ''
  }
}

function buttonPositionDataAttributes(position: ResolvedButtonPosition, options: {readonly selected?: boolean; readonly empty?: boolean} = {}): ButtonDataAttributes {
  return {
    'data-button-position': position.id,
    'data-button-action': position.effectiveAction ?? '',
    'data-button-default-action': position.defaultAction ?? '',
    ...(position.swapped ? {'data-button-swapped': 'true'} : {}),
    ...(options.selected ? {'data-button-selected': 'true'} : {}),
    ...(options.empty ? {'data-button-empty': 'true'} : {})
  }
}

function ExtraActionIcon({action}: Readonly<{action: ButtonExtraActionId}>) {
  if (action === 'comments') return <MessageCircle size={18} aria-hidden="true" />
  if (action === 'playlist') return <FolderPlus size={18} aria-hidden="true" />
  if (action === 'download') return <Download size={18} aria-hidden="true" />
  if (action === 'share') return <Share size={18} aria-hidden="true" />
  if (action === 'lyricsEdit') return <RefreshCw size={18} aria-hidden="true" />
  return <SlidersHorizontal size={18} aria-hidden="true" />
}

export function VisualButtonExtraControl({
  action,
  callbacks,
  compact,
  mountId,
  guard,
  authorized,
  preview,
  inert = preview,
  slotAppearance,
  dataAttributes
}: Readonly<{
  action: ButtonExtraActionId
  callbacks: VisualHostCallbacks
  compact: boolean
  mountId: string
  guard: () => boolean
  authorized: boolean
  preview: boolean
  inert?: boolean
  slotAppearance?: VisualButtonSlotAppearance
  dataAttributes?: ButtonDataAttributes
}>): ReactNode {
  const handler = callbacks.actionHandlers?.[action]
  const state = callbacks.actionStates?.[action]
  const label = state?.label ?? buttonActionLabel(action)
  const disabled = !authorized || !handler || Boolean(state?.disabled)
  const className = slotAppearance?.className ?? defaultHostControlClassName(compact, false, false)
  const themeVariant = slotAppearance?.themeVariant ?? 'ghost'
  const slotControl = slotAppearance?.slotControl
  const activeClassName = state?.active ? `${className} visual-host-active` : className
  if (inert) {
    return (
      <span className={activeClassName} data-theme-part="button" data-theme-variant={themeVariant} data-visual-mount={mountId} data-visual-control={action} data-visual-binding={action} data-visual-slot={slotControl} aria-hidden="true" {...dataAttributes}>
        <ExtraActionIcon action={action} />
      </span>
    )
  }
  return (
    <button
      type="button"
      className={activeClassName}
      data-theme-part="button"
      data-theme-variant={themeVariant}
      data-visual-mount={mountId}
      data-visual-control={action}
      data-visual-binding={action}
      data-visual-slot={slotControl}
      data-focus={`visual:${action}`}
      aria-label={label}
      title={state?.disabled && state.reason ? `${label}（${state.reason}）` : label}
      aria-pressed={state?.active}
      aria-busy={state?.busy || undefined}
      disabled={disabled}
      onClick={() => {
        if (preview) return
        if (!authorized || !guard() || disabled) return
        handler?.()
      }}
      {...dataAttributes}
    >
      <ExtraActionIcon action={action} />
    </button>
  )
}

export function VisualButtonMoreControl({
  callbacks,
  compact,
  mountId,
  includeFavorite,
  preview,
  slotAppearance,
  dataAttributes
}: Readonly<{
  callbacks: VisualHostCallbacks
  compact: boolean
  mountId: string
  includeFavorite: boolean
  preview: boolean
  slotAppearance?: VisualButtonSlotAppearance
  dataAttributes?: ButtonDataAttributes
}>): ReactNode {
  const isPlainMenuSlot = slotAppearance?.isPlainMenuSlot ?? false
  const themeVariant = slotAppearance?.themeVariant ?? (isPlainMenuSlot ? 'plain' : 'ghost')
  const slotControl = slotAppearance?.slotControl
  const triggerClassName = isPlainMenuSlot ? undefined : (slotAppearance?.className ?? defaultHostControlClassName(compact, false, false))
  let content: ReactNode = null
  if (preview) {
    const className = triggerClassName ? `${triggerClassName} visual-button-preview-more` : 'visual-button-preview-more-plain'
    content = (
      <span className={className} data-theme-part="button" data-theme-variant={themeVariant} data-visual-mount={mountId} data-visual-control="more" data-visual-binding="more" data-visual-slot={slotControl} aria-hidden="true" {...dataAttributes}>
        <MoreHorizontal size={20} aria-hidden="true" />
      </span>
    )
  } else if (typeof callbacks.renderPageMenu === 'function') {
    const triggerAttributes: Record<string, string | undefined> = {
      'data-visual-control': 'more',
      'data-visual-binding': 'more',
      'data-theme-variant': themeVariant,
      ...(slotControl !== undefined ? {'data-visual-slot': slotControl} : {}),
      'data-focus': 'visual:more',
      ...dataAttributes
    }
    content = callbacks.renderPageMenu({
      includeFavorite,
      mountId,
      ...(triggerClassName ? {triggerClassName} : {}),
      triggerAttributes,
      triggerFocus: 'visual:more'
    })
  }
  return content
}

export function VisualButtonEmptySlot({
  position,
  selected,
  onSelect
}: Readonly<{
  position: ResolvedButtonPosition
  selected: boolean
  onSelect?: (positionId: string) => void
}>): ReactNode {
  const attrs = buttonPositionDataAttributes(position, {selected, empty: true})
  const label = `${position.label}（空位，点击添加功能）`
  return (
    <div
      role="button"
      tabIndex={0}
      className={selected ? 'visual-button-empty-slot visual-button-selected' : 'visual-button-empty-slot'}
      data-focus={`visual:button-slot:${position.id}`}
      aria-label={label}
      aria-pressed={selected}
      onClick={event => {
        event.stopPropagation()
        onSelect?.(position.id)
      }}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        event.stopPropagation()
        onSelect?.(position.id)
      }}
      {...attrs}
    >
      <Plus size={18} aria-hidden="true" />
    </div>
  )
}

/** Wrap a rendered button position in editor preview mode so clicks select the
 * position instead of triggering playback, favorite, download or real menus. */
export function VisualButtonPreviewSlot({
  position,
  selected,
  onSelect,
  children
}: Readonly<{
  position: ResolvedButtonPosition
  selected: boolean
  onSelect: (positionId: string) => void
  children: ReactNode
}>): ReactNode {
  const attrs = buttonPositionDataAttributes(position, {selected})
  const actionName = position.effectiveAction ? buttonActionLabel(position.effectiveAction) : '空白'
  return (
    <div
      role="button"
      tabIndex={0}
      className={selected ? 'visual-button-preview-slot visual-button-selected' : 'visual-button-preview-slot'}
      data-focus={`visual:button:${position.id}`}
      aria-label={`${position.label}：${actionName}`}
      aria-pressed={selected}
      onClickCapture={event => {
        event.preventDefault()
        event.stopPropagation()
        onSelect(position.id)
      }}
      onPointerDownCapture={event => {
        event.stopPropagation()
      }}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        event.stopPropagation()
        onSelect(position.id)
      }}
      {...attrs}
    >
      <span className="visual-button-preview-inert" aria-hidden="true">
        {children}
      </span>
    </div>
  )
}

export function VisualButtonBoundAction({
  action,
  position,
  callbacks,
  compact,
  mountId,
  guard,
  authorized,
  preview,
  inertPreview = false,
  includeFavoriteInMenu,
  selected,
  params
}: Readonly<{
  action: ButtonActionId
  position: ResolvedButtonPosition
  callbacks: VisualHostCallbacks
  compact: boolean
  mountId: string
  guard: () => boolean
  authorized: boolean
  preview: boolean
  inertPreview?: boolean
  includeFavoriteInMenu: boolean
  selected: boolean
  params?: unknown
}>): ReactNode {
  const dataAttributes = buttonPositionDataAttributes(position, {selected})
  const slotAppearance = resolveButtonSlotAppearance(position, compact)
  if (action === 'more') {
    return <VisualButtonMoreControl callbacks={callbacks} compact={compact} mountId={mountId} includeFavorite={includeFavoriteInMenu} preview={preview} slotAppearance={slotAppearance} dataAttributes={dataAttributes} />
  }
  if (isButtonExtraAction(action)) {
    return <VisualButtonExtraControl action={action} callbacks={callbacks} compact={compact} mountId={mountId} guard={guard} authorized={authorized} preview={preview} inert={inertPreview} slotAppearance={slotAppearance} dataAttributes={dataAttributes} />
  }
  const controlId = buttonActionHostControlId(action)
  if (!controlId) return null
  return (
    <span className={position.swapped ? 'visual-button-slot visual-button-swapped' : 'visual-button-slot'} {...dataAttributes}>
      <VisualHostControl
        control={controlId}
        callbacks={callbacks}
        compact={compact}
        params={params}
        guard={guard}
        authorized={authorized}
        mountId={mountId}
        slotControl={slotAppearance.slotControl}
        primarySlot={slotAppearance.isPrimarySlot}
        plainSlot={slotAppearance.isPlainMenuSlot}
        themeVariant={slotAppearance.themeVariant}
        inert={inertPreview}
      />
    </span>
  )
}
