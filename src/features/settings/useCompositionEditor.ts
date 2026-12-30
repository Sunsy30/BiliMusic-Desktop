import {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {inspectCompositionParams} from '../visual/compositionModel'
import {inspectVisualIntents} from '../visual/rules'
import {
  VISUAL_BUTTON_BINDING_WILDCARD_REF,
  VISUAL_LAYOUT_REGION_TEMPLATES,
  VISUAL_LYRIC_SCALE_PARAM,
  VisualCompositionImportError,
  addLayoutRegion,
  assignAction,
  clearScopedDraftRegionAdjustment,
  collectEffectiveVisualAdjustments,
  collectLayoutRegions,
  commitVisualSelectionAsync,
  diffVisualComposition,
  exportVisualCompositionScope,
  getButtonBindingSurfaceSupport,
  getVisualComposition,
  getVisualEditSnapshot,
  getVisualIntents,
  getVisualPreparedFailureReason,
  getScopedDraftInstanceParam,
  getScopedDraftOptionParam,
  getVisualScopeParams,
  getVisualSelection,
  isBuiltinCompositionSnapshot,
  isBuiltinLayoutSurface,
  isVisualOptionValueCompatible,
  lockVisualLegacyParamOwners,
  listVisualContributions,
  mergeVisualCompositionImport,
  missingVisualDependencies,
  normalizeButtonBindingCompositionRef,
  normalizeButtonBindingLayoutRef,
  normalizeButtonBindingSurface,
  normalizeVisualComposition,
  normalizeVisualLyricScale,
  parseVisualInstanceParamEntryKey,
  parseVisualLayoutAdjustmentKey,
  parseVisualCompositionImport,
  createBuiltinDefaultDraft,
  mergePresetDocument,
  prepareVisualSelection,
  resetButtonGroup,
  resetButtonSurface,
  resolveButtonBindings,
  resolveEffectiveVisualParams,
  resolveVisualInstanceParams,
  resolveVisualLayout,
  resolveVisualLyricScale,
  resolveVisualSurfaceLayout,
  restoreButtonPosition,
  restoreVisualScopeDraft,
  selectLayoutRoot,
  visualActiveCompositionRef,
  visualActivePresetOptions,
  visualAdjustmentScopeChain,
  visualLayoutAdjustmentKey,
  visualLayoutTarget,
  visualInstanceParamIdentityKey,
  visualCompositionDraft,
  visualCompositionScopeKey,
  visualCompositionState,
  withScopedDraftChoice,
  withScopedDraftInstanceParam,
  withScopedDraftLayout,
  withScopedDraftOptionParam,
  withScopedDraftParam,
  withScopedDraftPreset,
  withScopedDraftRegionAdjustment,
  withScopedDraftRegionHide,
  withScopedDraftRegionRestore,
  type AssignButtonActionResult,
  type ButtonActionId,
  type ButtonPositionGroup,
  type PreparedVisualSelection,
  type ResolvedButtonBindings,
  type VisualAdjustmentContext,
  type VisualButtonBindingScopes,
  type VisualCatalogListing,
  type VisualCompositionDiff,
  type VisualCompositionState,
  type VisualIntents,
  type VisualLayoutNode,
  type VisualLayoutOverride,
  type VisualLayoutRegionTemplate,
  type VisualLayoutValue,
  type VisualRegionAdjustment,
  type VisualSelectionSnapshot
} from '../visual/index'
import {deriveHostButtonCapabilities, validateButtonBindingsForImport} from '../visual/buttonBindings'
import {FLOATING_LAYOUT_REGION_TEMPLATES} from '../lyrics/floatingLyricsLayout'
import {useCompactLayout} from '../../shared/useCompactLayout'
import {
  REASON_LABELS,
  availableTargetsFor,
  collectDeclaredParams,
  collectEditorOptions,
  defaultTargetFor,
  deviceWidthFor,
  downloadJson,
  isEditorParamValueCompatible,
  normalizeButtonBindingsPresentation,
  readOnlyPreviewFor,
  useCompositionSnapshot,
  useVisualSelection,
  type DeclaredParam,
  type ImportCandidate,
  type ImportTarget,
  type Scope
} from './compositionEditorData'

type EditorBaseline = {
  readonly selectionRevision: number
  readonly stateRevision: number
  readonly accountEpoch: number
}

const EMPTY_HIGHLIGHTED_BUTTONS: readonly string[] = []

type EditTarget = ImportTarget

type DraftEditContext = {
  readonly scope: 'device' | 'global'
  readonly device: string
  readonly window: string
  readonly platform: string
}

type ImportPrepareOutcome = {readonly ok: true; readonly prepared: Extract<PreparedVisualSelection, {readonly ok: true}>} | {readonly ok: false; readonly error: string}

type ImportParseOutcome = {readonly ok: true; readonly state: VisualCompositionState; readonly warnings: readonly string[]} | {readonly ok: false; readonly error: string}

type ImportMergeOutcome = {readonly ok: true; readonly state: VisualCompositionState; readonly diffs: readonly VisualCompositionDiff[]} | {readonly ok: false; readonly error: string}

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

function findVisibleSiblingRegions(node: VisualLayoutNode, id: string): readonly string[] | undefined {
  const children = node.children
  if (!children?.length) return undefined
  if (children.some(child => child.type === 'region' && child.id === id && !child.hidden)) {
    return children.filter((child): child is VisualLayoutNode & {readonly id: string} => child.type === 'region' && Boolean(child.id) && !child.hidden).map(child => child.id)
  }
  for (const child of children) {
    const found = findVisibleSiblingRegions(child, id)
    if (found) return found
  }
  return undefined
}

function findMoveAnchor(root: VisualLayoutNode, id: string, direction: -1 | 1): {readonly before: string} | {readonly after: string} | undefined {
  const ids = findVisibleSiblingRegions(root, id)
  if (!ids) return undefined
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
  for (const key of Object.keys(state.composition.buttonBindings ?? {})) addScope(key)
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

// Each legacy table can be valid alone but overflow when combined. Check
// before visualCompositionState normalizes and discards excess entries.
function validateLegacyMerge(choices: VisualCompositionState['intents']['global'], params: VisualCompositionState['composition']['params']) {
  if (!inspectCompositionParams(params).ok) throw new VisualCompositionImportError('合并后的外观参数超出预算，已拒绝导入', 'params-over-budget')
  if (!inspectVisualIntents({version: 1, global: choices}).ok) throw new VisualCompositionImportError('合并后的搭配意图超出预算，已拒绝导入', 'intents-over-budget')
}

function rehomeLegacyButtonBindings(raw: VisualCompositionState['composition']['buttonBindings'], targetScopeKey: string): VisualCompositionState['composition']['buttonBindings'] {
  if (!raw) return undefined
  const buttonBindings: Record<string, VisualButtonBindingScopes[string]> = {...raw}
  const globalButtonBindings = buttonBindings.global
  if (globalButtonBindings && targetScopeKey !== 'global') {
    delete buttonBindings.global
    buttonBindings[targetScopeKey] = globalButtonBindings
  }
  return buttonBindings
}

function rehomeLegacyAdjustments(adjustments: VisualCompositionState['composition']['adjustments'], targetScopeKey: string): VisualCompositionState['composition']['adjustments'] {
  if (!adjustments) return undefined
  const result: Record<string, readonly VisualRegionAdjustment[]> = {}
  for (const [key, value] of Object.entries(adjustments)) {
    const parsed = parseVisualLayoutAdjustmentKey(key)
    if (parsed && parsed.scope === 'global' && targetScopeKey !== 'global') {
      const targetKey = visualLayoutAdjustmentKey(targetScopeKey, parsed.target, parsed.layoutRef)
      if (targetKey) {
        result[targetKey] = value
        continue
      }
    }
    result[key] = value
  }
  return Object.keys(result).length ? result : undefined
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
  validateLegacyMerge(legacyIntents, rehomedParams)
  if (Object.keys(rehomedParams).length) paramsByScope[targetScopeKey] = Object.freeze({...paramsByScope[targetScopeKey], ...rehomedParams})
  const instanceParams = {...(state.composition.instanceParams ?? {})}
  const globalInstanceParams = instanceParams.global
  delete instanceParams.global
  if (globalInstanceParams) instanceParams[targetScopeKey] = Object.freeze({...instanceParams[targetScopeKey], ...globalInstanceParams})
  const optionParams = {...(state.composition.optionParams ?? {})}
  const globalOptionParams = optionParams.global
  delete optionParams.global
  if (globalOptionParams) optionParams[targetScopeKey] = Object.freeze({...optionParams[targetScopeKey], ...globalOptionParams})
  const buttonBindings = rehomeLegacyButtonBindings(state.composition.buttonBindings, targetScopeKey)
  const adjustments = rehomeLegacyAdjustments(state.composition.adjustments, targetScopeKey)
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
        ...(adjustments ? {adjustments} : {adjustments: undefined}),
        paramsByScope: Object.keys(paramsByScope).length ? paramsByScope : {},
        instanceParams: Object.keys(instanceParams).length ? instanceParams : {},
        optionParams: Object.keys(optionParams).length ? optionParams : {},
        buttonBindings,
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

function parseImportPayload(text: string): ImportParseOutcome {
  const parsed = parseVisualCompositionImport(text)
  if (!parsed.ok) return {ok: false, error: parsed.reason}
  return {ok: true, state: parsed.state, warnings: parsed.warnings}
}

function mergeImportPayload(parsed: Extract<ImportParseOutcome, {readonly ok: true}>, target: EditTarget, currentState: VisualCompositionState): ImportMergeOutcome {
  let state: VisualCompositionState
  try {
    state = buildImportMerge(parsed.state, target, currentState)
  } catch (mergeError) {
    if (mergeError instanceof VisualCompositionImportError) return {ok: false, error: mergeError.message}
    return {ok: false, error: '无法合并导入的搭配'}
  }
  return {ok: true, state, diffs: diffVisualComposition(currentState, state)}
}

function resolveButtonLayoutRef(selectedLayoutRef: string, surfaceResolution: ReturnType<typeof resolveVisualSurfaceLayout>, layoutSurface: string): string {
  if (selectedLayoutRef) return selectedLayoutRef
  if (surfaceResolution && isBuiltinLayoutSurface(surfaceResolution)) return `builtin/${layoutSurface}`
  return VISUAL_BUTTON_BINDING_WILDCARD_REF
}

function collectScopedButtonSurfaces(scopedTable: VisualButtonBindingScopes[string] | undefined): Set<string> {
  const surfaces = new Set<string>()
  if (!scopedTable) return surfaces
  for (const bySurface of Object.values(scopedTable)) {
    for (const surface of Object.keys(bySurface)) surfaces.add(surface)
  }
  return surfaces
}

function validatePreparedImportButtonBindings(merged: VisualCompositionState, snapshot: VisualSelectionSnapshot, target: EditTarget): {readonly ok: true} | {readonly ok: false; readonly reason: string} {
  const scopeKey = visualCompositionScopeKey({scope: 'device', device: target.device, window: target.window, platform: target.platform})
  const surfaces = collectScopedButtonSurfaces(merged.composition.buttonBindings?.[scopeKey])
  if (!surfaces.size) return {ok: true}
  const compositionRef = visualActiveCompositionRef(snapshot) ?? VISUAL_BUTTON_BINDING_WILDCARD_REF
  const width = deviceWidthFor(target.device)
  for (const surface of surfaces) {
    if (getButtonBindingSurfaceSupport(surface).support !== 'editable') continue
    const surfaceResolution = resolveVisualSurfaceLayout(snapshot, merged.composition, surface)
    if (!surfaceResolution) continue
    const layoutRoot = selectLayoutRoot(surfaceResolution.layout, width)
    const layoutRef = resolveButtonLayoutRef(surfaceResolution.layoutRef, surfaceResolution, surface)
    const capabilities = deriveHostButtonCapabilities(surface, undefined, {hasTrack: true, preview: true})
    const check = validateButtonBindingsForImport(merged.composition, {
      surface,
      layoutRoot,
      layoutRef,
      compositionRef,
      scope: scopeKey,
      platform: target.platform,
      device: target.device,
      window: target.window,
      width,
      capabilities,
      snapshot: surfaceResolution.snapshot ?? snapshot,
      lyricsToggleOmitted: isBuiltinLayoutSurface(surfaceResolution) && builtinPageOmitsLyricsToggle(surface)
    })
    if (!check.ok) return {ok: false, reason: check.reason}
  }
  return {ok: true}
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

function createMoveDraft(draftView: VisualCompositionState, context: DraftEditContext, layoutTarget: string, selectedLayoutRef: string, effectiveRoot: VisualLayoutNode | undefined, id: string, direction: -1 | 1): VisualCompositionState | undefined {
  if (!effectiveRoot || !selectedLayoutRef) return undefined
  const anchor = findMoveAnchor(effectiveRoot, id, direction)
  if (!anchor) return undefined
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

const DRAFT_COALESCE_WINDOW_MS = 800

type DraftChangeOptions = {
  readonly coalesceKey?: string
}

type DraftHistoryState = {
  readonly draftState: VisualCompositionState
  readonly past: readonly VisualCompositionState[]
  readonly future: readonly VisualCompositionState[]
}

function useDraftHistory(hostState: VisualCompositionState, refreshBaseline: () => void) {
  const initialHistory: DraftHistoryState = {draftState: hostState, past: [], future: []}
  const [history, setHistory] = useState<DraftHistoryState>(() => initialHistory)
  const historyRef = useRef<DraftHistoryState>(history)
  const [notice, setNotice] = useState('')
  const coalesceRef = useRef<{key: string; timestamp: number} | null>(null)
  const gestureKeyRef = useRef<string | null>(null)

  const commitHistory = useCallback((next: DraftHistoryState) => {
    historyRef.current = next
    setHistory(next)
  }, [])

  const beginGesture = useCallback((key: string) => {
    if (!key) return
    coalesceRef.current = null
    gestureKeyRef.current = key
  }, [])

  const endGesture = useCallback(() => {
    gestureKeyRef.current = null
    coalesceRef.current = null
  }, [])

  const changeDraftState = useCallback(
    (next: VisualCompositionState, options?: DraftChangeOptions) => {
      const current = historyRef.current
      const normalized = normalizeEditorState(next)
      const nextSerialized = JSON.stringify(normalized)
      if (JSON.stringify(current.draftState) === nextSerialized) return
      const key = options?.coalesceKey
      if (key) {
        const now = Date.now()
        const hasEntry = coalesceRef.current?.key === key
        const sameGesture = hasEntry && gestureKeyRef.current === key
        const sameWindow = hasEntry && now - coalesceRef.current!.timestamp <= DRAFT_COALESCE_WINDOW_MS
        if ((sameGesture || sameWindow) && current.past.length > 0) {
          const previous = current.past[current.past.length - 1]
          if (JSON.stringify(previous) === nextSerialized) {
            coalesceRef.current = null
            commitHistory({draftState: normalized, past: current.past.slice(0, -1), future: []})
            setNotice('')
            return
          }
          coalesceRef.current = {key, timestamp: now}
          commitHistory({draftState: normalized, past: current.past, future: []})
          setNotice('')
          return
        }
        coalesceRef.current = {key, timestamp: now}
      } else {
        coalesceRef.current = null
        gestureKeyRef.current = null
      }
      commitHistory({
        draftState: normalized,
        past: [...current.past.slice(-49), current.draftState],
        future: []
      })
      setNotice('')
    },
    [commitHistory]
  )
  const changeDraft = useCallback(
    (next: VisualCompositionState) => {
      changeDraftState(next)
    },
    [changeDraftState]
  )
  const undo = useCallback(() => {
    coalesceRef.current = null
    gestureKeyRef.current = null
    const current = historyRef.current
    if (!current.past.length) return
    commitHistory({
      draftState: current.past[current.past.length - 1],
      past: current.past.slice(0, -1),
      future: [current.draftState, ...current.future].slice(0, 50)
    })
    setNotice('')
  }, [commitHistory])
  const redo = useCallback(() => {
    coalesceRef.current = null
    gestureKeyRef.current = null
    const current = historyRef.current
    if (!current.future.length) return
    commitHistory({
      draftState: current.future[0],
      past: [...current.past.slice(-49), current.draftState],
      future: current.future.slice(1)
    })
    setNotice('')
  }, [commitHistory])
  const discardDraft = useCallback(() => {
    coalesceRef.current = null
    gestureKeyRef.current = null
    commitHistory({draftState: hostState, past: [], future: []})
    setNotice('')
    refreshBaseline()
  }, [commitHistory, hostState, refreshBaseline])
  const resetHistory = useCallback(
    (next: VisualCompositionState) => {
      coalesceRef.current = null
      gestureKeyRef.current = null
      commitHistory({draftState: normalizeEditorState(next), past: [], future: []})
    },
    [commitHistory]
  )
  return {
    draftState: history.draftState,
    past: history.past,
    future: history.future,
    notice,
    setNotice,
    beginGesture,
    endGesture,
    changeDraftState,
    changeDraft,
    undo,
    redo,
    discardDraft,
    resetHistory
  }
}

type PreviewRequest = {
  readonly intentsKey: string
  readonly device: string
  readonly windowName: string
  readonly platform: string
}

function samePreviewRequest(left: PreviewRequest, right: PreviewRequest) {
  return left.intentsKey === right.intentsKey && left.device === right.device && left.windowName === right.windowName && left.platform === right.platform
}

function visualSnapshotSignature(snapshot: VisualSelectionSnapshot) {
  const entries = Object.keys(snapshot.byTarget)
    .sort(compareText)
    .map(target => {
      const entry = snapshot.byTarget[target]
      return [target, entry.kind, entry.source, entry.reference ?? '', entry.reason ?? '', entry.digest ?? ''].join('|')
    })
  return `${snapshot.preset?.reference ?? ''}::${entries.join(';')}`
}

function usePreviewSnapshot(intents: VisualIntents, device: string, windowName: string, platform: string, hostSnapshot: VisualSelectionSnapshot) {
  const intentsKey = useMemo(() => JSON.stringify(intents), [intents])
  const hostIntentsKey = useMemo(() => JSON.stringify(hostSnapshot.intents), [hostSnapshot.intents])
  const hostSignature = useMemo(() => visualSnapshotSignature(hostSnapshot), [hostSnapshot])
  const request: PreviewRequest = {intentsKey, device, windowName, platform}
  const [prepared, setPrepared] = useState<{readonly snapshot: VisualSelectionSnapshot; readonly request: PreviewRequest}>(() => ({snapshot: hostSnapshot, request}))
  const preparedSignature = useMemo(() => visualSnapshotSignature(prepared.snapshot), [prepared.snapshot])
  const [error, setError] = useState('')
  const [preparing, setPreparing] = useState(false)
  useEffect(() => {
    let cancelled = false
    const effectRequest: PreviewRequest = {intentsKey, device, windowName, platform}
    const run = async () => {
      await Promise.resolve()
      if (cancelled) return
      setPreparing(true)
      try {
        const candidate = await prepareVisualSelection({intents, context: {device, window: windowName, platform}})
        if (cancelled) {
          candidate.dispose()
          return
        }
        if (candidate.ok) {
          setPrepared({snapshot: candidate.snapshot, request: effectRequest})
          setError('')
        } else {
          setError(failureLabel(candidate.reason))
        }
        candidate.dispose()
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
  }, [intents, intentsKey, device, windowName, platform, hostSnapshot])
  const hostMatchesDraft = intentsKey !== hostIntentsKey || preparedSignature === hostSignature
  return {snapshot: prepared.snapshot, error, preparing, fresh: samePreviewRequest(prepared.request, request) && hostMatchesDraft}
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
  const confirmTokenRef = useRef(0)
  const replaceCandidate = useCallback((next: ImportCandidate | undefined) => {
    candidateRef.current?.prepared.dispose()
    candidateRef.current = next
    setCandidate(next)
  }, [])
  useEffect(
    () => () => {
      flowToken.current += 1
      confirmTokenRef.current += 1
      confirmingRef.current = false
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
    const parsed = parseImportPayload(input.current)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    const target = options.readTarget()
    const currentState = options.readCurrentState()
    const merge = mergeImportPayload(parsed, target, currentState)
    if (!merge.ok) {
      setError(merge.error)
      return
    }
    const baseline = options.readBaseline()
    setBusy(true)
    try {
      const outcome = await prepareImportSelection(merge.state, baseline)
      if (flowToken.current !== token) {
        if (outcome.ok) outcome.prepared.dispose()
        return
      }
      const latest = options.readTarget()
      if (latest.device !== target.device || latest.window !== target.window || latest.platform !== target.platform) {
        if (outcome.ok) outcome.prepared.dispose()
        return
      }
      if (!outcome.ok) {
        setError(outcome.error)
        return
      }
      const buttonValidation = validatePreparedImportButtonBindings(merge.state, outcome.prepared.snapshot, target)
      if (!buttonValidation.ok) {
        outcome.prepared.dispose()
        setError(buttonValidation.reason)
        return
      }
      replaceCandidate({
        state: merge.state,
        prepared: outcome.prepared,
        missing: missingVisualDependencies(outcome.prepared.snapshot),
        warnings: parsed.warnings,
        diffs: merge.diffs,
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
    const confirmToken = ++confirmTokenRef.current
    confirmingRef.current = true
    setBusy(true)
    setError('')
    try {
      const committed = await commitVisualSelectionAsync(current.prepared)
      if (flowToken.current !== token || confirmTokenRef.current !== confirmToken) return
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
      if (flowToken.current === token && confirmTokenRef.current === confirmToken) setError('导入失败：无法保存搭配')
    } finally {
      if (confirmTokenRef.current === confirmToken) {
        confirmingRef.current = false
        if (flowToken.current === token) setBusy(false)
      }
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
  const invalidatePending = () => {
    flowToken.current += 1
    confirmTokenRef.current += 1
    const hadPending = Boolean(candidateRef.current) || busy || confirmingRef.current
    confirmingRef.current = false
    replaceCandidate(undefined)
    setBusy(false)
    setError(hadPending ? '当前设备或窗口已变化，请重新解析导入内容' : '')
  }
  return {open, setOpen, text, setText, error, busy, candidate, readOnly: options.isReadOnly(), close, parse, confirm, handleFile, invalidatePending}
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

function withoutOptionComposition(optionParams: VisualCompositionState['composition']['optionParams'], scopeKey: string, compositionRef: string): VisualCompositionState['composition']['optionParams'] {
  const scoped = optionParams?.[scopeKey]
  if (!scoped || !Object.prototype.hasOwnProperty.call(scoped, compositionRef)) return optionParams
  const nextScoped = {...scoped}
  delete nextScoped[compositionRef]
  const table = {...optionParams}
  if (Object.keys(nextScoped).length) table[scopeKey] = nextScoped
  else delete table[scopeKey]
  return Object.keys(table).length ? table : undefined
}

function withoutInstanceComposition(instanceParams: VisualCompositionState['composition']['instanceParams'], scopeKey: string, compositionRef: string): VisualCompositionState['composition']['instanceParams'] {
  const scoped = instanceParams?.[scopeKey]
  if (!scoped) return instanceParams
  const entries = Object.entries(scoped).filter(([key]) => parseVisualInstanceParamEntryKey(key)?.compositionRef !== compositionRef)
  if (entries.length === Object.keys(scoped).length) return instanceParams
  const table = {...instanceParams}
  if (entries.length) table[scopeKey] = Object.fromEntries(entries)
  else delete table[scopeKey]
  return Object.keys(table).length ? table : undefined
}

/** Clear only the current scope's option and instance overrides that belong to
 * the active composition. Preset selection, other compositions/scopes and
 * legacy parameter originals stay untouched so cancellation and inheritance
 * keep working through the ordinary draft history. */
function restoreCompositionDraft(draft: VisualCompositionState, scopeKey: string, compositionRef: string): VisualCompositionState {
  const optionParams = withoutOptionComposition(draft.composition.optionParams, scopeKey, compositionRef)
  const instanceParams = withoutInstanceComposition(draft.composition.instanceParams, scopeKey, compositionRef)
  if (optionParams === draft.composition.optionParams && instanceParams === draft.composition.instanceParams) return draft
  const composition = normalizeVisualComposition({
    version: 1,
    params: draft.composition.params,
    layouts: draft.composition.layouts,
    ...(draft.composition.paramsByScope ? {paramsByScope: draft.composition.paramsByScope} : {}),
    ...(draft.composition.legacyParamOwners ? {legacyParamOwners: draft.composition.legacyParamOwners} : {}),
    ...(draft.composition.buttonBindings ? {buttonBindings: draft.composition.buttonBindings} : {}),
    ...(draft.composition.adjustments ? {adjustments: draft.composition.adjustments} : {}),
    ...(optionParams ? {optionParams} : {}),
    ...(instanceParams ? {instanceParams} : {})
  })
  return {...draft, composition}
}

type ApplyDraftTransaction = {
  readonly state: VisualCompositionState
  readonly baseline: EditorBaseline
  readonly target: EditTarget
  readonly isCurrent: () => boolean
  readonly activate: (prepared: Extract<PreparedVisualSelection, {readonly ok: true}>) => void
  readonly release: (prepared: PreparedVisualSelection) => void
  readonly onApplied: () => void
  readonly onNotice: (message: string) => void
}

async function runApplyDraftTransaction(input: ApplyDraftTransaction): Promise<void> {
  let prepared: PreparedVisualSelection | undefined
  try {
    prepared = await prepareEditorCommit(input.state, input.baseline, input.target)
    if (!input.isCurrent()) return
    if (!prepared.ok) {
      input.onNotice(`应用失败：${failureLabel(prepared.reason)}`)
      return
    }
    input.activate(prepared)
    const committed = await commitVisualSelectionAsync(prepared)
    input.release(prepared)
    if (!committed) {
      if (input.isCurrent()) input.onNotice(`应用失败：${failureLabel(getVisualPreparedFailureReason(prepared))}`)
      return
    }
    if (!input.isCurrent()) return
    input.onApplied()
  } catch {
    if (input.isCurrent()) input.onNotice('应用失败：无法保存搭配')
  } finally {
    prepared?.dispose()
    if (prepared) input.release(prepared)
  }
}

type ButtonEntrySummary = {
  readonly editable: boolean
  readonly overrideCount: number
  readonly reason: string
}

type UseCompositionEditorOptions = {
  readonly buttonBindingsActive?: boolean
}

function refCandidates(ref: string): readonly string[] {
  return ref === VISUAL_BUTTON_BINDING_WILDCARD_REF ? [VISUAL_BUTTON_BINDING_WILDCARD_REF] : [VISUAL_BUTTON_BINDING_WILDCARD_REF, ref]
}

function collectBucketPositionIds(byLayout: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined, layoutRefs: readonly string[], out: Set<string>) {
  if (!byLayout) return
  for (const layoutKey of layoutRefs) {
    if (!Object.hasOwn(byLayout, layoutKey)) continue
    const bucket = byLayout[layoutKey]
    if (!bucket) continue
    for (const positionId of Object.keys(bucket)) out.add(positionId)
  }
}

function collectCompOverridePositions(byComp: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>>>> | undefined, compRefs: readonly string[], surface: string, layoutRefs: readonly string[], out: Set<string>) {
  if (!byComp) return
  for (const compKey of compRefs) {
    if (!Object.hasOwn(byComp, compKey)) continue
    const bySurface = byComp[compKey]
    if (!bySurface || !Object.hasOwn(bySurface, surface)) continue
    collectBucketPositionIds(bySurface[surface], layoutRefs, out)
  }
}

function countScopedButtonOverridePositions(composition: VisualCompositionState['composition'], scopeContext: VisualAdjustmentContext, surface: string, compositionRef: string, layoutRef: string): number {
  const tables = composition.buttonBindings
  if (!tables) return 0
  const normalizedSurface = normalizeButtonBindingSurface(surface)
  const normalizedCompRef = normalizeButtonBindingCompositionRef(compositionRef)
  const normalizedLayoutRef = normalizeButtonBindingLayoutRef(layoutRef)
  if (!normalizedSurface || !normalizedCompRef || !normalizedLayoutRef) return 0
  const compRefs = refCandidates(normalizedCompRef)
  const layoutRefs = refCandidates(normalizedLayoutRef)
  const positions = new Set<string>()
  for (const scope of visualAdjustmentScopeChain(scopeContext)) {
    if (Object.hasOwn(tables, scope)) collectCompOverridePositions(tables[scope], compRefs, normalizedSurface, layoutRefs, positions)
  }
  return positions.size
}

function builtinPageOmitsLyricsToggle(surface: string) {
  return ['player', 'compact-player', 'lyrics', 'immersive'].includes(surface)
}

function resolveEditorButtonModel(input: {
  readonly surface: string
  readonly effectiveRoot: VisualLayoutNode | undefined
  readonly layoutRef: string
  readonly compositionRef: string
  readonly composition: VisualCompositionState['composition']
  readonly scope: string
  readonly scopeContext: VisualAdjustmentContext
  readonly width: number
  readonly capabilities: ReturnType<typeof deriveHostButtonCapabilities>
  readonly snapshot: VisualSelectionSnapshot | undefined
  readonly surfaceResolution: ReturnType<typeof resolveVisualSurfaceLayout>
}): ResolvedButtonBindings {
  const layoutRoot = input.surfaceResolution ? selectLayoutRoot(input.surfaceResolution.layout, input.width) : input.effectiveRoot
  const raw = resolveButtonBindings({
    surface: input.surface,
    layoutRoot,
    layoutRef: input.layoutRef,
    compositionRef: input.compositionRef,
    composition: input.composition,
    scope: input.scope,
    ...input.scopeContext,
    width: input.width,
    capabilities: input.capabilities,
    snapshot: input.surfaceResolution?.snapshot ?? input.snapshot,
    lyricsToggleOmitted: isBuiltinLayoutSurface(input.surfaceResolution) && builtinPageOmitsLyricsToggle(input.surface),
    ...(input.surfaceResolution ? {isBuiltinLayout: isBuiltinLayoutSurface(input.surfaceResolution), hostActionsSlotProvided: input.capabilities.pageMenuSupported} : {})
  })
  return normalizeButtonBindingsPresentation(raw, layoutRoot)
}

function summarizeButtonEntry(input: {readonly surface: string; readonly hasLayoutRoot: boolean; readonly composition: VisualCompositionState['composition']; readonly scopeContext: VisualAdjustmentContext; readonly compositionRef: string; readonly layoutRef: string}): ButtonEntrySummary {
  const support = getButtonBindingSurfaceSupport(input.surface)
  if (support.support !== 'editable') return {editable: false, overrideCount: 0, reason: support.reason}
  if (!input.hasLayoutRoot) return {editable: false, overrideCount: 0, reason: '布局尚未加载'}
  return {
    editable: true,
    overrideCount: countScopedButtonOverridePositions(input.composition, input.scopeContext, input.surface, input.compositionRef, input.layoutRef),
    reason: ''
  }
}

export function useCompositionEditor(options?: UseCompositionEditorOptions) {
  const buttonBindingsActive = options?.buttonBindingsActive ?? true
  const compactViewport = useCompactLayout()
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
  const defaultLocalTarget = defaultTargetFor(currentPlatform, currentDevice, currentWindow, compactViewport)
  const initialTarget = defaultLocalTarget
  const [layoutTarget, setLayoutTarget] = useState(initialTarget)
  const explicitTargetRef = useRef(false)
  const previousDefaultTargetRef = useRef(initialTarget)
  useEffect(() => {
    const previous = previousDefaultTargetRef.current
    previousDefaultTargetRef.current = defaultLocalTarget
    if (previous === defaultLocalTarget || explicitTargetRef.current) return
    setLayoutTarget(current => (current === previous ? defaultLocalTarget : current))
  }, [defaultLocalTarget])
  const [selectedRegion, setSelectedRegion] = useState<string>()
  const [selectedButtonState, setSelectedButtonState] = useState<{readonly key: string; readonly id?: string}>({key: ''})
  const [focusButtonPickerToken, setFocusButtonPickerToken] = useState(0)
  const [highlightedButtonState, setHighlightedButtonState] = useState<{readonly key: string; readonly ids: readonly string[]}>({key: '', ids: EMPTY_HIGHLIGHTED_BUTTONS})
  const [buttonPreviewWidth, setButtonPreviewWidth] = useState<number | undefined>(undefined)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [templateId, setTemplateId] = useState(initialTarget === 'layout:floating-lyrics' ? FLOATING_LAYOUT_REGION_TEMPLATES[0].id : VISUAL_LAYOUT_REGION_TEMPLATES[0].id)
  const [baseline, setBaseline] = useState<EditorBaseline>(() => readEditorBaseline())
  const refreshBaseline = useCallback(() => {
    setBaseline(readEditorBaseline())
  }, [])
  const mountedRef = useRef(true)
  const operationRef = useRef(0)
  const applySequenceRef = useRef(0)
  const applyingRef = useRef(false)
  const activePreparedRef = useRef<PreparedVisualSelection | undefined>(undefined)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      operationRef.current += 1
      activePreparedRef.current?.dispose()
      activePreparedRef.current = undefined
      applyingRef.current = false
      if (highlightTimerRef.current !== undefined) {
        clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = undefined
      }
    }
  }, [])
  const {draftState, past, future, notice, setNotice, beginGesture, endGesture, changeDraftState, undo, redo, discardDraft: discardDraftHistory, resetHistory} = useDraftHistory(lockedHostState, refreshBaseline)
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
  const activeOptions = useMemo(() => visualActivePresetOptions(preview.snapshot), [preview.snapshot])
  const hasDeclaredOptions = activeOptions.length > 0
  const optionState = useMemo(
    () =>
      collectEditorOptions({
        snapshot: preview.snapshot,
        composition: draftState.composition,
        context: {platform: currentPlatform, device: previewDevice, window: editWindow},
        scope: editScope,
        window: editWindow,
        platform: currentPlatform
      }),
    [preview.snapshot, draftState.composition, currentPlatform, previewDevice, editWindow, editScope]
  )
  const editorParams = hasDeclaredOptions ? optionState.params : declaredParams
  const editorValues = hasDeclaredOptions ? optionState.values : paramState.values
  const editorOverrides = hasDeclaredOptions ? optionState.overridden : paramState.overridden
  const diffs = useMemo(() => diffVisualComposition(hostState, draftState), [hostState, draftState])
  const missing = useMemo(() => (preview.snapshot ? missingVisualDependencies(preview.snapshot) : []), [preview.snapshot])
  const currentCompositionRef = useMemo(() => {
    const activeRef = visualActiveCompositionRef(preview.snapshot)
    if (activeRef) return activeRef
    return declaredParams.find(param => param.compositionRef)?.compositionRef
  }, [preview.snapshot, declaredParams])
  const effectiveButtonWidth = buttonPreviewWidth && buttonPreviewWidth > 0 ? buttonPreviewWidth : deviceWidthFor(previewDevice)
  const buttonCapabilities = useMemo(() => (buttonBindingsActive ? deriveHostButtonCapabilities(layoutSurface, undefined, {hasTrack: true, preview: true}) : undefined), [buttonBindingsActive, layoutSurface])
  const buttonScopeKey = useMemo(() => (editScope === 'global' ? 'global' : visualCompositionScopeKey({scope: 'device', device: previewDevice, window: editWindow, platform: currentPlatform})), [editScope, previewDevice, editWindow, currentPlatform])
  const buttonScopeContext = useMemo<VisualAdjustmentContext>(() => (editScope === 'global' ? {} : {platform: currentPlatform, device: previewDevice, window: editWindow}), [editScope, currentPlatform, previewDevice, editWindow])
  const buttonLayoutRef = resolveButtonLayoutRef(selectedLayoutRef, surfaceResolution, layoutSurface)
  const buttonCompositionRef = currentCompositionRef ?? VISUAL_BUTTON_BINDING_WILDCARD_REF
  const buttonContextKey = `${layoutSurface}|${previewDevice}|${editScope}|${buttonScopeKey}|${selectedLayoutRef}|${currentCompositionRef ?? ''}`
  const rawSelectedButtonPosition = selectedButtonState.key === buttonContextKey ? selectedButtonState.id : undefined
  const highlightedButtonPositions = highlightedButtonState.key === buttonContextKey ? highlightedButtonState.ids : EMPTY_HIGHLIGHTED_BUTTONS
  const setSelectedButtonPosition = useCallback(
    (id: string | undefined) => {
      setSelectedButtonState(id !== undefined ? {key: buttonContextKey, id} : {key: buttonContextKey})
    },
    [buttonContextKey]
  )
  const setHighlightedButtonPositions = useCallback(
    (ids: readonly string[]) => {
      setHighlightedButtonState({key: buttonContextKey, ids})
    },
    [buttonContextKey]
  )
  const buttonBindingSummary = useMemo(
    () =>
      summarizeButtonEntry({
        surface: layoutSurface,
        hasLayoutRoot: Boolean(effectiveRoot),
        composition: draftState.composition,
        scopeContext: buttonScopeContext,
        compositionRef: buttonCompositionRef,
        layoutRef: buttonLayoutRef
      }),
    [layoutSurface, effectiveRoot, draftState.composition, buttonScopeContext, buttonCompositionRef, buttonLayoutRef]
  )
  const buttonModel: ResolvedButtonBindings | undefined = useMemo(() => {
    if (!buttonBindingsActive || !buttonCapabilities) return undefined
    return resolveEditorButtonModel({
      surface: layoutSurface,
      effectiveRoot,
      layoutRef: buttonLayoutRef,
      compositionRef: buttonCompositionRef,
      composition: draftState.composition,
      scope: buttonScopeKey,
      scopeContext: buttonScopeContext,
      width: effectiveButtonWidth,
      capabilities: buttonCapabilities,
      snapshot: preview.snapshot,
      surfaceResolution
    })
  }, [buttonBindingsActive, layoutSurface, effectiveRoot, buttonLayoutRef, buttonCompositionRef, surfaceResolution, draftState.composition, buttonScopeKey, buttonScopeContext, effectiveButtonWidth, buttonCapabilities, preview.snapshot])
  const resolveCurrentButtonModel = (): ResolvedButtonBindings => {
    if (buttonModel) return buttonModel
    const capabilities = buttonCapabilities ?? deriveHostButtonCapabilities(layoutSurface, undefined, {hasTrack: true, preview: true})
    return resolveEditorButtonModel({
      surface: layoutSurface,
      effectiveRoot,
      layoutRef: buttonLayoutRef,
      compositionRef: buttonCompositionRef,
      composition: draftState.composition,
      scope: buttonScopeKey,
      scopeContext: buttonScopeContext,
      width: effectiveButtonWidth,
      capabilities,
      snapshot: preview.snapshot,
      surfaceResolution
    })
  }
  const selectedButtonPosition = rawSelectedButtonPosition && buttonModel?.positionById.has(rawSelectedButtonPosition) ? rawSelectedButtonPosition : undefined
  useEffect(() => {
    if (highlightTimerRef.current !== undefined) {
      clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = undefined
    }
  }, [buttonContextKey])
  const flashHighlightedButtons = useCallback(
    (positions: readonly string[]) => {
      if (highlightTimerRef.current !== undefined) {
        clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = undefined
      }
      if (!positions.length) {
        setHighlightedButtonPositions(EMPTY_HIGHLIGHTED_BUTTONS)
        return
      }
      setHighlightedButtonPositions(positions)
      const reduceMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      highlightTimerRef.current = setTimeout(
        () => {
          if (mountedRef.current) setHighlightedButtonPositions(EMPTY_HIGHLIGHTED_BUTTONS)
          highlightTimerRef.current = undefined
        },
        reduceMotion ? 900 : 1600
      )
    },
    [setHighlightedButtonPositions]
  )
  const selectButtonPositionFromPreview = useCallback(
    (positionId: string) => {
      setSelectedButtonPosition(positionId)
      setFocusButtonPickerToken(token => token + 1)
    },
    [setSelectedButtonPosition]
  )

  const cancelPendingApply = () => {
    operationRef.current += 1
    const prepared = activePreparedRef.current
    activePreparedRef.current = undefined
    prepared?.dispose()
    if (applyingRef.current) {
      applyingRef.current = false
      if (mountedRef.current) setApplying(false)
    }
  }
  const setScopeSafe = (value: Scope) => {
    if (value === scope) return
    if (applyingRef.current) cancelPendingApply()
    setScope(value)
  }
  const updateComposition = (next: VisualCompositionState, options?: DraftChangeOptions) => {
    if (readOnlyPreview) return
    if (applyingRef.current) cancelPendingApply()
    const snapshot = preview.snapshot ?? hostSnapshot
    const composition = lockVisualLegacyParamOwners(snapshot, next.composition, {context: {platform: currentPlatform, device: previewDevice, window: editWindow}})
    changeDraftState(composition === next.composition ? next : {...next, composition}, options)
  }
  const canMoveRegion = (id: string, direction: -1 | 1) => Boolean(effectiveRoot && findMoveAnchor(effectiveRoot, id, direction))
  const moveRegion = (id: string, direction: -1 | 1) => {
    if (readOnlyPreview) return
    const next = createMoveDraft(draftView, editContext, effectiveTarget, selectedLayoutRef, effectiveRoot, id, direction)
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
  const setLayoutTargetValue = (value: string, explicit: boolean) => {
    if (typeof value !== 'string' || !value.startsWith('layout:') || value.length <= 'layout:'.length) return
    if (applyingRef.current) cancelPendingApply()
    if (explicit) explicitTargetRef.current = true
    setLayoutTarget(value)
    setSelectedRegion(undefined)
    setTemplateId(value === 'layout:floating-lyrics' ? FLOATING_LAYOUT_REGION_TEMPLATES[0].id : VISUAL_LAYOUT_REGION_TEMPLATES[0].id)
  }
  const changeLayoutTarget = (value: string) => setLayoutTargetValue(value, true)
  const selectPreset = (value: string) => {
    if (readOnlyPreview) return
    updateComposition(createPresetDraft(draftView, editContext, value, catalog))
    if (!availableTargets.some(option => option.value === layoutTarget)) {
      setLayoutTargetValue(defaultTargetFor(currentPlatform, currentDevice, currentWindow, compactViewport), false)
    }
  }
  const changeOption = (paramOrId: DeclaredParam | string, value: VisualLayoutValue | null, options?: {readonly coalesce?: boolean}) => {
    if (readOnlyPreview || !preview.fresh) return
    const param = typeof paramOrId === 'string' ? optionState.params.find(item => item.optionId === paramOrId) : paramOrId
    const optionId = param?.optionId ?? (typeof paramOrId === 'string' ? paramOrId : undefined)
    const option = param?.option ?? (optionId ? activeOptions.find(item => item.id === optionId) : undefined)
    if (!option || !optionId) return
    if (value !== null && !isVisualOptionValueCompatible(option, value)) return
    const compositionRef = visualActiveCompositionRef(preview.snapshot)
    if (!compositionRef) return
    updateComposition(
      withScopedDraftOptionParam(draftView, optionId, value, {
        scope: editContext.scope,
        device: editContext.device,
        window: editContext.window,
        platform: editContext.platform,
        compositionRef,
        declaration: option
      }),
      options?.coalesce ? {coalesceKey: param?.instanceId ?? `option:${optionId}`} : undefined
    )
  }
  const isOptionParamTarget = (paramOrKey: DeclaredParam | string) => {
    if (typeof paramOrKey !== 'string') return Boolean(paramOrKey.option)
    return optionState.params.some(item => item.optionId === paramOrKey) || activeOptions.some(item => item.id === paramOrKey)
  }
  const changeParam = (paramOrKey: DeclaredParam | string, value: VisualLayoutValue | null, options?: {readonly coalesce?: boolean}) => {
    if (readOnlyPreview) return
    if (isOptionParamTarget(paramOrKey)) {
      changeOption(paramOrKey, value, options)
      return
    }
    const draftOptions = options?.coalesce ? {coalesceKey: typeof paramOrKey === 'string' ? `param:${paramOrKey}` : paramOrKey.instanceId} : undefined
    if (typeof paramOrKey !== 'string') {
      if (value !== null && !isEditorParamValueCompatible(paramOrKey, value)) return
      if (paramOrKey.identity) {
        updateComposition(
          withScopedDraftInstanceParam(draftView, paramOrKey.identity, value, {
            scope: editContext.scope,
            device: editContext.device,
            window: editContext.window,
            platform: editContext.platform,
            declaration: paramOrKey
          }),
          draftOptions
        )
        return
      }
    }
    const key = typeof paramOrKey === 'string' ? paramOrKey : paramOrKey.id
    updateComposition(createParamDraft(draftView, editContext, key, value), draftOptions)
  }
  const clearLyricScaleOptionOverride = (state: VisualCompositionState): VisualCompositionState => {
    const lyricOption = optionState.params.find(item => item.optionId === VISUAL_LYRIC_SCALE_PARAM)
    if (!lyricOption?.option || !currentCompositionRef || !preview.fresh) return state
    const optionScope = {
      scope: editContext.scope,
      device: editContext.device,
      window: editContext.window,
      platform: editContext.platform,
      compositionRef: currentCompositionRef,
      declaration: lyricOption.option
    }
    if (getScopedDraftOptionParam(state, VISUAL_LYRIC_SCALE_PARAM, optionScope) === undefined) return state
    return withScopedDraftOptionParam(state, VISUAL_LYRIC_SCALE_PARAM, null, optionScope)
  }
  const customLyricScaleOption = !isBuiltinCompositionSnapshot(preview.snapshot) ? optionState.params.find(item => item.optionId === VISUAL_LYRIC_SCALE_PARAM && Boolean(item.option)) : undefined
  const lyricScaleGestureKey = customLyricScaleOption?.instanceId ?? 'lyric-scale'
  const changeLyricScale = (scale: number) => {
    if (readOnlyPreview) return
    const normalized = normalizeVisualLyricScale(scale)
    if (customLyricScaleOption) {
      changeOption(customLyricScaleOption, normalized, {coalesce: true})
      return
    }
    const scopeOptions = {scope: editScope, device: previewDevice, window: editWindow, platform: currentPlatform}
    const baselineScope = getVisualScopeParams(hostState.composition, scopeOptions)
    const hasExplicitBaseline = Object.prototype.hasOwnProperty.call(baselineScope, VISUAL_LYRIC_SCALE_PARAM)
    const inheritedBaseline = resolveVisualLyricScale(hostSnapshot, hostState.composition, {platform: currentPlatform, device: previewDevice, window: editWindow})
    // Returning to 100% from an inherited 100% baseline restores the draft to
    // clean instead of persisting an explicit 1 override. An explicit 100%
    // already stored at this scope (possibly overriding a non-100% inherited
    // value) must stay explicit, so only clear when the baseline has none.
    const clearsEdit = normalized === 1 && !hasExplicitBaseline && Math.abs(inheritedBaseline - 1) < 1e-9
    updateComposition(clearLyricScaleOptionOverride(createParamDraft(draftView, editContext, VISUAL_LYRIC_SCALE_PARAM, clearsEdit ? null : normalized)), {coalesceKey: lyricScaleGestureKey})
  }
  const resetLyricScale = () => {
    if (readOnlyPreview) return
    const lyricOption = optionState.params.find(item => item.optionId === VISUAL_LYRIC_SCALE_PARAM)
    if (lyricOption?.option && !isBuiltinCompositionSnapshot(preview.snapshot)) {
      changeOption(lyricOption, null)
      return
    }
    updateComposition(clearLyricScaleOptionOverride(createParamDraft(draftView, editContext, VISUAL_LYRIC_SCALE_PARAM, null)))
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
  const restoreComposition = () => {
    if (readOnlyPreview || !preview.fresh || !currentCompositionRef) return
    const scopeKey = visualCompositionScopeKey(editContext)
    updateComposition(restoreCompositionDraft(draftView, scopeKey, currentCompositionRef))
  }
  const applyDraft = async () => {
    if (readOnlyPreview) {
      setNotice('当前为跨端只读预览，无法保存')
      return
    }
    if (applyingRef.current) return
    const token = ++operationRef.current
    const sequence = ++applySequenceRef.current
    applyingRef.current = true
    setApplying(true)
    setNotice('')
    try {
      await runApplyDraftTransaction({
        state: draftState,
        baseline,
        target: editTarget,
        isCurrent: () => mountedRef.current && operationRef.current === token,
        activate: prepared => {
          activePreparedRef.current = prepared
        },
        release: prepared => {
          if (activePreparedRef.current === prepared) activePreparedRef.current = undefined
        },
        onApplied: () => {
          resetHistory(visualCompositionState(getVisualIntents(), getVisualComposition()))
          refreshBaseline()
          setNotice('已应用当前搭配，播放与队列保持不变')
        },
        onNotice: setNotice
      })
    } finally {
      if (applySequenceRef.current === sequence) {
        applyingRef.current = false
        if (mountedRef.current) setApplying(false)
      }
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
      cancelPendingApply()
      resetHistory(visualCompositionState(getVisualIntents(), getVisualComposition()))
      refreshBaseline()
      setNotice('已导入可用的搭配内容，缺项已回退到内置')
    }
  })

  const assignButtonAction = (
    positionId: string,
    actionId: ButtonActionId | null,
    options?: {
      readonly sourcePositionId?: string
      readonly expectedVersion?: string
      readonly expectedScope?: string
      readonly expectedCompositionRef?: string
      readonly expectedLayoutRef?: string
    }
  ): AssignButtonActionResult<VisualCompositionState> => {
    if (readOnlyPreview) {
      return {ok: false, code: 'unsupported_surface', reason: '当前为其他设备的只读预览，不会修改本机按钮配置。'}
    }
    const result = assignAction(draftState, {
      positionId,
      actionId,
      model: resolveCurrentButtonModel(),
      ...(options?.sourcePositionId ? {sourcePositionId: options.sourcePositionId} : {}),
      ...(options?.expectedVersion !== undefined ? {expectedVersion: options.expectedVersion} : {}),
      ...(options?.expectedScope !== undefined ? {expectedScope: options.expectedScope} : {}),
      ...(options?.expectedCompositionRef !== undefined ? {expectedCompositionRef: options.expectedCompositionRef} : {}),
      ...(options?.expectedLayoutRef !== undefined ? {expectedLayoutRef: options.expectedLayoutRef} : {})
    })
    if (!result.ok) return result
    if (result.changed) {
      updateComposition(result.state)
      flashHighlightedButtons(result.highlightPositions)
      if (result.code === 'swapped') setNotice('已交换两个位置的按钮功能，可撤销恢复')
      else if (result.code === 'moved') setNotice('已移动按钮功能至新位置，可撤销恢复')
      else if (result.code === 'cleared') setNotice('已清空该按钮位置，应用后生效')
      else setNotice('已更新按钮功能，应用后生效')
    }
    return result
  }
  const restoreButton = (positionId: string, options?: {readonly sourcePositionId?: string; readonly expectedVersion?: string}): AssignButtonActionResult<VisualCompositionState> => {
    if (readOnlyPreview) {
      return {ok: false, code: 'unsupported_surface', reason: '当前为其他设备的只读预览，不会修改本机按钮配置。'}
    }
    const result = restoreButtonPosition(draftState, resolveCurrentButtonModel(), positionId, options)
    if (!result.ok) return result
    if (result.changed) {
      updateComposition(result.state)
      flashHighlightedButtons(result.highlightPositions)
      setNotice('已恢复该位置默认按钮功能，应用后生效')
    }
    return result
  }
  const resetButtonGroupAction = (group: ButtonPositionGroup) => {
    if (readOnlyPreview) return
    const currentButtonModel = resolveCurrentButtonModel()
    const next = resetButtonGroup(draftState, currentButtonModel, group)
    if (next === draftState) return
    updateComposition(next)
    if (selectedButtonPosition && currentButtonModel.positionById.get(selectedButtonPosition)?.group === group) setSelectedButtonPosition(undefined)
    flashHighlightedButtons([])
    setNotice('已恢复本组按钮默认功能，应用后生效')
  }
  const resetButtonSurfaceAction = () => {
    if (readOnlyPreview) return
    const next = resetButtonSurface(draftState, resolveCurrentButtonModel())
    if (next === draftState) return
    updateComposition(next)
    setSelectedButtonPosition(undefined)
    flashHighlightedButtons([])
    setNotice('已恢复本页全部按钮默认功能，应用后生效')
  }
  const undoDraft = () => {
    if (readOnlyPreview) return
    if (applyingRef.current) cancelPendingApply()
    setHighlightedButtonPositions([])
    undo()
  }
  const redoDraft = () => {
    if (readOnlyPreview) return
    if (applyingRef.current) cancelPendingApply()
    setHighlightedButtonPositions([])
    redo()
  }
  const changeDraftSafe = (next: VisualCompositionState) => {
    updateComposition(next)
  }
  const discardDraftSafe = () => {
    cancelPendingApply()
    setHighlightedButtonPositions([])
    setSelectedButtonPosition(undefined)
    discardDraftHistory()
  }
  const setPreviewDeviceSafe = (value: string) => {
    if (value === previewDevice) return
    cancelPendingApply()
    importFlow.invalidatePending()
    setPreviewDevice(value)
  }

  return {
    hostSnapshot,
    draft: draftView,
    past,
    future,
    notice,
    applying,
    previewDevice,
    setPreviewDevice: setPreviewDeviceSafe,
    previewWindow: editWindow,
    scope,
    setScope: setScopeSafe,
    layoutTarget,
    setLayoutTarget,
    changeLayoutTarget,
    availableTargets,
    readOnlyPreview,
    lyricScale,
    selectedRegion,
    setSelectedRegion,
    selectedButtonPosition,
    setSelectedButtonPosition,
    selectButtonPositionFromPreview,
    focusButtonPickerToken,
    highlightedButtonPositions,
    buttonBindingSummary,
    buttonModel,
    buttonPreviewWidth,
    setButtonPreviewWidth,
    assignButtonAction,
    restoreButton,
    resetButtonGroupAction,
    resetButtonSurfaceAction,
    templateId,
    setTemplateId,
    catalog,
    catalogError,
    previewSnapshot: preview.snapshot,
    previewError: preview.error,
    preparing: preview.preparing,
    previewFresh: preview.fresh,
    lyricScaleGestureKey,
    beginGesture,
    endGesture,
    layoutSurface,
    regionTemplates,
    layoutResolution,
    selectedLayoutRef,
    effectiveRoot,
    allRegions,
    regions,
    selected,
    declaredParams,
    declaredOptions: optionState.params,
    hasDeclaredOptions,
    editorParams,
    editorParamValues: editorValues,
    editorParamOverrides: editorOverrides,
    effectiveParams,
    scopeParams,
    paramValues: editorValues,
    paramOverrides: editorOverrides,
    diffs,
    missing,
    adjustmentReport: surfaceResolution?.adjustmentReport,
    overrideScope: editScope,
    changeDraft: changeDraftSafe,
    undo: undoDraft,
    redo: redoDraft,
    discardDraft: discardDraftSafe,
    canMoveRegion,
    moveRegion,
    removeRegion,
    restoreRegion,
    addRegion,
    setBinding,
    setLayoutChoice,
    selectPreset,
    changeParam,
    changeOption,
    changeLyricScale,
    resetLyricScale,
    useBuiltinDefault,
    restoreComposition,
    inheritDevice,
    applyDraft,
    resetDefaults,
    exportDraft,
    importFlow
  }
}
