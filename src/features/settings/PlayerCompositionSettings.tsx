import {useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode} from 'react'
import {ArrowLeft, Check, ChevronDown, ChevronLeft, ChevronRight, Columns2, Layers, Palette, Shapes, SlidersHorizontal, Type} from '../../shared/icons'
import {Select} from '../../shared/Select'
import {SharedDialog} from '../../shared/SharedDialog'
import {CompositionPreview} from './CompositionPreview'
import {CompositionImportDialog, CompositionLayoutPanel} from './CompositionPanels'
import {CompositionButtonBindingsPanel} from './CompositionButtonBindingsPanel'
import {CompositionAdvancedPanel, CompositionCloseButton, CompositionExitConfirm, CompositionLyricsPanel, CompositionMoreMenu, CompositionPickerPanel, CompositionPresetBar} from './CompositionEditorPanels'
import {isWidgetRegion, isWidgetTemplate} from './compositionPanelHelpers'
import {useCatalogListing, useCompositionEditor} from './useCompositionEditor'
import {
  DEVICE_CHOICES,
  REASON_LABELS,
  activePresetLabel,
  availablePresetChoicesFor,
  inheritedPresetChoiceFor,
  presetSelectOptionsFor,
  presetSelectValueFor,
  scopeOptionsFor,
  summarizeCompositionWork,
  unavailablePresetReasonFor,
  useCompositionSnapshot,
  useVisualSelection,
  type CompositionPresetChoice
} from './compositionEditorData'
import {VISUAL_LYRIC_SCALE_PARAM, collectLayoutRegions, visualActiveCompositionRef, visualCompositionState, type VisualCatalogListing, type VisualSelectionSnapshot} from '../visual/index'
import '../../styles/composition-editor.css'

export type CompositionEditorMode = 'select' | 'buttons' | 'advanced'
type CompositionPanelId = 'layout' | 'lyrics' | 'widgets' | 'advanced'
type CompositionEditorModel = ReturnType<typeof useCompositionEditor>
type CompositionRegion = ReturnType<typeof collectLayoutRegions>[number]

