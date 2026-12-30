import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react'
import {AlertCircle, Check, ChevronRight, Download, Info, Layers, MoreHorizontal, Plus, RotateCcw, Settings2, SlidersHorizontal, X} from '../../shared/icons'
import {isTopOverlay, registerOverlay} from '../../shared/overlayStack'
import {Select} from '../../shared/Select'
import {SharedDialog} from '../../shared/SharedDialog'
import {CompositionDiffPanel, CompositionParamsPanel} from './CompositionPanels'
import type {CompositionDiffItem, CompositionPresetChoice, CompositionWorkSummary, DeclaredParam, Scope} from './compositionEditorData'
import type {VisualLayoutValue} from '../visual/index'

export type CompositionOption = {readonly value: string; readonly label: string}

const PRESET_FOCUS_INSET = 6

function revealPresetFocus(button: HTMLButtonElement) {
  button.scrollIntoView?.({block: 'nearest', inline: 'nearest'})
  const track = button.closest<HTMLElement>('.composition-preset-track')
  if (!track) return
  const trackRect = track.getBoundingClientRect()
  const buttonRect = button.getBoundingClientRect()
  if (trackRect.width <= 0 || buttonRect.width <= 0) return
  // Leave room inside the scrollport for the 2px focus outline and its 2px offset.
  const inset = Math.min(PRESET_FOCUS_INSET, trackRect.width / 4)
  const left = trackRect.left + inset
  const right = trackRect.right - inset
  if (buttonRect.left < left) track.scrollLeft -= left - buttonRect.left
  else if (buttonRect.right > right) track.scrollLeft += buttonRect.right - right
}

export function CompositionPresetBar({
  value,
  installed,
  disabled,
  onDefault,
  onMine,
  onSelect
}: Readonly<{
  value: string
  installed: readonly CompositionOption[]
  disabled: boolean
  onDefault: () => void
  onMine: () => void
  onSelect: (value: string) => void
}>) {
  const defaultActive = value === '__builtin'
  const mineActive = value === '__inherit'
  return (
    <section className="composition-presets" aria-label="搭配预设">
      <div className="composition-preset-track">
        <button type="button" className={`ui-btn ui-btn-ghost composition-preset${defaultActive ? ' selected' : ''}`} aria-pressed={defaultActive} disabled={disabled} data-focus="composition-preset-default" onFocus={event => revealPresetFocus(event.currentTarget)} onClick={onDefault}>
          <span>默认</span>
        </button>
        <button type="button" className={`ui-btn ui-btn-ghost composition-preset${mineActive ? ' selected' : ''}`} aria-pressed={mineActive} disabled={disabled} data-focus="composition-preset-mine" onFocus={event => revealPresetFocus(event.currentTarget)} onClick={onMine}>
          <span>我的搭配</span>
        </button>
        {installed.map((option, index) => {
          const active = value === option.value && !defaultActive && !mineActive
          return (
            <button
              key={option.value}
              type="button"
              className={`ui-btn ui-btn-ghost composition-preset${active ? ' selected' : ''}`}
              aria-pressed={active}
              disabled={disabled}
              title={option.label}
              data-focus={`composition-preset-${index}`}
              onFocus={event => revealPresetFocus(event.currentTarget)}
              onClick={() => onSelect(option.value)}
            >
              <span>{option.label}</span>
            </button>
          )
        })}
      </div>
    </section>
  )
}

