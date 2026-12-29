import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react'
import {Timer, AlertCircle, ArrowLeft, BookmarkPlus, Captions, Check, ChevronDown, ChevronRight, Clock3, Download, Heart, Info, ListMusic, MessageCircle, MoreHorizontal, Pause, Pencil, Play, Plus, Repeat2, RotateCcw, Share, SkipBack, SkipForward} from '../../shared/icons'
import {buttonActionLabel, type AssignButtonActionResult, type ButtonActionGroup, type ButtonActionId, type ButtonCatalogEntry, type ButtonPositionGroup, type ResolvedButtonBindings, type ResolvedButtonPosition, type VisualCompositionState} from '../visual/index'

const ACTION_GROUP_ORDER: readonly ButtonActionGroup[] = ['navigation', 'playback', 'library', 'lyrics', 'tools']
const POSITION_GROUP_ORDER: readonly ButtonPositionGroup[] = ['top', 'meta', 'transport', 'bottom', 'toolbar']

export function ButtonActionIcon({action, size = 16}: Readonly<{action: ButtonActionId | null; size?: number}>): ReactNode {
  switch (action) {
    case 'back':
      return <ArrowLeft size={size} aria-hidden="true" />
    case 'more':
      return <MoreHorizontal size={size} aria-hidden="true" />
    case 'favorite':
      return <Heart size={size} aria-hidden="true" />
    case 'queue':
      return <ListMusic size={size} aria-hidden="true" />
    case 'mode':
      return <Repeat2 size={size} aria-hidden="true" />
    case 'previous':
      return <SkipBack size={size} aria-hidden="true" />
    case 'playPause':
    case 'play':
      return <Play size={size} aria-hidden="true" />
    case 'pause':
      return <Pause size={size} aria-hidden="true" />
    case 'next':
      return <SkipForward size={size} aria-hidden="true" />
    case 'lyrics':
      return <Captions size={size} aria-hidden="true" />
    case 'comments':
      return <MessageCircle size={size} aria-hidden="true" />
    case 'playlist':
      return <BookmarkPlus size={size} aria-hidden="true" />
    case 'download':
      return <Download size={size} aria-hidden="true" />
    case 'share':
      return <Share size={size} aria-hidden="true" />
    case 'lyricsEdit':
      return <Pencil size={size} aria-hidden="true" />
    case 'sleepTimer':
      return <Timer size={size} aria-hidden="true" />
    case 'lyricsBias':
      return <Clock3 size={size} aria-hidden="true" />
    default:
      return <Plus size={size} aria-hidden="true" />
  }
}

export type CompositionButtonBindingsPanelProps = {
  readonly model: ResolvedButtonBindings
  readonly targetLabel: string
  readonly surfaceControl?: ReactNode
  readonly selectedPositionId?: string
  readonly highlightedPositionIds?: readonly string[]
  readonly focusPickerToken?: number
  readonly readOnly: boolean
  readonly onSelectPosition: (positionId: string | undefined) => void
  readonly onAssign: (
    positionId: string,
    actionId: ButtonActionId | null,
    options?: {readonly sourcePositionId?: string; readonly expectedVersion?: string; readonly expectedScope?: string; readonly expectedCompositionRef?: string; readonly expectedLayoutRef?: string}
  ) => AssignButtonActionResult<VisualCompositionState>
  readonly onRestorePosition: (positionId: string, options?: {readonly sourcePositionId?: string; readonly expectedVersion?: string}) => AssignButtonActionResult<VisualCompositionState>
  readonly onResetGroup: (group: ButtonPositionGroup) => void
  readonly onResetSurface: () => void
  readonly onSwitchToCurrentDevice?: () => void
}

type PositionGroupSection = {
  readonly id: ButtonPositionGroup
  readonly label: string
  readonly positions: readonly ResolvedButtonPosition[]
  readonly hasOverrides: boolean
}

type ActionCatalogSection = {
  readonly id: ButtonActionGroup
  readonly label: string
  readonly entries: readonly ButtonCatalogEntry[]
}

type PickerFeedback = {
  readonly tone: 'error' | 'info'
  readonly message: string
  readonly actionId?: ButtonActionId
  readonly conflictPositions?: readonly string[]
}

