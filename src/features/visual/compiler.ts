/* eslint-disable sonarjs/cognitive-complexity, sonarjs/no-nested-conditional -- Validating and compiling the closed R26 visual contract is a bounded parser over many small branches. */
import {VISUAL} from '@bilimusic/plugin-sdk/contract'
import {VisualRuntimeError, cssEasingForVisualEasing, formatVisualColor, isVisualEasing, parseVisualColor, visualPropertySpec, type VisualEasingName, type VisualPropertyName, type VisualRgba} from './motion'

export type VisualRoleName = keyof typeof VISUAL.roles
export type VisualNodeOpName = (typeof VISUAL.nodeOps)[number]
export type VisualPathKindName = (typeof VISUAL.pathKinds)[number]
export type VisualMaskKindName = (typeof VISUAL.maskKinds)[number]
export type VisualGestureKindName = (typeof VISUAL.gestureKinds)[number]
export type VisualGestureEventName = (typeof VISUAL.gestureEvents)[number]
export type VisualGestureInputName = (typeof VISUAL.gestureInputs)[number]
export type VisualStateEventName = (typeof VISUAL.stateEvents)[number]
export type VisualDriverName = (typeof VISUAL.drivers)[number]
export type VisualActionName = keyof typeof VISUAL.actions
export type VisualParamTypeName = (typeof VISUAL.paramTypes)[number]
export type VisualParamUnitName = (typeof VISUAL.paramUnits)[number]

export type VisualPermissionLike = {
  readonly name?: string
  readonly required?: boolean
  readonly platforms?: readonly string[]
}

export type VisualManifestLike = {
  readonly id?: string
  readonly platforms?: readonly string[]
  readonly permissions?: readonly VisualPermissionLike[]
  readonly dependencies?: readonly {readonly id?: string}[]
  readonly contributes?: Readonly<Record<string, unknown>>
  readonly entry?: string | null
  readonly hostApiVersion?: number
  readonly minAppVersion?: string
}

export type VisualActionParameter = {readonly type: 'number'; readonly min?: number; readonly max?: number; readonly step?: number; readonly unit?: string} | {readonly type: 'enum'; readonly values?: readonly string[]} | {readonly type: 'boolean'}

export type VisualActionSpec = {
  readonly permission: string | null
  readonly param: VisualActionParameter | null
  readonly capability: string | null
}

const actionCatalog = VISUAL.actions as unknown as Readonly<Record<string, VisualActionSpec>>
const capabilityCatalog = VISUAL.capabilities as unknown as Readonly<Record<string, readonly string[]>>
const unsupportedCapabilities = new Set<string>(VISUAL.unsupportedCapabilities as readonly string[])
const roleCatalog = VISUAL.roles as unknown as Readonly<Record<string, {inputs: readonly string[]; properties: readonly string[]}>>
const limits = VISUAL.limits
const platformsAll = new Set<string>(VISUAL.platforms as readonly string[])
const roleSet = new Set<string>(Object.keys(roleCatalog))
const intentSet = new Set<string>(VISUAL.intents as readonly string[])
const surfaceSet = new Set<string>(VISUAL.surfaces as readonly string[])
const driverSet = new Set<string>(VISUAL.drivers as readonly string[])
const easingSet = new Set<string>(VISUAL.easings as readonly string[])
const nodeOpSet = new Set<string>(VISUAL.nodeOps as readonly string[])
const pathKindSet = new Set<string>(VISUAL.pathKinds as readonly string[])
const maskKindSet = new Set<string>(VISUAL.maskKinds as readonly string[])
const stateEventSet = new Set<string>(VISUAL.stateEvents as readonly string[])
const gestureKindSet = new Set<string>(VISUAL.gestureKinds as readonly string[])
const gestureEventSet = new Set<string>(VISUAL.gestureEvents as readonly string[])
const gestureInputSet = new Set<string>(VISUAL.gestureInputs as readonly string[])
const paramTypeSet = new Set<string>(VISUAL.paramTypes as readonly string[])
const paramUnitSet = new Set<string>(VISUAL.paramUnits as readonly string[])
const localIdPattern = /^[a-z][a-z0-9_-]{0,63}$/
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype'])

function fail(field: string, message = 'Invalid visual document', code: VisualRuntimeError['code'] = 'invalid_document'): never {
  throw new VisualRuntimeError(code, message, field)
}

function own(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(field)
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) fail(field)
  for (const key of Object.keys(value)) if (forbiddenKeys.has(key)) fail(`${field}.${key}`)
  return value as Record<string, unknown>
}

function closedRecord(value: unknown, field: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const item = record(value, field)
  for (const key of required) if (!own(item, key)) fail(`${field}.${key}`)
  for (const key of Object.keys(item)) {
    if (!required.includes(key) && !optional.includes(key)) fail(`${field}.${key}`, 'Unexpected visual field')
  }
  return item
}

function textValue(value: unknown, field: string, max = 4096, min = 1): string {
  if (typeof value !== 'string' || value.length < min || value.length > max || value.includes('\0')) fail(field)
  return value
}

function finiteNumber(value: unknown, field: string, min = -Number.MAX_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) fail(field)
  return value
}

function integerValue(value: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) fail(field)
  return value
}

function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') fail(field)
  return value
}

function choiceValue(value: unknown, field: string, values: ReadonlySet<string>): string {
  if (typeof value !== 'string' || !values.has(value)) fail(field)
  return value
}

function arrayValue(value: unknown, field: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min) fail(field)
  if (value.length > max) fail(field, 'Visual document exceeds its size limit', 'budget_exceeded')
  return value
}

function localId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !localIdPattern.test(value)) fail(field)
  return value
}

function regionId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length > 128 || value.length === 0) fail(field)
  const segments = value.split('.')
  if (segments.length < 1 || segments.length > 3 || !segments.every(segment => localIdPattern.test(segment))) fail(field)
  return value
}

function pointValue(value: unknown, field: string): [number, number] {
  const point = arrayValue(value, field, 2, 2)
  return [finiteNumber(point[0], `${field}[0]`, -10000, 10000), finiteNumber(point[1], `${field}[1]`, -10000, 10000)]
}

function bytesOf(value: unknown, field: string): number {
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    fail(field, 'Visual document is not serializable')
  }
  if (typeof serialized !== 'string') fail(field, 'Visual document is not serializable')
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(serialized).length
  return serialized.length
}

export function visualActionSpec(action: string): VisualActionSpec | undefined {
  return own(actionCatalog, action) ? actionCatalog[action] : undefined
}

export type VisualActionValidation = {readonly ok: true; readonly action: string; readonly value?: string | number | boolean} | {readonly ok: false; readonly reason: 'unknown_action' | 'unsupported_capability' | 'permission_denied' | 'invalid_value'; readonly message: string}

export function validateVisualAction(action: string, value: unknown, options: {readonly manifest?: VisualManifestLike; readonly platforms?: readonly string[]; readonly skipPermission?: boolean} = {}): VisualActionValidation {
  const spec = visualActionSpec(action)
  if (!spec) return {ok: false, reason: 'unknown_action', message: `Unknown visual action: ${action}`}
  if (spec.capability) {
    const supported = capabilityCatalog[spec.capability]
    if (!supported || unsupportedCapabilities.has(spec.capability)) {
      return {ok: false, reason: 'unsupported_capability', message: `Unsupported visual action capability: ${spec.capability}`}
    }
    const effective = options.platforms ?? options.manifest?.platforms
    if (effective && effective.length && !effective.every(platform => supported.includes(platform))) {
      return {ok: false, reason: 'unsupported_capability', message: `Visual action capability is not available on all platforms: ${spec.capability}`}
    }
  }
  if (spec.permission && !options.skipPermission) {
    const permissions = options.manifest?.permissions ?? []
    const matched = permissions.find(entry => (entry.name ?? '') === spec.permission && (entry.required ?? true))
    if (!matched) return {ok: false, reason: 'permission_denied', message: `Visual action requires permission: ${spec.permission}`}
    const effective = options.platforms ?? options.manifest?.platforms
    if (matched.platforms && matched.platforms.length && effective && effective.length && !effective.every(platform => matched.platforms?.includes(platform))) {
      return {ok: false, reason: 'permission_denied', message: `Permission is not available on all platforms: ${spec.permission}`}
    }
  }
  const param = spec.param
  if (!param) {
    if (value !== undefined) return {ok: false, reason: 'invalid_value', message: 'Action does not accept a parameter'}
    return {ok: true, action}
  }
  if (param.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return {ok: false, reason: 'invalid_value', message: 'Action expects a finite number'}
    if ((param.min !== undefined && value < param.min) || (param.max !== undefined && value > param.max)) {
      return {ok: false, reason: 'invalid_value', message: 'Action parameter is out of range'}
    }
    return {ok: true, action, value: Object.is(value, -0) ? 0 : value}
  }
  if (param.type === 'enum') {
    if (typeof value !== 'string' || !(param.values ?? []).includes(value)) return {ok: false, reason: 'invalid_value', message: 'Action parameter is not an allowed enum value'}
    return {ok: true, action, value}
  }
  if (typeof value !== 'boolean') return {ok: false, reason: 'invalid_value', message: 'Action expects a boolean'}
  return {ok: true, action, value}
}

