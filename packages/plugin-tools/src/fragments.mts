import {contract} from '../dist/sdk-source.js'

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const FRAGMENT_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u
const FRAGMENT_NODE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/u
const MAX_FRAGMENT_NODE_ID_LENGTH = 64
const FRAGMENT_DEF_KEYS = new Set(['params', 'root'])
const FRAGMENT_USE_KEYS = new Set(['type', 'use', 'id', 'params', 'slots', 'overrides'])
const SLOT_KEYS = new Set(['type', 'name', 'fallback'])
const SAFE_OVERRIDE_KEYS = new Set(['grow', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'safeArea', 'clip', 'gap', 'padding', 'align', 'justify', 'wrap', 'columns', 'minColumnWidth', 'anchor', 'optional', 'hidden'])
const STRUCTURED_OVERRIDE_KEYS = new Set(['padding', 'safeArea'])
const STRUCTURAL_KEYS = new Set(['type', 'id', 'ref', 'requiredAction', 'use', 'name', 'slots', 'overrides', 'fallback', 'children'])

const MAX_DOCUMENT_BYTES = contract.VISUAL.limits.documentBytes
const MAX_SOURCE_BYTES = MAX_DOCUMENT_BYTES * 4
const MAX_VALUE_DEPTH = 6
const MAX_VALUE_ITEMS = 64

type Scalar = string | number | boolean
type PlainObject = Record<string, unknown>

export class LayoutFragmentError extends Error {
  readonly code = 'invalid_document'
  readonly field: string

  constructor(message: string, field: string, source?: string) {
    super(source ? `${source}: ${message} (${field})` : `${message} (${field})`)
    this.name = 'LayoutFragmentError'
    this.field = field
  }
}

interface FragmentDefinition {
  name: string
  params: ReadonlyMap<string, Scalar>
  root: PlainObject
}

interface Scope {
  fragmentName?: string
  idPrefix?: string
  params: ReadonlyMap<string, Scalar>
  slots: ReadonlyMap<string, PlainObject>
  overrides: ReadonlyMap<string, PlainObject>
  seenSlots: Set<string>
  matchedOverrides: Set<string>
  caller?: Scope
  activeFragments: ReadonlySet<string>
  fragmentDepth: number
}

interface ExpandContext {
  source?: string
  fragments: ReadonlyMap<string, FragmentDefinition>
  maxDepth: number
  maxNodes: number
  maxFragmentDepth: number
  maxBytes: number
  maxSteps: number
  nodeCount: number
  estimatedBytes: number
  stepCount: number
  seenNodeIds: Set<string>
  seenInstanceIds: Set<string>
}

interface ExpandState {
  scope: Scope
  ctx: ExpandContext
  depth: number
  inputDepth: number
  path: string
  isFragmentRoot?: boolean
}

interface CloneState {
  scope: Scope
  ctx: ExpandContext
  valueDepth: number
}

interface KeyCheckOptions {
  label: string
  path: string
  source?: string
}

interface MeasureBudget {
  bytes: number
  steps: number
  maxBytes: number
  maxSteps: number
  maxDepth: number
  source?: string
}

function isPlainObject(value: unknown): value is PlainObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isScalar(value: unknown): value is Scalar {
  if (typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  return false
}

function isParamRef(value: unknown): value is {$param: unknown} {
  return isPlainObject(value) && Object.hasOwn(value, '$param')
}

interface ByteLimitMeta {
  maxBytes: number
  path: string
  source?: string
}

function stringByteLength(value: string, meta: ByteLimitMeta): number {
  if (value.length > meta.maxBytes) {
    throw new LayoutFragmentError(`Expanded layout document exceeds maximum size (${meta.maxBytes} bytes)`, meta.path, meta.source)
  }
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function scalarByteLength(value: Scalar | null, meta: ByteLimitMeta): number {
  if (value === null) return 4
  if (typeof value === 'boolean') return value ? 4 : 5
  if (typeof value === 'number') return String(value).length
  return stringByteLength(value, meta)
}

function chargeStep(ctx: ExpandContext, path: string): void {
  ctx.stepCount += 1
  if (ctx.stepCount > ctx.maxSteps) {
    throw new LayoutFragmentError(`Layout expansion exceeds maximum steps (${ctx.maxSteps})`, path, ctx.source)
  }
}

function chargeBytes(ctx: ExpandContext, amount: number, path: string): void {
  ctx.estimatedBytes += amount
  if (ctx.estimatedBytes > ctx.maxBytes) {
    throw new LayoutFragmentError(`Expanded layout document exceeds maximum size (${ctx.maxBytes} bytes)`, path, ctx.source)
  }
}

function chargeInputDepth(ctx: ExpandContext, nextDepth: number, path: string): void {
  if (nextDepth > ctx.maxFragmentDepth) {
    throw new LayoutFragmentError(`Layout nesting exceeds maximum depth (${ctx.maxFragmentDepth})`, path, ctx.source)
  }
}

function assertSafeKeys(obj: PlainObject, path: string, source?: string): void {
  for (const key of Object.keys(obj)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new LayoutFragmentError(`Forbidden dangerous key "${key}"`, `${path}.${key}`, source)
    }
  }
}

function assertAllowedKeys(obj: PlainObject, allowed: ReadonlySet<string>, options: KeyCheckOptions): void {
  assertSafeKeys(obj, options.path, options.source)
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new LayoutFragmentError(`Unknown ${options.label} key "${key}"`, `${options.path}.${key}`, options.source)
    }
  }
}

