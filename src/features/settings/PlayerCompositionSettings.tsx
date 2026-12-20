import {ArrowLeft, ArrowRight, Check, Download, Palette, Plus, RotateCcw, X} from '../../shared/icons'
import {Select} from '../../shared/Select'
import {SharedDialog} from '../../shared/SharedDialog'
import {SettingsDisclosure} from './SettingsDisclosure'
import {CompositionPreview} from './CompositionPreview'
import {CompositionDiffPanel, CompositionImportDialog, CompositionLayoutPanel, CompositionParamsPanel} from './CompositionPanels'
import {useCatalogListing, useCompositionEditor} from './useCompositionEditor'
import type {ReactNode} from 'react'
import type {Scope} from './compositionEditorData'
import {DEVICE_CHOICES, LAYOUT_TARGETS, REASON_LABELS, activePresetLabel, footerStatusText, presetSelectOptionsFor, presetSelectValueFor, scopeOptionsFor, stageStatusText, useCompositionSnapshot, useVisualSelection} from './compositionEditorData'

export function PlayerCompositionSettings({large = false}: Readonly<{large?: boolean}>) {
  const snapshot = useVisualSelection()
  const composition = useCompositionSnapshot()
  const {catalog} = useCatalogListing(snapshot.revision)
  const label = activePresetLabel(snapshot, catalog)
  return (
    <SettingsDisclosure className="composition-setting" icon={<Palette aria-hidden="true" />} title="播放搭配" description={`当前 ${label} · 可装配布局、小组件和参数`} summaryFocus={large ? 'settings-composition-disclosure' : undefined}>
      <CompositionEditor />
      {composition.layouts && Object.keys(composition.layouts).length > 0 && <p className="composition-hint">布局覆盖仅保存在本机，不包含账号、路径或授权信息。</p>}
    </SettingsDisclosure>
  )
}

export function CompositionEditorDialog({onClose}: Readonly<{onClose: () => void}>) {
  return (
    <SharedDialog trusted title="搭配编辑器" className="composition-dialog" mobileSheet onClose={onClose}>
      <CompositionEditor onClose={onClose} inDialog />
    </SharedDialog>
  )
}