export type VisualCompileParameter = {
  readonly id: string
  readonly type: VisualParamTypeName
  readonly unit?: string
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly values?: readonly string[]
  readonly maxLength?: number
  readonly default: string | number | boolean
  readonly resolved: string | number | boolean
}

function compileParams(value: unknown, field: string, overrides: Readonly<Record<string, unknown>> | undefined): Map<string, VisualCompileParameter> {
  const result = new Map<string, VisualCompileParameter>()
  if (value === undefined) return result
  const list = arrayValue(value, field, 0, limits.params)
  for (let index = 0; index < list.length; index++) {
    const at = `${field}[${index}]`
    const item = closedRecord(list[index], at, ['id', 'type'], ['default', 'min', 'max', 'step', 'unit', 'values', 'label', 'maxLength'])
    const id = localId(item.id, `${at}.id`)
    if (result.has(id)) fail(`${at}.id`)
    const type = choiceValue(item.type, `${at}.type`, paramTypeSet) as VisualParamTypeName
    if (item.label !== undefined) textValue(item.label, `${at}.label`, 160)
    let min: number | undefined
    let max: number | undefined
    let step: number | undefined
    let unit: string | undefined
    let values: readonly string[] | undefined
    let maxLength: number | undefined
    let defaultValue: string | number | boolean
    if (type === 'number') {
      if (item.values !== undefined || item.maxLength !== undefined) fail(at)
      min = item.min === undefined ? undefined : finiteNumber(item.min, `${at}.min`, -1e9, 1e9)
      max = item.max === undefined ? undefined : finiteNumber(item.max, `${at}.max`, -1e9, 1e9)
      if (min !== undefined && max !== undefined && min > max) fail(at)
      step = item.step === undefined ? undefined : finiteNumber(item.step, `${at}.step`, 1e-9, 1e9)
      unit = item.unit === undefined ? undefined : choiceValue(item.unit, `${at}.unit`, paramUnitSet)
      defaultValue = item.default === undefined ? (min !== undefined && max !== undefined ? Math.max(min, Math.min(max, 0)) : 0) : finiteNumber(item.default, `${at}.default`, -1e9, 1e9)
      if ((min !== undefined && typeof defaultValue === 'number' && defaultValue < min) || (max !== undefined && typeof defaultValue === 'number' && defaultValue > max)) fail(`${at}.default`)
    } else if (type === 'color') {
      for (const key of ['min', 'max', 'step', 'unit', 'values', 'maxLength']) if (item[key] !== undefined) fail(`${at}.${key}`)
      defaultValue = item.default === undefined ? '#000000' : textValue(item.default, `${at}.default`, 9)
      parseVisualColor(defaultValue)
    } else if (type === 'boolean') {
      for (const key of ['min', 'max', 'step', 'unit', 'values', 'maxLength']) if (item[key] !== undefined) fail(`${at}.${key}`)
      defaultValue = item.default === undefined ? false : booleanValue(item.default, `${at}.default`)
    } else if (type === 'enum') {
      for (const key of ['min', 'max', 'step', 'unit', 'maxLength']) if (item[key] !== undefined) fail(`${at}.${key}`)
      const rawValues = arrayValue(item.values, `${at}.values`, 1, 32).map((entry, position) => textValue(entry, `${at}.values[${position}]`, 64))
      if (new Set(rawValues).size !== rawValues.length) fail(`${at}.values`)
      values = rawValues
      defaultValue = item.default === undefined ? (rawValues[0] ?? '') : textValue(item.default, `${at}.default`, 64)
      if (typeof defaultValue !== 'string' || !rawValues.includes(defaultValue)) fail(`${at}.default`)
    } else {
      for (const key of ['min', 'max', 'step', 'unit', 'values']) if (item[key] !== undefined) fail(`${at}.${key}`)
      maxLength = item.maxLength === undefined ? 4096 : integerValue(item.maxLength, `${at}.maxLength`, 1, 4096)
      defaultValue = item.default === undefined ? '' : textValue(item.default, `${at}.default`, maxLength, 0)
    }
    let resolved = defaultValue
    if (overrides && own(overrides, id) && overrides[id] !== undefined) {
      const candidate = overrides[id]
      if (type === 'number') {
        resolved = finiteNumber(candidate, `${field}.${id}`)
        if ((min !== undefined && resolved < min) || (max !== undefined && resolved > max)) fail(`${field}.${id}`)
      } else if (type === 'color') {
        resolved = textValue(candidate, `${field}.${id}`, 9)
        parseVisualColor(resolved)
      } else if (type === 'boolean') {
        resolved = booleanValue(candidate, `${field}.${id}`)
      } else if (type === 'enum') {
        resolved = textValue(candidate, `${field}.${id}`, 64)
        if (!(values ?? []).includes(resolved)) fail(`${field}.${id}`)
      } else {
        resolved = textValue(candidate, `${field}.${id}`, maxLength ?? 4096, 0)
      }
    }
    result.set(
      id,
      Object.freeze({id, type, ...(unit === undefined ? {} : {unit}), ...(min === undefined ? {} : {min}), ...(max === undefined ? {} : {max}), ...(step === undefined ? {} : {step}), ...(values === undefined ? {} : {values}), ...(maxLength === undefined ? {} : {maxLength}), default: defaultValue, resolved})
    )
  }
  return result
}

function resolvedCompiledParam(param: VisualCompileParameter, candidate: unknown): string | number | boolean | undefined {
  let resolved: string | number | boolean | undefined
  try {
    if (param.type === 'number') {
      const valid = typeof candidate === 'number' && Number.isFinite(candidate) && !(param.min !== undefined && candidate < param.min) && !(param.max !== undefined && candidate > param.max)
      if (valid) resolved = candidate
    } else if (param.type === 'color') {
      if (typeof candidate === 'string') {
        parseVisualColor(candidate)
        resolved = candidate
      }
    } else if (param.type === 'boolean') {
      if (typeof candidate === 'boolean') resolved = candidate
    } else if (param.type === 'enum') {
      if (typeof candidate === 'string' && (param.values ?? []).includes(candidate)) resolved = candidate
    } else if (typeof candidate === 'string' && candidate.length <= (param.maxLength ?? 4096)) {
      resolved = candidate
    }
  } catch {
    resolved = undefined
  }
  return resolved
}

/** Update only resolved parameter values on an existing compiled document.
 * Nodes, tracks, paths, gestures and the Map identity stay untouched so live
 * executors and gesture models observe new values without recompiling. */
export function syncCompiledParamResolutions(compiled: CompiledEffect | CompiledWidget, overrides: Readonly<Record<string, unknown>> | undefined): void {
  for (const [id, param] of compiled.params) {
    const candidate = overrides && Object.hasOwn(overrides, id) ? overrides[id] : undefined
    const resolved = candidate === undefined ? param.default : (resolvedCompiledParam(param, candidate) ?? param.default)
    if (Object.is(resolved, param.resolved)) continue
    const params = compiled.params as Map<string, VisualCompileParameter>
    params.set(id, Object.freeze({...param, resolved}))
  }
}

export type CompiledNode = {
  readonly id: string
  readonly op: VisualNodeOpName
  readonly inputs: readonly number[]
  readonly depth: number
  readonly value?: string | number
  readonly name?: string
  readonly seed?: number
  readonly min?: number
  readonly max?: number
  readonly outMin?: number
  readonly outMax?: number
}