function addBudgetBytes(budget: MeasureBudget, amount: number, path: string): void {
  budget.bytes += amount
  if (budget.bytes > budget.maxBytes) {
    throw new LayoutFragmentError(`Layout source exceeds maximum size (${budget.maxBytes} bytes)`, path, budget.source)
  }
}

function addBudgetStep(budget: MeasureBudget, path: string): void {
  budget.steps += 1
  if (budget.steps > budget.maxSteps) {
    throw new LayoutFragmentError(`Layout source exceeds maximum complexity (${budget.maxSteps} steps)`, path, budget.source)
  }
}

function measureBoundedValue(value: unknown, budget: MeasureBudget, meta: {path: string; depth: number}): void {
  if (meta.depth > budget.maxDepth) {
    throw new LayoutFragmentError(`Layout source nesting exceeds maximum depth (${budget.maxDepth})`, meta.path, budget.source)
  }
  addBudgetStep(budget, meta.path)
  if (value === null || isScalar(value)) {
    addBudgetBytes(budget, scalarByteLength(value, {maxBytes: budget.maxBytes, path: meta.path, source: budget.source}), meta.path)
    return
  }
  if (Array.isArray(value)) {
    addBudgetBytes(budget, 2, meta.path)
    for (let index = 0; index < value.length; index++) {
      if (index > 0) addBudgetBytes(budget, 1, meta.path)
      measureBoundedValue(value[index], budget, {path: `${meta.path}[${index}]`, depth: meta.depth + 1})
    }
    return
  }
  if (isPlainObject(value)) {
    assertSafeKeys(value, meta.path, budget.source)
    addBudgetBytes(budget, 2, meta.path)
    const keys = Object.keys(value)
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]
      if (index > 0) addBudgetBytes(budget, 1, meta.path)
      const keyPath = `${meta.path}.${key}`
      addBudgetBytes(budget, stringByteLength(key, {maxBytes: budget.maxBytes, path: keyPath, source: budget.source}) + 1, keyPath)
      measureBoundedValue(value[key], budget, {path: keyPath, depth: meta.depth + 1})
    }
    return
  }
  throw new LayoutFragmentError('Unsupported non-JSON value in layout fragment', meta.path, budget.source)
}

function parseFragmentParams(raw: unknown, path: string, source?: string): Map<string, Scalar> {
  const params = new Map<string, Scalar>()
  if (raw === undefined) return params
  if (!isPlainObject(raw)) {
    throw new LayoutFragmentError('Fragment params must be an object', `${path}.params`, source)
  }
  assertSafeKeys(raw, `${path}.params`, source)
  const entries = Object.entries(raw)
  if (entries.length > contract.VISUAL.limits.params) {
    throw new LayoutFragmentError(`Fragment params exceed maximum count (${contract.VISUAL.limits.params})`, `${path}.params`, source)
  }
  for (const [paramKey, paramValue] of entries) {
    const paramPath = `${path}.params.${paramKey}`
    if (!FRAGMENT_ID_PATTERN.test(paramKey)) {
      throw new LayoutFragmentError(`Invalid parameter name "${paramKey}"`, paramPath, source)
    }
    if (!isScalar(paramValue)) {
      throw new LayoutFragmentError(`Fragment parameter "${paramKey}" default must be a finite scalar`, paramPath, source)
    }
    params.set(paramKey, paramValue)
  }
  return params
}

function parseFragmentDefinition(name: string, value: unknown, source?: string): FragmentDefinition {
  const path = `fragments.${name}`
  if (!FRAGMENT_ID_PATTERN.test(name)) {
    throw new LayoutFragmentError(`Invalid fragment name "${name}"`, path, source)
  }
  if (!isPlainObject(value)) {
    throw new LayoutFragmentError(`Fragment "${name}" must be an object`, path, source)
  }
  assertAllowedKeys(value, FRAGMENT_DEF_KEYS, {label: 'fragment definition', path, source})
  const params = Object.hasOwn(value, 'params') ? parseFragmentParams(value.params, path, source) : new Map<string, Scalar>()
  if (!isPlainObject(value.root)) {
    throw new LayoutFragmentError(`Fragment "${name}" must define an object root`, `${path}.root`, source)
  }
  assertSafeKeys(value.root, `${path}.root`, source)
  if (typeof value.root.type !== 'string' || !value.root.type) {
    throw new LayoutFragmentError(`Fragment "${name}" root must have a string type`, `${path}.root.type`, source)
  }
  return {name, params, root: value.root}
}

function parseFragments(raw: unknown, source?: string): Map<string, FragmentDefinition> {
  if (!isPlainObject(raw)) {
    throw new LayoutFragmentError('Top-level fragments must be an object', 'fragments', source)
  }
  assertSafeKeys(raw, 'fragments', source)
  const sourceBudget: MeasureBudget = {
    bytes: 0,
    steps: 0,
    maxBytes: MAX_SOURCE_BYTES,
    maxSteps: contract.VISUAL.limits.layoutNodes * 32,
    maxDepth: contract.VISUAL.limits.depth * 2,
    source
  }
  measureBoundedValue(raw, sourceBudget, {path: 'fragments', depth: 0})
  const definitions = new Map<string, FragmentDefinition>()
  for (const [name, value] of Object.entries(raw)) {
    definitions.set(name, parseFragmentDefinition(name, value, source))
  }
  return definitions
}