function useSplitLayout(container: {readonly current: HTMLElement | null}) {
  const [split, setSplit] = useState(() => (typeof window === 'undefined' ? true : window.innerWidth >= 760))
  useLayoutEffect(() => {
    const node = container.current
    if (!node) return
    const measure = (width: number) => setSplit(width >= 680)
    const rect = node.getBoundingClientRect()
    if (rect.width > 0) measure(rect.width)
    else if (typeof window !== 'undefined') measure(window.innerWidth)
    if (typeof ResizeObserver === 'undefined') {
      const handleResize = () => measure(node.getBoundingClientRect().width || (typeof window === 'undefined' ? 0 : window.innerWidth))
      window.addEventListener('resize', handleResize)
      return () => window.removeEventListener('resize', handleResize)
    }
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width ?? node.getBoundingClientRect().width
      measure(width || (typeof window === 'undefined' ? 0 : window.innerWidth))
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [container])
  return split
}

function px(value: string) {
  return Number.parseFloat(value) || 0
}

function rowGap(style: CSSStyleDeclaration) {
  return px(style.rowGap || '0')
}

function boxGap(first: Element | null | undefined, second: Element | null | undefined) {
  if (!first || !second) return 0
  const a = first.getBoundingClientRect()
  const b = second.getBoundingClientRect()
  return Math.max(0, b.top - a.bottom)
}

function previewHeightCap(device: string, target: string, narrow: boolean) {
  let cap = 460
  if (target === 'mini-player') cap = 304
  else if (target === 'floating-lyrics') cap = 220
  else if (device === 'phone') cap = 380
  else if (device === 'tablet') cap = narrow ? 400 : 500
  else if (device === 'desktop' || device === 'car') cap = narrow ? 340 : 440
  else if (device === 'floating') cap = narrow ? 340 : 380
  if (typeof window !== 'undefined' && window.innerHeight > 0 && window.innerHeight <= 520 && target !== 'floating-lyrics') return Math.min(cap, 280)
  return cap
}

function pickerReserve(picker: HTMLElement) {
  const status = picker.querySelector<HTMLElement>('.composition-picker-status')
  const sectionHead = picker.querySelector<HTMLElement>('.composition-picker-section-head')
  const choiceGrid = picker.querySelector<HTMLElement>('.composition-choice-grid')
  const paramsPanel = picker.querySelector<HTMLElement>('.composition-params-panel')
  const paramsHead = paramsPanel?.querySelector<HTMLElement>('.composition-panel-head')
  const firstParam = paramsPanel?.querySelector<HTMLElement>('.composition-param')
  const gap = rowGap(getComputedStyle(picker)) || 8
  let total = 0
  if (status) total += status.getBoundingClientRect().height
  if (sectionHead) total += sectionHead.getBoundingClientRect().height
  if (choiceGrid) total += Math.min(choiceGrid.getBoundingClientRect().height, 148)
  if (paramsPanel) {
    total += gap
    if (paramsHead) total += paramsHead.getBoundingClientRect().height
    if (firstParam) total += firstParam.getBoundingClientRect().height
  }
  if (status && choiceGrid) total += gap
  return total
}

function categoryReserve(inspector: HTMLElement) {
  const sections = Array.from(inspector.querySelectorAll<HTMLElement>('.composition-category-section'))
  const gap = sections.length > 1 ? boxGap(sections[0], sections[1]) || rowGap(getComputedStyle(inspector)) : 0
  let headers = 0
  for (const section of sections) {
    const button = section.querySelector<HTMLElement>('.composition-category')
    if (!button) continue
    const style = getComputedStyle(section)
    headers += button.getBoundingClientRect().height + px(style.borderTopWidth) + px(style.borderBottomWidth)
  }
  return headers + Math.max(0, sections.length - 1) * gap
}

function stageExtraHeight(stage: HTMLElement) {
  const extras = Array.from(stage.children).filter(child => !child.matches('.composition-preview-frame'))
  if (!extras.length) return 0
  const frame = stage.querySelector<HTMLElement>('.composition-preview-frame')
  const frameRect = frame?.getBoundingClientRect()
  let gap = 0
  for (const extra of extras) {
    const rect = extra.getBoundingClientRect()
    if (frameRect && rect.bottom <= frameRect.top) gap = Math.max(gap, frameRect.top - rect.bottom)
    else if (frameRect && rect.top >= frameRect.bottom) gap = Math.max(gap, rect.top - frameRect.bottom)
  }
  if (!gap) gap = rowGap(getComputedStyle(stage))
  return extras.reduce((total, child) => total + child.getBoundingClientRect().height, 0) + extras.length * gap
}

function mainContentGap(stage: HTMLElement | null, presets: HTMLElement | null, main: HTMLElement | null) {
  if (!stage || !presets) return 0
  const measured = boxGap(stage, presets)
  if (measured) return measured
  return main ? rowGap(getComputedStyle(main)) : 0
}

function workspaceRowGap(split: boolean, main: HTMLElement | null, inspector: HTMLElement | null, workspaceStyle: CSSStyleDeclaration) {
  if (split) return 0
  return boxGap(main, inspector) || rowGap(workspaceStyle)
}

function computePreviewHeight(root: HTMLElement) {
  const workspace = root.querySelector<HTMLElement>('.composition-workspace')
  if (!workspace) return undefined
  const workspaceStyle = getComputedStyle(workspace)
  const innerHeight = workspace.clientHeight - px(workspaceStyle.paddingTop) - px(workspaceStyle.paddingBottom)
  if (innerHeight <= 0) return undefined
  const frame = root.querySelector<HTMLElement>('.composition-preview-frame')
  const stage = root.querySelector<HTMLElement>('.composition-stage')
  const presets = root.querySelector<HTMLElement>('.composition-presets')
  const presetsHeight = presets ? presets.getBoundingClientRect().height : 0
  const main = root.querySelector<HTMLElement>('.composition-main')
  const inspector = root.querySelector<HTMLElement>('.composition-inspector')
  const picker = root.querySelector<HTMLElement>('.composition-picker')
  const buttonsPanel = root.querySelector<HTMLElement>('.composition-buttons-panel')
  const split = root.dataset.compositionLayout === 'split'
  const mainGap = mainContentGap(stage, presets, main)
  const workspaceGap = workspaceRowGap(split, main, inspector ?? picker ?? buttonsPanel, workspaceStyle)
  let inspectorReserve = 0
  if (!split) {
    if (inspector) inspectorReserve = categoryReserve(inspector)
    else if (picker) inspectorReserve = Math.min(pickerReserve(picker), Math.round(innerHeight * 0.48))
    else if (buttonsPanel) inspectorReserve = Math.round(innerHeight * 0.52)
  }
  const extrasHeight = stage ? stageExtraHeight(stage) : 0
  const narrow = typeof window !== 'undefined' && window.innerWidth <= 640
  const cap = previewHeightCap(frame?.dataset.previewDevice || 'desktop', frame?.dataset.previewTarget || 'player', narrow)
  const fitLimit = innerHeight - presetsHeight - mainGap - extrasHeight
  let desiredMin = 180
  if (split) desiredMin = 200
  else if (buttonsPanel) desiredMin = 120
  const minimum = Math.max(80, Math.min(desiredMin, fitLimit))
  const available = fitLimit - workspaceGap - inspectorReserve
  return Math.round(Math.max(minimum, Math.min(cap, available)))
}

function useEditorPreviewHeight(container: {readonly current: HTMLElement | null}, signature: string) {
  useLayoutEffect(() => {
    const root = container.current
    if (!root) return
    const update = () => {
      const height = computePreviewHeight(root)
      if (height !== undefined) root.style.setProperty('--composition-preview-height', `${height}px`)
    }
    update()
    if (typeof ResizeObserver === 'undefined') {
      if (typeof window === 'undefined') return
      window.addEventListener('resize', update)
      return () => window.removeEventListener('resize', update)
    }
    const observer = new ResizeObserver(update)
    const observed = [root, root.querySelector('.composition-workspace'), root.querySelector('.composition-inspector'), root.querySelector('.composition-picker'), root.querySelector('.composition-buttons-panel'), root.querySelector('.composition-presets')]
    for (const node of observed) if (node) observer.observe(node)
    return () => observer.disconnect()
  }, [container, signature])
}

function useExitConfirmation(onClose: () => void) {
  const [confirming, setConfirming] = useState(false)
  const [closing, setClosing] = useState(false)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])
  useEffect(() => {
    if (closing) onCloseRef.current()
  }, [closing])
  const prompt = () => {
    setClosing(false)
    setConfirming(true)
  }
  const stay = () => setConfirming(false)
  const discard = () => {
    setConfirming(false)
    setClosing(true)
  }
  return {confirming, prompt, stay, discard}
}

function useInitialTarget(initialTarget: string | undefined, changeLayoutTarget: (value: string) => void) {
  const latestChangeLayoutTarget = useRef(changeLayoutTarget)
  useEffect(() => {
    latestChangeLayoutTarget.current = changeLayoutTarget
  })
  useEffect(() => {
    if (initialTarget) latestChangeLayoutTarget.current(initialTarget)
  }, [initialTarget])
}

