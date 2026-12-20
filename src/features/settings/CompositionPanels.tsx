import {ArrowDown, ArrowUp, Plus, RotateCcw, Trash2} from '../../shared/icons'
import {Select} from '../../shared/Select'
import {SharedDialog} from '../../shared/SharedDialog'
import {VISUAL_LAYOUT_REGION_TEMPLATES, collectLayoutRegions, resolveVisualLayout, type VisualCatalogListing, type VisualCompositionState, type VisualLayoutRegionTemplate, type VisualLayoutValue, type VisualSelectionSnapshot} from '../visual/index'
import type {CompositionImportFlow} from './useCompositionEditor'
import {REASON_LABELS, bindingLabel, bindingOptions, choiceValueFromDraft, diffItemKey, diffKindLabel, diffTargetLabel, hexColorValue, layoutOptions, type CompositionDiffItem, type DeclaredParam, type Scope} from './compositionEditorData'

type LayoutRegion = ReturnType<typeof collectLayoutRegions>[number]

export type CompositionLayoutPanelProps = {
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
  readonly onLayoutChoice: (value: string) => void
  readonly onSelectRegion: (id: string) => void
  readonly onMove: (id: string, direction: -1 | 1) => void
  readonly onRemove: (id: string) => void
  readonly onAdd: () => void
  readonly onTemplateChange: (id: string) => void
  readonly onBind: (id: string, value: string) => void
}

function regionBindingLabel(choice: string, entry: ReturnType<typeof resolveVisualLayout> extends infer _T ? VisualSelectionSnapshot['byTarget'][string] | undefined : never): string {
  const effective = entry?.title ?? entry?.reference ?? entry?.hostControl
  return bindingLabel(choice, effective)
}

export function CompositionLayoutPanel(props: CompositionLayoutPanelProps) {
  const {draft, catalog, layoutTarget, layoutSurface, layoutResolution, previewSnapshot, previewDevice, previewWindow, previewError, scope, regions, selected, selectedLayoutRef, missingCount, templateId, templates = VISUAL_LAYOUT_REGION_TEMPLATES} = props
  const currentLayoutValue = choiceValueFromDraft(draft.intents, layoutTarget, scope, previewDevice, previewWindow)
  const selectedBinding = selected ? choiceValueFromDraft(draft.intents, `region:${selected.id}`, scope, previewDevice, previewWindow) : '__inherit'
  const optionsForRegion = selected ? bindingOptions(selected, catalog, layoutSurface) : []
  if (selected && !optionsForRegion.some(option => option.value === selectedBinding)) optionsForRegion.push({value: selectedBinding, label: `当前：${selectedBinding}`})
  return (
    <section className="composition-panel" aria-label="布局与区域">
      <h4>布局与区域</h4>
      <Select label="选择布局" value={currentLayoutValue} options={layoutOptions(catalog, layoutSurface)} onChange={props.onLayoutChoice} />
      {missingCount > 0 && layoutResolution === undefined && <p className="composition-warning">当前布局缺失或不适用于此表面，已保留播放、返回与恢复入口。</p>}
      {selectedLayoutRef && (
        <div className="composition-regions">
          <div className="composition-region-list" role="list" aria-label="布局区域">
            {regions.map((region, index) => {
              const current = selected?.id === region.id
              const choice = choiceValueFromDraft(draft.intents, `region:${region.id}`, scope, previewDevice, previewWindow)
              const entry = previewSnapshot?.byTarget[`region:${region.id}`]
              const reason = entry?.kind === 'builtin' ? entry.reason : undefined
              return (
                <div key={region.id} className={`composition-region${current ? ' selected' : ''}`} role="listitem" data-region-id={region.id}>
                  <button type="button" className="composition-region-main" aria-pressed={current} onClick={() => props.onSelectRegion(region.id)}>
                    <span className="composition-region-name">{region.id}</span>
                    <small>{regionBindingLabel(choice, entry)}</small>
                    {reason && <em>{REASON_LABELS[reason] ?? reason}</em>}
                  </button>
                  <div className="composition-region-tools">
                    <button type="button" className="ui-btn ui-btn-ghost" aria-label={`上移 ${region.id}`} disabled={index === 0} onClick={() => props.onMove(region.id, -1)}>
                      <ArrowUp size={14} aria-hidden="true" />
                    </button>
                    <button type="button" className="ui-btn ui-btn-ghost" aria-label={`下移 ${region.id}`} disabled={index === regions.length - 1} onClick={() => props.onMove(region.id, 1)}>
                      <ArrowDown size={14} aria-hidden="true" />
                    </button>
                    <button type="button" className="ui-btn ui-btn-ghost" aria-label={`移除 ${region.id}`} title={region.requiredAction ? '宿主保护必需动作，不能移除' : '移除区域'} disabled={Boolean(region.requiredAction)} onClick={() => props.onRemove(region.id)}>
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              )
            })}
            {!regions.length && <p className="composition-empty">这个布局没有开放区域。</p>}
          </div>
          {selected && (
            <div className="composition-binding">
              <span className="composition-selected-label">正在编辑 {selected.id}</span>
              <Select label={`${selected.id} 的绑定`} value={selectedBinding} options={optionsForRegion} disabled={Boolean(selected.requiredAction)} onChange={value => props.onBind(selected.id, value)} />
              {selected.requiredAction && <small>宿主保护：{selected.requiredAction} 始终可用。</small>}
            </div>
          )}
          <div className="composition-add">
            <Select label="选择要添加的区域" value={templateId} options={templates.map(template => ({value: template.id, label: `${template.label} · ${template.description}`}))} onChange={props.onTemplateChange} />
            <button type="button" className="ui-btn ui-btn-secondary" onClick={props.onAdd} aria-label="添加所选区域">
              <Plus size={15} aria-hidden="true" />
              添加区域
            </button>
          </div>
        </div>
      )}
      {!selectedLayoutRef && !previewError && <p className="composition-empty">当前是内置布局。选择外部布局后可在此按区域增删、排序和换装。</p>}
    </section>
  )
}

