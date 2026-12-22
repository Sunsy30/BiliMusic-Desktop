import {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {
  VISUAL_LAYOUT_REGION_TEMPLATES,
  VISUAL_LYRIC_SCALE_PARAM,
  VisualCompositionImportError,
  addLayoutRegion,
  clearScopedDraftRegionAdjustment,
  collectEffectiveVisualAdjustments,
  collectLayoutRegions,
  commitVisualSelectionAsync,
  diffVisualComposition,
  exportVisualCompositionScope,
  getVisualComposition,
  getVisualEditSnapshot,
  getVisualIntents,
  getVisualPreparedFailureReason,
  getScopedDraftInstanceParam,
  getVisualScopeParams,
  getVisualSelection,
  isVisualParamValueCompatible,
  lockVisualLegacyParamOwners,
  listVisualContributions,
  mergeVisualCompositionImport,
  missingVisualDependencies,
  moveLayoutRegion,
  normalizeVisualLyricScale,
  parseVisualCompositionImport,
  createBuiltinDefaultDraft,
  mergePresetDocument,
  prepareVisualSelection,
  resolveEffectiveVisualParams,
  resolveVisualInstanceParams,
  resolveVisualLayout,
  resolveVisualLyricScale,
  resolveVisualSurfaceLayout,
  restoreVisualScopeDraft,
  selectLayoutRoot,
  visualLayoutTarget,
  visualInstanceParamIdentityKey,
  visualCompositionDraft,
  visualCompositionScopeKey,
  visualCompositionState,
  withScopedDraftChoice,
  withScopedDraftInstanceParam,
  withScopedDraftLayout,
  withScopedDraftParam,
  withScopedDraftPreset,
  withScopedDraftRegionAdjustment,
  withScopedDraftRegionHide,
  withScopedDraftRegionRestore,
  type PreparedVisualSelection,
  type VisualCatalogListing,
  type VisualCompositionState,
  type VisualIntents,
  type VisualLayoutNode,
  type VisualLayoutOverride,
  type VisualLayoutRegionTemplate,
  type VisualLayoutValue,
  type VisualRegionAdjustment,
  type VisualSelectionSnapshot
} from '../visual/index'
import {FLOATING_LAYOUT_REGION_TEMPLATES} from '../lyrics/floatingLyricsLayout'
import {REASON_LABELS, availableTargetsFor, collectDeclaredParams, defaultTargetFor, deviceWidthFor, downloadJson, readOnlyPreviewFor, useCompositionSnapshot, useVisualSelection, type DeclaredParam, type ImportCandidate, type ImportTarget, type Scope} from './compositionEditorData'

type EditorBaseline = {
  readonly selectionRevision: number
  readonly stateRevision: number
  readonly accountEpoch: number
}

type EditTarget = ImportTarget

type DraftEditContext = {
  readonly scope: 'device' | 'global'
  readonly device: string
  readonly window: string
  readonly platform: string
}

type ImportPrepareOutcome = {readonly ok: true; readonly prepared: Extract<PreparedVisualSelection, {readonly ok: true}>} | {readonly ok: false; readonly error: string}

type AddDraftResult = {readonly state: VisualCompositionState; readonly added?: string}

type LayoutRegion = ReturnType<typeof collectLayoutRegions>[number]

function defaultPreviewDevice(device: string) {
  return ['phone', 'tablet', 'desktop', 'car', 'floating'].includes(device) ? device : 'desktop'
}

function editWindowFor(previewDevice: string, currentDevice: string, currentWindow: string) {
  if (previewDevice === 'floating') return 'floating'
  if (previewDevice === currentDevice) return currentWindow
  return 'main'
}

function normalizeEditorState(state: VisualCompositionState): VisualCompositionState {
  return visualCompositionState(state.intents, state.composition)
}

function readEditorBaseline(): EditorBaseline {
  const selection = getVisualSelection()
  const edit = getVisualEditSnapshot({platform: selection.platform, device: selection.device, ...(selection.window ? {window: selection.window} : {})})
  return {selectionRevision: selection.revision, stateRevision: edit.revision, accountEpoch: edit.accountEpoch}
}

function failureLabel(reason: string | undefined): string {
  if (!reason) return '搭配状态已变化，请重新打开编辑器'
  return REASON_LABELS[reason] ?? reason
}

function compareText(left: string, right: string) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function findMoveAnchor(root: VisualLayoutNode, id: string, direction: -1 | 1): {readonly before: string} | {readonly after: string} | undefined {
  const ids = collectLayoutRegions(root).map(region => region.id)
  const index = ids.indexOf(id)
  if (index < 0) return undefined
  const anchorId = ids[index + direction]
  if (!anchorId || anchorId === id) return undefined
  return direction === -1 ? {before: anchorId} : {after: anchorId}
}

function importedScopes(state: VisualCompositionState): Set<string> {
  const scopes = new Set<string>()
  const addScope = (raw: string) => {
    if (!raw) return
    scopes.add(raw === 'floating' ? 'desktop@floating' : raw)
  }
  for (const key of Object.keys(state.intents.devices)) addScope(key)
  for (const key of Object.keys(state.composition.paramsByScope ?? {})) addScope(key)
  for (const key of Object.keys(state.composition.instanceParams ?? {})) addScope(key)
  for (const key of Object.keys(state.composition.optionParams ?? {})) addScope(key)
  for (const key of Object.keys(state.composition.layouts)) {
    const separator = key.indexOf('|')
    if (separator > 0) addScope(key.slice(0, separator))
  }
  for (const key of Object.keys(state.composition.adjustments ?? {})) {
    const separator = key.indexOf('|')
    if (separator > 0) addScope(key.slice(0, separator))
  }
  return scopes
}

function chooseImportedSourceScope(scopedScopes: readonly string[], targetScopeKey: string) {
  if (scopedScopes.includes(targetScopeKey)) return targetScopeKey
  if (scopedScopes.length === 1) return scopedScopes[0]
  return [...scopedScopes].sort(compareText)[0]
}

function rehomeLegacyLayouts(layouts: VisualCompositionState['composition']['layouts'], targetScopeKey: string): Record<string, VisualLayoutOverride> {
  const result: Record<string, VisualLayoutOverride> = {}
  for (const [key, value] of Object.entries(layouts)) {
    const separator = key.indexOf('|')
    const device = separator > 0 ? key.slice(0, separator) : ''
    const target = separator > 0 ? key.slice(separator + 1) : ''
    if (device === 'global' && target) result[`${targetScopeKey}|${target}`] = value
    else result[key] = value
  }
  return result
}

function rehomeLegacyImport(state: VisualCompositionState, targetScopeKey: string): {readonly state: VisualCompositionState; readonly sourceScope: string} {
  // Legacy v1 exports kept regions/global intents and params in shared fields,
  // while scoped global exports keep them under paramsByScope.global. Re-home
  // those public values into the current device scope only; legacy global
  // records and other devices must stay untouched.
  const legacyIntents = {...state.intents.global, ...state.intents.regions}
  const paramsByScope = {...(state.composition.paramsByScope ?? {})}
  const globalScoped = paramsByScope.global
  delete paramsByScope.global
  const rehomedParams = {...state.composition.params, ...(globalScoped ?? {})}
  if (Object.keys(rehomedParams).length) paramsByScope[targetScopeKey] = Object.freeze({...paramsByScope[targetScopeKey], ...rehomedParams})
  const instanceParams = {...(state.composition.instanceParams ?? {})}
  const globalInstanceParams = instanceParams.global
  delete instanceParams.global
  if (globalInstanceParams) instanceParams[targetScopeKey] = Object.freeze({...instanceParams[targetScopeKey], ...globalInstanceParams})
  const optionParams = {...(state.composition.optionParams ?? {})}
  const globalOptionParams = optionParams.global
  delete optionParams.global
  if (globalOptionParams) optionParams[targetScopeKey] = Object.freeze({...optionParams[targetScopeKey], ...globalOptionParams})
  const legacyParamOwners = {...(state.composition.legacyParamOwners ?? {})}
  const globalParamOwners = legacyParamOwners.global
  delete legacyParamOwners.global
  if (globalParamOwners) legacyParamOwners[targetScopeKey] = Object.freeze({...legacyParamOwners[targetScopeKey], ...globalParamOwners})
  return {
    sourceScope: targetScopeKey,
    state: visualCompositionState(
      {...state.intents, regions: {}, global: {}, devices: {...state.intents.devices, [targetScopeKey]: legacyIntents}},
      {
        ...state.composition,
        params: {},
        layouts: rehomeLegacyLayouts(state.composition.layouts, targetScopeKey),
        paramsByScope: Object.keys(paramsByScope).length ? paramsByScope : {},
        instanceParams: Object.keys(instanceParams).length ? instanceParams : {},
        optionParams: Object.keys(optionParams).length ? optionParams : {},
        legacyParamOwners: Object.keys(legacyParamOwners).length ? legacyParamOwners : undefined
      }
    )
  }
}

function importedForTargetScope(state: VisualCompositionState, targetScopeKey: string): {readonly state: VisualCompositionState; readonly sourceScope?: string} {
  const scopedScopes = [...importedScopes(state)].filter(scope => scope !== 'global')
  if (!scopedScopes.length) return rehomeLegacyImport(state, targetScopeKey)
  return {state, sourceScope: chooseImportedSourceScope(scopedScopes, targetScopeKey)}
}

function buildImportMerge(parsedState: VisualCompositionState, target: EditTarget, current: VisualCompositionState) {
  const targetScopeKey = visualCompositionScopeKey({scope: 'device', device: target.device, window: target.window, platform: target.platform})
  const scopedImport = importedForTargetScope(parsedState, targetScopeKey)
  return mergeVisualCompositionImport(current, scopedImport.state, {
    scope: 'device',
    device: target.device,
    window: target.window,
    platform: target.platform,
    ...(scopedImport.sourceScope ? {sourceScope: scopedImport.sourceScope} : {})
  })
}

async function prepareImportSelection(merged: VisualCompositionState, baseline: EditorBaseline): Promise<ImportPrepareOutcome> {
  const prepared = await prepareVisualSelection({
    intents: merged.intents,
    composition: merged.composition,
    baseRevision: baseline.selectionRevision,
    baseStateRevision: baseline.stateRevision,
    expectedAccountEpoch: baseline.accountEpoch
  })
  if (prepared.ok) return {ok: true, prepared}
  const error = `无法准备导入的搭配：${failureLabel(prepared.reason)}`
  prepared.dispose()
  return {ok: false, error}
}

async function readImportFile(file: File): Promise<{readonly ok: true; readonly text: string} | {readonly ok: false; readonly error: string}> {
  if (file.size > 512 * 1024) return {ok: false, error: '导入文件过大'}
  try {
    return {ok: true, text: await file.text()}
  } catch {
    return {ok: false, error: '无法读取文件'}
  }
}

function createMoveDraft(draftView: VisualCompositionState, context: DraftEditContext, layoutTarget: string, selectedLayoutRef: string, effectiveRoot: VisualLayoutNode | undefined, layoutResolution: ReturnType<typeof resolveVisualLayout>, id: string, direction: -1 | 1): VisualCompositionState | undefined {
  if (!effectiveRoot || !selectedLayoutRef) return undefined
  const anchor = findMoveAnchor(effectiveRoot, id, direction)
  if (anchor) {
    const adjustment: VisualRegionAdjustment = 'before' in anchor ? {op: 'move', region: id, before: anchor.before} : {op: 'move', region: id, after: anchor.after}
    return withScopedDraftRegionAdjustment(draftView, {
      scope: context.scope,
      device: context.device,
      window: context.window,
      platform: context.platform,
      target: layoutTarget,
      layoutRef: selectedLayoutRef,
      region: id,
      adjustment
    })
  }
  if (!layoutResolution) return undefined
  const moved = moveLayoutRegion(effectiveRoot, id, direction)
  if (!moved) return undefined
  return withScopedDraftLayout(draftView, {
    scope: context.scope,
    device: context.device,
    window: context.window,
    platform: context.platform,
    target: layoutTarget,
    layoutRef: selectedLayoutRef,
    root: moved
  })
}

function createHideDraft(draftView: VisualCompositionState, context: DraftEditContext, layoutTarget: string, selectedLayoutRef: string, region: LayoutRegion | undefined): VisualCompositionState | undefined {
  if (!region || region.requiredAction || !selectedLayoutRef) return undefined
  return withScopedDraftRegionHide(draftView, {
    scope: context.scope,
    device: context.device,
    window: context.window,
    platform: context.platform,
    target: layoutTarget,
    layoutRef: selectedLayoutRef,
    region: region.id
  })
}

function createAddDraft(input: {
  readonly draftView: VisualCompositionState
  readonly context: DraftEditContext
  readonly layoutTarget: string
  readonly selectedLayoutRef: string
  readonly effectiveRoot: VisualLayoutNode | undefined
  readonly layoutResolution: ReturnType<typeof resolveVisualLayout>
  readonly allRegions: readonly LayoutRegion[]
  readonly template: VisualLayoutRegionTemplate | undefined
}): AddDraftResult | undefined {
  if (!input.effectiveRoot || !input.layoutResolution || !input.selectedLayoutRef || !input.template) return undefined
  const next = addLayoutRegion(input.effectiveRoot, input.template.node)
  if (!next) return undefined
  const beforeIds = new Set(input.allRegions.map(region => region.id))
  const added = collectLayoutRegions(next).find(region => !beforeIds.has(region.id))
  return {
    state: withScopedDraftLayout(input.draftView, {
      scope: input.context.scope,
      device: input.context.device,
      window: input.context.window,
      platform: input.context.platform,
      target: input.layoutTarget,
      layoutRef: input.selectedLayoutRef,
      root: next
    }),
    ...(added ? {added: added.id} : {})
  }
}

function createChoiceDraft(draftView: VisualCompositionState, context: {readonly scope: Scope; readonly device: string; readonly window: string; readonly platform: string}, target: string, value: string) {
  const choice = value === '__inherit' ? null : value
  return withScopedDraftChoice(draftView, {target, choice, scope: context.scope, device: context.device, window: context.window, platform: context.platform})
}

function createPresetDraft(draftView: VisualCompositionState, context: DraftEditContext, value: string, catalog?: VisualCatalogListing) {
  let choice: string | {readonly kind: 'builtin'} | null = value
  if (value === '__inherit') choice = null
  else if (value === '__builtin') choice = {kind: 'builtin'}
  const next = withScopedDraftPreset(draftView, choice, context)
  if (context.scope !== 'device' || typeof choice !== 'string') return next
  // Older resets pinned a built-in layout above the selected preset. Release
  // only the built-in pin on the surface this preset actually supplies.
  const preset = catalog?.available.find(item => item.category === 'presets' && item.reference === choice)
  const layout = preset && mergePresetDocument(preset.document, context.platform).layout
  const surface = layout && catalog?.available.find(item => item.category === 'layouts' && item.reference === layout)?.document.surface
  if (typeof surface !== 'string' || !surface) return next
  const target = visualLayoutTarget(surface)
  const key = visualCompositionScopeKey(context)
  if (next.intents.devices[key]?.[target]?.kind !== 'builtin') return next
  return withScopedDraftChoice(next, {...context, target, choice: null})
}

function createParamDraft(draftView: VisualCompositionState, context: DraftEditContext, key: string, value: VisualLayoutValue | null) {
  return withScopedDraftParam(draftView, key, value, {scope: context.scope, device: context.device, window: context.window, platform: context.platform})
}

function prepareEditorCommit(next: VisualCompositionState, baseline: EditorBaseline, target: EditTarget) {
  return prepareVisualSelection({
    intents: next.intents,
    composition: next.composition,
    context: {platform: target.platform, device: target.device, window: target.window},
    baseRevision: baseline.selectionRevision,
    baseStateRevision: baseline.stateRevision,
    expectedAccountEpoch: baseline.accountEpoch
  })
}

function useDraftHistory(hostState: VisualCompositionState, refreshBaseline: () => void) {
  const [draftState, setDraftState] = useState<VisualCompositionState>(() => hostState)
  const [past, setPast] = useState<VisualCompositionState[]>([])
  const [future, setFuture] = useState<VisualCompositionState[]>([])
  const [notice, setNotice] = useState('')
  const changeDraftState = useCallback(
    (next: VisualCompositionState) => {
      const normalized = normalizeEditorState(next)
      if (JSON.stringify(draftState) === JSON.stringify(normalized)) return
      setPast(stack => [...stack.slice(-49), draftState])
      setFuture([])
      setDraftState(normalized)
      setNotice('')
    },
    [draftState]
  )
  const changeDraft = useCallback(
    (next: VisualCompositionState) => {
      changeDraftState(next)
    },
    [changeDraftState]
  )
  const undo = useCallback(() => {
    if (!past.length) return
    setDraftState(past[past.length - 1])
    setPast(past.slice(0, -1))
    setFuture([draftState, ...future].slice(0, 50))
    setNotice('')
  }, [past, draftState, future])
  const redo = useCallback(() => {
    if (!future.length) return
    setDraftState(future[0])
    setFuture(future.slice(1))
    setPast([...past.slice(-49), draftState])
    setNotice('')
  }, [past, draftState, future])
  const discardDraft = useCallback(() => {
    setDraftState(hostState)
    setPast([])
    setFuture([])
    setNotice('')
    refreshBaseline()
  }, [hostState, refreshBaseline])
  const replaceDraft = useCallback((next: VisualCompositionState) => {
    setDraftState(normalizeEditorState(next))
  }, [])
  const resetHistory = useCallback((next: VisualCompositionState) => {
    setDraftState(normalizeEditorState(next))
    setPast([])
    setFuture([])
  }, [])
  return {draftState, past, future, notice, setNotice, changeDraftState, changeDraft, undo, redo, discardDraft, replaceDraft, resetHistory}
}

function usePreviewSnapshot(intents: VisualIntents, device: string, windowName: string, platform: string, initialSnapshot: VisualSelectionSnapshot) {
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
        const prepared = await prepareVisualSelection({intents, context: {device, window: windowName, platform}})
        if (cancelled) {
          prepared.dispose()
          return
        }
        if (prepared.ok) {
          setSnapshot(prepared.snapshot)
          setError('')
        } else {
          setError(failureLabel(prepared.reason))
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
  }, [intents, device, windowName, platform])
  return {snapshot, error, preparing}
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

type ImportFlowOptions = {
  readonly readBaseline: () => EditorBaseline
  readonly readTarget: () => EditTarget
  readonly readCurrentState: () => VisualCompositionState
  readonly isReadOnly: () => boolean
  readonly onApplied: (state: VisualCompositionState) => void
}

function useImportFlow(options: ImportFlowOptions) {
  const [open, setOpen] = useState(false)
  const input = useRef('')
  const [text, renderText] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [candidate, setCandidate] = useState<ImportCandidate>()
  const candidateRef = useRef<ImportCandidate | undefined>(undefined)
  const flowToken = useRef(0)
  const confirmingRef = useRef(false)
  const replaceCandidate = useCallback((next: ImportCandidate | undefined) => {
    candidateRef.current?.prepared.dispose()
    candidateRef.current = next
    setCandidate(next)
  }, [])
  useEffect(
    () => () => {
      flowToken.current += 1
      candidateRef.current?.prepared.dispose()
      candidateRef.current = undefined
    },
    []
  )

  const setText = (value: string) => {
    if (confirmingRef.current) return
    flowToken.current += 1
    input.current = value
    renderText(value)
    replaceCandidate(undefined)
    setBusy(false)
    setError('')
  }
  const close = () => {
    if (confirmingRef.current) return
    setText('')
    setOpen(false)
  }
  const parse = async () => {
    if (confirmingRef.current) return
    const token = ++flowToken.current
    setBusy(false)
    setError('')
    replaceCandidate(undefined)
    const parsed = parseVisualCompositionImport(input.current)
    if (!parsed.ok) {
      setError(parsed.reason)
      return
    }
    const target = options.readTarget()
    const currentState = options.readCurrentState()
    let merged: VisualCompositionState
    try {
      merged = buildImportMerge(parsed.state, target, currentState)
    } catch (mergeError) {
      if (mergeError instanceof VisualCompositionImportError) {
        setError(mergeError.message)
      } else {
        setError('无法合并导入的搭配')
      }
      return
    }
    const diffs = diffVisualComposition(currentState, merged)
    const baseline = options.readBaseline()
    setBusy(true)
    try {
      const outcome = await prepareImportSelection(merged, baseline)
      if (flowToken.current !== token) {
        if (outcome.ok) outcome.prepared.dispose()
        return
      }
      if (!outcome.ok) {
        setError(outcome.error)
        return
      }
      replaceCandidate({
        state: merged,
        prepared: outcome.prepared,
        missing: missingVisualDependencies(outcome.prepared.snapshot),
        warnings: parsed.warnings,
        diffs,
        target: {device: target.device, window: target.window, platform: target.platform}
      })
    } catch {
      if (flowToken.current === token) setError('无法准备导入的搭配')
    } finally {
      if (flowToken.current === token) setBusy(false)
    }
  }
  const confirm = async () => {
    const current = candidateRef.current
    if (!current || busy || confirmingRef.current) return
    if (options.isReadOnly()) {
      setError('当前为跨端只读预览，无法导入')
      return
    }
    const target = options.readTarget()
    if (target.device !== current.target.device || target.window !== current.target.window || target.platform !== current.target.platform) {
      setError('当前设备或窗口已变化，请重新解析导入内容')
      replaceCandidate(undefined)
      return
    }
    const token = flowToken.current
    confirmingRef.current = true
    setBusy(true)
    setError('')
    try {
      const committed = await commitVisualSelectionAsync(current.prepared)
      if (flowToken.current !== token) return
      if (!committed) {
        setError(`导入失败：${failureLabel(getVisualPreparedFailureReason(current.prepared))}`)
        replaceCandidate(undefined)
        return
      }
      replaceCandidate(undefined)
      setOpen(false)
      input.current = ''
      renderText('')
      setError('')
      options.onApplied(current.state)
    } catch {
      if (flowToken.current === token) setError('导入失败：无法保存搭配')
    } finally {
      confirmingRef.current = false
      if (flowToken.current === token) setBusy(false)
    }
  }
  const handleFile = async (file: File | undefined) => {
    if (!file || confirmingRef.current) return
    setText('')
    const token = flowToken.current
    const result = await readImportFile(file)
    if (flowToken.current !== token) return
    if (result.ok) setText(result.text)
    else setError(result.error)
  }
  return {open, setOpen, text, setText, error, busy, candidate, readOnly: options.isReadOnly(), close, parse, confirm, handleFile}
}

export type CompositionImportFlow = ReturnType<typeof useImportFlow>

type ParamResolutionContext = {readonly platform: string; readonly device: string; readonly window: string}
type ResolvedInstanceParam = ReturnType<typeof resolveVisualInstanceParams>[number]

function resolvedInstanceParamLookup(snapshot: VisualSelectionSnapshot | undefined, composition: VisualCompositionState['composition'], context: ParamResolutionContext) {
  const resolved = new Map<string, ResolvedInstanceParam>()
  for (const item of resolveVisualInstanceParams(snapshot, composition, {context})) {
    const key = visualInstanceParamIdentityKey(item.identity)
    if (key) resolved.set(key, item)
  }
  return resolved
}

function paramStateFor(
  param: DeclaredParam,
  resolved: ReadonlyMap<string, ResolvedInstanceParam>,
  draftState: VisualCompositionState,
  editScope: 'device' | 'global',
  previewDevice: string,
  editWindow: string,
  currentPlatform: string,
  effectiveParams: Readonly<Record<string, VisualLayoutValue>>,
  scopeParams: Readonly<Record<string, VisualLayoutValue>>
): {readonly value: VisualLayoutValue; readonly overridden: boolean} {
  if (!param.identity) {
    return {
      value: effectiveParams[param.id] ?? param.default,
      overridden: Object.prototype.hasOwnProperty.call(scopeParams, param.id)
    }
  }
  const key = visualInstanceParamIdentityKey(param.identity)
  const found = key ? resolved.get(key) : undefined
  const draft = {...draftState, scope: editScope, device: previewDevice, ...(editWindow ? {window: editWindow} : {}), platform: currentPlatform}
  return {
    value: found?.found && found.value !== undefined ? found.value : param.default,
    overridden: getScopedDraftInstanceParam(draft, param.identity, {declaration: param}) !== undefined
  }
}

function compositionParamState(input: {
  readonly declaredParams: readonly DeclaredParam[]
  readonly draftState: VisualCompositionState
  readonly effectiveParams: Readonly<Record<string, VisualLayoutValue>>
  readonly scopeParams: Readonly<Record<string, VisualLayoutValue>>
  readonly snapshot: VisualSelectionSnapshot | undefined
  readonly editScope: 'device' | 'global'
  readonly previewDevice: string
  readonly editWindow: string
  readonly currentPlatform: string
}) {
  const resolutionContext = {platform: input.currentPlatform, device: input.previewDevice, window: input.editWindow}
  const composition = lockVisualLegacyParamOwners(input.snapshot, input.draftState.composition, {context: resolutionContext})
  const resolved = resolvedInstanceParamLookup(input.snapshot, composition, resolutionContext)
  const values: Record<string, VisualLayoutValue | undefined> = {}
  const overridden: Record<string, boolean> = {}
  for (const param of input.declaredParams) {
    const state = paramStateFor(param, resolved, input.draftState, input.editScope, input.previewDevice, input.editWindow, input.currentPlatform, input.effectiveParams, input.scopeParams)
    values[param.instanceId] = state.value
    overridden[param.instanceId] = state.overridden
  }
  return {values, overridden}
}

export function useCompositionEditor() {
  const hostSnapshot = useVisualSelection()
  useCompositionSnapshot()
  const hostState = visualCompositionState(getVisualIntents(), getVisualComposition())
  const currentPlatform = hostSnapshot.platform || 'linux'
  const currentWindow = hostSnapshot.window || 'main'
  const currentDevice = hostSnapshot.device || 'desktop'
  const lockedHostState = useMemo(() => {
    const composition = lockVisualLegacyParamOwners(hostSnapshot, hostState.composition, {context: {platform: currentPlatform, device: currentDevice, window: currentWindow}})
    return composition === hostState.composition ? hostState : {...hostState, composition}
  }, [hostState, hostSnapshot, currentPlatform, currentDevice, currentWindow])
  const [applying, setApplying] = useState(false)
  const [previewDevice, setPreviewDevice] = useState(() => defaultPreviewDevice(hostSnapshot.device))
  const [scope, setScope] = useState<Scope>('device')
  const initialTarget = defaultTargetFor(hostSnapshot.platform, hostSnapshot.device, hostSnapshot.window)
  const [layoutTarget, setLayoutTarget] = useState(initialTarget)
  const [selectedRegion, setSelectedRegion] = useState<string>()
  const [templateId, setTemplateId] = useState(initialTarget === 'layout:floating-lyrics' ? FLOATING_LAYOUT_REGION_TEMPLATES[0].id : VISUAL_LAYOUT_REGION_TEMPLATES[0].id)
  const [baseline, setBaseline] = useState<EditorBaseline>(() => readEditorBaseline())
  const refreshBaseline = useCallback(() => {
    setBaseline(readEditorBaseline())
  }, [])
  const {draftState, past, future, notice, setNotice, changeDraftState, changeDraft, undo, redo, discardDraft, replaceDraft, resetHistory} = useDraftHistory(lockedHostState, refreshBaseline)
  const availableTargets = useMemo(() => availableTargetsFor(currentPlatform, currentDevice), [currentPlatform, currentDevice])
  const readOnlyPreview = readOnlyPreviewFor(currentDevice, previewDevice)
  const editWindow = editWindowFor(previewDevice, currentDevice, currentWindow)
  const editScope: 'device' | 'global' = scope === 'global' ? 'global' : 'device'
  const editContext: DraftEditContext = {scope: editScope, device: previewDevice, window: editWindow, platform: currentPlatform}
  const editTarget: EditTarget = {device: previewDevice, window: editWindow, platform: currentPlatform}
  const draftView = useMemo(() => visualCompositionDraft(draftState.intents, draftState.composition, editScope, previewDevice, {window: editWindow, platform: currentPlatform}), [draftState, editScope, previewDevice, editWindow, currentPlatform])
  const {catalog, catalogError} = useCatalogListing(hostSnapshot.revision)
  const preview = usePreviewSnapshot(draftState.intents, previewDevice, editWindow, currentPlatform, hostSnapshot)

  const layoutSurface = layoutTarget.slice('layout:'.length)
  const regionTemplates: readonly VisualLayoutRegionTemplate[] = layoutSurface === 'floating-lyrics' ? FLOATING_LAYOUT_REGION_TEMPLATES : VISUAL_LAYOUT_REGION_TEMPLATES
  const surfaceResolution = useMemo(() => resolveVisualSurfaceLayout(preview.snapshot, draftState.composition, layoutSurface), [preview.snapshot, draftState.composition, layoutSurface])
  const effectiveTarget = surfaceResolution?.target ?? layoutTarget
  const layoutResolution = resolveVisualLayout(preview.snapshot, effectiveTarget)
  const selectedLayoutRef = surfaceResolution?.layoutRef ?? layoutResolution?.entry.reference ?? ''
  const effectiveRoot = surfaceResolution ? selectLayoutRoot(surfaceResolution.layout, deviceWidthFor(previewDevice)) : undefined
  const allRegions = effectiveRoot ? collectLayoutRegions(effectiveRoot) : []
  const regions = allRegions.filter(region => !region.hidden)
  const selected = regions.find(region => region.id === selectedRegion) ?? regions[0]
  const draftPreviewSnapshot = useMemo(() => (preview.snapshot ? {...preview.snapshot, intents: draftState.intents} : undefined), [preview.snapshot, draftState.intents])
  const draftResolutionContext = {platform: currentPlatform, device: previewDevice, window: editWindow}
  const declaredParams = useMemo(() => collectDeclaredParams(preview.snapshot, {composition: draftState.composition, context: {platform: currentPlatform, device: previewDevice, window: editWindow}}), [preview.snapshot, draftState.composition, currentPlatform, previewDevice, editWindow])
  const effectiveParams = resolveEffectiveVisualParams(draftPreviewSnapshot, draftState.composition, draftResolutionContext)
  const lyricScale = resolveVisualLyricScale(draftPreviewSnapshot, draftState.composition, draftResolutionContext)
  const scopeParams = useMemo(() => getVisualScopeParams(draftState.composition, {scope: editScope, device: previewDevice, window: editWindow, platform: currentPlatform}), [draftState.composition, editScope, previewDevice, editWindow, currentPlatform])
  const paramState = useMemo(
    () =>
      compositionParamState({
        declaredParams,
        draftState,
        effectiveParams,
        scopeParams,
        snapshot: preview.snapshot,
        editScope,
        previewDevice,
        editWindow,
        currentPlatform
      }),
    [declaredParams, draftState, effectiveParams, scopeParams, preview.snapshot, editScope, previewDevice, editWindow, currentPlatform]
  )
  const diffs = useMemo(() => diffVisualComposition(hostState, draftState), [hostState, draftState])
  const missing = useMemo(() => (preview.snapshot ? missingVisualDependencies(preview.snapshot) : []), [preview.snapshot])

  const updateComposition = (next: VisualCompositionState) => {
    if (readOnlyPreview) return
    const snapshot = preview.snapshot ?? hostSnapshot
    const composition = lockVisualLegacyParamOwners(snapshot, next.composition, {context: {platform: currentPlatform, device: previewDevice, window: editWindow}})
    changeDraftState(composition === next.composition ? next : {...next, composition})
  }
  const moveRegion = (id: string, direction: -1 | 1) => {
    if (readOnlyPreview) return
    const next = createMoveDraft(draftView, editContext, effectiveTarget, selectedLayoutRef, effectiveRoot, layoutResolution, id, direction)
    if (next) updateComposition(next)
  }
  const removeRegion = (id: string) => {
    if (readOnlyPreview) return
    const region = regions.find(item => item.id === id)
    const next = createHideDraft(draftView, editContext, effectiveTarget, selectedLayoutRef, region)
    if (next) updateComposition(next)
  }
  const restoreRegion = (id: string) => {
    if (readOnlyPreview || !selectedLayoutRef || !allRegions.some(region => region.id === id)) return
    const scopeKey = visualCompositionScopeKey({scope: editScope, device: previewDevice, window: editWindow, platform: currentPlatform})
    const collected = collectEffectiveVisualAdjustments(draftState.composition.adjustments, {platform: currentPlatform, device: previewDevice, window: editWindow, target: effectiveTarget, layoutRef: selectedLayoutRef})
    const lowerAffects = collected.layers.some(layer => layer.scope !== scopeKey && layer.adjustments.some(adjustment => adjustment.region === id && adjustment.op !== 'restore'))
    const options = {scope: editScope, device: previewDevice, window: editWindow, platform: currentPlatform, target: effectiveTarget, layoutRef: selectedLayoutRef, region: id}
    const next = lowerAffects ? withScopedDraftRegionRestore(draftView, options) : clearScopedDraftRegionAdjustment(draftView, options)
    updateComposition(next)
  }
  const addRegion = () => {
    if (readOnlyPreview) return
    const template = regionTemplates.find(item => item.id === templateId) ?? regionTemplates[0]
    const result = createAddDraft({draftView, context: editContext, layoutTarget: effectiveTarget, selectedLayoutRef, effectiveRoot, layoutResolution, allRegions, template})
    if (!result) return
    updateComposition(result.state)
    if (result.added) setSelectedRegion(result.added)
  }
  const setBinding = (regionId: string, value: string) => {
    if (readOnlyPreview) return
    const target = regionId.startsWith('region:') ? regionId : `region:${regionId}`
    updateComposition(createChoiceDraft(draftView, {scope, device: previewDevice, window: editWindow, platform: currentPlatform}, target, value))
  }
  const setLayoutChoice = (value: string) => {
    if (readOnlyPreview) return
    updateComposition(createChoiceDraft(draftView, {scope, device: previewDevice, window: editWindow, platform: currentPlatform}, layoutTarget, value))
  }
  const changeLayoutTarget = useCallback((value: string) => {
    if (typeof value !== 'string' || !value.startsWith('layout:') || value.length <= 'layout:'.length) return
    setLayoutTarget(value)
    setSelectedRegion(undefined)
    setTemplateId(value === 'layout:floating-lyrics' ? FLOATING_LAYOUT_REGION_TEMPLATES[0].id : VISUAL_LAYOUT_REGION_TEMPLATES[0].id)
  }, [])
  const selectPreset = (value: string) => {
    if (readOnlyPreview) return
    updateComposition(createPresetDraft(draftView, editContext, value, catalog))
    if (!availableTargets.some(option => option.value === layoutTarget)) {
      changeLayoutTarget(defaultTargetFor(currentPlatform, currentDevice, currentWindow))
    }
  }
  const changeParam = (paramOrKey: DeclaredParam | string, value: VisualLayoutValue | null) => {
    if (readOnlyPreview) return
    if (typeof paramOrKey !== 'string') {
      if (value !== null && !isVisualParamValueCompatible(paramOrKey, value)) return
      if (paramOrKey.identity) {
        updateComposition(
          withScopedDraftInstanceParam(draftView, paramOrKey.identity, value, {
            scope: editContext.scope,
            device: editContext.device,
            window: editContext.window,
            platform: editContext.platform,
            declaration: paramOrKey
          })
        )
        return
      }
    }
    const key = typeof paramOrKey === 'string' ? paramOrKey : paramOrKey.id
    updateComposition(createParamDraft(draftView, editContext, key, value))
  }
  const changeLyricScale = (scale: number) => {
    if (readOnlyPreview) return
    const normalized = normalizeVisualLyricScale(scale)
    const scopeOptions = {scope: editScope, device: previewDevice, window: editWindow, platform: currentPlatform}
    const baselineScope = getVisualScopeParams(hostState.composition, scopeOptions)
    const hasExplicitBaseline = Object.prototype.hasOwnProperty.call(baselineScope, VISUAL_LYRIC_SCALE_PARAM)
    const inheritedBaseline = resolveVisualLyricScale(hostSnapshot, hostState.composition, {platform: currentPlatform, device: previewDevice, window: editWindow})
    // Returning to 100% from an inherited 100% baseline restores the draft to
    // clean instead of persisting an explicit 1 override. An explicit 100%
    // already stored at this scope (possibly overriding a non-100% inherited
    // value) must stay explicit, so only clear when the baseline has none.
    const clearsEdit = normalized === 1 && !hasExplicitBaseline && Math.abs(inheritedBaseline - 1) < 1e-9
    updateComposition(createParamDraft(draftView, editContext, VISUAL_LYRIC_SCALE_PARAM, clearsEdit ? null : normalized))
  }
  const useBuiltinDefault = () => {
    if (readOnlyPreview) return
    setScope('device')
    updateComposition(createBuiltinDefaultDraft(draftState, editContext))
  }
  const inheritDevice = () => {
    if (readOnlyPreview) return
    setScope('device')
    const scoped = visualCompositionDraft(draftState.intents, draftState.composition, 'device', previewDevice, {window: editWindow, platform: currentPlatform})
    const next = restoreVisualScopeDraft(scoped, {scope: 'device', device: previewDevice, window: editWindow, platform: currentPlatform})
    updateComposition(normalizeEditorState(next))
  }
  const resetDefaults = useBuiltinDefault

  const applyDraft = async () => {
    if (readOnlyPreview) {
      setNotice('当前为跨端只读预览，无法保存')
      return
    }
    setApplying(true)
    setNotice('')
    let prepared: PreparedVisualSelection | undefined
    try {
      prepared = await prepareEditorCommit(draftState, baseline, editTarget)
      if (!prepared.ok) {
        setNotice(`应用失败：${failureLabel(prepared.reason)}`)
        return
      }
      const committed = await commitVisualSelectionAsync(prepared)
      if (!committed) {
        setNotice(`应用失败：${failureLabel(getVisualPreparedFailureReason(prepared))}`)
        return
      }
      replaceDraft(visualCompositionState(getVisualIntents(), getVisualComposition()))
      refreshBaseline()
      setNotice('已应用当前搭配，播放与队列保持不变')
    } catch {
      setNotice('应用失败：无法保存搭配')
    } finally {
      prepared?.dispose()
      setApplying(false)
    }
  }
  const exportDraft = () => {
    const payload = exportVisualCompositionScope(draftState.intents, draftState.composition, {
      scope: editScope,
      device: previewDevice,
      window: editWindow,
      platform: currentPlatform
    })
    const text = JSON.stringify(payload, null, 2) + '\n'
    const downloaded = downloadJson('bilimusic-composition.json', text)
    setNotice(downloaded ? '已导出搭配 JSON，仅包含公开引用与外观参数' : '当前环境无法下载文件')
  }
  const importFlow = useImportFlow({
    readBaseline: () => baseline,
    readTarget: () => editTarget,
    readCurrentState: () => visualCompositionState(getVisualIntents(), getVisualComposition()),
    isReadOnly: () => readOnlyPreview,
    onApplied: () => {
      resetHistory(visualCompositionState(getVisualIntents(), getVisualComposition()))
      refreshBaseline()
      setNotice('已导入可用的搭配内容，缺项已回退到内置')
    }
  })

  const undoDraft = () => {
    if (readOnlyPreview) return
    undo()
  }
  const redoDraft = () => {
    if (readOnlyPreview) return
    redo()
  }
  const changeDraftSafe = (next: VisualCompositionState) => {
    if (readOnlyPreview) return
    changeDraft(next)
  }

  return {
    hostSnapshot,
    draft: draftView,
    past,
    future,
    notice,
    applying,
    previewDevice,
    setPreviewDevice,
    previewWindow: editWindow,
    scope,
    setScope,
    layoutTarget,
    setLayoutTarget,
    changeLayoutTarget,
    availableTargets,
    readOnlyPreview,
    lyricScale,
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
    allRegions,
    regions,
    selected,
    declaredParams,
    effectiveParams,
    scopeParams,
    paramValues: paramState.values,
    paramOverrides: paramState.overridden,
    diffs,
    missing,
    adjustmentReport: surfaceResolution?.adjustmentReport,
    overrideScope: editScope,
    changeDraft: changeDraftSafe,
    undo: undoDraft,
    redo: redoDraft,
    discardDraft,
    moveRegion,
    removeRegion,
    restoreRegion,
    addRegion,
    setBinding,
    setLayoutChoice,
    selectPreset,
    changeParam,
    changeLyricScale,
    useBuiltinDefault,
    inheritDevice,
    applyDraft,
    resetDefaults,
    exportDraft,
    importFlow
  }
}