function resolveParamRef(value: {$param: unknown}, scope: Scope, meta: {path: string; source?: string}): Scalar {
  assertSafeKeys(value, meta.path, meta.source)
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== '$param') {
    throw new LayoutFragmentError('$param object must contain only the "$param" key', meta.path, meta.source)
  }
  const name = value.$param
  if (typeof name !== 'string' || !FRAGMENT_ID_PATTERN.test(name)) {
    throw new LayoutFragmentError('$param name must be a valid identifier string', meta.path, meta.source)
  }
  if (scope.fragmentName === undefined) {
    throw new LayoutFragmentError(`$param "${name}" cannot be used outside a fragment`, meta.path, meta.source)
  }
  if (!scope.params.has(name)) {
    throw new LayoutFragmentError(`Unknown parameter "${name}" in fragment "${scope.fragmentName}"`, meta.path, meta.source)
  }
  return scope.params.get(name)!
}

function cloneBoundedValue(value: unknown, state: CloneState, path: string): unknown {
  chargeStep(state.ctx, path)
  if (state.valueDepth > MAX_VALUE_DEPTH) {
    throw new LayoutFragmentError('Nested value exceeds maximum allowed depth', path, state.ctx.source)
  }
  if (isScalar(value) || value === null) {
    chargeBytes(state.ctx, scalarByteLength(value, {maxBytes: state.ctx.maxBytes, path, source: state.ctx.source}), path)
    return value
  }
  if (isParamRef(value)) {
    const resolved = resolveParamRef(value, state.scope, {path, source: state.ctx.source})
    chargeBytes(state.ctx, scalarByteLength(resolved, {maxBytes: state.ctx.maxBytes, path, source: state.ctx.source}), path)
    return resolved
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_VALUE_ITEMS) {
      throw new LayoutFragmentError('Array value exceeds maximum allowed length', path, state.ctx.source)
    }
    chargeBytes(state.ctx, 2, path)
    const nextState: CloneState = {...state, valueDepth: state.valueDepth + 1}
    return value.map((item, index) => {
      if (index > 0) chargeBytes(state.ctx, 1, path)
      return cloneBoundedValue(item, nextState, `${path}[${index}]`)
    })
  }
  if (isPlainObject(value)) {
    assertSafeKeys(value, path, state.ctx.source)
    const keys = Object.keys(value)
    if (keys.length > MAX_VALUE_ITEMS) {
      throw new LayoutFragmentError('Object value exceeds maximum allowed keys', path, state.ctx.source)
    }
    chargeBytes(state.ctx, 2, path)
    const nextState: CloneState = {...state, valueDepth: state.valueDepth + 1}
    const copy: PlainObject = {}
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]
      const keyPath = `${path}.${key}`
      if (index > 0) chargeBytes(state.ctx, 1, keyPath)
      chargeBytes(state.ctx, stringByteLength(key, {maxBytes: state.ctx.maxBytes, path: keyPath, source: state.ctx.source}) + 1, keyPath)
      copy[key] = cloneBoundedValue(value[key], nextState, keyPath)
    }
    return copy
  }
  throw new LayoutFragmentError('Unsupported non-JSON value in layout fragment', path, state.ctx.source)
}

function resolveScalarOrParam(value: unknown, state: ExpandState, errorMessage: string): Scalar {
  if (isParamRef(value)) {
    return resolveParamRef(value, state.scope, {path: state.path, source: state.ctx.source})
  }
  if (isScalar(value)) return value
  throw new LayoutFragmentError(errorMessage, state.path, state.ctx.source)
}

function resolveInstanceParams(rawParams: unknown, def: FragmentDefinition, state: ExpandState): Map<string, Scalar> {
  const resolved = new Map<string, Scalar>(def.params)
  if (rawParams === undefined) return resolved
  const paramsPath = `${state.path}.params`
  if (!isPlainObject(rawParams)) {
    throw new LayoutFragmentError('Fragment instance params must be an object', paramsPath, state.ctx.source)
  }
  assertSafeKeys(rawParams, paramsPath, state.ctx.source)
  for (const [key, value] of Object.entries(rawParams)) {
    chargeStep(state.ctx, `${paramsPath}.${key}`)
    const paramPath = `${paramsPath}.${key}`
    if (!def.params.has(key)) {
      throw new LayoutFragmentError(`Unknown parameter "${key}" for fragment "${def.name}"`, paramPath, state.ctx.source)
    }
    resolved.set(key, resolveScalarOrParam(value, {...state, path: paramPath}, `Parameter "${key}" must be a finite scalar or $param reference`))
  }
  return resolved
}