function numberText(value: VisualLayoutValue | undefined, fallback: DeclaredParam['default']): string {
  if (typeof value === 'number') return String(Number(value.toFixed(2)))
  return String(fallback)
}

function textValue(value: VisualLayoutValue | undefined, fallback: DeclaredParam['default']): string {
  if (typeof value === 'string') return value
  return String(fallback ?? '')
}

function ParamControl({param, value, onChange}: Readonly<{param: DeclaredParam; value: VisualLayoutValue | undefined; onChange: (value: VisualLayoutValue | null) => void}>) {
  const label = param.label ?? param.id
  if (param.type === 'number') {
    const min = param.min ?? 0
    const max = param.max ?? 1
    const step = param.step ?? 0.01
    return (
      <div className="composition-number">
        <input id={`composition-param-${param.id}`} type="range" min={min} max={max} step={step} value={typeof value === 'number' ? value : Number(param.default)} onChange={event => onChange(Number(event.target.value))} />
        <output htmlFor={`composition-param-${param.id}`}>{numberText(value, param.default)}</output>
      </div>
    )
  }
  if (param.type === 'color') {
    return (
      <div className="composition-color">
        <input id={`composition-param-${param.id}`} type="color" value={hexColorValue(value)} onChange={event => onChange(event.target.value)} />
        <input
          type="text"
          aria-label={`${label} 颜色值`}
          value={textValue(value, param.default)}
          maxLength={16}
          onChange={event => {
            const next = event.target.value.trim()
            if (/^#[\da-fA-F]{3,8}$/.test(next)) onChange(next)
          }}
        />
      </div>
    )
  }
  if (param.type === 'boolean') {
    return (
      <label className="composition-switch">
        <input id={`composition-param-${param.id}`} type="checkbox" checked={value === true} onChange={event => onChange(event.target.checked)} />
        <span>{value === true ? '开启' : '关闭'}</span>
      </label>
    )
  }
  if (param.type === 'enum') return <Select label={label} value={textValue(value, param.default)} options={(param.values ?? []).map(option => ({value: option, label: option}))} onChange={next => onChange(next)} />
  return <input id={`composition-param-${param.id}`} className="composition-text" type="text" maxLength={32} value={textValue(value, param.default)} onChange={event => onChange(event.target.value)} />
}

export type CompositionParamsPanelProps = {
  readonly params: readonly DeclaredParam[]
  readonly effectiveParams: Readonly<Record<string, VisualLayoutValue>>
  readonly overrides: Readonly<Record<string, VisualLayoutValue>>
  readonly onChange: (key: string, value: VisualLayoutValue | null) => void
}

export function CompositionParamsPanel({params, effectiveParams, overrides, onChange}: CompositionParamsPanelProps) {
  return (
    <section className="composition-panel" aria-label="外观参数">
      <h4>外观参数</h4>
      {params.length === 0 && <p className="composition-empty">当前搭配没有声明可调参数。</p>}
      <div className="composition-params">
        {params.map(param => {
          const value = effectiveParams[param.id] ?? param.default
          const label = param.label ?? param.id
          const overridden = Object.prototype.hasOwnProperty.call(overrides, param.id)
          return (
            <div key={param.id} className={`composition-param${overridden ? ' overridden' : ''}`}>
              <div className="composition-param-label">
                <label htmlFor={`composition-param-${param.id}`}>{label}</label>
                {overridden && (
                  <button type="button" className="ui-btn ui-btn-ghost" aria-label={`重置参数 ${label}`} title="恢复预设值" onClick={() => onChange(param.id, null)}>
                    <RotateCcw size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
              <ParamControl param={param} value={value} onChange={next => onChange(param.id, next)} />
            </div>
          )
        })}
      </div>
    </section>
  )
}

export function CompositionDiffPanel({diffs}: Readonly<{diffs: readonly CompositionDiffItem[]}>) {
  return (
    <section className="composition-panel composition-diff-panel" aria-label="预览差异">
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

export function CompositionImportDialog({flow}: Readonly<{flow: CompositionImportFlow}>) {
  const candidate = flow.candidate
  return (
    <SharedDialog trusted title="导入搭配" className="composition-import-dialog" mobileSheet onClose={flow.close}>
      <div className="composition-import">
        <p className="composition-import-note">导入只读取公开贡献引用、允许的外观参数和布局树；不会带入账号、缓存、路径或权限。缺少依赖时会列出缺项，其余部分可继续使用。</p>
        <label className="composition-file">
          <span>选择 JSON 文件</span>
          <input
            type="file"
            accept=".json,application/json"
            onChange={event => {
              void flow.handleFile(event.target.files?.[0])
              event.currentTarget.value = ''
            }}
          />
        </label>
        <label className="composition-import-field">
          <span>粘贴搭配 JSON</span>
          <textarea aria-label="导入搭配 JSON 内容" value={flow.text} rows={8} spellCheck={false} onChange={event => flow.setText(event.target.value)} placeholder='{"kind":"bilimusic.composition","schema":1,...}' />
        </label>
        <div className="composition-import-actions">
          <button type="button" className="ui-btn ui-btn-secondary" onClick={() => void flow.parse()} disabled={flow.busy || !flow.text.trim()}>
            {flow.busy ? '解析中…' : '解析并检查依赖'}
          </button>
        </div>
        {flow.error && (
          <p className="composition-import-error" role="alert">
            {flow.error}
          </p>
        )}
        {candidate && (
          <div className="composition-import-preview" role="status">
            <strong>{candidate.missing.length ? `发现 ${candidate.missing.length} 个缺项` : '所有引用都可用'}</strong>
            {candidate.warnings.map(warning => (
              <p key={warning}>{warning}</p>
            ))}
            {candidate.missing.length > 0 && (
              <ul>
                {candidate.missing.map(item => (
                  <li key={`${item.target}:${item.reason}`}>
                    <span>{item.target}</span>
                    {item.reference && <small>{item.reference}</small>}
                    <em>{REASON_LABELS[item.reason] ?? item.reason}</em>
                  </li>
                ))}
              </ul>
            )}
            <div className="composition-import-actions">
              <button type="button" className="ui-btn ui-btn-ghost" onClick={flow.close}>
                取消
              </button>
              <button type="button" className="ui-btn ui-btn-primary" onClick={() => void flow.confirm()}>
                应用可用部分
              </button>
            </div>
          </div>
        )}
      </div>
    </SharedDialog>
  )
}