export function CompositionLyricsPanel({
  scalePercent,
  disabled,
  resetAvailable,
  gestureKey = 'lyric-scale',
  onChange,
  onReset,
  onGestureStart,
  onGestureEnd
}: Readonly<{
  scalePercent: number
  disabled: boolean
  resetAvailable: boolean
  gestureKey?: string
  onChange: (percent: number) => void
  onReset: () => void
  onGestureStart?: (key: string) => void
  onGestureEnd?: () => void
}>) {
  const value = Math.max(100, Math.min(130, Math.round(scalePercent)))
  return (
    <div className="composition-lyrics">
      <div className="composition-field composition-lyric-scale">
        <div className="composition-field-head">
          <label htmlFor="composition-lyric-scale">歌词字号</label>
          <output htmlFor="composition-lyric-scale">{value}%</output>
        </div>
        <input
          id="composition-lyric-scale"
          type="range"
          min={100}
          max={130}
          step={5}
          value={value}
          disabled={disabled}
          aria-label="歌词字号"
          data-focus="composition-lyric-scale"
          onPointerDown={() => onGestureStart?.(gestureKey)}
          onPointerUp={onGestureEnd}
          onPointerCancel={onGestureEnd}
          onBlur={onGestureEnd}
          onChange={event => onChange(Number(event.target.value))}
        />
      </div>
      <div className="composition-lyric-actions">
        <span>100%–130%</span>
        {(value !== 100 || resetAvailable) && (
          <button type="button" className="ui-btn ui-btn-ghost" disabled={disabled} aria-label="重置歌词字号" data-focus="composition-lyric-reset" onClick={onReset}>
            <RotateCcw size={14} aria-hidden="true" />
            重置
          </button>
        )}
      </div>
    </div>
  )
}

export function CompositionAdvancedPanel({
  previewDevice,
  onPreviewDeviceChange,
  deviceOptions,
  readOnlyPreview,
  scope,
  onScopeChange,
  scopeOptions,
  contextKey = '',
  params,
  paramsTitle,
  values,
  overridden,
  optionsPending = false,
  onChangeParam,
  onRestoreComposition,
  onGestureStart,
  onGestureEnd,
  diffs,
  locked,
  onResetDefaults,
  onInheritDevice
}: Readonly<{
  previewDevice: string
  onPreviewDeviceChange: (value: string) => void
  deviceOptions: readonly CompositionOption[]
  readOnlyPreview: boolean
  scope: Scope
  onScopeChange: (value: Scope) => void
  scopeOptions: readonly CompositionOption[]
  contextKey?: string
  params: readonly DeclaredParam[]
  paramsTitle?: string
  values: Readonly<Record<string, VisualLayoutValue | undefined>>
  overridden: Readonly<Record<string, boolean>>
  optionsPending?: boolean
  onChangeParam: (param: DeclaredParam, value: VisualLayoutValue | null, options?: {readonly coalesce?: boolean}) => void
  onRestoreComposition?: () => void
  onGestureStart?: (key: string) => void
  onGestureEnd?: () => void
  diffs: readonly CompositionDiffItem[]
  locked: boolean
  onResetDefaults: () => void
  onInheritDevice: () => void
}>) {
  return (
    <div className="composition-advanced">
      <div className="composition-advanced-grid">
        <div className="composition-field">
          <span>跨端只读预览</span>
          <Select label="选择预览设备" value={previewDevice} options={deviceOptions} onChange={onPreviewDeviceChange} data-focus="composition-preview-device" />
        </div>
        <div className="composition-field">
          <span>保存范围</span>
          <Select label="选择保存范围" value={scope} options={scopeOptions} disabled={locked} onChange={value => onScopeChange(value as Scope)} data-focus="composition-scope" />
        </div>
      </div>
      {readOnlyPreview && (
        <p className="composition-note" role="status">
          当前为只读预览，修改不会写入该设备。
        </p>
      )}
      {params.length > 0 && (
        <CompositionParamsPanel
          params={params}
          title={paramsTitle}
          values={values}
          overridden={overridden}
          resetKey={`${contextKey}|${previewDevice}|${scope}|${readOnlyPreview ? '1' : '0'}`}
          defaultAdvancedOpen
          onChange={onChangeParam}
          disabled={locked}
          pending={optionsPending}
          onRestoreComposition={onRestoreComposition}
          onGestureStart={onGestureStart}
          onGestureEnd={onGestureEnd}
        />
      )}
      <div className="composition-advanced-actions">
        <button type="button" className="ui-btn ui-btn-secondary" disabled={locked} aria-label="恢复默认内置搭配" data-focus="composition-reset-default" onClick={onResetDefaults}>
          <RotateCcw size={15} aria-hidden="true" />
          恢复默认
        </button>
        <button type="button" className="ui-btn ui-btn-ghost" disabled={locked} aria-label="清除本机覆盖并重新继承" data-focus="composition-inherit" onClick={onInheritDevice}>
          <RotateCcw size={15} aria-hidden="true" />
          重新继承
        </button>
      </div>
      <CompositionDiffPanel diffs={diffs} />
    </div>
  )
}