type RawNode = {
  readonly id: string
  readonly op: VisualNodeOpName
  readonly inputIds: readonly string[]
  readonly value?: string | number
  readonly name?: string
  readonly seed?: number
  readonly min?: number
  readonly max?: number
  readonly outMin?: number
  readonly outMax?: number
}

function compileNodeDefinitions(value: unknown, field: string, params: ReadonlyMap<string, VisualCompileParameter>): {nodes: CompiledNode[]; depth: number} {
  if (value === undefined) return {nodes: [], depth: 0}
  const list = arrayValue(value, field, 0, limits.nodes)
  const raw = new Map<string, RawNode>()
  for (let index = 0; index < list.length; index++) {
    const at = `${field}[${index}]`
    const item = record(list[index], at)
    const op = choiceValue(item.op, `${at}.op`, nodeOpSet) as VisualNodeOpName
    const required =
      op === 'const' ? ['id', 'op', 'value'] : op === 'param' || op === 'input' ? ['id', 'op', 'name'] : op === 'seededRandom' ? ['id', 'op', 'seed'] : op === 'clamp' ? ['id', 'op', 'inputs', 'min', 'max'] : op === 'range' ? ['id', 'op', 'inputs', 'min', 'max', 'outMin', 'outMax'] : ['id', 'op', 'inputs']
    closedRecord(item, at, required)
    const id = localId(item.id, `${at}.id`)
    if (raw.has(id)) fail(`${at}.id`)
    const arity = op === 'sin' || op === 'cos' || op === 'abs' || op === 'floor' || op === 'round' || op === 'clamp' || op === 'range' ? 1 : op === 'lerp' || op === 'mixColor' ? 3 : op === 'add' || op === 'sub' || op === 'mul' || op === 'div' || op === 'min' || op === 'max' ? 2 : 0
    let inputIds: string[] = []
    if (arity > 0) {
      inputIds = arrayValue(item.inputs, `${at}.inputs`, arity, arity).map((entry, position) => localId(entry, `${at}.inputs[${position}]`))
    }
    let node: RawNode
    if (op === 'const') {
      const constant = item.value
      if (typeof constant === 'number') {
        node = {id, op, inputIds, value: finiteNumber(constant, `${at}.value`, -1e9, 1e9)}
      } else if (typeof constant === 'string') {
        node = {id, op, inputIds, value: formatVisualColor(parseVisualColor(textValue(constant, `${at}.value`, 9)))}
      } else fail(`${at}.value`)
    } else if (op === 'param') {
      const name = localId(item.name, `${at}.name`)
      if (!params.has(name)) fail(`${at}.name`)
      node = {id, op, inputIds, name}
    } else if (op === 'input') {
      const name = textValue(item.name, `${at}.name`, 64)
      if (!driverSet.has(name)) fail(`${at}.name`)
      node = {id, op, inputIds, name}
    } else if (op === 'seededRandom') {
      node = {id, op, inputIds, seed: integerValue(item.seed, `${at}.seed`, 0, 2147483647)}
    } else if (op === 'clamp') {
      const min = finiteNumber(item.min, `${at}.min`, -1e9, 1e9)
      const max = finiteNumber(item.max, `${at}.max`, -1e9, 1e9)
      if (min > max) fail(at)
      node = {id, op, inputIds, min, max}
    } else if (op === 'range') {
      const min = finiteNumber(item.min, `${at}.min`, -1e9, 1e9)
      const max = finiteNumber(item.max, `${at}.max`, -1e9, 1e9)
      const outMin = finiteNumber(item.outMin, `${at}.outMin`, -1e9, 1e9)
      const outMax = finiteNumber(item.outMax, `${at}.outMax`, -1e9, 1e9)
      node = {id, op, inputIds, min, max, outMin, outMax}
    } else {
      node = {id, op, inputIds}
    }
    raw.set(id, node)
  }
  for (const node of raw.values()) for (const input of node.inputIds) if (!raw.has(input)) fail(field, 'Unknown visual node reference', 'invalid_reference')
  const status = new Map<string, 'visiting' | 'done'>()
  const depthMap = new Map<string, number>()
  const ordered: RawNode[] = []
  let maxDepth = 0
  const visit = (id: string): number => {
    const state = status.get(id)
    if (state === 'visiting') fail(field, 'Visual node reference cycle')
    if (state === 'done') return depthMap.get(id) ?? 1
    status.set(id, 'visiting')
    const node = raw.get(id)
    if (!node) fail(field, 'Unknown visual node reference', 'invalid_reference')
    let depth = 1
    for (const input of node.inputIds) depth = Math.max(depth, visit(input) + 1)
    if (depth > limits.depth) fail(field, 'Visual node depth limit exceeded', 'budget_exceeded')
    status.set(id, 'done')
    depthMap.set(id, depth)
    maxDepth = Math.max(maxDepth, depth)
    ordered.push(node)
    return depth
  }
  for (const id of raw.keys()) visit(id)
  const indexes = new Map<string, number>()
  ordered.forEach((node, index) => indexes.set(node.id, index))
  const nodes: CompiledNode[] = ordered.map(node => ({
    ...node,
    inputs: node.inputIds.map(input => indexes.get(input) as number),
    depth: depthMap.get(node.id) ?? 1
  }))
  return {nodes, depth: maxDepth}
}

export type CompiledPath = {
  readonly id: string
  readonly kind: VisualPathKindName
  readonly points: readonly [number, number][]
  readonly closed: boolean
  readonly length: number
  readonly bounds: {readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number}
}

const curveSamples = 32
const radialSamples = 64

function compilePath(rawValue: unknown, field: string): CompiledPath {
  const raw = record(rawValue, field)
  const kind = choiceValue(raw.kind, `${field}.kind`, pathKindSet) as VisualPathKindName
  const id = localId(raw.id, `${field}.id`)
  let points: [number, number][] = []
  let closed = false
  if (kind === 'line') {
    closedRecord(raw, field, ['id', 'kind', 'from', 'to'])
    points = [pointValue(raw.from, `${field}.from`), pointValue(raw.to, `${field}.to`)]
  } else if (kind === 'polyline') {
    closedRecord(raw, field, ['id', 'kind', 'points'])
    points = arrayValue(raw.points, `${field}.points`, 2, limits.pathPoints).map((entry, index) => pointValue(entry, `${field}.points[${index}]`))
  } else if (kind === 'arc') {
    closedRecord(raw, field, ['id', 'kind', 'center', 'radius', 'startAngle', 'endAngle'], ['clockwise'])
    const center = pointValue(raw.center, `${field}.center`)
    const radius = finiteNumber(raw.radius, `${field}.radius`, 0, 10000)
    const start = finiteNumber(raw.startAngle, `${field}.startAngle`, -3600, 3600)
    const end = finiteNumber(raw.endAngle, `${field}.endAngle`, -3600, 3600)
    const clockwise = raw.clockwise === undefined ? true : booleanValue(raw.clockwise, `${field}.clockwise`)
    let delta = end - start
    if (clockwise && delta < 0) delta += 360
    if (!clockwise && delta > 0) delta -= 360
    if (delta === 0) delta = clockwise ? 360 : -360
    const segments = Math.max(2, Math.min(radialSamples, Math.ceil(Math.abs(delta) / 5)))
    for (let index = 0; index <= segments; index++) {
      const angle = ((start + (delta * index) / segments) * Math.PI) / 180
      points.push([center[0] + radius * Math.cos(angle), center[1] + radius * Math.sin(angle)])
    }
  } else if (kind === 'circle') {
    closedRecord(raw, field, ['id', 'kind', 'center', 'radius'])
    const center = pointValue(raw.center, `${field}.center`)
    const radius = finiteNumber(raw.radius, `${field}.radius`, 0, 10000)
    for (let index = 0; index < radialSamples; index++) {
      const angle = (index / radialSamples) * Math.PI * 2
      points.push([center[0] + radius * Math.cos(angle), center[1] + radius * Math.sin(angle)])
    }
    closed = true
  } else if (kind === 'ellipse') {
    closedRecord(raw, field, ['id', 'kind', 'center', 'radiusX', 'radiusY'])
    const center = pointValue(raw.center, `${field}.center`)
    const radiusX = finiteNumber(raw.radiusX, `${field}.radiusX`, 0, 10000)
    const radiusY = finiteNumber(raw.radiusY, `${field}.radiusY`, 0, 10000)
    for (let index = 0; index < radialSamples; index++) {
      const angle = (index / radialSamples) * Math.PI * 2
      points.push([center[0] + radiusX * Math.cos(angle), center[1] + radiusY * Math.sin(angle)])
    }
    closed = true
  } else if (kind === 'rect') {
    closedRecord(raw, field, ['id', 'kind', 'x', 'y', 'width', 'height'])
    const x = finiteNumber(raw.x, `${field}.x`, -10000, 10000)
    const y = finiteNumber(raw.y, `${field}.y`, -10000, 10000)
    const width = finiteNumber(raw.width, `${field}.width`, 0, 10000)
    const height = finiteNumber(raw.height, `${field}.height`, 0, 10000)
    points = [
      [x, y],
      [x + width, y],
      [x + width, y + height],
      [x, y + height]
    ]
    closed = true
  } else if (kind === 'cubic') {
    closedRecord(raw, field, ['id', 'kind', 'from', 'control1', 'control2', 'to'])
    const from = pointValue(raw.from, `${field}.from`)
    const control1 = pointValue(raw.control1, `${field}.control1`)
    const control2 = pointValue(raw.control2, `${field}.control2`)
    const to = pointValue(raw.to, `${field}.to`)
    for (let index = 0; index <= curveSamples; index++) {
      const t = index / curveSamples
      const inverse = 1 - t
      const x = inverse * inverse * inverse * from[0] + 3 * inverse * inverse * t * control1[0] + 3 * inverse * t * t * control2[0] + t * t * t * to[0]
      const y = inverse * inverse * inverse * from[1] + 3 * inverse * inverse * t * control1[1] + 3 * inverse * t * t * control2[1] + t * t * t * to[1]
      points.push([x, y])
    }
  } else {
    closedRecord(raw, field, ['id', 'kind', 'from', 'control', 'to'])
    const from = pointValue(raw.from, `${field}.from`)
    const control = pointValue(raw.control, `${field}.control`)
    const to = pointValue(raw.to, `${field}.to`)
    for (let index = 0; index <= curveSamples; index++) {
      const t = index / curveSamples
      const inverse = 1 - t
      points.push([inverse * inverse * from[0] + 2 * inverse * t * control[0] + t * t * to[0], inverse * inverse * from[1] + 2 * inverse * t * control[1] + t * t * to[1]])
    }
  }
  const length = pathLength(points, closed)
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const [x, y] of points) {
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  if (!Number.isFinite(minX)) {
    minX = 0
    minY = 0
    maxX = 0
    maxY = 0
  }
  return Object.freeze({id, kind, points: Object.freeze(points), closed, length, bounds: Object.freeze({minX, minY, maxX, maxY})})
}

