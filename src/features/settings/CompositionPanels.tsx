import {useEffect, useId, useMemo, useRef, useState} from 'react'
import {ArrowDown, ArrowUp, ChevronDown, ChevronRight, Plus, RotateCcw, Trash2} from '../../shared/icons'
import {Select} from '../../shared/Select'
import {SharedDialog} from '../../shared/SharedDialog'
import {DialogScrollRegion} from '../../shared/DialogScrollRegion'
import {VISUAL_LAYOUT_REGION_TEMPLATES, collectLayoutRegions, resolveVisualLayout, visualActivePresetOptions, type ResolvedButtonBindings, type VisualCatalogListing, type VisualCompositionState, type VisualLayoutRegionTemplate, type VisualLayoutValue, type VisualSelectionSnapshot} from '../visual/index'
import type {CompositionImportFlow} from './useCompositionEditor'
import {compositionRegionLabel, isWidgetRegion, isWidgetTemplate} from './compositionPanelHelpers'
import {
  REASON_LABELS,
  bindingLabel,
  bindingOptions,
  choiceValueFromDraft,
  collectDeclaredParams,
  diffItemKey,
  diffKindLabel,
  diffTargetLabel,
  hexColorValue,
  importDeviceLabel,
  importDiffScopeLabel,
  importDiffTargetLabel,
  importDiffValueLabel,
  isEditorParamValueCompatible,
  layoutOptions,
  type CompositionDiffItem,
  type DeclaredParam,
  type Scope
} from './compositionEditorData'

type LayoutRegion = ReturnType<typeof collectLayoutRegions>[number]

export type CompositionRegionMode = 'all' | 'widgets'

export type CompositionLayoutPanelProps = {
  readonly buttonModel?: ResolvedButtonBindings
  readonly draft: VisualCompositionState
  readonly catalog?: VisualCatalogListing
  readonly layoutTarget: string
  readonly layoutSurface: string
  readonly layoutResolution: ReturnType<typeof resolveVisualLayout>
  readonly previewSnapshot: VisualSelectionSnapshot
  readonly previewDevice: string
  readonly previewWindow?: string
  readonly previewError: string
  readonly scope: Scope
  readonly regions: readonly LayoutRegion[]
  readonly selected?: LayoutRegion
  readonly selectedLayoutRef: string
  readonly missingCount: number
  readonly templateId: string
  readonly templates?: readonly VisualLayoutRegionTemplate[]
  readonly hiddenRegions?: readonly LayoutRegion[]
  readonly mode?: CompositionRegionMode
  readonly disabled?: boolean
  readonly onLayoutChoice: (value: string) => void
  readonly onSelectRegion: (id: string) => void
  readonly canMoveRegion?: (id: string, direction: -1 | 1) => boolean
  readonly onMove: (id: string, direction: -1 | 1) => void
  readonly onRemove: (id: string) => void
  readonly onRestoreRegion?: (id: string) => void
  readonly onAdd: () => void
  readonly onTemplateChange: (id: string) => void
  readonly onBind: (id: string, value: string) => void
}

function regionBindingLabel(choice: string, entry: ReturnType<typeof resolveVisualLayout> extends infer _T ? VisualSelectionSnapshot['byTarget'][string] | undefined : never): string {
  const effective = entry?.title ?? entry?.reference ?? entry?.hostControl
  return bindingLabel(choice, effective)
}