export function CompositionMoreMenu({
  disabled,
  canRedo,
  onRedo,
  onImport,
  onExport,
  onResetDefaults,
  onInheritDevice
}: Readonly<{
  disabled: boolean
  canRedo: boolean
  onRedo: () => void
  onImport: () => void
  onExport: () => void
  onResetDefaults: () => void
  onInheritDevice: () => void
}>) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const close = useCallback((restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) trigger.current?.focus({preventScroll: true})
  }, [])
  useLayoutEffect(() => {
    if (!open || !menu.current) return
    const unregister = registerOverlay(menu.current, () => close(true))
    const first = menu.current.querySelector<HTMLButtonElement>('button:not(:disabled)')
    first?.focus({preventScroll: true})
    return unregister
  }, [open, close])
  useEffect(() => {
    if (!open) return
    const pointer = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false)
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (menu.current && !isTopOverlay(menu.current)) return
      event.preventDefault()
      event.stopPropagation()
      close(true)
    }
    document.addEventListener('pointerdown', pointer)
    document.addEventListener('keydown', keydown)
    return () => {
      document.removeEventListener('pointerdown', pointer)
      document.removeEventListener('keydown', keydown)
    }
  }, [open, close])
  const run = (action: () => void) => {
    close()
    trigger.current?.focus({preventScroll: true})
    action()
  }
  return (
    <div ref={root} className="composition-more">
      <button ref={trigger} type="button" className="ui-btn ui-btn-ghost composition-action composition-more-trigger" aria-label="更多搭配操作" aria-haspopup="menu" aria-expanded={open} data-focus="composition-more" onClick={() => setOpen(value => !value)}>
        <MoreHorizontal size={17} aria-hidden="true" />
        <span>更多</span>
      </button>
      {open && (
        <div ref={menu} className="composition-more-menu" role="menu" aria-label="更多搭配操作" data-overflow-panel>
          <button type="button" className="ui-btn ui-btn-ghost composition-more-item" role="menuitem" disabled={disabled || !canRedo} aria-label="重做下一步搭配修改" data-focus="composition-more-redo" onClick={() => run(onRedo)}>
            <RotateCcw size={15} aria-hidden="true" />
            重做
          </button>
          <button type="button" className="ui-btn ui-btn-ghost composition-more-item" role="menuitem" disabled={disabled} aria-label="导入搭配 JSON" data-focus="composition-more-import" onClick={() => run(onImport)}>
            <Plus size={15} aria-hidden="true" />
            导入搭配
          </button>
          <button type="button" className="ui-btn ui-btn-ghost composition-more-item" role="menuitem" aria-label="导出当前搭配 JSON" data-focus="composition-more-export" onClick={() => run(onExport)}>
            <Download size={15} aria-hidden="true" />
            导出搭配
          </button>
          <button type="button" className="ui-btn ui-btn-ghost composition-more-item" role="menuitem" disabled={disabled} aria-label="恢复默认内置搭配" data-focus="composition-more-reset" onClick={() => run(onResetDefaults)}>
            <RotateCcw size={15} aria-hidden="true" />
            恢复默认
          </button>
          <button type="button" className="ui-btn ui-btn-ghost composition-more-item" role="menuitem" disabled={disabled} aria-label="清除本机覆盖并重新继承" data-focus="composition-more-inherit" onClick={() => run(onInheritDevice)}>
            <RotateCcw size={15} aria-hidden="true" />
            重新继承
          </button>
        </div>
      )}
    </div>
  )
}