function pathLength(points: readonly [number, number][], closed: boolean): number {
  let length = 0
  for (let index = 1; index < points.length; index++) length += Math.hypot(points[index][0] - points[index - 1][0], points[index][1] - points[index - 1][1])
  if (closed && points.length > 2) length += Math.hypot(points[0][0] - points[points.length - 1][0], points[0][1] - points[points.length - 1][1])
  return length
}

export type CompiledMask =
  | {readonly id: string; readonly kind: 'rect' | 'ellipse'; readonly x: number; readonly y: number; readonly width: number; readonly height: number}
  | {readonly id: string; readonly kind: 'path'; readonly path: string; readonly fillRule: 'nonzero' | 'evenodd'}
  | {readonly id: string; readonly kind: 'linear-gradient'; readonly from: readonly [number, number]; readonly to: readonly [number, number]; readonly stops: readonly {readonly at: number; readonly color: string}[]}
  | {readonly id: string; readonly kind: 'radial-gradient'; readonly center: readonly [number, number]; readonly radius: number; readonly stops: readonly {readonly at: number; readonly color: string}[]}

function compileMask(rawValue: unknown, field: string, pathIds: ReadonlySet<string>): CompiledMask {
  const raw = record(rawValue, field)
  const kind = choiceValue(raw.kind, `${field}.kind`, maskKindSet) as VisualMaskKindName
  const id = localId(raw.id, `${field}.id`)
  if (kind === 'rect' || kind === 'ellipse') {
    closedRecord(raw, field, ['id', 'kind', 'x', 'y', 'width', 'height'])
    return Object.freeze({
      id,
      kind,
      x: finiteNumber(raw.x, `${field}.x`, -10000, 10000),
      y: finiteNumber(raw.y, `${field}.y`, -10000, 10000),
      width: finiteNumber(raw.width, `${field}.width`, 0, 10000),
      height: finiteNumber(raw.height, `${field}.height`, 0, 10000)
    })
  }
  if (kind === 'path') {
    closedRecord(raw, field, ['id', 'kind', 'path'], ['fillRule'])
    const path = localId(raw.path, `${field}.path`)
    if (!pathIds.has(path)) fail(`${field}.path`, 'Unknown mask path', 'invalid_reference')
    const fillRule = raw.fillRule === undefined ? 'nonzero' : choiceValue(raw.fillRule, `${field}.fillRule`, new Set(['nonzero', 'evenodd']))
    return Object.freeze({id, kind, path, fillRule: fillRule as 'nonzero' | 'evenodd'})
  }
  const stops = (rawStops: unknown, at: string) => {
    const list = arrayValue(rawStops, at, 2, limits.gradientStops)
    let previous = -Infinity
    return Object.freeze(
      list.map((entry, index) => {
        const stop = closedRecord(entry, `${at}[${index}]`, ['at', 'color'])
        const offset = finiteNumber(stop.at, `${at}[${index}].at`, 0, 1)
        if (offset < previous) fail(`${at}[${index}].at`)
        previous = offset
        return Object.freeze({at: offset, color: formatVisualColor(parseVisualColor(textValue(stop.color, `${at}[${index}].color`, 9)))})
      })
    )
  }
  if (kind === 'linear-gradient') {
    closedRecord(raw, field, ['id', 'kind', 'from', 'to', 'stops'])
    return Object.freeze({
      id,
      kind,
      from: pointValue(raw.from, `${field}.from`),
      to: pointValue(raw.to, `${field}.to`),
      stops: stops(raw.stops, `${field}.stops`)
    })
  }
  closedRecord(raw, field, ['id', 'kind', 'center', 'radius', 'stops'])
  return Object.freeze({
    id,
    kind: 'radial-gradient',
    center: pointValue(raw.center, `${field}.center`),
    radius: finiteNumber(raw.radius, `${field}.radius`, 0, 10000),
    stops: stops(raw.stops, `${field}.stops`)
  })
}

export type CompiledStateTransition = {readonly from: string; readonly to: string; readonly on: VisualStateEventName; readonly order: number}
export type CompiledStateMachine = {
  readonly initial: string
  readonly states: readonly string[]
  readonly transitions: readonly CompiledStateTransition[]
}

function compileStates(value: unknown, field: string): CompiledStateMachine | undefined {
  if (value === undefined) return undefined
  const raw = closedRecord(value, field, ['initial', 'states', 'transitions'])
  const initial = localId(raw.initial, `${field}.initial`)
  const states = arrayValue(raw.states, `${field}.states`, 1, limits.states).map((entry, index) => localId(entry, `${field}.states[${index}]`))
  if (new Set(states).size !== states.length || !states.includes(initial)) fail(`${field}.states`)
  const stateSet = new Set(states)
  const transitions = arrayValue(raw.transitions, `${field}.transitions`, 0, limits.transitions).map((entry, index) => {
    const at = `${field}.transitions[${index}]`
    const transition = closedRecord(entry, at, ['from', 'to', 'on'])
    const from = localId(transition.from, `${at}.from`)
    const to = localId(transition.to, `${at}.to`)
    if (!stateSet.has(from)) fail(`${at}.from`)
    if (!stateSet.has(to)) fail(`${at}.to`)
    const on = choiceValue(transition.on, `${at}.on`, stateEventSet) as VisualStateEventName
    return Object.freeze({from, to, on, order: index})
  })
  return Object.freeze({initial, states: Object.freeze(states), transitions: Object.freeze(transitions)})
}