function useReducedTransparencyLayer() {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(prefers-reduced-transparency: reduce)')
    const apply = () => {
      const layer = document.querySelector<HTMLElement>('.composition-editor-layer')
      if (!layer) return
      if (media.matches) {
        layer.style.setProperty('backdrop-filter', 'none')
        layer.style.setProperty('-webkit-backdrop-filter', 'none')
      } else {
        layer.style.removeProperty('backdrop-filter')
        layer.style.removeProperty('-webkit-backdrop-filter')
      }
    }
    apply()
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', apply)
      return () => media.removeEventListener('change', apply)
    }
    const legacy = media as unknown as {addListener?: (listener: () => void) => void; removeListener?: (listener: () => void) => void}
    legacy.addListener?.(apply)
    return () => legacy.removeListener?.(apply)
  }, [])
}

function findCompositionReturnFocus(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const visible = (node: HTMLElement) => {
    if (!node.isConnected || node.closest('[inert], [hidden], [aria-hidden="true"]')) return false
    const style = getComputedStyle(node)
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
  }
  const selectors = ['[data-focus="settings-composition-edit"]', 'button.composition-setting', '[data-focus="player-composition"]', '[data-focus="visual:customize"]', 'button[aria-label="自定义播放搭配"]', 'button.action-menu-trigger[aria-label="播放设置"]', 'button.action-menu-trigger[aria-label="歌词页面更多操作"]']
  for (const selector of selectors) {
    for (const node of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
      if (visible(node)) return node
    }
  }
  return null
}

function deviceShortName(device: string) {
  return DEVICE_CHOICES.find(choice => choice.value === device)?.label.split(' · ')[0] ?? device
}

function entrySubtitleText(label: string, deviceName: string, hasCustomWork: boolean, hasFallbackReason: boolean) {
  if (hasFallbackReason || !hasCustomWork) return `当前 ${label} · ${deviceName}`
  return `当前 ${label} · 已自定义 · ${deviceName}`
}

export function PlayerCompositionSettings({large = false}: Readonly<{large?: boolean}>) {
  const snapshot = useVisualSelection()
  const composition = useCompositionSnapshot()
  const {catalog} = useCatalogListing(snapshot.revision)
  const [open, setOpen] = useState(false)
  const editButton = useRef<HTMLButtonElement>(null)
  const label = activePresetLabel(snapshot, catalog)
  const deviceName = deviceShortName(snapshot.device)
  const presetEntry = snapshot.byTarget.preset
  const hasFallbackReason = Boolean(presetEntry && presetEntry.kind === 'builtin' && presetEntry.reason)
  const work = useMemo(() => summarizeCompositionWork(visualCompositionState(snapshot.intents, composition), {device: snapshot.device, window: snapshot.window}), [snapshot.intents, composition, snapshot.device, snapshot.window])
  return (
    <>
      <button
        ref={editButton}
        type="button"
        className="settings-card settings-navigation composition-setting"
        data-focus={large ? 'settings-composition-edit' : undefined}
        aria-haspopup="dialog"
        onClick={() => {
          editButton.current?.focus({preventScroll: true})
          setOpen(true)
        }}
      >
        <span className="settings-icon">
          <Columns2 size={20} aria-hidden="true" />
        </span>
        <span>
          <strong>播放搭配</strong>
          <small>{entrySubtitleText(label, deviceName, work.hasCustomWork, hasFallbackReason)}</small>
        </span>
        <ChevronRight size={18} aria-hidden="true" />
      </button>
      {open && <CompositionEditorDialog onClose={() => setOpen(false)} large={large} fallbackFocus={() => editButton.current} />}
    </>
  )
}

export function CompositionEditorDialog({onClose, initialTarget, initialMode = 'select', large = false, fallbackFocus}: Readonly<{onClose: () => void; initialTarget?: string; initialMode?: CompositionEditorMode; large?: boolean; fallbackFocus?: () => HTMLElement | null}>) {
  const [mode, setMode] = useState<CompositionEditorMode>(initialMode)
  const editor = useCompositionEditor({buttonBindingsActive: mode !== 'select'})
  const dirty = editor.diffs.length > 0
  const exit = useExitConfirmation(() => {
    editor.discardDraft()
    onClose()
  })
  useReducedTransparencyLayer()
  const canClose = () => {
    if (!dirty) return true
    exit.prompt()
    return false
  }
  return (
    <>
      <SharedDialog trusted title="搭配编辑器" className={`composition-dialog${large ? ' composition-dialog-large' : ''}`} presentation="dialog" layerClassName="composition-editor-layer" canClose={canClose} fallbackFocus={fallbackFocus ?? findCompositionReturnFocus} onClose={onClose}>
        <CompositionEditorView editor={editor} inDialog large={large} initialTarget={initialTarget} mode={mode} onModeChange={setMode} />
      </SharedDialog>
      {exit.confirming && <CompositionExitConfirm count={editor.diffs.length} onStay={exit.stay} onDiscard={exit.discard} />}
    </>
  )
}

export function CompositionEditor({onClose, inDialog = false, previewLyrics, initialTarget, initialMode = 'advanced', large = false}: Readonly<{onClose?: () => void; inDialog?: boolean; previewLyrics?: ReactNode; initialTarget?: string; initialMode?: CompositionEditorMode; large?: boolean}>) {
  const [mode, setMode] = useState<CompositionEditorMode>(initialMode)
  const editor = useCompositionEditor({buttonBindingsActive: mode !== 'select'})
  const dirty = editor.diffs.length > 0
  const exit = useExitConfirmation(() => onClose?.())
  const requestClose = () => {
    if (dirty) exit.prompt()
    else onClose?.()
  }
  return (
    <>
      <CompositionEditorView editor={editor} inDialog={inDialog} large={large} initialTarget={initialTarget} mode={mode} onModeChange={setMode} previewLyrics={previewLyrics} onRequestClose={onClose && !inDialog ? requestClose : undefined} />
      {exit.confirming && <CompositionExitConfirm count={editor.diffs.length} onStay={exit.stay} onDiscard={exit.discard} />}
    </>
  )
}