function resolveInstanceSlots(rawSlots: unknown, path: string, source?: string): Map<string, PlainObject> {
  const slots = new Map<string, PlainObject>()
  if (rawSlots === undefined) return slots
  if (!isPlainObject(rawSlots)) {
    throw new LayoutFragmentError('Fragment instance slots must be an object', `${path}.slots`, source)
  }
  assertSafeKeys(rawSlots, `${path}.slots`, source)
  for (const [slotName, slotNode] of Object.entries(rawSlots)) {
    const slotPath = `${path}.slots.${slotName}`
    if (!FRAGMENT_ID_PATTERN.test(slotName)) {
      throw new LayoutFragmentError(`Invalid slot name "${slotName}"`, slotPath, source)
    }
    if (!isPlainObject(slotNode) || typeof slotNode.type !== 'string' || !slotNode.type) {
      throw new LayoutFragmentError(`Slot "${slotName}" must be a layout node object with a string type`, slotPath, source)
    }
    assertSafeKeys(slotNode, slotPath, source)
    slots.set(slotName, slotNode)
  }
  return slots
}

function cloneOverrideValue(value: unknown, state: CloneState, path: string): unknown {
  chargeStep(state.ctx, path)
  if (state.valueDepth > MAX_VALUE_DEPTH) {
    throw new LayoutFragmentError('Override value exceeds maximum allowed depth', path, state.ctx.source)
  }
  if (isScalar(value)) {
    chargeBytes(state.ctx, scalarByteLength(value, {maxBytes: state.ctx.maxBytes, path, source: state.ctx.source}), path)
    return value
  }
  if (isParamRef(value)) {
    const resolved = resolveParamRef(value, state.scope, {path, source: state.ctx.source})
    chargeBytes(state.ctx, scalarByteLength(resolved, {maxBytes: state.ctx.maxBytes, path, source: state.ctx.source}), path)
    return resolved
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_VALUE_ITEMS) {
      throw new LayoutFragmentError('Override array exceeds maximum allowed length', path, state.ctx.source)
    }
    chargeBytes(state.ctx, 2, path)
    const nextState: CloneState = {...state, valueDepth: state.valueDepth + 1}
    return value.map((item, index) => {
      if (index > 0) chargeBytes(state.ctx, 1, path)
      return cloneOverrideValue(item, nextState, `${path}[${index}]`)
    })
  }
  if (isPlainObject(value)) {
    assertSafeKeys(value, path, state.ctx.source)
    const keys = Object.keys(value)
    if (keys.length > MAX_VALUE_ITEMS) {
      throw new LayoutFragmentError('Override object exceeds maximum allowed keys', path, state.ctx.source)
    }
    chargeBytes(state.ctx, 2, path)
    const nextState: CloneState = {...state, valueDepth: state.valueDepth + 1}
    const copy: PlainObject = {}
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]
      const keyPath = `${path}.${key}`
      if (index > 0) chargeBytes(state.ctx, 1, keyPath)
      chargeBytes(state.ctx, stringByteLength(key, {maxBytes: state.ctx.maxBytes, path: keyPath, source: state.ctx.source}) + 1, keyPath)
      copy[key] = cloneOverrideValue(value[key], nextState, keyPath)
    }
    return copy
  }
  throw new LayoutFragmentError('Override value must be a finite scalar, $param reference, array, or plain object', path, state.ctx.source)
}

function resolveOverrideValue(field: string, value: unknown, state: ExpandState): unknown {
  if (!STRUCTURED_OVERRIDE_KEYS.has(field)) {
    return resolveScalarOrParam(value, state, `Override field "${field}" must be a finite scalar or $param reference`)
  }
  if (isParamRef(value)) {
    return resolveParamRef(value, state.scope, {path: state.path, source: state.ctx.source})
  }
  if (isScalar(value)) return value
  if (Array.isArray(value) || isPlainObject(value)) {
    return cloneOverrideValue(value, {scope: state.scope, ctx: state.ctx, valueDepth: 0}, state.path)
  }
  throw new LayoutFragmentError(`Override field "${field}" must be a finite scalar, $param reference, or structured object/array`, state.path, state.ctx.source)
}

function resolveOverridePatch(localId: string, patch: unknown, state: ExpandState): PlainObject {
  if (!isPlainObject(patch)) {
    throw new LayoutFragmentError(`Override for "${localId}" must be an object`, state.path, state.ctx.source)
  }
  assertSafeKeys(patch, state.path, state.ctx.source)
  const resolvedPatch: PlainObject = {}
  for (const [field, value] of Object.entries(patch)) {
    chargeStep(state.ctx, `${state.path}.${field}`)
    const fieldPath = `${state.path}.${field}`
    if (!SAFE_OVERRIDE_KEYS.has(field)) {
      throw new LayoutFragmentError(`Override field "${field}" is not allowed on "${localId}"`, fieldPath, state.ctx.source)
    }
    resolvedPatch[field] = resolveOverrideValue(field, value, {...state, path: fieldPath})
  }
  return resolvedPatch
}

function resolveInstanceOverrides(rawOverrides: unknown, state: ExpandState): Map<string, PlainObject> {
  const overrides = new Map<string, PlainObject>()
  if (rawOverrides === undefined) return overrides
  const overridesPath = `${state.path}.overrides`
  if (!isPlainObject(rawOverrides)) {
    throw new LayoutFragmentError('Fragment instance overrides must be an object', overridesPath, state.ctx.source)
  }
  assertSafeKeys(rawOverrides, overridesPath, state.ctx.source)
  for (const [localId, patch] of Object.entries(rawOverrides)) {
    const overridePath = `${overridesPath}.${localId}`
    if (!FRAGMENT_NODE_ID_PATTERN.test(localId)) {
      throw new LayoutFragmentError(`Invalid override target id "${localId}"`, overridePath, state.ctx.source)
    }
    overrides.set(localId, resolveOverridePatch(localId, patch, {...state, path: overridePath}))
  }
  return overrides
}