export type CompiledTrack = {
  readonly id: string
  readonly target: string
  readonly targetKind: 'role' | 'element' | 'node' | 'path' | 'mask'
  readonly property: VisualPropertyName
  readonly kind: 'number' | 'color'
  readonly unit: string
  readonly min?: number
  readonly max?: number
  readonly keys: readonly {readonly time: number; readonly value: number | string}[]
  readonly easing: VisualEasingName
  readonly cssEasing?: string
  readonly mode: 'continuous' | 'discrete'
  readonly offset: number
  readonly stagger: number
  readonly repeat: number
  readonly direction: 'forward' | 'reverse' | 'alternate'
}

function compileTracks(value: unknown, field: string, context: {readonly nodes: ReadonlySet<string>; readonly paths: ReadonlySet<string>; readonly masks: ReadonlySet<string>}): CompiledTrack[] {
  const list = arrayValue(value, field, 0, limits.tracks)
  const trackIds = new Set<string>()
  const propertyOwners = new Map<string, string>()
  return list.map((entry, index) => {
    const at = `${field}[${index}]`
    const raw = closedRecord(entry, at, ['target', 'property', 'keys'], ['id', 'easing', 'mode', 'offset', 'stagger', 'repeat', 'direction'])
    const target = textValue(raw.target, `${at}.target`, 96)
    const segments = target.split('.')
    if (segments.length > 3 || !segments.every(segment => localIdPattern.test(segment))) fail(`${at}.target`)
    let targetKind: CompiledTrack['targetKind']
    if (roleSet.has(target)) targetKind = 'role'
    else if (segments.length === 2 && ['node', 'path', 'mask'].includes(segments[0])) {
      const pool = segments[0] === 'node' ? context.nodes : segments[0] === 'path' ? context.paths : context.masks
      if (!pool.has(segments[1])) fail(`${at}.target`, 'Unknown visual track target', 'invalid_reference')
      targetKind = segments[0] as 'node' | 'path' | 'mask'
    } else if (segments.length === 2 && ['source', 'destination', 'target', 'region', 'self'].includes(segments[0])) targetKind = 'element'
    else fail(`${at}.target`)
    const property = choiceValue(raw.property, `${at}.property`, new Set(Object.keys(VISUAL.properties))) as VisualPropertyName
    const spec = visualPropertySpec(property)
    if (!spec) fail(`${at}.property`)
    const key = `${target}\u0000${property}`
    if (propertyOwners.has(key)) fail(at, 'Duplicate visual property writer', 'writer_conflict')
    propertyOwners.set(key, at)
    const keys = arrayValue(raw.keys, `${at}.keys`, 1, limits.keyframes).map((pair, position) => {
      const kat = `${at}.keys[${position}]`
      const values = arrayValue(pair, kat, 2, 2)
      const time = finiteNumber(values[0], `${kat}[0]`, 0, 1)
      let value: number | string
      if (spec.kind === 'color') value = formatVisualColor(parseVisualColor(textValue(values[1], `${kat}[1]`, 9)))
      else {
        const numeric = finiteNumber(values[1], `${kat}[1]`, spec.min ?? -Number.MAX_SAFE_INTEGER, spec.max ?? Number.MAX_SAFE_INTEGER)
        value = numeric
      }
      return Object.freeze({time, value})
    })
    for (let position = 1; position < keys.length; position++) if (keys[position].time < keys[position - 1].time) fail(`${at}.keys[${position}][0]`)
    const id = raw.id === undefined ? `${target}:${property}:${index}` : localId(raw.id, `${at}.id`)
    if (raw.id !== undefined) {
      if (trackIds.has(id)) fail(`${at}.id`)
      trackIds.add(id)
    }
    const easing = raw.easing === undefined ? 'linear' : choiceValue(raw.easing, `${at}.easing`, easingSet)
    if (!isVisualEasing(easing)) fail(`${at}.easing`)
    const mode = raw.mode === undefined ? 'continuous' : choiceValue(raw.mode, `${at}.mode`, new Set(['continuous', 'discrete']))
    const offset = raw.offset === undefined ? 0 : finiteNumber(raw.offset, `${at}.offset`, -1, 1)
    const stagger = raw.stagger === undefined ? 0 : finiteNumber(raw.stagger, `${at}.stagger`, -1, 1)
    const repeat = raw.repeat === undefined ? 0 : integerValue(raw.repeat, `${at}.repeat`, 0, 1000)
    const direction = raw.direction === undefined ? 'forward' : choiceValue(raw.direction, `${at}.direction`, new Set(['forward', 'reverse', 'alternate']))
    const cssEasing = cssEasingForVisualEasing(easing)
    return Object.freeze({
      id,
      target,
      targetKind,
      property,
      kind: spec.kind,
      unit: spec.unit,
      ...(spec.min === undefined ? {} : {min: spec.min}),
      ...(spec.max === undefined ? {} : {max: spec.max}),
      keys: Object.freeze(keys),
      easing,
      ...(cssEasing === undefined ? {} : {cssEasing}),
      mode: mode as 'continuous' | 'discrete',
      offset,
      stagger,
      repeat,
      direction: direction as 'forward' | 'reverse' | 'alternate'
    })
  })
}

export type CompiledGestureMapping = {
  readonly input: VisualGestureInputName
  readonly inMin: number
  readonly inMax: number
  readonly outMin: number
  readonly outMax: number
  readonly clamp: boolean
  readonly deadzone: number
  readonly step?: number
}

export type CompiledGestureBinding = {
  readonly event: VisualGestureEventName
  readonly action: string
  readonly mapping?: CompiledGestureMapping
  readonly value?: string | number | boolean
  readonly parameter: VisualActionParameter | null
}

export type CompiledGesture = {
  readonly id: string
  readonly kind: VisualGestureKindName
  readonly axis?: 'x' | 'y' | 'angle' | 'radial'
  readonly deadzone: number
  readonly thresholdPx: number
  readonly continuous: boolean
  readonly bindings: readonly CompiledGestureBinding[]
}

function compileGestureBindings(rawValue: unknown, field: string, options: VisualCompileOptions, effectivePlatforms: readonly string[]): CompiledGestureBinding[] {
  const list = arrayValue(rawValue, field, 1, limits.bindings)
  return list.map((entry, index) => {
    const at = `${field}[${index}]`
    const raw = closedRecord(entry, at, ['event', 'action'], ['mapping', 'value'])
    const event = choiceValue(raw.event, `${at}.event`, gestureEventSet) as VisualGestureEventName
    const action = textValue(raw.action, `${at}.action`, 96)
    const spec = visualActionSpec(action)
    if (!spec) fail(`${at}.action`, 'Unknown visual action', 'invalid_action')
    if (spec.capability) {
      const supported = capabilityCatalog[spec.capability]
      if (!supported || unsupportedCapabilities.has(spec.capability) || (effectivePlatforms.length && !effectivePlatforms.every(platform => supported.includes(platform)))) {
        fail(`${at}.action`, 'Unsupported visual action capability', 'unsupported_capability')
      }
    }
    if (spec.permission && options.manifest) {
      const permissions = options.manifest.permissions ?? []
      const permission = permissions.find(item => (item.name ?? '') === spec.permission && (item.required ?? true))
      if (!permission) fail(`${at}.action`, 'Action permission is not declared', 'permission_denied')
      if (permission.platforms && permission.platforms.length && effectivePlatforms.length && !effectivePlatforms.every(platform => permission.platforms?.includes(platform))) {
        fail(`${at}.action`, 'Action permission is not available on this platform', 'permission_denied')
      }
    }
    const hasMapping = raw.mapping !== undefined
    const hasValue = raw.value !== undefined
    if (!spec.param) {
      if (hasMapping || hasValue) fail(at)
      return Object.freeze({event, action, parameter: null})
    }
    if (hasMapping && hasValue) fail(at)
    if (hasMapping) {
      if (spec.param.type !== 'number') fail(`${at}.mapping`)
      const mapping = closedRecord(raw.mapping, `${at}.mapping`, ['input', 'inMin', 'inMax', 'outMin', 'outMax'], ['clamp', 'deadzone', 'step'])
      const input = choiceValue(mapping.input, `${at}.mapping.input`, gestureInputSet) as VisualGestureInputName
      const inMin = finiteNumber(mapping.inMin, `${at}.mapping.inMin`, -1e9, 1e9)
      const inMax = finiteNumber(mapping.inMax, `${at}.mapping.inMax`, -1e9, 1e9)
      if (inMin >= inMax) fail(`${at}.mapping`)
      const outMin = finiteNumber(mapping.outMin, `${at}.mapping.outMin`, -1e9, 1e9)
      const outMax = finiteNumber(mapping.outMax, `${at}.mapping.outMax`, -1e9, 1e9)
      if ((spec.param.min !== undefined && outMin < spec.param.min) || (spec.param.max !== undefined && outMin > spec.param.max)) fail(`${at}.mapping`, 'Action parameter is out of range')
      if ((spec.param.min !== undefined && outMax < spec.param.min) || (spec.param.max !== undefined && outMax > spec.param.max)) fail(`${at}.mapping`, 'Action parameter is out of range')
      const clamp = mapping.clamp === undefined ? false : booleanValue(mapping.clamp, `${at}.mapping.clamp`)
      const deadzone = mapping.deadzone === undefined ? 0 : finiteNumber(mapping.deadzone, `${at}.mapping.deadzone`, 0, 0.5)
      const step = mapping.step === undefined ? undefined : finiteNumber(mapping.step, `${at}.mapping.step`, 1e-9, 1e9)
      return Object.freeze({
        event,
        action,
        parameter: spec.param,
        mapping: Object.freeze({input, inMin, inMax, outMin, outMax, clamp, deadzone, ...(step === undefined ? {} : {step})})
      })
    }
    if (!hasValue) fail(at, 'Visual action requires a parameter', 'invalid_action')
    const validation = validateVisualAction(action, raw.value, {manifest: options.manifest, platforms: effectivePlatforms, skipPermission: true})
    if (!validation.ok) fail(`${at}.value`, validation.message, 'invalid_action')
    return Object.freeze({event, action, parameter: spec.param, value: raw.value as string | number | boolean})
  })
}