export function CompositionExitConfirm({count, onStay, onDiscard}: Readonly<{count: number; onStay: () => void; onDiscard: () => void}>) {
  return (
    <SharedDialog trusted stacked title="放弃未保存的修改？" className="composition-confirm-dialog" layerClassName="composition-confirm-layer" mobileSheet onClose={onStay}>
      <div className="composition-confirm">
        <p>当前有 {count} 项搭配修改还没有应用，退出后会丢失。</p>
        <div className="composition-confirm-actions">
          <button type="button" className="ui-btn ui-btn-secondary" data-focus="composition-exit-stay" onClick={onStay}>
            继续编辑
          </button>
          <button type="button" className="ui-btn ui-btn-danger" data-focus="composition-exit-discard" onClick={onDiscard}>
            放弃修改
          </button>
        </div>
      </div>
    </SharedDialog>
  )
}

export type CompositionPickerPanelProps = {
  readonly currentLabel: string
  readonly targetLabel: string
  readonly value: string
  readonly availableChoices: readonly CompositionPresetChoice[]
  readonly inheritedChoice?: {readonly value: string; readonly label: string}
  readonly unavailableReason?: string
  readonly catalogError?: string
  readonly dirtyCount: number
  readonly readOnly: boolean
  readonly onSwitchToCurrentDevice?: () => void
  readonly optionCount: number
  readonly hasDeclaredOptions: boolean
  readonly contextKey?: string
  readonly previewDevice?: string
  readonly scope?: Scope
  readonly params: readonly DeclaredParam[]
  readonly values: Readonly<Record<string, VisualLayoutValue | undefined>>
  readonly overridden: Readonly<Record<string, boolean>>
  readonly optionsPending?: boolean
  readonly onChangeParam: (param: DeclaredParam, value: VisualLayoutValue | null, options?: {readonly coalesce?: boolean}) => void
  readonly onRestoreComposition?: () => void
  readonly onGestureStart?: (key: string) => void
  readonly onGestureEnd?: () => void
  readonly work: CompositionWorkSummary
  readonly onSelectDefault: () => void
  readonly onSelectMine: () => void
  readonly onSelectPreset: (value: string) => void
  readonly onContinueEditing: () => void
  readonly onOpenButtons: () => void
  readonly buttonSummary: string
  readonly buttonEditable: boolean
  readonly onOpenAdvanced: () => void
}

function pickerStatusBadge(readOnly: boolean, dirtyCount: number, unavailableReason: string | undefined, hasCustomWork: boolean): {readonly label: string; readonly tone: 'readonly' | 'dirty' | 'warning' | 'active'} {
  if (readOnly) return {label: '只读预览', tone: 'readonly'}
  if (dirtyCount > 0) return {label: `${dirtyCount} 项未应用`, tone: 'dirty'}
  if (unavailableReason) return {label: '已回退内置', tone: 'warning'}
  if (hasCustomWork) return {label: '已自定义', tone: 'active'}
  return {label: '当前使用', tone: 'active'}
}

function PickerStatusCard({
  currentLabel,
  targetLabel,
  badge,
  optionCount,
  hasDeclaredOptions
}: Readonly<{
  currentLabel: string
  targetLabel: string
  badge: {readonly label: string; readonly tone: 'readonly' | 'dirty' | 'warning' | 'active'}
  optionCount: number
  hasDeclaredOptions: boolean
}>) {
  return (
    <section className="composition-picker-status" aria-label="当前搭配状态" data-material-role="surface" data-surface="card">
      <div className="composition-picker-status-copy">
        <strong className="composition-picker-current">{currentLabel}</strong>
        {(targetLabel || optionCount > 0) && (
          <div className="composition-picker-meta">
            {targetLabel && <span>{targetLabel}</span>}
            {optionCount > 0 && <span>{hasDeclaredOptions ? `${optionCount} 项选项` : `${optionCount} 项参数`}</span>}
          </div>
        )}
      </div>
      <span className={`composition-status-badge is-${badge.tone}`} role="status">
        {badge.label}
      </span>
    </section>
  )
}