export function CompositionEditor({onClose, inDialog = false, previewLyrics}: Readonly<{onClose?: () => void; inDialog?: boolean; previewLyrics?: ReactNode}>) {
  const editor = useCompositionEditor()
  const draft = editor.draft
  const presetValue = presetSelectValueFor(draft)
  const presetOptions = presetSelectOptionsFor(editor.catalog, presetValue)
  const scopeOptions = scopeOptionsFor(editor.previewDevice)
  const canApply = editor.applying || editor.diffs.length === 0
  return (
    <section className={`composition-editor${inDialog ? ' composition-editor-dialog' : ''}`} aria-label="搭配编辑器">
      <header className="composition-header">
        <div className="composition-heading">
          <h3>搭配编辑器</h3>
          <p>选一套预设，再按区域换装、排序或调参数。应用前只预览差异，不中断播放。</p>
        </div>
        <div className="composition-header-actions">
          <button type="button" className="ui-btn ui-btn-ghost" onClick={editor.undo} disabled={!editor.past.length} aria-label="撤销上一步搭配修改">
            <ArrowLeft size={15} aria-hidden="true" />
            撤销
          </button>
          <button type="button" className="ui-btn ui-btn-ghost" onClick={editor.redo} disabled={!editor.future.length} aria-label="重做下一步搭配修改">
            重做
            <ArrowRight size={15} aria-hidden="true" />
          </button>
          <button type="button" className="ui-btn ui-btn-ghost" onClick={editor.exportDraft} aria-label="导出当前搭配 JSON">
            <Download size={15} aria-hidden="true" />
            导出
          </button>
          <button type="button" className="ui-btn ui-btn-ghost" onClick={() => editor.importFlow.setOpen(true)} aria-label="导入搭配 JSON">
            <Plus size={15} aria-hidden="true" />
            导入
          </button>
          {onClose && (
            <button type="button" className="ui-btn ui-btn-ghost composition-close" onClick={onClose} aria-label="关闭搭配编辑器">
              <X size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>

      <div className="composition-workspace">
        <section className="composition-stage" aria-label="实时预览">
          <div className="composition-stage-bar">
            <div>
              <strong>实时预览</strong>
              <small>{stageStatusText(editor.preparing, editor.previewError)}</small>
            </div>
            <div className="composition-device-tabs" role="tablist" aria-label="预览设备">
              {DEVICE_CHOICES.map(choice => (
                <button key={choice.value} type="button" role="tab" aria-selected={editor.previewDevice === choice.value} className={editor.previewDevice === choice.value ? 'selected' : undefined} data-focus={`composition-device:${choice.value}`} onClick={() => editor.setPreviewDevice(choice.value)}>
                  {choice.label.split(' · ')[0]}
                </button>
              ))}
            </div>
          </div>
          {editor.previewSnapshot ? <CompositionPreview snapshot={editor.previewSnapshot} state={draft} device={editor.previewDevice} catalog={editor.catalog} target={editor.layoutTarget} lyrics={previewLyrics} /> : <div className="composition-preview-empty">还没有可用的视觉文档</div>}
          {editor.missing.length > 0 && (
            <div className="composition-missing" role="status">
              <strong>缺少依赖，已自动回退</strong>
              <ul>
                {editor.missing.map(item => (
                  <li key={`${item.target}:${item.reason}`}>
                    <span>{item.target}</span>
                    {item.reference && <small>{item.reference}</small>}
                    <em>{REASON_LABELS[item.reason] ?? item.reason}</em>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>

        <div className="composition-inspector">
          <section className="composition-panel" aria-label="预设与保存范围">
            <h4>预设</h4>
            <Select label="选择搭配预设" value={presetValue} options={presetOptions} onChange={editor.selectPreset} />
            <div className="composition-field-pair">
              <div className="composition-field">
                <span>保存范围</span>
                <Select label="选择保存范围" value={editor.scope} options={scopeOptions} onChange={value => editor.setScope(value as Scope)} />
              </div>
              <div className="composition-field">
                <span>布局表面</span>
                <Select label="选择布局表面" value={editor.layoutTarget} options={LAYOUT_TARGETS} onChange={editor.changeLayoutTarget} />
              </div>
            </div>
          </section>

          <CompositionLayoutPanel
            draft={draft}
            catalog={editor.catalog}
            layoutTarget={editor.layoutTarget}
            layoutSurface={editor.layoutSurface}
            layoutResolution={editor.layoutResolution}
            previewSnapshot={editor.previewSnapshot}
            previewDevice={editor.previewDevice}
            previewWindow={editor.previewWindow}
            previewError={editor.previewError}
            scope={editor.scope}
            regions={editor.regions}
            selected={editor.selected}
            selectedLayoutRef={editor.selectedLayoutRef}
            missingCount={editor.missing.length}
            templateId={editor.templateId}
            templates={editor.regionTemplates}
            onLayoutChoice={editor.setLayoutChoice}
            onSelectRegion={editor.setSelectedRegion}
            onMove={editor.moveRegion}
            onRemove={editor.removeRegion}
            onAdd={editor.addRegion}
            onTemplateChange={editor.setTemplateId}
            onBind={editor.setBinding}
          />

          <CompositionParamsPanel params={editor.declaredParams} effectiveParams={editor.effectiveParams} overrides={editor.scopeParams} onChange={editor.changeParam} />
          <CompositionDiffPanel diffs={editor.diffs} />

          <footer className="composition-footer">
            <div className="composition-footer-status" role="status">
              {footerStatusText(editor.applying, editor.notice, editor.catalogError)}
            </div>
            <div className="composition-footer-actions">
              <button type="button" className="ui-btn ui-btn-ghost" onClick={() => void editor.resetDefaults()} disabled={editor.applying} aria-label="恢复默认内置搭配">
                <RotateCcw size={15} aria-hidden="true" />
                恢复默认
              </button>
              <button type="button" className="ui-btn ui-btn-secondary" onClick={editor.discardDraft} disabled={canApply}>
                放弃更改
              </button>
              <button type="button" className="ui-btn ui-btn-primary" onClick={() => void editor.applyDraft()} disabled={canApply} aria-label="应用搭配更改">
                <Check size={16} aria-hidden="true" />
                {editor.applying ? '应用中…' : '应用更改'}
              </button>
            </div>
          </footer>
        </div>
      </div>

      {editor.importFlow.open && <CompositionImportDialog flow={editor.importFlow} />}
    </section>
  )
}