function groupPositions(positions: readonly ResolvedButtonPosition[]): PositionGroupSection[] {
  const buckets = new Map<ButtonPositionGroup, ResolvedButtonPosition[]>()
  for (const position of positions) {
    const list = buckets.get(position.group)
    if (list) list.push(position)
    else buckets.set(position.group, [position])
  }
  const sections: PositionGroupSection[] = []
  for (const group of POSITION_GROUP_ORDER) {
    const list = buckets.get(group)
    if (!list?.length) continue
    sections.push({
      id: group,
      label: list[0].groupLabel,
      positions: list,
      hasOverrides: list.some(item => item.source !== 'default' || item.effectiveAction !== item.defaultAction)
    })
  }
  return sections
}

function groupActions(actions: readonly ButtonCatalogEntry[], currentAction: ButtonActionId | null): ActionCatalogSection[] {
  const buckets = new Map<ButtonActionGroup, ButtonCatalogEntry[]>()
  for (const entry of actions) {
    if (!entry.available && entry.id !== currentAction) continue
    const list = buckets.get(entry.group)
    if (list) list.push(entry)
    else buckets.set(entry.group, [entry])
  }
  const sections: ActionCatalogSection[] = []
  for (const group of ACTION_GROUP_ORDER) {
    const list = buckets.get(group)
    if (!list?.length) continue
    sections.push({
      id: group,
      label: list[0].groupLabel,
      entries: list
    })
  }
  return sections
}

function positionDisplayAction(position: ResolvedButtonPosition): string {
  if (position.effectiveAction === null) return position.pendingEmpty ? '空位 · 点击添加' : '空白'
  return buttonActionLabel(position.effectiveAction)
}

function positionStatusBadge(position: ResolvedButtonPosition): {readonly label: string; readonly tone: string} | undefined {
  if (position.fixedAction) return {label: '固定', tone: 'fixed'}
  if (position.disabled) return {label: '暂不可用', tone: 'disabled'}
  if (position.spaceCollapsed) return {label: '空间不足', tone: 'collapsed'}
  if (position.swapped) return {label: '已交换', tone: 'swapped'}
  if (position.source === 'override') return {label: '已修改', tone: 'override'}
  if (position.source === 'inherited') return {label: '已继承', tone: 'inherited'}
  return undefined
}

function conflictHintFor(entry: ButtonCatalogEntry, position: ResolvedButtonPosition, model: ResolvedButtonBindings): {readonly label: string; readonly tone: 'swap' | 'move' | 'duplicate' | 'fixed'} | undefined {
  if (entry.id === position.effectiveAction) return undefined
  const otherIds = entry.occupiedBy.filter(id => id !== position.id)
  if (otherIds.length === 0) return undefined
  if (otherIds.length > 1) return {label: `${otherIds.length} 处占用 · 选择来源`, tone: 'duplicate'}
  const partner = model.positionById.get(otherIds[0])
  if (!partner) return undefined
  if (partner.fixedAction && position.effectiveAction !== partner.fixedAction) {
    return {label: `位于「${partner.label}」· 固定不可换`, tone: 'fixed'}
  }
  if (position.effectiveAction === null) return {label: `在「${partner.label}」· 将移至此处`, tone: 'move'}
  return {label: `在「${partner.label}」· 将与之交换`, tone: 'swap'}
}

function blankOptionHint(position: ResolvedButtonPosition): string {
  if (position.pendingEmpty) return '保持为空位，不显示按钮'
  if (position.symmetric) return '保留对称间距，不显示按钮'
  return '隐藏此处按钮，周围自动收拢'
}

function resolveUnavailableReason(model: ResolvedButtonBindings): string | undefined {
  if (!model.editable) return model.reason ?? model.support.reason
  if (model.positions.length === 0) return '当前页面没有可配置的独立按钮位置。'
  return undefined
}

function formatButtonCounts(positions: readonly ResolvedButtonPosition[]): string {
  const visible = positions.filter(item => !item.spaceCollapsed)
  const active = visible.filter(item => item.effectiveAction !== null).length
  const empty = visible.length - active
  return empty ? `${active} 个按钮 · ${empty} 个空位` : `${active} 个按钮`
}

function formatSummaryText(model: ResolvedButtonBindings, overrideCount: number): string {
  if (!model.editable || model.positions.length === 0) return model.support.reason
  const counts = formatButtonCounts(model.positions)
  return overrideCount > 0 ? `${counts} · 已调整 ${overrideCount} 处` : `${counts} · 点击列表或预览更换`
}