function revealChoiceFocus(button: HTMLButtonElement) {
  button.scrollIntoView?.({block: 'nearest', inline: 'nearest'})
  const grid = button.closest<HTMLElement>('.composition-choice-grid')
  if (!grid) return
  const gridRect = grid.getBoundingClientRect()
  const buttonRect = button.getBoundingClientRect()
  if (gridRect.height <= 0 || buttonRect.height <= 0) return
  const inset = Math.min(PRESET_FOCUS_INSET, gridRect.height / 4)
  const top = gridRect.top + inset
  const bottom = gridRect.bottom - inset
  if (buttonRect.top < top) grid.scrollTop -= top - buttonRect.top
  else if (buttonRect.bottom > bottom) grid.scrollTop += buttonRect.bottom - bottom
}

function PickerChoiceCard({
  title,
  subtitle,
  selected,
  disabled,
  focusId,
  tooltip,
  onClick
}: Readonly<{
  title: string
  subtitle: string
  selected: boolean
  disabled: boolean
  focusId: string
  tooltip?: string
  onClick: () => void
}>) {
  return (
    <button type="button" className={`ui-btn ui-btn-ghost composition-choice${selected ? ' selected' : ''}`} aria-pressed={selected} disabled={disabled} title={tooltip} data-focus={focusId} onFocus={event => revealChoiceFocus(event.currentTarget)} onClick={onClick}>
      <span className="composition-choice-copy">
        <strong>{title}</strong>
        {subtitle && <small>{subtitle}</small>}
      </span>
      <span className="composition-choice-check" aria-hidden="true">
        {selected && <Check size={16} />}
      </span>
    </button>
  )
}

function PickerWorkCard({work, onContinueEditing}: Readonly<{work: CompositionWorkSummary; onContinueEditing: () => void}>) {
  if (!work.hasCustomWork) return null
  return (
    <section className="composition-picker-work" aria-label="已编辑作品" data-material-role="surface" data-surface="card">
      <span className="composition-picker-work-icon" aria-hidden="true">
        <Layers size={17} />
      </span>
      <span className="composition-picker-work-copy">
        <strong>{work.hasLegacyWork ? '检测到已有搭配配置' : '已有自定义编辑'}</strong>
        <small>{work.tags.join(' · ')}</small>
      </span>
      <button type="button" className="ui-btn ui-btn-secondary composition-picker-work-action" data-focus="composition-continue-editing" onClick={onContinueEditing}>
        继续编辑
      </button>
    </section>
  )
}

