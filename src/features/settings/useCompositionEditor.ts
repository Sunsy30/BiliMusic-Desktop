import {useCallback, useEffect, useMemo, useState} from 'react'
import {
  VISUAL_LAYOUT_REGION_TEMPLATES,
  addLayoutRegion,
  cloneLayoutTree,
  collectLayoutRegions,
  commitVisualSelection,
  diffVisualComposition,
  exportVisualComposition,
  getVisualComposition,
  getVisualIntents,
  getVisualLayoutOverride,
  listVisualContributions,
  missingVisualDependencies,
  moveLayoutRegion,
  removeLayoutRegion,
  normalizeVisualComposition,
  normalizeVisualIntents,
  parseVisualCompositionImport,
  prepareVisualSelection,
  resolveEffectiveVisualParams,
  resolveVisualLayout,
  selectLayoutRoot,
  setVisualComposition,
  visualCompositionState,
  withDraftChoice,
  withDraftLayout,
  withDraftParam,
  withDraftPreset,
  type VisualCatalogListing,
  type VisualCompositionState,
  type VisualLayoutNode,
  type VisualLayoutRegionTemplate,
  type VisualLayoutValue
} from '../visual/index'
import {FLOATING_LAYOUT_REGION_TEMPLATES} from '../lyrics/floatingLyricsLayout'
import {REASON_LABELS, collectDeclaredParams, deviceWidthFor, downloadJson, useCompositionSnapshot, useVisualSelection, type Scope} from './compositionEditorData'

function defaultPreviewDevice(device: string) {
  return ['phone', 'tablet', 'desktop', 'car', 'floating'].includes(device) ? device : 'desktop'
}

export function useCatalogListing(revision: number) {
  const [catalog, setCatalog] = useState<VisualCatalogListing>()
  const [error, setError] = useState('')
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const listing = await listVisualContributions()
        if (cancelled) return
        setCatalog(listing)
        setError('')
      } catch {
        if (!cancelled) setError('无法读取已安装的视觉贡献')
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [revision])
  return {catalog, catalogError: error}
}