function RegionRows({
  regions,
  allRegions,
  selectedId,
  draft,
  previewDevice,
  previewWindow,
  scope,
  previewSnapshot,
  disabled,
  mode,
  onSelectRegion,
  canMoveRegion,
  onMove,
  onRemove
}: Readonly<{
  regions: readonly LayoutRegion[]
  allRegions: readonly LayoutRegion[]
  selectedId?: string
  draft: VisualCompositionState
  previewDevice: string
  previewWindow?: string
  scope: Scope
  previewSnapshot: VisualSelectionSnapshot
  disabled: boolean
  mode: CompositionRegionMode
  onSelectRegion: (id: string) => void
  canMoveRegion?: (id: string, direction: -1 | 1) => boolean
  onMove: (id: string, direction: -1 | 1) => void
  onRemove: (id: string) => void
}>) {
  return (
    <div className="composition-region-list" role="list" aria-label={mode === 'widgets' ? '小组件列表' : '布局区域'}>
      {regions.map(region => {
        const current = selectedId === region.id
        const choice = choiceValueFromDraft(draft.intents, `region:${region.id}`, scope, previewDevice, previewWindow)
        const entry = previewSnapshot?.byTarget[`region:${region.id}`]
        const reason = entry?.kind === 'builtin' ? entry.reason : undefined
        const fullIndex = allRegions.findIndex(item => item.id === region.id)
        const canMoveUp = canMoveRegion ? canMoveRegion(region.id, -1) : fullIndex > 0
        const canMoveDown = canMoveRegion ? canMoveRegion(region.id, 1) : fullIndex >= 0 && fullIndex < allRegions.length - 1
        return (
          <div key={region.id} className={`composition-region${current ? ' selected' : ''}`} role="listitem" data-region-id={region.id} data-material-role="row">
            <button type="button" className="ui-btn ui-btn-ghost composition-region-main" aria-pressed={current} title={region.id} data-focus={`composition-region-${region.id}`} onClick={() => onSelectRegion(region.id)}>
              <span className="composition-region-name">{compositionRegionLabel(region.id)}</span>
              <small>{regionBindingLabel(choice, entry)}</small>
              {reason && <em>{REASON_LABELS[reason] ?? reason}</em>}
            </button>
            <div className="composition-region-tools">
              <button type="button" className="ui-btn ui-btn-ghost" aria-label={`上移 ${region.id}`} disabled={disabled || !canMoveUp} onClick={() => onMove(region.id, -1)}>
                <ArrowUp size={14} aria-hidden="true" />
              </button>
              <button type="button" className="ui-btn ui-btn-ghost" aria-label={`下移 ${region.id}`} disabled={disabled || !canMoveDown} onClick={() => onMove(region.id, 1)}>
                <ArrowDown size={14} aria-hidden="true" />
              </button>
              <button type="button" className="ui-btn ui-btn-ghost" aria-label={`移除 ${region.id}`} title={region.requiredAction ? '宿主保护必需动作，不能移除' : '隐藏区域'} disabled={disabled || Boolean(region.requiredAction)} onClick={() => onRemove(region.id)}>
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        )
      })}
      {!regions.length && <p className="composition-empty">{mode === 'widgets' ? '当前布局没有可用的小组件区域。' : '这个布局没有开放区域。'}</p>}
    </div>
  )
}

function HiddenRegionRows({
  regions,
  disabled,
  onRestoreRegion
}: Readonly<{
  regions: readonly LayoutRegion[]
  disabled: boolean
  onRestoreRegion: (id: string) => void
}>) {
  if (!regions.length) return null
  return (
    <div className="composition-hidden-regions" role="list" aria-label="已隐藏的区域">
      {regions.map(region => (
        <div key={region.id} className="composition-hidden-region" role="listitem" data-hidden-region-id={region.id}>
          <span className="composition-hidden-region-name">{compositionRegionLabel(region.id)}</span>
          <button type="button" className="ui-btn ui-btn-ghost" disabled={disabled} aria-label={`还原 ${region.id}`} data-focus={`composition-restore-${region.id}`} onClick={() => onRestoreRegion(region.id)}>
            <RotateCcw size={14} aria-hidden="true" />
            还原
          </button>
        </div>
      ))}
    </div>
  )
}

function BindingEditor({
  region,
  value,
  options,
  disabled,
  onBind
}: Readonly<{
  region?: LayoutRegion
  value: string
  options: {value: string; label: string}[]
  disabled: boolean
  onBind: (id: string, value: string) => void
}>) {
  if (!region) return null
  return (
    <div className="composition-binding">
      <span className="composition-selected-label">正在编辑 {compositionRegionLabel(region.id)}</span>
      <Select label={`${region.id} 的绑定`} value={value} options={options} disabled={disabled || Boolean(region.requiredAction)} onChange={next => onBind(region.id, next)} data-focus="composition-binding" />
      {region.requiredAction && <small>宿主保护：{region.requiredAction} 始终可用。</small>}
    </div>
  )
}

function AddRegionControl({
  templates,
  templateId,
  mode,
  disabled,
  onTemplateChange,
  onAdd
}: Readonly<{
  templates: readonly VisualLayoutRegionTemplate[]
  templateId: string
  mode: CompositionRegionMode
  disabled: boolean
  onTemplateChange: (id: string) => void
  onAdd: () => void
}>) {
  if (!templates.length) return null
  const value = templates.some(template => template.id === templateId) ? templateId : (templates[0]?.id ?? '')
  return (
    <div className="composition-add">
      <Select label={mode === 'widgets' ? '选择要添加的小组件区域' : '选择要添加的区域'} value={value} options={templates.map(template => ({value: template.id, label: `${template.label} · ${template.description}`}))} disabled={disabled} onChange={onTemplateChange} data-focus="composition-add-template" />
      <button type="button" className="ui-btn ui-btn-secondary" disabled={disabled} onClick={onAdd} aria-label="添加所选区域" data-focus="composition-add-region">
        <Plus size={15} aria-hidden="true" />
        添加区域
      </button>
    </div>
  )
}