function expandFragmentNode(node: PlainObject, state: ExpandState): PlainObject {
  const {scope, ctx, depth, inputDepth, path} = state
  assertAllowedKeys(node, FRAGMENT_USE_KEYS, {label: 'fragment usage', path, source: ctx.source})
  const use = node.use
  if (typeof use !== 'string' || !use) {
    throw new LayoutFragmentError('Fragment usage requires a non-empty string "use"', `${path}.use`, ctx.source)
  }
  const def = ctx.fragments.get(use)
  if (!def) {
    throw new LayoutFragmentError(`Unknown fragment "${use}"`, `${path}.use`, ctx.source)
  }
  if (scope.activeFragments.has(use)) {
    throw new LayoutFragmentError(`Cyclic fragment reference "${use}"`, `${path}.use`, ctx.source)
  }
  const nextFragmentDepth = scope.fragmentDepth + 1
  if (nextFragmentDepth > ctx.maxFragmentDepth) {
    throw new LayoutFragmentError(`Fragment nesting exceeds maximum depth (${ctx.maxFragmentDepth})`, path, ctx.source)
  }
  chargeInputDepth(ctx, inputDepth + 1, path)
  const instanceId = node.id
  if (typeof instanceId !== 'string' || !FRAGMENT_NODE_ID_PATTERN.test(instanceId)) {
    throw new LayoutFragmentError(`Fragment usage requires an explicit lowercase safe string "id" (max ${MAX_FRAGMENT_NODE_ID_LENGTH} chars)`, `${path}.id`, ctx.source)
  }
  const qualifiedPrefix = scope.idPrefix ? `${scope.idPrefix}__${instanceId}` : instanceId
  if (qualifiedPrefix.length > MAX_FRAGMENT_NODE_ID_LENGTH || !FRAGMENT_NODE_ID_PATTERN.test(qualifiedPrefix)) {
    throw new LayoutFragmentError(`Expanded fragment instance id "${qualifiedPrefix}" exceeds maximum length (${MAX_FRAGMENT_NODE_ID_LENGTH})`, `${path}.id`, ctx.source)
  }
  if (ctx.seenInstanceIds.has(qualifiedPrefix)) {
    throw new LayoutFragmentError(`Duplicate fragment instance id "${qualifiedPrefix}"`, `${path}.id`, ctx.source)
  }
  ctx.seenInstanceIds.add(qualifiedPrefix)

  const resolvedParams = resolveInstanceParams(node.params, def, state)
  const resolvedSlots = resolveInstanceSlots(node.slots, path, ctx.source)
  const resolvedOverrides = resolveInstanceOverrides(node.overrides, state)

  const nextActive = new Set(scope.activeFragments)
  nextActive.add(use)

  const childScope: Scope = {
    fragmentName: def.name,
    idPrefix: qualifiedPrefix,
    params: resolvedParams,
    slots: resolvedSlots,
    overrides: resolvedOverrides,
    seenSlots: new Set(),
    matchedOverrides: new Set(),
    caller: scope,
    activeFragments: nextActive,
    fragmentDepth: nextFragmentDepth
  }

  const expanded = expandNode(def.root, {
    scope: childScope,
    ctx,
    depth,
    inputDepth: inputDepth + 1,
    path: `${path}->${use}`,
    isFragmentRoot: true
  })

  for (const slotName of resolvedSlots.keys()) {
    if (!childScope.seenSlots.has(slotName)) {
      throw new LayoutFragmentError(`Unknown slot "${slotName}" for fragment "${use}"`, `${path}.slots.${slotName}`, ctx.source)
    }
  }
  for (const localId of resolvedOverrides.keys()) {
    if (!childScope.matchedOverrides.has(localId)) {
      throw new LayoutFragmentError(`Unknown override target "${localId}" for fragment "${use}"`, `${path}.overrides.${localId}`, ctx.source)
    }
  }

  return expanded
}

function expandSlotNode(node: PlainObject, state: ExpandState): PlainObject {
  const {scope, ctx, depth, inputDepth, path} = state
  assertAllowedKeys(node, SLOT_KEYS, {label: 'slot', path, source: ctx.source})
  if (scope.fragmentName === undefined || !scope.caller) {
    throw new LayoutFragmentError('Slot node can only be used inside a fragment definition', path, ctx.source)
  }
  const name = node.name
  if (typeof name !== 'string' || !FRAGMENT_ID_PATTERN.test(name)) {
    throw new LayoutFragmentError('Slot requires a valid string "name"', `${path}.name`, ctx.source)
  }
  scope.seenSlots.add(name)
  chargeInputDepth(ctx, inputDepth + 1, path)
  const provided = scope.slots.get(name)
  if (provided) {
    return expandNode(provided, {
      scope: scope.caller,
      ctx,
      depth,
      inputDepth: inputDepth + 1,
      path: `${path}(slot:${name})`
    })
  }
  if (Object.hasOwn(node, 'fallback') && node.fallback !== undefined) {
    if (!isPlainObject(node.fallback) || typeof node.fallback.type !== 'string' || !node.fallback.type) {
      throw new LayoutFragmentError(`Slot "${name}" fallback must be a layout node object`, `${path}.fallback`, ctx.source)
    }
    return expandNode(node.fallback, {
      scope,
      ctx,
      depth,
      inputDepth: inputDepth + 1,
      path: `${path}.fallback`
    })
  }
  throw new LayoutFragmentError(`Missing required slot "${name}" for fragment "${scope.fragmentName}"`, path, ctx.source)
}