export function CompositionPickerPanel(props: CompositionPickerPanelProps) {
  const showMine = Boolean(props.inheritedChoice)
  const builtinSelected = props.value === '__builtin' || (!showMine && props.value === '__inherit')
  const mineSelected = showMine && props.value === '__inherit'
  const choiceCount = 1 + (showMine ? 1 : 0) + props.availableChoices.length
  const badge = pickerStatusBadge(props.readOnly, props.dirtyCount, props.unavailableReason, props.work.hasCustomWork)
  const showOptions = props.hasDeclaredOptions && props.params.length > 0
  const advancedHint = '区域与组件、排序、歌词字号及跨端预览'
  return (
    <div className="composition-picker">
      <PickerStatusCard currentLabel={props.currentLabel} targetLabel={props.targetLabel} badge={badge} optionCount={props.optionCount} hasDeclaredOptions={props.hasDeclaredOptions} />

      {props.readOnly && (
        <div className="composition-picker-readonly" role="status">
          <span>当前为其他设备的只读预览，修改不会写入本机。</span>
          {props.onSwitchToCurrentDevice && (
            <button type="button" className="ui-btn ui-btn-secondary composition-picker-inline-action" data-focus="composition-reset-device-preview" onClick={props.onSwitchToCurrentDevice}>
              切回本设备
            </button>
          )}
        </div>
      )}

      {(props.catalogError || props.unavailableReason) && (
        <div className="composition-picker-alert" role="status">
          <AlertCircle size={16} aria-hidden="true" />
          <span>{props.catalogError ? `${props.catalogError}，仍可继续使用离线内置播放器。` : `原搭配暂不可用（${props.unavailableReason}），已回退到内置播放器。`}</span>
        </div>
      )}

      <section className="composition-picker-section">
        <div className="composition-picker-section-head">
          <h4>选择播放搭配</h4>
          <span className="composition-picker-count">{choiceCount} 款可用</span>
        </div>
        <div className={`composition-choice-grid${choiceCount === 1 ? ' single' : ''}`} role="group" aria-label="可用播放搭配">
          <PickerChoiceCard title="内置播放器" subtitle="离线可用 · 默认播放布局" selected={builtinSelected} disabled={props.readOnly} focusId="composition-choice-builtin" onClick={props.onSelectDefault} />
          {props.inheritedChoice && <PickerChoiceCard title="我的搭配" subtitle={props.inheritedChoice.label} selected={mineSelected} disabled={props.readOnly} focusId="composition-choice-mine" onClick={props.onSelectMine} />}
          {props.availableChoices.map((choice, index) => {
            const active = props.value === choice.value && !builtinSelected && !mineSelected
            const subtitle = choice.optionCount > 0 ? `${choice.optionCount} 项可调` : ''
            return <PickerChoiceCard key={choice.value} title={choice.title} subtitle={subtitle} selected={active} disabled={props.readOnly} focusId={`composition-choice-${index}`} tooltip={choice.label} onClick={() => props.onSelectPreset(choice.value)} />
          })}
        </div>
        {props.availableChoices.length === 0 && (
          <p className="composition-picker-empty">
            <Info size={15} aria-hidden="true" />
            <span>当前未安装其他播放搭配。离线也可使用内置播放器，或进入高级编辑调整区域与歌词字号。</span>
          </p>
        )}
      </section>

      {showOptions && (
        <CompositionParamsPanel
          params={props.params}
          values={props.values}
          overridden={props.overridden}
          title="基础微调"
          disabled={props.readOnly}
          pending={props.optionsPending}
          resetKey={`${props.contextKey ?? ''}|${props.previewDevice ?? ''}|${props.scope ?? 'device'}|${props.readOnly ? '1' : '0'}`}
          defaultAdvancedOpen={false}
          onChange={props.onChangeParam}
          onRestoreComposition={props.onRestoreComposition}
          onGestureStart={props.onGestureStart}
          onGestureEnd={props.onGestureEnd}
        />
      )}

      <PickerWorkCard work={props.work} onContinueEditing={props.onContinueEditing} />

      <div className="composition-picker-entries">
        <button type="button" className={`ui-btn ui-btn-ghost composition-picker-advanced composition-picker-buttons${props.buttonEditable ? '' : ' is-readonly'}`} data-focus="composition-open-buttons" aria-label="打开按钮配置" onClick={props.onOpenButtons}>
          <span className="composition-picker-advanced-icon is-buttons" aria-hidden="true">
            <Settings2 size={18} />
          </span>
          <span className="composition-picker-advanced-copy">
            <strong>按钮配置</strong>
            <small>{props.buttonSummary}</small>
          </span>
          <span className="composition-picker-advanced-chevron" aria-hidden="true">
            <ChevronRight size={17} />
          </span>
        </button>

        <button type="button" className="ui-btn ui-btn-ghost composition-picker-advanced" data-focus="composition-open-advanced" aria-label="打开高级编辑" onClick={props.onOpenAdvanced}>
          <span className="composition-picker-advanced-icon" aria-hidden="true">
            <SlidersHorizontal size={18} />
          </span>
          <span className="composition-picker-advanced-copy">
            <strong>高级编辑</strong>
            <small>{advancedHint}</small>
          </span>
          <span className="composition-picker-advanced-chevron" aria-hidden="true">
            <ChevronRight size={17} />
          </span>
        </button>
      </div>
    </div>
  )
}

export function CompositionCloseButton({onClick}: Readonly<{onClick: () => void}>) {
  return (
    <button type="button" className="ui-btn ui-btn-ghost composition-action composition-close" aria-label="关闭搭配编辑器" data-focus="composition-close" onClick={onClick}>
      <X size={16} aria-hidden="true" />
      <span>关闭</span>
    </button>
  )
}