export function CompositionLayoutPanel(props: CompositionLayoutPanelProps) {
  const {draft, catalog, layoutTarget, layoutSurface, previewSnapshot, previewDevice, previewWindow, scope, selected, selectedLayoutRef, templateId, disabled = false} = props
  const mode = props.mode ?? 'all'
  const templates = props.templates ?? VISUAL_LAYOUT_REGION_TEMPLATES
  const listedRegions = mode === 'widgets' ? props.regions.filter(isWidgetRegion) : props.regions
  const templateChoices = mode === 'widgets' ? templates.filter(isWidgetTemplate) : templates
  const hiddenRegions = (props.hiddenRegions ?? []).filter(region => mode === 'all' || isWidgetRegion(region))
  const activeSelected = mode === 'widgets' && !(selected && isWidgetRegion(selected)) ? listedRegions[0] : selected
  const currentLayoutValue = mode === 'all' ? choiceValueFromDraft(draft.intents, layoutTarget, scope, previewDevice, previewWindow) : 'builtin'
  const buttonRegion = activeSelected && props.buttonModel?.positionsByRegion.has(activeSelected.id)
  const selectedBinding = activeSelected ? choiceValueFromDraft(draft.intents, `region:${activeSelected.id}`, scope, previewDevice, previewWindow) : '__inherit'
  const optionsForRegion = activeSelected ? bindingOptions(activeSelected, catalog, layoutSurface) : []
  if (activeSelected && !optionsForRegion.some(option => option.value === selectedBinding)) optionsForRegion.push({value: selectedBinding, label: `当前：${selectedBinding}`})
  return (
    <section className="composition-panel" aria-label={mode === 'widgets' ? '小组件区域' : '布局与区域'}>
      {mode === 'all' && <Select label="选择布局" value={currentLayoutValue} options={layoutOptions(catalog, layoutSurface)} disabled={disabled} onChange={props.onLayoutChoice} data-focus="composition-layout" />}
      {mode === 'all' && props.missingCount > 0 && props.layoutResolution === undefined && <p className="composition-warning">当前布局缺失或不适用于此位置，已保留播放、返回与恢复入口。</p>}
      {selectedLayoutRef && (
        <div className="composition-regions">
          <RegionRows
            regions={listedRegions}
            allRegions={props.regions}
            selectedId={activeSelected?.id}
            draft={draft}
            previewDevice={previewDevice}
            previewWindow={previewWindow}
            scope={scope}
            previewSnapshot={previewSnapshot}
            disabled={disabled}
            mode={mode}
            onSelectRegion={props.onSelectRegion}
            canMoveRegion={props.canMoveRegion}
            onMove={props.onMove}
            onRemove={props.onRemove}
          />
          {!buttonRegion && <BindingEditor region={activeSelected} value={selectedBinding} options={optionsForRegion} disabled={disabled} onBind={props.onBind} />}
          <AddRegionControl templates={templateChoices} templateId={templateId} mode={mode} disabled={disabled} onTemplateChange={props.onTemplateChange} onAdd={props.onAdd} />
          {props.onRestoreRegion && <HiddenRegionRows regions={hiddenRegions} disabled={disabled} onRestoreRegion={props.onRestoreRegion} />}
        </div>
      )}
      {!selectedLayoutRef && !props.previewError && <p className="composition-empty">当前显示位置暂时没有可编辑的布局。</p>}
    </section>
  )
}

function numberText(value: VisualLayoutValue | undefined, fallback: DeclaredParam['default']): string {
  if (typeof value === 'number') return Number.isFinite(value) ? String(Number(value.toFixed(9))) : String(fallback)
  return String(fallback)
}

function textValue(value: VisualLayoutValue | undefined, fallback: DeclaredParam['default']): string {
  if (typeof value === 'string') return value
  return String(fallback ?? '')
}

function parseNumberDraft(param: DeclaredParam, raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const next = Number(trimmed)
  if (!Number.isFinite(next)) return undefined
  if (param.min !== undefined && next < param.min) return undefined
  if (param.max !== undefined && next > param.max) return undefined
  if (param.step !== undefined) {
    const quotient = (next - (param.min ?? 0)) / param.step
    if (Math.abs(quotient - Math.round(quotient)) > 1e-9) return undefined
  }
  return next
}