function scrollPanelToRow(panel: HTMLDivElement | null, row: HTMLButtonElement | undefined, reduceMotion: boolean) {
  if (!row) return
  const behavior: ScrollBehavior = reduceMotion ? 'auto' : 'smooth'
  if (panel && panel.scrollHeight > panel.clientHeight + 1) {
    const panelRect = panel.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    const nextTop = panel.scrollTop + (rowRect.top - panelRect.top) - 8
    panel.scrollTo?.({top: Math.max(0, nextTop), behavior})
    return
  }
  row.scrollIntoView?.({block: 'start', behavior})
}

function ActionPicker({
  model,
  position,
  readOnly,
  feedback,
  canRestore,
  restoreHint,
  onPickAction,
  onRestore,
  onClose,
  pickerRef
}: Readonly<{
  model: ResolvedButtonBindings
  position: ResolvedButtonPosition
  readOnly: boolean
  feedback?: PickerFeedback
  canRestore: boolean
  restoreHint?: string
  onPickAction: (actionId: ButtonActionId | null, sourcePositionId?: string) => void
  onRestore: () => void
  onClose: () => void
  pickerRef: {readonly current: HTMLDivElement | null}
}>) {
  const sections = useMemo(() => groupActions(model.actions, position.effectiveAction), [model.actions, position.effectiveAction])
  const blankSelected = position.effectiveAction === null
  const fixedAction = position.fixedAction
  const isFixed = Boolean(fixedAction)
  const conflictActionId = feedback?.actionId
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])
  useEffect(() => {
    const node = pickerRef.current
    if (!node) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onCloseRef.current()
    }
    node.addEventListener('keydown', handleKeyDown)
    return () => node.removeEventListener('keydown', handleKeyDown)
  }, [pickerRef])
  return (
    <div ref={pickerRef} id={`composition-btn-picker-${position.id}`} className="composition-btn-picker" role="region" aria-label={`选择「${position.label}」的功能`} data-button-picker={position.id}>
      <div className="composition-btn-picker-head">
        <div className="composition-btn-picker-title">
          <strong>{position.label}</strong>
          <small>
            {position.defaultAction === null ? '可扩展空位' : `默认「${buttonActionLabel(position.defaultAction)}」`}
            {position.symmetric ? ' · 对称位' : ''}
          </small>
        </div>
        <div className="composition-btn-picker-head-actions">
          {canRestore && (
            <button type="button" className="ui-btn ui-btn-ghost composition-btn-mini" disabled={readOnly} aria-label={`恢复「${position.label}」为默认功能`} title={restoreHint} data-focus={`composition-btn-restore-${position.id}`} onClick={onRestore}>
              <RotateCcw size={13} aria-hidden="true" />
              <span>恢复默认</span>
            </button>
          )}
          <button type="button" className="ui-btn ui-btn-ghost composition-btn-mini" aria-label="收起功能选择" data-focus="composition-btn-picker-close" onClick={onClose}>
            收起
          </button>
        </div>
      </div>

      {fixedAction && (
        <p className="composition-btn-inline-note" role="status">
          <Info size={14} aria-hidden="true" />
          <span>此位置固定为「{buttonActionLabel(fixedAction)}」，以保证播放页基本可用。</span>
        </p>
      )}

      {feedback && (
        <div className={`composition-btn-alert is-${feedback.tone}`} role={feedback.tone === 'error' ? 'alert' : 'status'} data-button-feedback={feedback.tone}>
          <div className="composition-btn-alert-head">
            <AlertCircle size={15} aria-hidden="true" />
            <span>{feedback.message}</span>
          </div>
          {feedback.conflictPositions && feedback.conflictPositions.length > 0 && conflictActionId && (
            <div className="composition-btn-conflict-list" role="group" aria-label="选择要交换的来源位置">
              {feedback.conflictPositions.map(conflictId => {
                const sourcePos = model.positionById.get(conflictId)
                const label = sourcePos?.label ?? '其他位置'
                return (
                  <button key={conflictId} type="button" className="ui-btn ui-btn-secondary composition-btn-conflict-choice" disabled={readOnly} data-focus={`composition-btn-conflict-${conflictId}`} onClick={() => onPickAction(conflictActionId, conflictId)}>
                    {position.effectiveAction === null ? `从「${label}」移入` : `与「${label}」交换`}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      <div className="composition-btn-option-list" role="listbox" aria-label={`${position.label}可用功能`}>
        <button type="button" className={`ui-btn ui-btn-ghost composition-btn-option is-blank${blankSelected ? ' selected' : ''}`} role="option" aria-selected={blankSelected} disabled={readOnly || isFixed} data-button-option="__blank" data-focus="composition-btn-option-blank" onClick={() => onPickAction(null)}>
          <span className="composition-btn-option-icon is-blank" aria-hidden="true">
            <Plus size={15} />
          </span>
          <span className="composition-btn-option-copy">
            <span className="composition-btn-option-title">
              <strong>空白</strong>
            </span>
            <small>{blankOptionHint(position)}</small>
          </span>
          <span className="composition-btn-option-check" aria-hidden="true">
            {blankSelected && <Check size={16} />}
          </span>
        </button>

        {sections.map(section => (
          <div key={section.id} className="composition-btn-option-group" role="group" aria-label={section.label}>
            <div className="composition-btn-option-group-label">{section.label}</div>
            {section.entries.map(entry => {
              const selected = entry.id === position.effectiveAction
              const hint = conflictHintFor(entry, position, model)
              const hintClass = hint ? ` has-hint is-hint-${hint.tone}` : ''
              const disabled = readOnly || (!selected && (isFixed || !entry.available || entry.disabled || hint?.tone === 'fixed'))
              return (
                <button
                  key={entry.id}
                  type="button"
                  className={`ui-btn ui-btn-ghost composition-btn-option${selected ? ' selected' : ''}${hintClass}`}
                  role="option"
                  aria-selected={selected}
                  disabled={disabled}
                  data-button-option={entry.id}
                  data-focus={`composition-btn-option-${entry.id}`}
                  onClick={() => onPickAction(entry.id)}
                >
                  <span className={`composition-btn-option-icon${entry.id === 'favorite' ? ' is-favorite' : ''}`} aria-hidden="true">
                    <ButtonActionIcon action={entry.id} size={15} />
                  </span>
                  <span className="composition-btn-option-copy">
                    <span className="composition-btn-option-title">
                      <strong>{entry.label}</strong>
                      {entry.duplicate && <span className="composition-btn-tag is-muted">已有重复</span>}
                      {entry.disabled && entry.disabledReason && <span className="composition-btn-tag is-disabled">{entry.disabledReason}</span>}
                    </span>
                    <small>{hint ? hint.label : entry.description}</small>
                  </span>
                  <span className="composition-btn-option-check" aria-hidden="true">
                    {selected && <Check size={16} />}
                  </span>
                </button>
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}

export function CompositionButtonBindingsPanel({model, targetLabel, surfaceControl, selectedPositionId, highlightedPositionIds = [], focusPickerToken = 0, readOnly, onSelectPosition, onAssign, onRestorePosition, onResetGroup, onResetSurface, onSwitchToCurrentDevice}: Readonly<CompositionButtonBindingsPanelProps>) {
  const feedbackContextKey = `${selectedPositionId ?? ''}|${model.surface}|${model.layoutRef}|${model.compositionRef}|${model.scope}`
  const [feedbackState, setFeedbackState] = useState<{readonly key: string; readonly value: PickerFeedback} | undefined>(undefined)
  const feedback = feedbackState?.key === feedbackContextKey ? feedbackState.value : undefined
  const setFeedback = (value: PickerFeedback | undefined) => {
    setFeedbackState(value ? {key: feedbackContextKey, value} : undefined)
  }
  const panelRef = useRef<HTMLDivElement | null>(null)
  const pickerRef = useRef<HTMLDivElement | null>(null)
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const highlightedSet = useMemo(() => new Set(highlightedPositionIds), [highlightedPositionIds])
  const groups = useMemo(() => groupPositions(model.positions), [model.positions])
  const overrideCount = useMemo(() => model.positions.filter(item => item.source === 'override' || item.effectiveAction !== item.defaultAction).length, [model.positions])
  const selectedPosition = selectedPositionId ? model.positionById.get(selectedPositionId) : undefined

  // Focus & scroll the inline picker within the independent panel when triggered from the preview.
  useEffect(() => {
    if (!focusPickerToken || !selectedPosition) return
    const row = rowRefs.current.get(selectedPosition.id)
    const reduceMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    scrollPanelToRow(panelRef.current, row, reduceMotion)
    const focusTarget = pickerRef.current?.querySelector<HTMLElement>('[aria-selected="true"]:not([disabled])') ?? pickerRef.current?.querySelector<HTMLElement>('[data-focus="composition-btn-option-blank"]:not([disabled])') ?? pickerRef.current?.querySelector<HTMLElement>('button:not([disabled])')
    focusTarget?.focus({preventScroll: true})
  }, [focusPickerToken, selectedPosition])

  const closePicker = (restoreFocusToRow: boolean) => {
    const previousId = selectedPositionId
    setFeedback(undefined)
    onSelectPosition(undefined)
    if (restoreFocusToRow && previousId) {
      requestAnimationFrame(() => rowRefs.current.get(previousId)?.focus({preventScroll: true}))
    }
  }

  const handleToggleRow = (positionId: string) => {
    setFeedback(undefined)
    if (selectedPositionId === positionId) {
      onSelectPosition(undefined)
      return
    }
    onSelectPosition(positionId)
  }

  const handlePickAction = (position: ResolvedButtonPosition, actionId: ButtonActionId | null, sourcePositionId?: string) => {
    if (readOnly) return
    const result = onAssign(position.id, actionId, {
      ...(sourcePositionId ? {sourcePositionId} : {}),
      expectedVersion: model.version,
      expectedScope: model.scope,
      expectedCompositionRef: model.compositionRef,
      expectedLayoutRef: model.layoutRef
    })
    if (!result.ok) {
      setFeedback({
        tone: 'error',
        message: result.reason,
        ...(result.conflictPositions?.length && actionId !== null ? {actionId, conflictPositions: result.conflictPositions} : {})
      })
      return
    }
    setFeedback(undefined)
    if (!result.changed) {
      closePicker(true)
      return
    }
    closePicker(true)
  }

  const handleRestore = (position: ResolvedButtonPosition) => {
    if (readOnly) return
    const result = onRestorePosition(position.id, {expectedVersion: model.version})
    if (!result.ok) {
      setFeedback({
        tone: 'error',
        message: result.reason
      })
      return
    }
    setFeedback(undefined)
    closePicker(true)
  }

  const unavailableReason = resolveUnavailableReason(model)
  const summaryText = formatSummaryText(model, overrideCount)

  return (
    <div ref={panelRef} className="composition-buttons-panel" data-button-panel="true" data-button-surface={model.surface}>
      {surfaceControl && <div className="composition-field">{surfaceControl}</div>}

      <section className="composition-buttons-summary" data-material-role="surface" data-surface="card" aria-label="按钮配置摘要">
        <div className="composition-buttons-summary-copy">
          <strong>{targetLabel || '当前播放页'}</strong>
          <small>{summaryText}</small>
        </div>
        {!readOnly && model.editable && model.hasOverrides && (
          <button
            type="button"
            className="ui-btn ui-btn-ghost composition-btn-mini"
            aria-label="恢复本页全部按钮为默认"
            data-focus="composition-btn-reset-surface"
            onClick={() => {
              setFeedback(undefined)
              onResetSurface()
            }}
          >
            <RotateCcw size={13} aria-hidden="true" />
            <span>恢复本页</span>
          </button>
        )}
      </section>

      {readOnly && (
        <div className="composition-picker-readonly" role="status">
          <span>当前为其他设备的只读预览，不会修改本机按钮配置。</span>
          {onSwitchToCurrentDevice && (
            <button type="button" className="ui-btn ui-btn-secondary composition-picker-inline-action" data-focus="composition-reset-device-preview" onClick={onSwitchToCurrentDevice}>
              切回本设备
            </button>
          )}
        </div>
      )}

      {model.invalidated.length > 0 && (
        <div className="composition-btn-notice" role="status" data-button-invalidated="true">
          <Info size={15} aria-hidden="true" />
          <span>有 {model.invalidated.length} 项历史按钮配置因布局变化已回退默认，其余配置保持不变。</span>
        </div>
      )}

      {model.legacyDuplicates.length > 0 && (
        <div className="composition-btn-notice" role="status">
          <Info size={15} aria-hidden="true" />
          <span>当前布局原本包含重复按钮：{model.legacyDuplicates.map(id => buttonActionLabel(id)).join('、')}。交换时可指定来源位置。</span>
        </div>
      )}

      {unavailableReason ? (
        <div className="composition-btn-empty-state" role="status" data-button-unavailable="true">
          <Info size={20} aria-hidden="true" />
          <strong>暂不支持按钮配置</strong>
          <small>{unavailableReason}</small>
        </div>
      ) : (
        <div className="composition-btn-groups">
          {groups.map(group => (
            <section key={group.id} className="composition-btn-group" data-material-role="surface" data-surface="card" data-button-group={group.id}>
              <header className="composition-btn-group-head">
                <div className="composition-btn-group-title">
                  <h4>{group.label}</h4>
                  <span>{formatButtonCounts(group.positions)}</span>
                </div>
                {!readOnly && group.hasOverrides && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost composition-btn-mini"
                    aria-label={`恢复「${group.label}」全部按钮为默认`}
                    data-focus={`composition-btn-reset-group-${group.id}`}
                    onClick={() => {
                      setFeedback(undefined)
                      onResetGroup(group.id)
                    }}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    <span>恢复本组</span>
                  </button>
                )}
              </header>
              <div className="composition-btn-group-rows">
                {group.positions.map(position => {
                  const selected = selectedPosition?.id === position.id
                  const highlighted = highlightedSet.has(position.id)
                  const badge = positionStatusBadge(position)
                  const badgeText = badge ? `，${badge.label}` : ''
                  const isBlank = position.effectiveAction === null
                  const canRestore = !readOnly && !position.fixedAction && (position.source === 'override' || position.effectiveAction !== position.defaultAction)
                  return (
                    <div key={position.id} className={`composition-btn-row-wrap${selected ? ' is-selected' : ''}${highlighted ? ' is-highlighted' : ''}`} data-button-row-wrap={position.id}>
                      <button
                        ref={node => {
                          if (node) rowRefs.current.set(position.id, node)
                          else rowRefs.current.delete(position.id)
                        }}
                        type="button"
                        className={`ui-btn ui-btn-ghost composition-btn-row${selected ? ' selected' : ''}${highlighted ? ' highlighted' : ''}${position.pendingEmpty ? ' is-pending-empty' : ''}`}
                        aria-expanded={selected}
                        aria-controls={selected ? `composition-btn-picker-${position.id}` : undefined}
                        aria-label={`${position.label}，当前${positionDisplayAction(position)}${badgeText}`}
                        data-button-row={position.id}
                        data-button-selected={selected ? 'true' : undefined}
                        data-button-highlighted={highlighted ? 'true' : undefined}
                        data-button-empty={isBlank ? 'true' : undefined}
                        data-focus={`composition-btn-pos-${position.id}`}
                        onClick={() => handleToggleRow(position.id)}
                      >
                        <span className={`composition-btn-row-icon${isBlank ? ' is-blank' : ''}${position.effectiveAction === 'favorite' ? ' is-favorite' : ''}`} aria-hidden="true">
                          <ButtonActionIcon action={position.effectiveAction} size={16} />
                        </span>
                        <span className="composition-btn-row-copy">
                          <span className="composition-btn-row-label-line">
                            <strong>{position.label}</strong>
                            {badge && <span className={`composition-btn-tag is-${badge.tone}`}>{badge.label}</span>}
                          </span>
                          <small>{positionDisplayAction(position)}</small>
                        </span>
                        <span className="composition-btn-row-chevron" aria-hidden="true">
                          {selected ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                        </span>
                      </button>
                      {selected && (
                        <ActionPicker
                          model={model}
                          position={position}
                          readOnly={readOnly}
                          feedback={feedback}
                          canRestore={canRestore}
                          restoreHint={position.defaultAction === null ? '移除此扩展位按钮' : `恢复为「${buttonActionLabel(position.defaultAction)}」`}
                          onPickAction={(actionId, sourcePositionId) => handlePickAction(position, actionId, sourcePositionId)}
                          onRestore={() => handleRestore(position)}
                          onClose={() => closePicker(true)}
                          pickerRef={pickerRef}
                        />
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