function qualifyNodeId(rawId: string, scope: Scope, meta: {path: string; source?: string}): string {
  if (!scope.idPrefix) return rawId
  if (!FRAGMENT_NODE_ID_PATTERN.test(rawId)) {
    throw new LayoutFragmentError(`Fragment node id "${rawId}" must be a lowercase safe identifier (max ${MAX_FRAGMENT_NODE_ID_LENGTH} chars)`, meta.path, meta.source)
  }
  const resolvedId = `${scope.idPrefix}__${rawId}`
  if (resolvedId.length > MAX_FRAGMENT_NODE_ID_LENGTH || !FRAGMENT_NODE_ID_PATTERN.test(resolvedId)) {
    throw new LayoutFragmentError(`Expanded fragment node id "${resolvedId}" exceeds maximum length (${MAX_FRAGMENT_NODE_ID_LENGTH})`, meta.path, meta.source)
  }
  return resolvedId
}

function commitNodeId(resolvedId: string, out: PlainObject, state: ExpandState): void {
  const {ctx, path} = state
  if (ctx.seenNodeIds.has(resolvedId)) {
    throw new LayoutFragmentError(`Duplicate layout node id "${resolvedId}"`, `${path}.id`, ctx.source)
  }
  ctx.seenNodeIds.add(resolvedId)
  out.id = resolvedId
  const idMeta: ByteLimitMeta = {maxBytes: ctx.maxBytes, path: `${path}.id`, source: ctx.source}
  chargeBytes(ctx, stringByteLength('id', idMeta) + stringByteLength(resolvedId, idMeta) + 2, idMeta.path)
}

function resolveNodeId(node: PlainObject, out: PlainObject, state: ExpandState): string | undefined {
  const {scope, ctx, path, isFragmentRoot} = state
  if (Object.hasOwn(node, 'id') && node.id !== undefined) {
    if (isParamRef(node.id)) {
      throw new LayoutFragmentError('$param is not allowed on structural field "id"', `${path}.id`, ctx.source)
    }
    if (typeof node.id !== 'string' || !node.id) {
      throw new LayoutFragmentError('Layout node "id" must be a non-empty string', `${path}.id`, ctx.source)
    }
    const resolvedId = qualifyNodeId(node.id, scope, {path: `${path}.id`, source: ctx.source})
    commitNodeId(resolvedId, out, state)
    return node.id
  }
  if (scope.fragmentName === undefined) return undefined
  if (isFragmentRoot && scope.idPrefix) {
    commitNodeId(scope.idPrefix, out, state)
    return undefined
  }
  throw new LayoutFragmentError('Fragment node requires an explicit string "id"', `${path}.id`, ctx.source)
}

function resolveNodeParams(value: unknown, fieldPath: string, state: ExpandState): PlainObject {
  const {ctx} = state
  if (!isPlainObject(value)) {
    throw new LayoutFragmentError('Node params must be an object', fieldPath, ctx.source)
  }
  assertSafeKeys(value, fieldPath, ctx.source)
  const paramsCopy: PlainObject = {}
  chargeBytes(ctx, 2, fieldPath)
  const entries = Object.entries(value)
  for (let index = 0; index < entries.length; index++) {
    const [paramKey, paramValue] = entries[index]
    const pPath = `${fieldPath}.${paramKey}`
    const pMeta: ByteLimitMeta = {maxBytes: ctx.maxBytes, path: pPath, source: ctx.source}
    chargeStep(ctx, pPath)
    if (index > 0) chargeBytes(ctx, 1, pPath)
    chargeBytes(ctx, stringByteLength(paramKey, pMeta) + 1, pPath)
    const resolved = resolveScalarOrParam(paramValue, {...state, path: pPath}, `Node parameter "${paramKey}" must be a finite scalar or $param`)
    chargeBytes(ctx, scalarByteLength(resolved, pMeta), pPath)
    paramsCopy[paramKey] = resolved
  }
  return paramsCopy
}

function copyNodeFields(node: PlainObject, out: PlainObject, state: ExpandState): void {
  const {scope, ctx, path} = state
  for (const [key, value] of Object.entries(node)) {
    if (key === 'id' || key === 'children') continue
    const fieldPath = `${path}.${key}`
    const fieldMeta: ByteLimitMeta = {maxBytes: ctx.maxBytes, path: fieldPath, source: ctx.source}
    chargeStep(ctx, fieldPath)
    chargeBytes(ctx, stringByteLength(key, fieldMeta) + 2, fieldPath)
    if (isParamRef(value)) {
      if (STRUCTURAL_KEYS.has(key)) {
        throw new LayoutFragmentError(`$param is not allowed on structural field "${key}"`, fieldPath, ctx.source)
      }
      const resolved = resolveParamRef(value, scope, {path: fieldPath, source: ctx.source})
      chargeBytes(ctx, scalarByteLength(resolved, fieldMeta), fieldPath)
      out[key] = resolved
    } else if (key === 'params') {
      out.params = resolveNodeParams(value, fieldPath, state)
    } else {
      out[key] = cloneBoundedValue(value, {scope, ctx, valueDepth: 0}, fieldPath)
    }
  }
}