type ParamChangeOptions = {readonly coalesce?: boolean}

function NumberParamControl({
  param,
  value,
  disabled,
  resetKey,
  onChange,
  onGestureStart,
  onGestureEnd
}: Readonly<{
  param: DeclaredParam
  value: VisualLayoutValue | undefined
  disabled: boolean
  resetKey?: unknown
  onChange: (value: VisualLayoutValue | null, options?: ParamChangeOptions) => void
  onGestureStart?: (key: string) => void
  onGestureEnd?: () => void
}>) {
  const inputId = param.inputId
  const current = typeof value === 'number' && Number.isFinite(value) ? value : Number(param.default)
  const displayCurrent = Number.isFinite(current) ? current : undefined
  const [draft, setDraft] = useState<string | undefined>(undefined)
  const lastValueRef = useRef(displayCurrent)
  const lastEmittedRef = useRef<number | undefined>(undefined)
  const resetKeyRef = useRef(resetKey)

  useEffect(() => {
    if (resetKeyRef.current === resetKey) return
    resetKeyRef.current = resetKey
    setDraft(currentDraft => {
      if (currentDraft === undefined) return undefined
      const parsed = parseNumberDraft(param, currentDraft)
      return parsed !== undefined && parsed === displayCurrent ? currentDraft : undefined
    })
  }, [resetKey, param, displayCurrent])

  useEffect(() => {
    if (lastValueRef.current === displayCurrent) return
    lastValueRef.current = displayCurrent
    if (lastEmittedRef.current !== undefined && displayCurrent === lastEmittedRef.current) return
    lastEmittedRef.current = undefined
    setDraft(undefined)
  }, [displayCurrent])

  if (param.min !== undefined && param.max !== undefined) {
    const step = param.step ?? 'any'
    return (
      <div className="composition-number">
        <input
          id={inputId}
          type="range"
          min={param.min}
          max={param.max}
          step={step}
          value={displayCurrent ?? param.min}
          disabled={disabled}
          onPointerDown={() => onGestureStart?.(param.instanceId)}
          onPointerUp={onGestureEnd}
          onPointerCancel={onGestureEnd}
          onBlur={onGestureEnd}
          onChange={event => onChange(Number(event.target.value), {coalesce: true})}
        />
        <output htmlFor={inputId}>{numberText(value, param.default)}</output>
      </div>
    )
  }
  return (
    <div className="composition-number composition-number-input">
      <input
        id={inputId}
        className="composition-text"
        type="number"
        min={param.min}
        max={param.max}
        step={param.step ?? 'any'}
        value={draft ?? (displayCurrent !== undefined ? String(displayCurrent) : '')}
        disabled={disabled}
        onChange={event => {
          const raw = event.target.value
          setDraft(raw)
          const next = parseNumberDraft(param, raw)
          if (next === undefined) return
          lastEmittedRef.current = next
          onChange(next)
        }}
        onBlur={() => {
          lastEmittedRef.current = undefined
          setDraft(undefined)
        }}
      />
      <output htmlFor={inputId}>{numberText(value, param.default)}</output>
    </div>
  )
}

function normalizeColorDraft(param: DeclaredParam, raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (isEditorParamValueCompatible(param, trimmed)) return trimmed
  const bareHex = raw.trim()
  if (/^[0-9a-f]{3}$/i.test(bareHex) || /^[0-9a-f]{6}$/i.test(bareHex)) {
    const prefixed = `#${bareHex}`
    if (isEditorParamValueCompatible(param, prefixed)) return prefixed
  }
  return undefined
}