export function compileVisualGestures(listValue: unknown, field: string, options: VisualCompileOptions = {}, documentPlatforms?: readonly string[]): CompiledGesture[] {
  if (listValue === undefined) return []
  const list = arrayValue(listValue, field, 0, limits.gestures)
  const effectivePlatforms = documentPlatforms ?? options.manifest?.platforms ?? VISUAL.platforms
  const ids = new Set<string>()
  return list.map((entry, index) => {
    const at = `${field}[${index}]`
    const raw = closedRecord(entry, at, ['id', 'kind', 'bindings'], ['axis', 'deadzone', 'thresholdPx', 'continuous'])
    const id = localId(raw.id, `${at}.id`)
    if (ids.has(id)) fail(`${at}.id`)
    ids.add(id)
    const kind = choiceValue(raw.kind, `${at}.kind`, gestureKindSet) as VisualGestureKindName
    const axis = raw.axis === undefined ? undefined : (choiceValue(raw.axis, `${at}.axis`, new Set(['x', 'y', 'angle', 'radial'])) as 'x' | 'y' | 'angle' | 'radial')
    const deadzone = raw.deadzone === undefined ? 0 : finiteNumber(raw.deadzone, `${at}.deadzone`, 0, 0.5)
    const thresholdPx = raw.thresholdPx === undefined ? (kind === 'tap' || kind === 'press' ? 8 : 6) : finiteNumber(raw.thresholdPx, `${at}.thresholdPx`, 0, 512)
    const defaultContinuous = kind === 'rotation' || kind === 'drag' || kind === 'wheel' || kind === 'key'
    const continuous = raw.continuous === undefined ? defaultContinuous : booleanValue(raw.continuous, `${at}.continuous`)
    const bindings = compileGestureBindings(raw.bindings, `${at}.bindings`, options, effectivePlatforms)
    return Object.freeze({id, kind, ...(axis === undefined ? {} : {axis}), deadzone, thresholdPx, continuous, bindings: Object.freeze(bindings)})
  })
}

export type VisualDrawingBackend = (typeof VISUAL.drawing.backends)[number]
export type VisualDrawingLayerKind = (typeof VISUAL.drawing.layerKinds)[number]

export type CompiledDrawingLayer = {
  readonly id: string
  readonly kind: VisualDrawingLayerKind
  readonly target: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly color: string
  readonly opacity: number
  readonly z: number
  readonly radius?: number
  readonly stroke?: string
  readonly strokeWidth?: number
  readonly path?: string
  readonly count?: number
  readonly seed?: number
  readonly gap?: number
  readonly size?: number
}

export type CompiledDrawing = {
  readonly backend: VisualDrawingBackend
  readonly layers: readonly CompiledDrawingLayer[]
  readonly hasBars: boolean
  readonly hasParticles: boolean
  readonly hasBackground: boolean
  readonly instances: number
}

function compileDrawingLayer(rawValue: unknown, field: string, pathIds: ReadonlySet<string>, usedIds: Set<string>): CompiledDrawingLayer {
  const raw = closedRecord(rawValue, field, ['id', 'kind'], ['target', 'x', 'y', 'width', 'height', 'color', 'opacity', 'z', 'radius', 'stroke', 'strokeWidth', 'path', 'count', 'seed', 'gap', 'size'])
  const id = localId(raw.id, `${field}.id`)
  if (usedIds.has(id)) fail(`${field}.id`)
  usedIds.add(id)
  const kind = choiceValue(raw.kind, `${field}.kind`, new Set<string>(VISUAL.drawing.layerKinds)) as VisualDrawingLayerKind
  if (kind === 'path') {
    closedRecord(raw, field, ['id', 'kind', 'path'], ['target', 'color', 'opacity', 'z', 'strokeWidth', 'stroke'])
    const path = localId(raw.path, `${field}.path`)
    if (!pathIds.has(path)) fail(`${field}.path`, 'Unknown drawing path', 'invalid_reference')
    const target = raw.target === undefined ? `path.${path}` : textValue(raw.target, `${field}.target`, 96)
    if (raw.target !== undefined) validateDrawingTarget(target, `${field}.target`, pathIds)
    const color = raw.color === undefined ? '#ffffff' : formatVisualColor(parseVisualColor(textValue(raw.color, `${field}.color`, 9)))
    const stroke = raw.stroke === undefined ? undefined : formatVisualColor(parseVisualColor(textValue(raw.stroke, `${field}.stroke`, 9)))
    const strokeWidth = raw.strokeWidth === undefined ? undefined : finiteNumber(raw.strokeWidth, `${field}.strokeWidth`, 0, 256)
    const opacity = raw.opacity === undefined ? 1 : finiteNumber(raw.opacity, `${field}.opacity`, 0, 1)
    const z = raw.z === undefined ? 0 : finiteNumber(raw.z, `${field}.z`, -1000, 1000)
    return Object.freeze({id, kind, target, x: 0, y: 0, width: 100, height: 100, color, opacity, z, path, ...(stroke === undefined ? {} : {stroke}), ...(strokeWidth === undefined ? {} : {strokeWidth})})
  }
  const baseRequired = ['id', 'kind', 'x', 'y', 'width', 'height']
  const baseOptional = ['target', 'color', 'opacity', 'z', 'stroke', 'strokeWidth']
  if (kind === 'rect') closedRecord(raw, field, baseRequired, [...baseOptional, 'radius'])
  else if (kind === 'ellipse') closedRecord(raw, field, baseRequired, baseOptional)
  else if (kind === 'bars') closedRecord(raw, field, [...baseRequired, 'count'], ['target', 'color', 'opacity', 'z', 'gap'])
  else closedRecord(raw, field, [...baseRequired, 'count', 'seed'], ['target', 'color', 'opacity', 'z', 'size'])
  const x = finiteNumber(raw.x, `${field}.x`, -10000, 10000)
  const y = finiteNumber(raw.y, `${field}.y`, -10000, 10000)
  const width = finiteNumber(raw.width, `${field}.width`, 0, 10000)
  const height = finiteNumber(raw.height, `${field}.height`, 0, 10000)
  const target = raw.target === undefined ? `self.${id}` : textValue(raw.target, `${field}.target`, 96)
  if (raw.target !== undefined) validateDrawingTarget(target, `${field}.target`, pathIds)
  const color = raw.color === undefined ? '#ffffff' : formatVisualColor(parseVisualColor(textValue(raw.color, `${field}.color`, 9)))
  const stroke = raw.stroke === undefined ? undefined : formatVisualColor(parseVisualColor(textValue(raw.stroke, `${field}.stroke`, 9)))
  const strokeWidth = raw.strokeWidth === undefined ? undefined : finiteNumber(raw.strokeWidth, `${field}.strokeWidth`, 0, 256)
  const opacity = raw.opacity === undefined ? 1 : finiteNumber(raw.opacity, `${field}.opacity`, 0, 1)
  const z = raw.z === undefined ? 0 : finiteNumber(raw.z, `${field}.z`, -1000, 1000)
  const radius = raw.radius === undefined ? undefined : finiteNumber(raw.radius, `${field}.radius`, 0, 10000)
  let count: number | undefined
  let seed: number | undefined
  let gap: number | undefined
  let size: number | undefined
  if (kind === 'bars') {
    count = integerValue(raw.count, `${field}.count`, 1, VISUAL.drawing.limits.bars)
    gap = raw.gap === undefined ? 0.2 : finiteNumber(raw.gap, `${field}.gap`, 0, 1)
  } else if (kind === 'particles') {
    count = integerValue(raw.count, `${field}.count`, 1, VISUAL.drawing.limits.instances)
    seed = integerValue(raw.seed, `${field}.seed`, 0, 2147483647)
    size = raw.size === undefined ? 2.4 : finiteNumber(raw.size, `${field}.size`, 0, 100)
  }
  return Object.freeze({
    id,
    kind,
    target,
    x,
    y,
    width,
    height,
    color,
    opacity,
    z,
    ...(radius === undefined ? {} : {radius}),
    ...(stroke === undefined ? {} : {stroke}),
    ...(strokeWidth === undefined ? {} : {strokeWidth}),
    ...(count === undefined ? {} : {count}),
    ...(seed === undefined ? {} : {seed}),
    ...(gap === undefined ? {} : {gap}),
    ...(size === undefined ? {} : {size})
  })
}