type CompositionCategory = {readonly id: CompositionPanelId; readonly label: string; readonly summary: string; readonly icon: ReactNode}

function previewFitSignature(split: boolean, mode: CompositionEditorMode, editor: CompositionEditorModel, locked: boolean) {
  const parts = [split ? 'split' : 'single', mode, editor.previewDevice, editor.layoutTarget, editor.previewSnapshot ? 'ready' : 'pending', editor.notice, editor.catalogError]
  if (editor.applying) parts.push('applying')
  if (editor.preparing) parts.push('preparing')
  if (editor.previewError) parts.push('error')
  if (locked) parts.push('locked')
  parts.push(String(editor.missing.length), editor.diffs.length > 0 ? 'dirty' : 'clean')
  return parts.join(':')
}

function pickerCurrentLabel(
  presetValue: string,
  availableChoices: readonly CompositionPresetChoice[],
  inheritedChoice: {readonly value: string; readonly label: string} | undefined,
  unavailableReason: string | undefined,
  previewSnapshot: VisualSelectionSnapshot | undefined,
  catalog: VisualCatalogListing | undefined
): string {
  if (presetValue === '__builtin') return '内置播放器'
  if (presetValue === '__inherit') {
    if (inheritedChoice) return inheritedChoice.label.replace(/^跟随全局 · /, '')
    return '内置播放器'
  }
  const matched = availableChoices.find(choice => choice.value === presetValue)
  if (matched) return matched.title
  if (unavailableReason) return '内置播放器'
  return previewSnapshot ? activePresetLabel(previewSnapshot, catalog) : '内置播放器'
}

function editorHostDeviceValue(device: string): string {
  return ['phone', 'tablet', 'desktop', 'car', 'floating'].includes(device) ? device : 'desktop'
}

function editorStatus(editor: CompositionEditorModel, locked: boolean) {
  if (editor.applying) return '正在保存改动…'
  if (editor.notice) return editor.notice
  if (editor.catalogError) return editor.catalogError
  if (editor.diffs.length) return `${editor.diffs.length} 项改动未应用`
  if (locked) return '只读预览，不会写入当前设备'
  return ''
}

function lyricScaleState(value: unknown) {
  const raw = typeof value === 'number' && Number.isFinite(value) ? value : 1
  const percentMode = raw > 2
  return {percentMode, percent: Math.max(100, Math.min(130, Math.round(percentMode ? raw : raw * 100)))}
}

function editorCategories(editor: CompositionEditorModel, targetLabel: string, scalePercent: number, widgetRegions: readonly CompositionRegion[]): readonly CompositionCategory[] {
  let advancedSummary = '跨端只读与精细参数'
  if (editor.hasDeclaredOptions) advancedSummary = editor.editorParams.length ? `${editor.editorParams.length} 项可调选项` : '作者选项'
  else if (editor.declaredParams.length) advancedSummary = `${editor.declaredParams.length} 项参数`
  return [
    {id: 'layout', label: '布局与区域', summary: [targetLabel, `${editor.regions.length} 个区域`].filter(Boolean).join(' · '), icon: <Layers size={18} aria-hidden="true" />},
    {id: 'lyrics', label: '歌词与动效', summary: `字号 ${scalePercent}%`, icon: <Type size={18} aria-hidden="true" />},
    {id: 'widgets', label: '小组件', summary: `${widgetRegions.length} 个小组件`, icon: <Shapes size={18} aria-hidden="true" />},
    {id: 'advanced', label: '高级设置', summary: advancedSummary, icon: <SlidersHorizontal size={18} aria-hidden="true" />}
  ]
}

function CompositionStage({
  editor,
  locked,
  previewLyrics,
  onSelectRegion,
  selectedRegion,
  buttonBindingEditing = false
}: Readonly<{
  editor: CompositionEditorModel
  locked: boolean
  previewLyrics?: ReactNode
  onSelectRegion?: (id: string) => void
  selectedRegion?: string
  buttonBindingEditing?: boolean
}>) {
  return (
    <section className="composition-stage" aria-label="实时预览">
      {(editor.preparing || editor.previewError || locked) && (
        <div className="composition-stage-state">
          {editor.preparing && <span role="status">正在准备预览…</span>}
          {editor.previewError && <span role="status">预览已回退：{editor.previewError}</span>}
          {locked && (
            <span className="composition-readonly-badge" role="status">
              只读预览
            </span>
          )}
        </div>
      )}
      {editor.previewSnapshot ? (
        <CompositionPreview
          snapshot={editor.previewSnapshot}
          state={editor.draft}
          device={editor.previewDevice}
          catalog={editor.catalog}
          target={editor.layoutTarget}
          lyrics={previewLyrics}
          lyricScale={editor.lyricScale}
          onSelectRegion={onSelectRegion}
          selectedRegion={selectedRegion}
          buttonBindingEditing={buttonBindingEditing}
          selectedButtonPosition={buttonBindingEditing ? editor.selectedButtonPosition : undefined}
          highlightedButtonPositions={buttonBindingEditing ? editor.highlightedButtonPositions : undefined}
          onSelectButtonPosition={buttonBindingEditing ? editor.selectButtonPositionFromPreview : undefined}
          buttonBindings={buttonBindingEditing ? editor.buttonModel : undefined}
          onPreviewWidthChange={buttonBindingEditing ? editor.setButtonPreviewWidth : undefined}
          editScope={editor.overrideScope}
          currentDevice={!editor.readOnlyPreview}
        />
      ) : (
        <div className="composition-preview-frame" data-preview-device={editor.previewDevice} data-preview-target={editor.layoutSurface} aria-label="搭配预览">
          <div className="composition-preview-empty">
            <Palette size={26} aria-hidden="true" />
            <strong>当前显示位置暂时无法预览</strong>
          </div>
        </div>
      )}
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
  )
}