function ColorParamControl({
  param,
  label,
  value,
  disabled,
  resetKey,
  onChange,
  onGestureStart,
  onGestureEnd
}: Readonly<{
  param: DeclaredParam
  label: string
  value: VisualLayoutValue | undefined
  disabled: boolean
  resetKey?: unknown
  onChange: (value: VisualLayoutValue | null, options?: ParamChangeOptions) => void
  onGestureStart?: (key: string) => void
  onGestureEnd?: () => void
}>) {
  const inputId = param.inputId
  const committed = textValue(value, param.default)
  const [draft, setDraft] = useState<string | undefined>(undefined)
  const lastValueRef = useRef(committed)
  const lastEmittedRef = useRef<string | undefined>(undefined)
  const resetKeyRef = useRef(resetKey)

  useEffect(() => {
    if (resetKeyRef.current === resetKey) return
    resetKeyRef.current = resetKey
    setDraft(currentDraft => {
      if (currentDraft === undefined) return undefined
      const parsed = normalizeColorDraft(param, currentDraft)
      return parsed !== undefined && parsed.toLowerCase() === committed.toLowerCase() ? currentDraft : undefined
    })
  }, [resetKey, param, committed])

  useEffect(() => {
    if (lastValueRef.current === committed) return
    lastValueRef.current = committed
    if (lastEmittedRef.current !== undefined && committed.toLowerCase() === lastEmittedRef.current.toLowerCase()) return
    lastEmittedRef.current = undefined
    setDraft(undefined)
  }, [committed])

  const commitDraft = (raw: string | undefined) => {
    if (raw === undefined) return
    const normalized = normalizeColorDraft(param, raw)
    lastEmittedRef.current = undefined
    setDraft(undefined)
    if (normalized !== undefined && normalized !== committed) {
      onChange(normalized)
    }
  }

  return (
    <div className="composition-color">
      <input
        id={inputId}
        type="color"
        value={hexColorValue(value)}
        disabled={disabled}
        onPointerDown={() => onGestureStart?.(param.instanceId)}
        onPointerUp={onGestureEnd}
        onPointerCancel={onGestureEnd}
        onBlur={onGestureEnd}
        onChange={event => {
          lastEmittedRef.current = undefined
          setDraft(undefined)
          onChange(event.target.value, {coalesce: true})
        }}
      />
      <input
        type="text"
        aria-label={`${label} 颜色值`}
        value={draft ?? committed}
        maxLength={16}
        disabled={disabled}
        onChange={event => {
          const raw = event.target.value
          setDraft(raw)
          const trimmed = raw.trim()
          if (isEditorParamValueCompatible(param, trimmed)) {
            lastEmittedRef.current = trimmed
            onChange(trimmed)
          }
        }}
        onKeyDown={event => {
          if (event.key === 'Enter') {
            commitDraft(draft)
          } else if (event.key === 'Escape') {
            lastEmittedRef.current = undefined
            setDraft(undefined)
          }
        }}
        onBlur={() => commitDraft(draft)}
      />
    </div>
  )
}

function ParamControl({
  param,
  value,
  disabled,
  resetKey,
  onChange,
  onGestureStart,
  onGestureEnd
}: Readonly<{
  param: DeclaredParam
  value: VisualLayoutValue | undefined
  disabled: boolean
  resetKey?: unknown
  onChange: (value: VisualLayoutValue | null, options?: ParamChangeOptions) => void
  onGestureStart?: (key: string) => void
  onGestureEnd?: () => void
}>) {
  const label = param.label ?? param.id
  const inputId = param.inputId
  if (param.type === 'number') return <NumberParamControl param={param} value={value} disabled={disabled} resetKey={resetKey} onChange={onChange} onGestureStart={onGestureStart} onGestureEnd={onGestureEnd} />
  if (param.type === 'color') return <ColorParamControl param={param} label={label} value={value} disabled={disabled} resetKey={resetKey} onChange={onChange} onGestureStart={onGestureStart} onGestureEnd={onGestureEnd} />
  if (param.type === 'boolean') {
    return (
      <span className="composition-switch">
        <input id={inputId} type="checkbox" data-native="" checked={value === true} disabled={disabled} onChange={event => onChange(event.target.checked)} />
        <span className="playback-setting-switch" aria-hidden="true" data-enabled={value === true}>
          <i />
        </span>
      </span>
    )
  }
  if (param.type === 'enum')
    return <Select id={inputId} label={label} value={textValue(value, param.default)} placeholder={value === '' ? '跟随搭配' : undefined} options={(param.values ?? []).map(option => ({value: option, label: param.valueLabels?.[option] ?? option}))} disabled={disabled} onChange={next => onChange(next)} />
  return <input id={inputId} className="composition-text" type="text" maxLength={Math.min(160, param.maxLength ?? 32)} value={textValue(value, param.default)} disabled={disabled} onChange={event => onChange(event.target.value)} />
}

type ParamGroup = {readonly name: string; readonly items: readonly DeclaredParam[]}

function groupDeclaredParams(params: readonly DeclaredParam[]): readonly ParamGroup[] {
  const groups: {name: string; items: DeclaredParam[]}[] = []
  for (const param of params) {
    const name = param.option?.group?.trim() ?? ''
    const last = groups[groups.length - 1]
    if (last && last.name === name) last.items.push(param)
    else groups.push({name, items: [param]})
  }
  return groups
}