function validateDrawingTarget(target: string, field: string, pathIds: ReadonlySet<string>) {
  const segments = target.split('.')
  if (segments.length > 3 || !segments.every(segment => localIdPattern.test(segment))) fail(field)
  if (roleSet.has(target)) return
  if (segments.length !== 2) fail(field)
  const [prefix, id] = segments
  if (prefix === 'path') {
    if (!pathIds.has(id)) fail(field, 'Unknown drawing path', 'invalid_reference')
    return
  }
  if (!['source', 'destination', 'target', 'region', 'self'].includes(prefix)) fail(field)
}

function compileDrawing(value: unknown, field: string, pathIds: ReadonlySet<string>): CompiledDrawing | undefined {
  if (value === undefined) return undefined
  const raw = closedRecord(value, field, ['backend', 'layers'])
  const backend = choiceValue(raw.backend, `${field}.backend`, new Set<string>(VISUAL.drawing.backends)) as VisualDrawingBackend
  const list = arrayValue(raw.layers, `${field}.layers`, 1, VISUAL.drawing.limits.layers)
  const usedIds = new Set<string>()
  const layers = list.map((entry, index) => compileDrawingLayer(entry, `${field}.layers[${index}]`, pathIds, usedIds))
  let instances = 0
  let hasBars = false
  let hasParticles = false
  let hasBackground = false
  for (const layer of layers) {
    if (layer.kind === 'bars') {
      hasBars = true
      instances += layer.count ?? 0
    } else if (layer.kind === 'particles') {
      hasParticles = true
      instances += layer.count ?? 0
    }
    if (layer.target === 'background') hasBackground = true
  }
  return Object.freeze({
    backend,
    layers: Object.freeze(layers),
    hasBars,
    hasParticles,
    hasBackground,
    instances
  })
}

export type CompiledEffect = {
  readonly kind: 'effect'
  readonly schema: 1
  readonly match: {readonly role: VisualRoleName; readonly intent?: string; readonly surface?: string; readonly region?: string}
  readonly driver: VisualDriverName
  readonly driverUnit: string
  readonly fallback: 'host' | 'none'
  readonly platforms: readonly string[]
  readonly capabilities: readonly string[]
  readonly params: ReadonlyMap<string, VisualCompileParameter>
  readonly nodes: readonly CompiledNode[]
  readonly tracks: readonly CompiledTrack[]
  readonly paths: ReadonlyMap<string, CompiledPath>
  readonly masks: ReadonlyMap<string, CompiledMask>
  readonly states?: CompiledStateMachine
  readonly gestures: readonly CompiledGesture[]
  readonly drawing?: CompiledDrawing
  readonly summary: {
    readonly tracks: number
    readonly keyframes: number
    readonly nodes: number
    readonly maxNodeDepth: number
    readonly paths: number
    readonly masks: number
    readonly states: number
    readonly transitions: number
    readonly gestures: number
    readonly bindings: number
  }
}

export type VisualCompileOptions = {
  readonly manifest?: VisualManifestLike
  readonly pluginId?: string
  readonly params?: Readonly<Record<string, unknown>>
  readonly platforms?: readonly string[]
}

function effectivePlatformsOf(document: Record<string, unknown>, field: string, options: VisualCompileOptions): string[] {
  const manifestPlatforms = options.manifest?.platforms
  if (document.platforms === undefined) {
    const fallback = options.platforms ?? manifestPlatforms
    if (fallback && fallback.length) {
      for (const platform of fallback) if (!platformsAll.has(platform)) fail(`${field}.platforms`)
      return [...fallback]
    }
    return [...(VISUAL.platforms as readonly string[])]
  }
  const list = arrayValue(document.platforms, `${field}.platforms`, 1, VISUAL.platforms.length)
  const seen = new Set<string>()
  const result = list.map((entry, index) => {
    const platform = choiceValue(entry, `${field}.platforms[${index}]`, platformsAll)
    if (seen.has(platform)) fail(`${field}.platforms[${index}]`)
    seen.add(platform)
    if (manifestPlatforms && manifestPlatforms.length && !manifestPlatforms.includes(platform)) fail(`${field}.platforms[${index}]`)
    return platform
  })
  return result
}

function validateCapabilitiesValue(value: unknown, field: string, effectivePlatforms: readonly string[]): string[] {
  if (value === undefined) return []
  const list = arrayValue(value, field, 0, 32)
  const seen = new Set<string>()
  return list.map((entry, index) => {
    const name = textValue(entry, `${field}[${index}]`, 64)
    if (seen.has(name)) fail(`${field}[${index}]`)
    seen.add(name)
    const supported = capabilityCatalog[name]
    if (!supported || unsupportedCapabilities.has(name)) fail(`${field}[${index}]`, 'Unsupported visual capability', 'unsupported_capability')
    if (effectivePlatforms.length && !effectivePlatforms.every(platform => supported.includes(platform))) fail(`${field}[${index}]`)
    return name
  })
}