function CompositionCategoryPanel({
  editor,
  category,
  open,
  panelId,
  locked,
  scalePercent,
  resetLyricScaleAvailable,
  changeLyricScale,
  resetLyricScale,
  hiddenRegions
}: Readonly<{
  editor: CompositionEditorModel
  category: CompositionCategory
  open: boolean
  panelId: string
  locked: boolean
  scalePercent: number
  resetLyricScaleAvailable: boolean
  changeLyricScale: (percent: number) => void
  resetLyricScale: () => void
  hiddenRegions: readonly CompositionRegion[]
}>) {
  const draft = editor.draft
  const optionsPending = editor.hasDeclaredOptions && !editor.previewFresh
  const lyricOptionPending = !editor.previewFresh && editor.declaredOptions.some(item => item.optionId === VISUAL_LYRIC_SCALE_PARAM)
  return (
    <div id={panelId} className="composition-category-panel" hidden={!open}>
      {(open || category.id === 'layout') && (
        <>
          {category.id === 'layout' && (
            <>
              <div className="composition-field">
                <span>显示位置</span>
                <Select label="选择布局表面" value={editor.layoutTarget} options={editor.availableTargets} onChange={editor.changeLayoutTarget} data-focus="composition-target" />
              </div>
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
                buttonModel={editor.buttonModel}
                regions={editor.regions}
                selected={editor.selected}
                selectedLayoutRef={editor.selectedLayoutRef}
                missingCount={editor.missing.length}
                templateId={editor.templateId}
                templates={editor.regionTemplates}
                hiddenRegions={hiddenRegions}
                onLayoutChoice={editor.setLayoutChoice}
                onSelectRegion={editor.setSelectedRegion}
                canMoveRegion={editor.canMoveRegion}
                onMove={editor.moveRegion}
                onRemove={editor.removeRegion}
                onRestoreRegion={editor.restoreRegion}
                onAdd={editor.addRegion}
                onTemplateChange={editor.setTemplateId}
                onBind={editor.setBinding}
                disabled={locked}
              />
            </>
          )}
          {category.id === 'lyrics' && (
            <CompositionLyricsPanel scalePercent={scalePercent} disabled={locked || lyricOptionPending} resetAvailable={resetLyricScaleAvailable} gestureKey={editor.lyricScaleGestureKey} onChange={changeLyricScale} onReset={resetLyricScale} onGestureStart={editor.beginGesture} onGestureEnd={editor.endGesture} />
          )}
          {category.id === 'widgets' && (
            <CompositionLayoutPanel
              mode="widgets"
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
              buttonModel={editor.buttonModel}
              regions={editor.regions}
              selected={editor.selected}
              selectedLayoutRef={editor.selectedLayoutRef}
              missingCount={editor.missing.length}
              templateId={editor.templateId}
              templates={editor.regionTemplates}
              hiddenRegions={hiddenRegions}
              onLayoutChoice={editor.setLayoutChoice}
              onSelectRegion={editor.setSelectedRegion}
              canMoveRegion={editor.canMoveRegion}
              onMove={editor.moveRegion}
              onRemove={editor.removeRegion}
              onRestoreRegion={editor.restoreRegion}
              onAdd={editor.addRegion}
              onTemplateChange={editor.setTemplateId}
              onBind={editor.setBinding}
              disabled={locked}
            />
          )}
          {category.id === 'advanced' && (
            <CompositionAdvancedPanel
              previewDevice={editor.previewDevice}
              onPreviewDeviceChange={editor.setPreviewDevice}
              deviceOptions={DEVICE_CHOICES}
              readOnlyPreview={locked}
              scope={editor.scope}
              onScopeChange={value => editor.setScope(value)}
              scopeOptions={scopeOptionsFor(editor.previewDevice)}
              contextKey={`${visualActiveCompositionRef(editor.previewSnapshot) ?? ''}|${editor.previewSnapshot?.preset?.digest ?? ''}`}
              params={editor.editorParams}
              paramsTitle={editor.hasDeclaredOptions ? '可调选项' : '精细参数'}
              values={editor.paramValues}
              overridden={editor.paramOverrides}
              optionsPending={optionsPending}
              onChangeParam={editor.changeParam}
              onRestoreComposition={() => editor.restoreComposition()}
              onGestureStart={editor.beginGesture}
              onGestureEnd={editor.endGesture}
              diffs={editor.diffs}
              locked={locked}
              onResetDefaults={() => editor.resetDefaults()}
              onInheritDevice={() => editor.inheritDevice()}
            />
          )}
        </>
      )}
    </div>
  )
}

function CompositionInspector({
  editor,
  categories,
  openPanel,
  togglePanel,
  locked,
  scalePercent,
  resetLyricScaleAvailable,
  changeLyricScale,
  resetLyricScale,
  hiddenRegions
}: Readonly<{
  editor: CompositionEditorModel
  categories: readonly CompositionCategory[]
  openPanel: CompositionPanelId | null
  togglePanel: (panel: CompositionPanelId) => void
  locked: boolean
  scalePercent: number
  resetLyricScaleAvailable: boolean
  changeLyricScale: (percent: number) => void
  resetLyricScale: () => void
  hiddenRegions: readonly CompositionRegion[]
}>) {
  return (
    <div className="composition-inspector">
      {categories.map(category => {
        const open = openPanel === category.id
        const panelId = `composition-panel-${category.id}`
        return (
          <section key={category.id} className={`composition-category-section${open ? ' open' : ''}`} data-material-role="surface" data-surface="card">
            <button type="button" className={`ui-btn ui-btn-ghost composition-category${open ? ' open' : ''}`} aria-expanded={open} aria-controls={panelId} data-focus={`composition-category-${category.id}`} onClick={() => togglePanel(category.id)}>
              <span className="composition-category-icon" aria-hidden="true">
                {category.icon}
              </span>
              <span className="composition-category-copy">
                <strong>{category.label}</strong>
                <small>{category.summary}</small>
              </span>
              <span className="composition-category-chevron" aria-hidden="true">
                {open ? <ChevronDown size={17} /> : <ChevronRight size={17} />}
              </span>
            </button>
            <CompositionCategoryPanel editor={editor} category={category} open={open} panelId={panelId} locked={locked} scalePercent={scalePercent} resetLyricScaleAvailable={resetLyricScaleAvailable} changeLyricScale={changeLyricScale} resetLyricScale={resetLyricScale} hiddenRegions={hiddenRegions} />
          </section>
        )
      })}
    </div>
  )
}