function ParamRows({
  params,
  values,
  overridden,
  disabled,
  draftResetKey,
  showSingleGroupHeading,
  onChange,
  onResetParam,
  onGestureStart,
  onGestureEnd
}: Readonly<{
  params: readonly DeclaredParam[]
  values: Readonly<Record<string, VisualLayoutValue | undefined>>
  overridden: Readonly<Record<string, boolean>>
  disabled: boolean
  draftResetKey: string
  showSingleGroupHeading: boolean
  onChange: (param: DeclaredParam, value: VisualLayoutValue | null, options?: ParamChangeOptions) => void
  onResetParam: (param: DeclaredParam) => void
  onGestureStart?: (key: string) => void
  onGestureEnd?: () => void
}>) {
  const groups = useMemo(() => groupDeclaredParams(params), [params])
  const showHeadings = groups.length > 1 || (showSingleGroupHeading && Boolean(groups[0]?.name))
  return (
    <>
      {groups.map((group, groupIndex) => {
        const rows = group.items.map(param => {
          const value = values[param.instanceId] ?? param.default
          const label = param.label ?? param.id
          const isOverridden = overridden[param.instanceId] === true
          return (
            <div key={param.instanceId} className={`composition-param${isOverridden ? ' overridden' : ''}`} data-param-id={param.instanceId} data-param-type={param.type}>
              <div className="composition-param-label">
                <label htmlFor={param.inputId}>{label}</label>
                {isOverridden && (
                  <button type="button" className="ui-btn ui-btn-ghost" aria-label={`重置参数 ${label}`} title="恢复预设值" disabled={disabled} onClick={() => onResetParam(param)}>
                    <RotateCcw size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
              <ParamControl param={param} value={value} disabled={disabled} resetKey={draftResetKey} onChange={(next, options) => onChange(param, next, options)} onGestureStart={onGestureStart} onGestureEnd={onGestureEnd} />
            </div>
          )
        })
        if (!showHeadings || !group.name) {
          return (
            <div key={`${group.name}:${groupIndex}`} className="composition-param-group">
              {rows}
            </div>
          )
        }
        return (
          <div key={`${group.name}:${groupIndex}`} className="composition-param-group" role="group" aria-label={group.name}>
            <h5 className="composition-param-group-title">{group.name}</h5>
            {rows}
          </div>
        )
      })}
    </>
  )
}

export type CompositionParamsPanelProps = {
  readonly params: readonly DeclaredParam[]
  readonly values: Readonly<Record<string, VisualLayoutValue | undefined>>
  readonly overridden: Readonly<Record<string, boolean>>
  readonly title?: string
  readonly disabled?: boolean
  readonly pending?: boolean
  readonly resetKey?: string
  readonly defaultAdvancedOpen?: boolean
  readonly onChange: (param: DeclaredParam, value: VisualLayoutValue | null, options?: ParamChangeOptions) => void
  readonly onRestoreComposition?: () => void
  readonly onGestureStart?: (key: string) => void
  readonly onGestureEnd?: () => void
}

export function CompositionParamsPanel({params, values, overridden, title = '精细参数', disabled = false, pending = false, resetKey = '', defaultAdvancedOpen = false, onChange, onRestoreComposition, onGestureStart, onGestureEnd}: CompositionParamsPanelProps) {
  const [controlReset, setControlReset] = useState(0)
  const [advancedOpen, setAdvancedOpen] = useState(defaultAdvancedOpen)
  const advancedPanelId = useId()
  const panelRef = useRef<HTMLElement>(null)
  const pendingFocusRef = useRef<string | undefined>(undefined)
  const draftResetKey = `${resetKey}|${controlReset}`
  const controlsDisabled = disabled || pending
  const basicParams = useMemo(() => params.filter(param => param.option?.advanced !== true), [params])
  const advancedParams = useMemo(() => params.filter(param => param.option?.advanced === true), [params])
  const advancedOverriddenCount = useMemo(() => advancedParams.filter(param => overridden[param.instanceId] === true).length, [advancedParams, overridden])
  useEffect(() => {
    if (controlReset === 0) return
    const instanceId = pendingFocusRef.current
    if (!instanceId) return
    pendingFocusRef.current = undefined
    const root = panelRef.current
    if (!root) return
    const block = Array.from(root.querySelectorAll<HTMLElement>('.composition-param')).find(item => item.dataset.paramId === instanceId)
    const control = block?.querySelector<HTMLElement>('input:not([disabled]), button[role="combobox"]:not([disabled]), textarea:not([disabled])')
    const fallback = root.querySelector<HTMLElement>('[data-focus="composition-reset-composition"]:not([disabled]), [data-focus="composition-params-more"]')
    ;(control ?? fallback)?.focus({preventScroll: true})
  }, [controlReset])
  const resetParam = (param: DeclaredParam) => {
    pendingFocusRef.current = param.instanceId
    setControlReset(value => value + 1)
    onChange(param, null)
  }
  const moreSummary = advancedOverriddenCount > 0 ? `${advancedParams.length} 项 · ${advancedOverriddenCount} 项已改` : `${advancedParams.length} 项`
  return (
    <section ref={panelRef} className="composition-panel composition-params-panel" aria-label={title} aria-busy={pending || undefined} data-material-role="surface" data-surface="card">
      <div className="composition-panel-head">
        <h4>{title}</h4>
        {onRestoreComposition && (
          <button
            type="button"
            className="ui-btn ui-btn-ghost composition-params-reset"
            aria-label="恢复本搭配的选项与实例覆盖"
            title="清除当前设备或窗口下此搭配的选项与实例覆盖"
            data-focus="composition-reset-composition"
            disabled={controlsDisabled}
            onClick={() => {
              pendingFocusRef.current = undefined
              setControlReset(value => value + 1)
              onRestoreComposition()
            }}
          >
            <RotateCcw size={13} aria-hidden="true" />
            恢复本搭配
          </button>
        )}
      </div>
      {pending && (
        <p className="composition-note" role="status">
          正在加载搭配选项…
        </p>
      )}
      {params.length === 0 && <p className="composition-empty">当前搭配没有声明可调参数。</p>}
      {basicParams.length > 0 && (
        <div className="composition-params">
          <ParamRows params={basicParams} values={values} overridden={overridden} disabled={controlsDisabled} draftResetKey={draftResetKey} showSingleGroupHeading={false} onChange={onChange} onResetParam={resetParam} onGestureStart={onGestureStart} onGestureEnd={onGestureEnd} />
        </div>
      )}
      {advancedParams.length > 0 && (
        <div className="composition-params-more-section">
          <button type="button" className={`ui-btn ui-btn-ghost composition-params-more${advancedOpen ? ' open' : ''}`} aria-expanded={advancedOpen} aria-controls={advancedPanelId} data-focus="composition-params-more" onClick={() => setAdvancedOpen(open => !open)}>
            <span className="composition-params-more-label">更多选项</span>
            <span className="composition-params-more-meta">{moreSummary}</span>
            <span className="composition-params-more-chevron" aria-hidden="true">
              {advancedOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            </span>
          </button>
          {advancedOpen && (
            <div id={advancedPanelId} className="composition-params composition-params-more-body">
              <ParamRows params={advancedParams} values={values} overridden={overridden} disabled={controlsDisabled} draftResetKey={draftResetKey} showSingleGroupHeading onChange={onChange} onResetParam={resetParam} onGestureStart={onGestureStart} onGestureEnd={onGestureEnd} />
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export function CompositionDiffPanel({diffs}: Readonly<{diffs: readonly CompositionDiffItem[]}>) {
  return (
    <section className="composition-panel composition-diff-panel" aria-label="预览差异" data-material-role="surface" data-surface="card">
      <h4>预览差异</h4>
      {diffs.length === 0 ? (
        <p className="composition-empty">与已应用的搭配一致。</p>
      ) : (
        <ul className="composition-diff">
          {diffs.map(item => (
            <li key={diffItemKey(item)}>
              <span className="composition-diff-kind">{diffKindLabel(item.kind)}</span>
              <strong>{diffTargetLabel(item)}</strong>
              <span className="composition-diff-change">
                <del>{item.before}</del>
                <ins>{item.after}</ins>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function ImportDiffList({diffs, declaredParams}: Readonly<{diffs: readonly CompositionDiffItem[]; declaredParams: Readonly<Record<string, string>>}>) {
  return (
    <DialogScrollRegion label="将产生的更改" className="composition-import-diffs">
      <ul className="composition-diff">
        {diffs.map((item, index) => (
          <li key={diffItemKey(item)}>
            <span className="composition-diff-kind">
              {diffKindLabel(item.kind)} · {importDiffScopeLabel(item)}
            </span>
            <strong>{importDiffTargetLabel(item, declaredParams, index + 1)}</strong>
            <span className="composition-diff-change">
              <del>{importDiffValueLabel(item, item.before)}</del>
              <ins>{importDiffValueLabel(item, item.after)}</ins>
            </span>
          </li>
        ))}
      </ul>
    </DialogScrollRegion>
  )
}

export function CompositionImportDialog({flow}: Readonly<{flow: CompositionImportFlow}>) {
  const candidate = flow.candidate
  const previewRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (candidate) previewRef.current?.focus({preventScroll: true})
  }, [candidate])
  const declaredParams = useMemo(() => {
    const snapshot = candidate?.prepared?.snapshot
    const labels: Record<string, string> = {}
    if (!snapshot) return labels
    for (const option of visualActivePresetOptions(snapshot)) {
      if (option.label && !Object.prototype.hasOwnProperty.call(labels, option.id)) labels[option.id] = option.label
    }
    for (const param of collectDeclaredParams(snapshot)) {
      if (param.label && !Object.prototype.hasOwnProperty.call(labels, param.id)) labels[param.id] = param.label
    }
    return labels
  }, [candidate])
  const target = candidate?.target
  const readOnly = Boolean(flow.readOnly)
  return (
    <SharedDialog trusted title="导入搭配" className="composition-import-dialog" mobileSheet initialFocus={panel => panel.querySelector<HTMLElement>('textarea') ?? panel.querySelector<HTMLElement>('.composition-import-actions button') ?? panel.querySelector<HTMLElement>('button')} onClose={flow.close}>
      <div className="composition-import">
        <p className="composition-import-note">导入只读取公开贡献引用、允许的外观参数和布局树；不会带入账号、缓存、路径或权限。缺少依赖时会列出缺项，其余部分可继续使用。</p>
        <label className="composition-file">
          <span>选择 JSON 文件</span>
          <input
            type="file"
            disabled={flow.busy && Boolean(candidate)}
            accept=".json,application/json"
            onChange={event => {
              void flow.handleFile(event.target.files?.[0])
              event.currentTarget.value = ''
            }}
          />
        </label>
        <label className="composition-import-field">
          <span>粘贴搭配 JSON</span>
          <textarea disabled={flow.busy && Boolean(candidate)} aria-label="导入搭配 JSON 内容" value={flow.text} rows={8} spellCheck={false} onChange={event => flow.setText(event.target.value)} placeholder='{"kind":"bilimusic.composition","schema":1,...}' />
        </label>
        <div className="composition-import-actions">
          <button type="button" className="ui-btn ui-btn-secondary" onClick={() => void flow.parse()} disabled={flow.busy || !flow.text.trim()}>
            {flow.busy ? '解析中…' : '解析并检查依赖'}
          </button>
        </div>
        {readOnly && (
          <p className="composition-import-readonly" role="status">
            当前为跨端只读预览，无法导入或保存。
          </p>
        )}
        {flow.error && (
          <p className="composition-import-error" role="alert">
            {flow.error}
          </p>
        )}
        {candidate && (
          <div ref={previewRef} className="composition-import-preview" role="region" aria-label="导入确认结果" tabIndex={-1}>
            <div className="composition-import-summary" role="status">
              <p className="composition-import-device">
                当前设备：<strong>{importDeviceLabel(target?.device ?? '', target?.window)}</strong>
              </p>
              <strong>{candidate.missing.length ? `发现 ${candidate.missing.length} 个缺项` : '所有引用都可用'}</strong>
            </div>
            {candidate.warnings.map(warning => (
              <p key={warning}>{warning}</p>
            ))}
            {candidate.missing.length > 0 && (
              <div className="composition-import-missing">
                <p className="composition-import-fallback">以下引用缺失，应用时对应项将回退到内置内容：</p>
                <ul>
                  {candidate.missing.map(item => (
                    <li key={`${item.target}:${item.reason}`}>
                      <span>{item.target}</span>
                      {item.reference && <small>{item.reference}</small>}
                      <em>{REASON_LABELS[item.reason] ?? item.reason}</em>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <section className="composition-import-diff-panel" aria-label="导入差异">
              <h4>将产生的更改</h4>
              {candidate.diffs.length === 0 ? <p className="composition-empty">无差异：导入内容与当前设备已有搭配一致，没有需要应用的更改。</p> : <ImportDiffList diffs={candidate.diffs} declaredParams={declaredParams} />}
            </section>
            <div className="composition-import-actions">
              <button type="button" className="ui-btn ui-btn-ghost" disabled={flow.busy} onClick={flow.close}>
                取消
              </button>
              <button type="button" className="ui-btn ui-btn-primary" disabled={flow.busy || readOnly || candidate.diffs.length === 0} onClick={() => void flow.confirm()}>
                应用可用部分
              </button>
            </div>
          </div>
        )}
      </div>
    </SharedDialog>
  )
}