function applyNodeOverrides(localId: string | undefined, out: PlainObject, state: ExpandState): void {
  if (localId === undefined || !state.scope.overrides.has(localId)) return
  state.scope.matchedOverrides.add(localId)
  const patch = state.scope.overrides.get(localId)!
  for (const [field, value] of Object.entries(patch)) {
    const fieldPath = `${state.path}.${field}`
    const fieldMeta: ByteLimitMeta = {maxBytes: state.ctx.maxBytes, path: fieldPath, source: state.ctx.source}
    if (!Object.hasOwn(out, field)) {
      chargeBytes(state.ctx, stringByteLength(field, fieldMeta) + 2, fieldPath)
    }
    if (isScalar(value)) {
      chargeBytes(state.ctx, scalarByteLength(value, fieldMeta), fieldPath)
    }
    out[field] = value
  }
}

function expandNodeChildren(rawChildren: unknown, state: ExpandState): PlainObject[] {
  const {scope, ctx, depth, inputDepth, path} = state
  if (!Array.isArray(rawChildren)) {
    throw new LayoutFragmentError('Layout node "children" must be an array', `${path}.children`, ctx.source)
  }
  chargeBytes(ctx, stringByteLength('children', {maxBytes: ctx.maxBytes, path: `${path}.children`, source: ctx.source}) + 4, `${path}.children`)
  const children: PlainObject[] = []
  for (let index = 0; index < rawChildren.length; index++) {
    if (index > 0) chargeBytes(ctx, 1, `${path}.children[${index}]`)
    children.push(
      expandNode(rawChildren[index], {
        scope,
        ctx,
        depth: depth + 1,
        inputDepth: inputDepth + 1,
        path: `${path}.children[${index}]`
      })
    )
  }
  return children
}

function expandNode(node: unknown, state: ExpandState): PlainObject {
  const {scope, ctx, depth, path} = state
  chargeStep(ctx, path)
  if (!isPlainObject(node)) {
    throw new LayoutFragmentError('Layout node must be an object', path, ctx.source)
  }
  assertSafeKeys(node, path, ctx.source)
  if (typeof node.type !== 'string' || !node.type) {
    throw new LayoutFragmentError('Layout node requires a string "type"', `${path}.type`, ctx.source)
  }
  if (node.type === 'fragment') return expandFragmentNode(node, state)
  if (node.type === 'slot') return expandSlotNode(node, state)

  if (depth > ctx.maxDepth) {
    throw new LayoutFragmentError(`Layout tree exceeds maximum depth (${ctx.maxDepth})`, path, ctx.source)
  }
  ctx.nodeCount += 1
  if (ctx.nodeCount > ctx.maxNodes) {
    throw new LayoutFragmentError(`Expanded layout exceeds maximum nodes (${ctx.maxNodes})`, path, ctx.source)
  }
  if (node.type === 'region' && scope.fragmentName !== undefined) {
    throw new LayoutFragmentError('Official region nodes cannot be declared inside a fragment; pass them through a slot or define them at layout root', path, ctx.source)
  }

  chargeBytes(ctx, 2, path)
  const out: PlainObject = {}
  const localId = resolveNodeId(node, out, state)
  copyNodeFields(node, out, state)
  applyNodeOverrides(localId, out, state)
  if (Object.hasOwn(node, 'children') && node.children !== undefined) {
    out.children = expandNodeChildren(node.children, state)
  }
  return out
}

function createRootScope(): Scope {
  return {
    params: new Map(),
    slots: new Map(),
    overrides: new Map(),
    seenSlots: new Set(),
    matchedOverrides: new Set(),
    activeFragments: new Set(),
    fragmentDepth: 0
  }
}

function expandLayoutRoot(root: unknown, ctx: ExpandContext, path: string): PlainObject {
  return expandNode(root, {scope: createRootScope(), ctx, depth: 1, inputDepth: 1, path})
}

interface EnvelopeCopyTarget {
  target: PlainObject
  sourceObj: PlainObject
  path: string
  skip: ReadonlySet<string>
}

function copyEnvelopeFields(entry: EnvelopeCopyTarget, ctx: ExpandContext): void {
  const budget: MeasureBudget = {
    bytes: ctx.estimatedBytes,
    steps: ctx.stepCount,
    maxBytes: ctx.maxBytes,
    maxSteps: ctx.maxSteps,
    maxDepth: ctx.maxFragmentDepth,
    source: ctx.source
  }
  for (const [key, value] of Object.entries(entry.sourceObj)) {
    if (entry.skip.has(key)) continue
    const keyPath = `${entry.path}.${key}`
    addBudgetBytes(budget, stringByteLength(key, {maxBytes: ctx.maxBytes, path: keyPath, source: ctx.source}) + 2, keyPath)
    measureBoundedValue(value, budget, {path: keyPath, depth: 0})
    entry.target[key] = value
  }
  ctx.estimatedBytes = budget.bytes
  ctx.stepCount = budget.steps
}