function usePreviewSnapshot(intents: VisualCompositionState['intents'], device: string, initialSnapshot: ReturnType<typeof useVisualSelection>) {
  const [snapshot, setSnapshot] = useState(initialSnapshot)
  const [error, setError] = useState('')
  const [preparing, setPreparing] = useState(false)
  useEffect(() => {
    let cancelled = false
    const run = async () => {
      await Promise.resolve()
      if (cancelled) return
      setPreparing(true)
      try {
        const prepared = await prepareVisualSelection({intents, context: {device}})
        if (cancelled) {
          prepared.dispose()
          return
        }
        if (prepared.ok) {
          setSnapshot(prepared.snapshot)
          setError('')
        } else {
          setError(prepared.reason)
        }
        prepared.dispose()
      } catch {
        if (!cancelled) setError('准备预览失败')
      } finally {
        if (!cancelled) setPreparing(false)
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [intents, device])
  return {snapshot, error, preparing}
}

function useImportFlow(onApplied: (state: VisualCompositionState) => void) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [candidate, setCandidate] = useState<import('./compositionEditorData').ImportCandidate>()
  useEffect(() => () => candidate?.prepared.dispose(), [candidate])

  const close = () => {
    setOpen(false)
    setCandidate(undefined)
    setError('')
    setText('')
  }
  const parse = async () => {
    setError('')
    setCandidate(undefined)
    const parsed = parseVisualCompositionImport(text)
    if (!parsed.ok) {
      setError(parsed.reason)
      return
    }
    setBusy(true)
    try {
      const prepared = await prepareVisualSelection({intents: parsed.state.intents})
      if (!prepared.ok) {
        prepared.dispose()
        setError(`无法准备导入的搭配：${REASON_LABELS[prepared.reason] ?? prepared.reason}`)
        return
      }
      setCandidate({state: parsed.state, prepared, missing: missingVisualDependencies(prepared.snapshot), warnings: parsed.warnings})
    } finally {
      setBusy(false)
    }
  }
  const confirm = () => {
    if (!candidate) return
    if (!commitVisualSelection(candidate.prepared)) {
      setError('导入失败：搭配选择已变化，请重新解析')
      setCandidate(undefined)
      return
    }
    setVisualComposition(candidate.state.composition)
    onApplied(candidate.state)
    setOpen(false)
    setCandidate(undefined)
    setText('')
  }
  const handleFile = async (file: File | undefined) => {
    if (!file) return
    setError('')
    if (file.size > 512 * 1024) {
      setError('导入文件过大')
      return
    }
    try {
      setText(await file.text())
    } catch {
      setError('无法读取文件')
    }
  }
  return {open, setOpen, text, setText, error, busy, candidate, close, parse, confirm, handleFile}
}

export type CompositionImportFlow = ReturnType<typeof useImportFlow>

export function useCompositionEditor() {
  const hostSnapshot = useVisualSelection()
  useCompositionSnapshot()
  const hostState = visualCompositionState(getVisualIntents(), getVisualComposition())
  const [draft, setDraft] = useState<VisualCompositionState>(() => hostState)
  const [past, setPast] = useState<VisualCompositionState[]>([])
  const [future, setFuture] = useState<VisualCompositionState[]>([])
  const [notice, setNotice] = useState('')
  const [applying, setApplying] = useState(false)
  const [previewDevice, setPreviewDevice] = useState(() => defaultPreviewDevice(hostSnapshot.device))
  const [scope, setScope] = useState<Scope>('device')
  const [layoutTarget, setLayoutTarget] = useState('layout:player')
  const [selectedRegion, setSelectedRegion] = useState<string>()
  const [templateId, setTemplateId] = useState(VISUAL_LAYOUT_REGION_TEMPLATES[0].id)
  const {catalog, catalogError} = useCatalogListing(hostSnapshot.revision)
  const preview = usePreviewSnapshot(draft.intents, previewDevice, hostSnapshot)

  const changeDraft = useCallback(
    (next: VisualCompositionState) => {
      if (JSON.stringify(draft) === JSON.stringify(next)) return
      setPast(stack => [...stack.slice(-49), draft])
      setFuture([])
      setDraft(next)
    },
    [draft]
  )
  const undo = useCallback(() => {
    if (!past.length) return
    const previous = past[past.length - 1]
    setDraft(previous)
    setPast(past.slice(0, -1))
    setFuture([draft, ...future].slice(0, 50))
  }, [past, draft, future])
  const redo = useCallback(() => {
    if (!future.length) return
    const next = future[0]
    setDraft(next)
    setFuture(future.slice(1))
    setPast([...past.slice(-49), draft])
  }, [past, draft, future])
  const discardDraft = useCallback(() => {
    setDraft(hostState)
    setPast([])
    setFuture([])
  }, [hostState])

  const layoutSurface = layoutTarget.slice('layout:'.length)
  const regionTemplates: readonly VisualLayoutRegionTemplate[] = layoutSurface === 'floating-lyrics' ? FLOATING_LAYOUT_REGION_TEMPLATES : VISUAL_LAYOUT_REGION_TEMPLATES
  const layoutResolution = resolveVisualLayout(preview.snapshot, layoutTarget)
  const selectedLayoutRef = layoutResolution?.entry.reference ?? ''
  const override = layoutResolution ? getVisualLayoutOverride(draft.composition, layoutTarget, previewDevice) : undefined
  const activeOverride = override && override.layoutRef === selectedLayoutRef ? override : undefined
  const baseRoot = layoutResolution ? selectLayoutRoot(layoutResolution.layout, deviceWidthFor(previewDevice)) : undefined
  const effectiveRoot = activeOverride ? cloneLayoutTree(activeOverride.root) : baseRoot
  const regions = effectiveRoot ? collectLayoutRegions(effectiveRoot) : []
  const selected = regions.find(region => region.id === selectedRegion) ?? regions[0]
  const declaredParams = useMemo(() => collectDeclaredParams(preview.snapshot), [preview.snapshot])
  const effectiveParams = resolveEffectiveVisualParams(preview.snapshot, draft.composition)
  const diffs = useMemo(() => diffVisualComposition(hostState, draft), [hostState, draft])
  const missing = useMemo(() => (preview.snapshot ? missingVisualDependencies(preview.snapshot) : []), [preview.snapshot])
  const overrideScope: 'device' | 'global' = scope === 'global' ? 'global' : 'device'

  const updateTree = (next: VisualLayoutNode | undefined) => {
    if (!layoutResolution) return
    changeDraft(withDraftLayout(draft, {target: layoutTarget, layoutRef: selectedLayoutRef, root: next, scope: overrideScope, device: previewDevice}))
  }
  const moveRegion = (id: string, direction: -1 | 1) => {
    if (!effectiveRoot) return
    const next = moveLayoutRegion(effectiveRoot, id, direction)
    if (next) updateTree(next)
  }
  const removeRegion = (id: string) => {
    if (!effectiveRoot) return
    const next = removeLayoutRegion(effectiveRoot, id)
    if (next) updateTree(next)
  }
  const addRegion = () => {
    if (!effectiveRoot) return
    const template = regionTemplates.find(item => item.id === templateId) ?? regionTemplates[0]
    if (!template) return
    const next = addLayoutRegion(effectiveRoot, template.node)
    if (!next) return
    const beforeIds = new Set(regions.map(region => region.id))
    const added = collectLayoutRegions(next).find(region => !beforeIds.has(region.id))
    updateTree(next)
    if (added) setSelectedRegion(added.id)
  }
  const setBinding = (regionId: string, value: string) => {
    const choice = value === '__inherit' ? null : value
    changeDraft(withDraftChoice(draft, {target: `region:${regionId}`, choice, scope, device: scope === 'device' ? previewDevice : ''}))
  }
  const setLayoutChoice = (value: string) => {
    const choice = value === '__inherit' ? null : value
    changeDraft(withDraftChoice(draft, {target: layoutTarget, choice, scope, device: scope === 'device' ? previewDevice : ''}))
  }
  const changeLayoutTarget = useCallback((value: string) => {
    setLayoutTarget(value)
    setSelectedRegion(undefined)
    setTemplateId(value === 'layout:floating-lyrics' ? FLOATING_LAYOUT_REGION_TEMPLATES[0].id : VISUAL_LAYOUT_REGION_TEMPLATES[0].id)
  }, [])
  const selectPreset = (value: string) => {
    const next = withDraftPreset(draft, value === '__builtin' || value === '__inherit' ? null : value)
    changeDraft(next)
    changeLayoutTarget('layout:player')
  }
  const changeParam = (key: string, value: VisualLayoutValue | null) => changeDraft(withDraftParam(draft, key, value))

  const applyDraft = async () => {
    setApplying(true)
    setNotice('')
    try {
      const prepared = await prepareVisualSelection({intents: draft.intents})
      if (!prepared.ok) {
        prepared.dispose()
        setNotice(`应用失败：${REASON_LABELS[prepared.reason] ?? prepared.reason}`)
        return
      }
      if (!commitVisualSelection(prepared)) {
        setNotice('应用失败：搭配选择已变化，请重试')
        return
      }
      setVisualComposition(draft.composition)
      setNotice('已应用当前搭配，播放与队列保持不变')
    } finally {
      setApplying(false)
    }
  }
  const resetDefaults = async () => {
    setApplying(true)
    setNotice('')
    try {
      const emptyState = visualCompositionState(normalizeVisualIntents({version: 1}), normalizeVisualComposition({version: 1}))
      const prepared = await prepareVisualSelection({intents: emptyState.intents})
      if (!prepared.ok) {
        prepared.dispose()
        setNotice(`恢复默认失败：${prepared.reason}`)
        return
      }
      if (!commitVisualSelection(prepared)) {
        setNotice('恢复默认失败：搭配选择已变化')
        return
      }
      setVisualComposition(emptyState.composition)
      setDraft(emptyState)
      setPast([])
      setFuture([])
      setNotice('已恢复为内置播放器')
    } finally {
      setApplying(false)
    }
  }
  const exportDraft = () => {
    const payload = exportVisualComposition(draft.intents, draft.composition)
    const text = JSON.stringify(payload, null, 2) + '\n'
    const downloaded = downloadJson('bilimusic-composition.json', text)
    setNotice(downloaded ? '已导出搭配 JSON，仅包含公开引用与外观参数' : '当前环境无法下载文件')
  }
  const importFlow = useImportFlow(state => {
    setDraft(state)
    setPast([])
    setFuture([])
    setNotice('已导入可用的搭配内容，缺项已回退到内置')
  })

  return {
    hostSnapshot,
    draft,
    past,
    future,
    notice,
    applying,
    previewDevice,
    setPreviewDevice,
    scope,
    setScope,
    layoutTarget,
    setLayoutTarget,
    changeLayoutTarget,
    selectedRegion,
    setSelectedRegion,
    templateId,
    setTemplateId,
    catalog,
    catalogError,
    previewSnapshot: preview.snapshot,
    previewError: preview.error,
    preparing: preview.preparing,
    layoutSurface,
    regionTemplates,
    layoutResolution,
    selectedLayoutRef,
    effectiveRoot,
    regions,
    selected,
    declaredParams,
    effectiveParams,
    diffs,
    missing,
    overrideScope,
    changeDraft,
    undo,
    redo,
    discardDraft,
    moveRegion,
    removeRegion,
    addRegion,
    setBinding,
    setLayoutChoice,
    selectPreset,
    changeParam,
    applyDraft,
    resetDefaults,
    exportDraft,
    importFlow
  }
}