export function compileVisualEffect(document: unknown, options: VisualCompileOptions = {}): CompiledEffect {
  const raw = closedRecord(document, 'effects', ['schema', 'match', 'driver', 'tracks'], ['capabilities', 'platforms', 'params', 'nodes', 'paths', 'masks', 'states', 'gestures', 'fallback', 'drawing'])
  if (bytesOf(raw, 'effects') > limits.documentBytes) fail('effects', 'Visual document exceeds its size limit', 'budget_exceeded')
  if (raw.schema !== VISUAL.schema) fail('effects.schema')
  const match = closedRecord(raw.match, 'effects.match', ['role'], ['intent', 'surface', 'region'])
  const role = choiceValue(match.role, 'effects.match.role', roleSet) as VisualRoleName
  let intent: string | undefined
  if (match.intent !== undefined) intent = choiceValue(match.intent, 'effects.match.intent', intentSet)
  let surface: string | undefined
  if (match.surface !== undefined) surface = choiceValue(match.surface, 'effects.match.surface', surfaceSet)
  let region: string | undefined
  if (match.region !== undefined) region = regionId(match.region, 'effects.match.region')
  const driver = choiceValue(raw.driver, 'effects.driver', driverSet) as VisualDriverName
  const driverInput = (VISUAL.inputs as readonly {id: string; unit: string}[]).find(item => item.id === driver)
  if (!driverInput) fail('effects.driver')
  const effectivePlatforms = effectivePlatformsOf(raw, 'effects', options)
  const capabilities = validateCapabilitiesValue(raw.capabilities, 'effects.capabilities', effectivePlatforms)
  const params = compileParams(raw.params, 'effects.params', options.params)
  const compiledNodes = compileNodeDefinitions(raw.nodes, 'effects.nodes', params)
  const nodeIds = new Set(compiledNodes.nodes.map(node => node.id))

  const paths = new Map<string, CompiledPath>()
  if (raw.paths !== undefined) {
    const list = arrayValue(raw.paths, 'effects.paths', 0, limits.paths)
    list.forEach((entry, index) => {
      const compiled = compilePath(entry, `effects.paths[${index}]`)
      if (paths.has(compiled.id)) fail(`effects.paths[${index}].id`)
      paths.set(compiled.id, compiled)
    })
  }
  const masks = new Map<string, CompiledMask>()
  if (raw.masks !== undefined) {
    const pathIds = new Set(paths.keys())
    const list = arrayValue(raw.masks, 'effects.masks', 0, limits.masks)
    list.forEach((entry, index) => {
      const compiled = compileMask(entry, `effects.masks[${index}]`, pathIds)
      if (masks.has(compiled.id)) fail(`effects.masks[${index}].id`)
      masks.set(compiled.id, compiled)
    })
  }
  const drawing = compileDrawing(raw.drawing, 'effects.drawing', new Set(paths.keys()))
  const states = compileStates(raw.states, 'effects.states')
  const tracks = compileTracks(raw.tracks, 'effects.tracks', {nodes: nodeIds, paths: new Set(paths.keys()), masks: new Set(masks.keys())})
  const gestures = compileVisualGestures(raw.gestures, 'effects.gestures', options, effectivePlatforms)
  const fallback = raw.fallback === undefined ? 'host' : choiceValue(raw.fallback, 'effects.fallback', new Set(['host', 'none']))
  const keyframes = tracks.reduce((total, track) => total + track.keys.length, 0)
  return Object.freeze({
    kind: 'effect',
    schema: 1,
    match: Object.freeze({role, ...(intent === undefined ? {} : {intent}), ...(surface === undefined ? {} : {surface}), ...(region === undefined ? {} : {region})}),
    driver,
    driverUnit: driverInput.unit,
    fallback: fallback as 'host' | 'none',
    platforms: Object.freeze(effectivePlatforms),
    capabilities: Object.freeze(capabilities),
    params,
    nodes: Object.freeze(compiledNodes.nodes),
    tracks: Object.freeze(tracks),
    paths,
    masks,
    ...(states === undefined ? {} : {states}),
    gestures: Object.freeze(gestures),
    ...(drawing === undefined ? {} : {drawing}),
    summary: Object.freeze({
      tracks: tracks.length,
      keyframes,
      nodes: compiledNodes.nodes.length,
      maxNodeDepth: compiledNodes.depth,
      paths: paths.size,
      masks: masks.size,
      states: states?.states.length ?? 0,
      transitions: states?.transitions.length ?? 0,
      gestures: gestures.length,
      bindings: gestures.reduce((total, gesture) => total + gesture.bindings.length, 0)
    })
  })
}

export type CompiledWidget = {
  readonly kind: 'widget'
  readonly schema: 1
  readonly accessibleName: string
  readonly surface?: string
  readonly surfaces: readonly string[]
  readonly regions: readonly string[]
  readonly focusable: boolean
  readonly minSize?: {readonly width: number; readonly height: number}
  readonly idealSize?: {readonly width: number; readonly height: number}
  readonly platforms: readonly string[]
  readonly capabilities: readonly string[]
  readonly params: ReadonlyMap<string, VisualCompileParameter>
  readonly gestures: readonly CompiledGesture[]
}

function sizeValue(value: unknown, field: string): {readonly width: number; readonly height: number} {
  const raw = closedRecord(value, field, ['width', 'height'])
  return Object.freeze({width: integerValue(raw.width, `${field}.width`, 1, 4096), height: integerValue(raw.height, `${field}.height`, 1, 4096)})
}

export function compileVisualWidget(document: unknown, options: VisualCompileOptions = {}): CompiledWidget {
  const raw = closedRecord(document, 'widgets', ['schema', 'accessibleName', 'root'], ['capabilities', 'platforms', 'surface', 'surfaces', 'regions', 'minSize', 'idealSize', 'focusable', 'params', 'gestures'])
  if (bytesOf(raw, 'widgets') > limits.documentBytes) fail('widgets', 'Visual document exceeds its size limit', 'budget_exceeded')
  if (raw.schema !== VISUAL.schema) fail('widgets.schema')
  const accessibleName = textValue(raw.accessibleName, 'widgets.accessibleName', 160)
  const effectivePlatforms = effectivePlatformsOf(raw, 'widgets', options)
  const capabilities = validateCapabilitiesValue(raw.capabilities, 'widgets.capabilities', effectivePlatforms)
  const params = compileParams(raw.params, 'widgets.params', options.params)
  let surface: string | undefined
  if (raw.surface !== undefined) surface = choiceValue(raw.surface, 'widgets.surface', surfaceSet)
  let surfaces: string[] = surface ? [surface] : []
  if (raw.surfaces !== undefined) {
    const list = arrayValue(raw.surfaces, 'widgets.surfaces', 1, VISUAL.surfaces.length)
    const seen = new Set<string>()
    surfaces = list.map((entry, index) => {
      const value = choiceValue(entry, `widgets.surfaces[${index}]`, surfaceSet)
      if (seen.has(value)) fail(`widgets.surfaces[${index}]`)
      seen.add(value)
      return value
    })
  }
  if (!surface && surfaces.length === 0) fail('widgets.surfaces')
  let regions: string[] = []
  if (raw.regions !== undefined) {
    const list = arrayValue(raw.regions, 'widgets.regions', 0, 16)
    const seen = new Set<string>()
    regions = list.map((entry, index) => {
      const value = regionId(entry, `widgets.regions[${index}]`)
      if (seen.has(value)) fail(`widgets.regions[${index}]`)
      seen.add(value)
      return value
    })
  }
  const focusable = raw.focusable === undefined ? false : booleanValue(raw.focusable, 'widgets.focusable')
  const minSize = raw.minSize === undefined ? undefined : sizeValue(raw.minSize, 'widgets.minSize')
  const idealSize = raw.idealSize === undefined ? undefined : sizeValue(raw.idealSize, 'widgets.idealSize')
  if (minSize && idealSize && (idealSize.width < minSize.width || idealSize.height < minSize.height)) fail('widgets.idealSize')
  // The layout tree is consumed by the layout owner (R27/R29/R33); R28 only
  // checks its bounded presence and compiles the interaction/gesture surface.
  const root = record(raw.root, 'widgets.root')
  const layoutTypes = new Set<string>(VISUAL.layoutNodeTypes as readonly string[])
  let layoutNodes = 0
  const visitRoot = (node: unknown, depth: number) => {
    if (depth > limits.depth) fail('widgets.root', 'Visual tree depth limit exceeded', 'budget_exceeded')
    const item = record(node, depth > 1 ? `widgets.root[${depth}]` : 'widgets.root')
    layoutNodes++
    if (layoutNodes > limits.layoutNodes) fail('widgets.root', 'Visual layout node limit exceeded', 'budget_exceeded')
    choiceValue(item.type, 'widgets.root.type', layoutTypes)
    if (item.children !== undefined) {
      const children = arrayValue(item.children, 'widgets.root.children', 0, limits.layoutNodes)
      children.forEach(child => visitRoot(child, depth + 1))
    }
  }
  visitRoot(root, 1)
  const gestures = compileVisualGestures(raw.gestures, 'widgets.gestures', options, effectivePlatforms)
  return Object.freeze({
    kind: 'widget',
    schema: 1,
    accessibleName,
    ...(surface === undefined ? {} : {surface}),
    surfaces: Object.freeze(surfaces),
    regions: Object.freeze(regions),
    focusable,
    ...(minSize === undefined ? {} : {minSize}),
    ...(idealSize === undefined ? {} : {idealSize}),
    platforms: Object.freeze(effectivePlatforms),
    capabilities: Object.freeze(capabilities),
    params,
    gestures: Object.freeze(gestures)
  })
}

export function compileVisualDocument(manifest: VisualManifestLike, category: 'effects' | 'widgets', document: unknown, options: Omit<VisualCompileOptions, 'manifest'> = {}): CompiledEffect | CompiledWidget {
  return category === 'effects' ? compileVisualEffect(document, {...options, manifest}) : compileVisualWidget(document, {...options, manifest})
}

export function rgbaToCss(color: VisualRgba): string {
  return formatVisualColor(color)
}