function expandBreakpoints(rawBreakpoints: unknown, ctx: ExpandContext): PlainObject[] {
  if (!Array.isArray(rawBreakpoints)) {
    throw new LayoutFragmentError('Layout "breakpoints" must be an array', 'breakpoints', ctx.source)
  }
  if (rawBreakpoints.length > contract.VISUAL.limits.breakpoints) {
    throw new LayoutFragmentError(`Layout exceeds maximum breakpoints (${contract.VISUAL.limits.breakpoints})`, 'breakpoints', ctx.source)
  }
  const bpSkip = new Set(['root'])
  return rawBreakpoints.map((bp, index) => {
    const bpPath = `breakpoints[${index}]`
    if (!isPlainObject(bp)) {
      throw new LayoutFragmentError('Breakpoint entry must be an object', bpPath, ctx.source)
    }
    assertSafeKeys(bp, bpPath, ctx.source)
    const bpOut: PlainObject = {}
    copyEnvelopeFields({target: bpOut, sourceObj: bp, path: bpPath, skip: bpSkip}, ctx)
    if (Object.hasOwn(bp, 'root')) {
      bpOut.root = expandLayoutRoot(bp.root, ctx, `${bpPath}.root`)
    }
    return bpOut
  })
}

function expandAdjustments(rawAdjustments: unknown, ctx: ExpandContext): PlainObject[] {
  if (!Array.isArray(rawAdjustments)) {
    throw new LayoutFragmentError('Layout "adjustments" must be an array', 'adjustments', ctx.source)
  }
  const adjSkip = new Set(['node'])
  return rawAdjustments.map((adj, index) => {
    const adjPath = `adjustments[${index}]`
    if (!isPlainObject(adj)) {
      throw new LayoutFragmentError('Adjustment entry must be an object', adjPath, ctx.source)
    }
    assertSafeKeys(adj, adjPath, ctx.source)
    const adjOut: PlainObject = {}
    copyEnvelopeFields({target: adjOut, sourceObj: adj, path: adjPath, skip: adjSkip}, ctx)
    if (Object.hasOwn(adj, 'node')) {
      adjOut.node = expandLayoutRoot(adj.node, ctx, `${adjPath}.node`)
    }
    return adjOut
  })
}

/**
 * Expand author-only inline `fragments` in a layout document before contract validation.
 * Documents without a top-level `fragments` field are returned unchanged by reference.
 */
export function expandLayoutFragments(document: unknown, source?: string): unknown {
  if (!isPlainObject(document) || !Object.hasOwn(document, 'fragments')) return document
  assertSafeKeys(document, '$', source)
  const fragments = parseFragments(document.fragments, source)
  const maxDepth = contract.VISUAL.limits.depth
  const maxNodes = contract.VISUAL.limits.layoutNodes
  const ctx: ExpandContext = {
    source,
    fragments,
    maxDepth,
    maxNodes,
    maxFragmentDepth: maxDepth * 2,
    maxBytes: MAX_DOCUMENT_BYTES,
    maxSteps: maxNodes * 32,
    nodeCount: 0,
    estimatedBytes: 2,
    stepCount: 0,
    seenNodeIds: new Set(),
    seenInstanceIds: new Set()
  }

  const expanded: PlainObject = {}
  copyEnvelopeFields({target: expanded, sourceObj: document, path: '$', skip: new Set(['fragments', 'root', 'breakpoints', 'adjustments'])}, ctx)

  if (Object.hasOwn(document, 'root')) {
    expanded.root = expandLayoutRoot(document.root, ctx, 'root')
  }

  if (Object.hasOwn(document, 'breakpoints')) {
    expanded.breakpoints = expandBreakpoints(document.breakpoints, ctx)
  }

  if (Object.hasOwn(document, 'adjustments')) {
    expanded.adjustments = expandAdjustments(document.adjustments, ctx)
  }

  const byteLength = Buffer.byteLength(JSON.stringify(expanded), 'utf8')
  if (byteLength > MAX_DOCUMENT_BYTES) {
    throw new LayoutFragmentError(`Expanded layout document exceeds maximum size (${MAX_DOCUMENT_BYTES} bytes)`, '$', source)
  }
  return expanded
}

/**
 * Expand layout fragments inside raw JSON bytes, preserving the exact input bytes
 * when the document does not define a top-level `fragments` field.
 */
export function expandLayoutJsonBytes(bytes: Uint8Array, source?: string): Uint8Array {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    return bytes
  }
  if (!isPlainObject(parsed) || !Object.hasOwn(parsed, 'fragments')) return bytes
  if (bytes.byteLength > MAX_SOURCE_BYTES) {
    throw new LayoutFragmentError(`Layout source exceeds maximum size (${MAX_SOURCE_BYTES} bytes)`, '$', source)
  }
  const expanded = expandLayoutFragments(parsed, source)
  if (expanded === parsed) return bytes
  const compact = Buffer.from(JSON.stringify(expanded), 'utf8')
  if (compact.byteLength > MAX_DOCUMENT_BYTES) {
    throw new LayoutFragmentError(`Expanded layout document exceeds maximum size (${MAX_DOCUMENT_BYTES} bytes)`, '$', source)
  }
  return compact
}