function buttonEntrySummaryText(summary: CompositionEditorModel['buttonBindingSummary'], model: CompositionEditorModel['buttonModel']): string {
  if (model) {
    if (!model.editable || model.positions.length === 0) return model.support.reason
    const overrideCount = model.positions.filter(item => item.source === 'override' || item.effectiveAction !== item.defaultAction).length
    if (overrideCount > 0) return `已调整 ${overrideCount} 处 · 共 ${model.positions.length} 个位置`
    return `自定义播放页按钮功能 · ${model.positions.length} 个位置`
  }
  if (!summary.editable) return summary.reason
  if (summary.overrideCount > 0) return `已调整 ${summary.overrideCount} 处`
  return '自定义播放页按钮功能'
}

function CompositionEditorBodyPanel({
  mode,
  editor,
  currentLabel,
  targetLabel,
  presetValue,
  availableChoices,
  inheritedChoice,
  unavailableReason,
  locked,
  hostDevice,
  optionCount,
  work,
  buttonSummary,
  categories,
  openPanel,
  togglePanel,
  scalePercent,
  resetLyricScaleAvailable,
  changeLyricScale,
  resetLyricScale,
  hiddenRegions,
  onContinueEditing,
  onOpenButtons,
  onOpenAdvanced
}: Readonly<{
  mode: CompositionEditorMode
  editor: CompositionEditorModel
  currentLabel: string
  targetLabel: string
  presetValue: string
  availableChoices: readonly CompositionPresetChoice[]
  inheritedChoice: {readonly value: string; readonly label: string} | undefined
  unavailableReason: string | undefined
  locked: boolean
  hostDevice: string
  optionCount: number
  work: ReturnType<typeof summarizeCompositionWork>
  buttonSummary: string
  categories: readonly CompositionCategory[]
  openPanel: CompositionPanelId | null
  togglePanel: (panel: CompositionPanelId) => void
  scalePercent: number
  resetLyricScaleAvailable: boolean
  changeLyricScale: (percent: number) => void
  resetLyricScale: () => void
  hiddenRegions: readonly CompositionRegion[]
  onContinueEditing: () => void
  onOpenButtons: () => void
  onOpenAdvanced: () => void
}>) {
  if (mode === 'select') {
    return (
      <CompositionPickerPanel
        currentLabel={currentLabel}
        targetLabel={targetLabel}
        value={presetValue}
        availableChoices={availableChoices}
        inheritedChoice={inheritedChoice}
        unavailableReason={unavailableReason}
        catalogError={editor.catalogError}
        dirtyCount={editor.diffs.length}
        readOnly={locked}
        onSwitchToCurrentDevice={locked ? () => editor.setPreviewDevice(hostDevice) : undefined}
        optionCount={optionCount}
        hasDeclaredOptions={editor.hasDeclaredOptions}
        contextKey={`${visualActiveCompositionRef(editor.previewSnapshot) ?? ''}|${editor.previewSnapshot?.preset?.digest ?? ''}`}
        previewDevice={editor.previewDevice}
        scope={editor.scope}
        params={editor.editorParams}
        values={editor.paramValues}
        overridden={editor.paramOverrides}
        optionsPending={editor.hasDeclaredOptions && !editor.previewFresh}
        onChangeParam={editor.changeParam}
        onRestoreComposition={() => editor.restoreComposition()}
        onGestureStart={editor.beginGesture}
        onGestureEnd={editor.endGesture}
        work={work}
        onSelectDefault={() => editor.useBuiltinDefault()}
        onSelectMine={() => editor.selectPreset('__inherit')}
        onSelectPreset={editor.selectPreset}
        onContinueEditing={onContinueEditing}
        onOpenButtons={onOpenButtons}
        buttonSummary={buttonSummary}
        buttonEditable={editor.buttonBindingSummary.editable}
        onOpenAdvanced={onOpenAdvanced}
      />
    )
  }
  if (mode === 'buttons') {
    if (!editor.buttonModel) return null
    const surfaceControl =
      editor.availableTargets.length > 1 ? (
        <>
          <span>显示位置</span>
          <Select label="选择布局表面" value={editor.layoutTarget} options={editor.availableTargets} onChange={editor.changeLayoutTarget} data-focus="composition-target" />
        </>
      ) : undefined
    return (
      <CompositionButtonBindingsPanel
        model={editor.buttonModel}
        targetLabel={targetLabel}
        surfaceControl={surfaceControl}
        selectedPositionId={editor.selectedButtonPosition}
        highlightedPositionIds={editor.highlightedButtonPositions}
        focusPickerToken={editor.focusButtonPickerToken}
        readOnly={locked}
        onSelectPosition={editor.setSelectedButtonPosition}
        onAssign={editor.assignButtonAction}
        onRestorePosition={editor.restoreButton}
        onResetGroup={editor.resetButtonGroupAction}
        onResetSurface={editor.resetButtonSurfaceAction}
        onSwitchToCurrentDevice={locked ? () => editor.setPreviewDevice(hostDevice) : undefined}
      />
    )
  }
  return <CompositionInspector editor={editor} categories={categories} openPanel={openPanel} togglePanel={togglePanel} locked={locked} scalePercent={scalePercent} resetLyricScaleAvailable={resetLyricScaleAvailable} changeLyricScale={changeLyricScale} resetLyricScale={resetLyricScale} hiddenRegions={hiddenRegions} />
}

function CompositionEditorView({
  editor,
  inDialog,
  large,
  initialTarget,
  mode,
  onModeChange,
  previewLyrics,
  onRequestClose
}: Readonly<{
  editor: CompositionEditorModel
  inDialog: boolean
  large: boolean
  initialTarget?: string
  mode: CompositionEditorMode
  onModeChange: (mode: CompositionEditorMode) => void
  previewLyrics?: ReactNode
  onRequestClose?: () => void
}>) {
  const draft = editor.draft
  const presetValue = presetSelectValueFor(draft)
  const presetOptions = useMemo(() => presetSelectOptionsFor(editor.catalog, presetValue), [editor.catalog, presetValue])
  const installedPresets = useMemo(() => presetOptions.filter(option => option.value !== '__builtin' && option.value !== '__inherit'), [presetOptions])
  const availableChoices = useMemo(() => availablePresetChoicesFor(editor.catalog), [editor.catalog])
  const inheritedChoice = useMemo(() => inheritedPresetChoiceFor(draft, editor.catalog), [draft, editor.catalog])
  const unavailableReason = useMemo(() => unavailablePresetReasonFor(editor.catalog, presetValue), [editor.catalog, presetValue])
  const hostDevice = editorHostDeviceValue(editor.hostSnapshot.device)
  const hostDeviceLabel = deviceShortName(editor.hostSnapshot.device)
  const work = useMemo(() => summarizeCompositionWork(draft, {device: editor.hostSnapshot.device, window: editor.hostSnapshot.window}), [draft, editor.hostSnapshot.device, editor.hostSnapshot.window])
  const locked = editor.readOnlyPreview
  const allRegions = useMemo(() => (editor.effectiveRoot ? collectLayoutRegions(editor.effectiveRoot) : []), [editor.effectiveRoot])
  const hiddenRegions = useMemo(() => allRegions.filter(region => region.hidden), [allRegions])
  const widgetRegions = useMemo(() => editor.regions.filter(isWidgetRegion), [editor.regions])
  const widgetTemplates = useMemo(() => editor.regionTemplates.filter(isWidgetTemplate), [editor.regionTemplates])
  const containerRef = useRef<HTMLElement>(null)
  const split = useSplitLayout(containerRef)
  const [openPanel, setOpenPanel] = useState<CompositionPanelId | null>(null)
  const pendingFocusRef = useRef<string | undefined>(undefined)
  const returnTriggerRef = useRef<'composition-open-buttons' | 'composition-open-advanced' | 'composition-continue-editing'>('composition-open-advanced')
  useEditorPreviewHeight(containerRef, previewFitSignature(split, mode, editor, locked))
  const {changeLayoutTarget, setTemplateId} = editor
  useInitialTarget(initialTarget, changeLayoutTarget)
  useEffect(() => {
    const targetFocus = pendingFocusRef.current
    if (!targetFocus) return
    pendingFocusRef.current = undefined
    const root = containerRef.current
    if (!root) return
    const next = root.querySelector<HTMLElement>(`[data-focus="${targetFocus}"]`) ?? root.querySelector<HTMLElement>('[data-focus="composition-open-advanced"]') ?? root.querySelector<HTMLElement>('[data-focus="composition-choice-builtin"]')
    next?.focus({preventScroll: true})
  }, [mode])
  useEffect(() => {
    if (mode !== 'advanced' || openPanel !== 'widgets' || !widgetTemplates.length) return
    if (widgetTemplates.some(template => template.id === editor.templateId)) return
    setTemplateId(widgetTemplates[0].id)
  }, [mode, openPanel, widgetTemplates, editor.templateId, setTemplateId])
  const {percentMode, percent: scalePercent} = lyricScaleState(editor.lyricScale)
  const resetLyricScaleAvailable = Object.prototype.hasOwnProperty.call(editor.scopeParams, VISUAL_LYRIC_SCALE_PARAM) || editor.editorParamOverrides[`option:${VISUAL_LYRIC_SCALE_PARAM}`] === true
  const changeLyricScale = (percent: number) => {
    const clamped = Math.max(100, Math.min(130, Math.round(percent)))
    editor.changeLyricScale(percentMode ? clamped : clamped / 100)
  }
  const resetLyricScale = () => {
    if (locked) return
    editor.resetLyricScale()
  }
  const targetLabel = editor.availableTargets.find(option => option.value === editor.layoutTarget)?.label ?? ''
  const status = editorStatus(editor, locked)
  const canApply = editor.applying || locked || editor.diffs.length === 0
  const selectPreviewRegion = (id: string) => {
    editor.setSelectedRegion(id)
    const region = allRegions.find(item => item.id === id)
    setOpenPanel(region && isWidgetRegion(region) ? 'widgets' : 'layout')
  }
  const togglePanel = (panel: CompositionPanelId) => setOpenPanel(current => (current === panel ? null : panel))
  const openButtonsMode = (trigger: 'composition-open-buttons' | 'composition-continue-editing' = 'composition-open-buttons') => {
    returnTriggerRef.current = trigger
    pendingFocusRef.current = 'composition-back-to-select'
    onModeChange('buttons')
  }
  const openAdvancedMode = (trigger: 'composition-open-advanced' | 'composition-continue-editing', panel?: CompositionPanelId) => {
    returnTriggerRef.current = trigger
    if (panel) setOpenPanel(panel)
    pendingFocusRef.current = panel ? `composition-category-${panel}` : 'composition-back-to-select'
    onModeChange('advanced')
  }
  const returnToSelectMode = () => {
    pendingFocusRef.current = returnTriggerRef.current
    onModeChange('select')
  }
  const buttonEntrySummary = buttonEntrySummaryText(editor.buttonBindingSummary, mode === 'buttons' ? editor.buttonModel : undefined)
  const categories = editorCategories(editor, targetLabel, scalePercent, widgetRegions)
  const optionCount = editor.hasDeclaredOptions ? editor.editorParams.length : editor.declaredParams.length
  const currentLabel = pickerCurrentLabel(presetValue, availableChoices, inheritedChoice, unavailableReason, editor.previewSnapshot, editor.catalog)
  const isButtonMode = mode === 'buttons'
  const showBackInHeader = mode !== 'select'
  const continueEditing = () => {
    if (work.hasButtonBindings && !work.hasLayoutEdits && !work.hasRegionBindings) {
      openButtonsMode('composition-continue-editing')
      return
    }
    openAdvancedMode('composition-continue-editing', work.suggestedPanel)
  }
  const undoDisabled = locked || !editor.past.length
  return (
    <section
      ref={containerRef}
      className={`composition-editor${inDialog ? ' composition-editor-dialog' : ''}${large ? ' composition-editor-large' : ''}`}
      aria-label="搭配编辑器"
      data-composition-layout={split ? 'split' : 'single'}
      data-composition-mode={mode}
      data-button-editing={isButtonMode ? 'true' : undefined}
      data-large={large || undefined}
    >
      <header className="composition-header">
        <div className="composition-header-actions composition-header-left">
          {showBackInHeader ? (
            <button type="button" className="ui-btn ui-btn-ghost composition-action composition-back" onClick={returnToSelectMode} aria-label="返回搭配选择" data-focus="composition-back-to-select">
              <ChevronLeft size={16} aria-hidden="true" />
              <span>返回搭配</span>
            </button>
          ) : (
            <span className="composition-device-chip" data-composition-device={hostDevice}>
              当前设备 · {hostDeviceLabel}
            </span>
          )}
          {showBackInHeader && (
            <button type="button" className="ui-btn ui-btn-ghost composition-action" onClick={editor.undo} disabled={undoDisabled} aria-label="撤销上一步搭配修改" data-focus="composition-undo">
              <ArrowLeft size={16} aria-hidden="true" />
              <span>撤销</span>
            </button>
          )}
        </div>
        <div className="composition-header-actions composition-header-right">
          {mode === 'select' && (
            <button type="button" className="ui-btn ui-btn-ghost composition-action" onClick={editor.undo} disabled={undoDisabled} aria-label="撤销上一步搭配修改" data-focus="composition-undo">
              <ArrowLeft size={16} aria-hidden="true" />
              <span>撤销</span>
            </button>
          )}
          <CompositionMoreMenu disabled={locked} canRedo={editor.future.length > 0} onRedo={editor.redo} onImport={() => editor.importFlow.setOpen(true)} onExport={editor.exportDraft} onResetDefaults={() => editor.resetDefaults()} onInheritDevice={() => editor.inheritDevice()} />
          {onRequestClose && <CompositionCloseButton onClick={onRequestClose} />}
        </div>
      </header>

      <div className="composition-workspace">
        <div className="composition-main">
          <CompositionStage editor={editor} locked={locked} previewLyrics={previewLyrics} onSelectRegion={mode === 'advanced' ? selectPreviewRegion : undefined} selectedRegion={mode === 'advanced' ? editor.selected?.id : undefined} buttonBindingEditing={isButtonMode} />
          {mode === 'advanced' && <CompositionPresetBar value={presetValue} installed={installedPresets} disabled={locked} onDefault={() => editor.useBuiltinDefault()} onMine={() => editor.selectPreset('__inherit')} onSelect={editor.selectPreset} />}
        </div>

        <CompositionEditorBodyPanel
          mode={mode}
          editor={editor}
          currentLabel={currentLabel}
          targetLabel={targetLabel}
          presetValue={presetValue}
          availableChoices={availableChoices}
          inheritedChoice={inheritedChoice}
          unavailableReason={unavailableReason}
          locked={locked}
          hostDevice={hostDevice}
          optionCount={optionCount}
          work={work}
          buttonSummary={buttonEntrySummary}
          categories={categories}
          openPanel={openPanel}
          togglePanel={togglePanel}
          scalePercent={scalePercent}
          resetLyricScaleAvailable={resetLyricScaleAvailable}
          changeLyricScale={changeLyricScale}
          resetLyricScale={resetLyricScale}
          hiddenRegions={hiddenRegions}
          onContinueEditing={continueEditing}
          onOpenButtons={() => openButtonsMode('composition-open-buttons')}
          onOpenAdvanced={() => openAdvancedMode('composition-open-advanced')}
        />
      </div>

      <footer className="composition-footer">
        <div className="composition-footer-status" role="status">
          {status}
        </div>
        <div className="composition-footer-actions">
          <button type="button" className="ui-btn ui-btn-secondary" onClick={editor.discardDraft} disabled={canApply} aria-label="放弃更改" data-focus="composition-discard">
            放弃更改
          </button>
          <button type="button" className="ui-btn ui-btn-primary" onClick={() => void editor.applyDraft()} disabled={canApply} aria-label="应用搭配更改" data-focus="composition-apply">
            <Check size={16} aria-hidden="true" />
            {editor.applying ? '应用中…' : '应用'}
          </button>
        </div>
      </footer>

      {editor.importFlow.open && <CompositionImportDialog flow={editor.importFlow} />}
    </section>
  )
}
