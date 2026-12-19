import {SaxesParser} from 'saxes'
import svgpath from 'svgpath'
import {contract} from '../dist/sdk-source.js'

const {VISUAL} = contract

interface RuntimeSvgPath {
  err?: string
  segments: [string, ...number[]][]
  transform(value: string): RuntimeSvgPath
  abs(): RuntimeSvgPath
  unshort(): RuntimeSvgPath
  unarc(): RuntimeSvgPath
  toString(): string
}

const runtimePath = (path: string): RuntimeSvgPath => svgpath(path) as unknown as RuntimeSvgPath
const rasterLimits = Object.freeze({phoneBytes: 32 * 1024 * 1024, desktopBytes: 64 * 1024 * 1024})
const maxAtlasPaths = VISUAL.limits.paths
const maxPathPoints = VISUAL.limits.pathPoints
const numberPattern = /^[+-]?(?:\d+|\d+\.\d*|\.\d+)$/
const exponentPattern = /^[+-]?\d+$/
const svgNamespace = 'http://www.w3.org/2000/svg'

function parseNumber(value: string | undefined, field: string): number {
  if (value === undefined) throw new Error(`Missing SVG attribute: ${field}`)
  const parts = value.trim().split(/[eE]/)
  if (parts.length > 2 || !numberPattern.test(parts[0]) || (parts.length === 2 && !exponentPattern.test(parts[1])) || !Number.isFinite(Number(value))) {
    throw new Error(`Invalid SVG number for ${field}: ${value}`)
  }
  return Number(value)
}

function pointCoordinates(source: string): string[] {
  const starts = /[+\d.-]/g
  const coefficients = /[+-]?(?:\d+\.\d*|\.\d+|\d+)/y
  const exponents = /[eE][+-]?\d+/y
  const points: string[] = []
  for (let start = starts.exec(source); start; start = starts.exec(source)) {
    coefficients.lastIndex = start.index
    const coefficient = coefficients.exec(source)
    if (!coefficient) continue
    exponents.lastIndex = coefficients.lastIndex
    const exponent = exponents.exec(source)
    starts.lastIndex = exponent ? exponents.lastIndex : coefficients.lastIndex
    points.push(coefficient[0] + (exponent?.[0] ?? ''))
  }
  return points
}

type SvgAttributes = Record<string, string>
const readAttr = (attrs: SvgAttributes, key: string, fallback = '0'): number => parseNumber(attrs[key] ?? fallback, key)

function ellipsePath(attrs: SvgAttributes, circle: boolean): string | undefined {
  const cx = readAttr(attrs, 'cx')
  const cy = readAttr(attrs, 'cy')
  const rx = readAttr(attrs, circle ? 'r' : 'rx')
  const ry = circle ? rx : readAttr(attrs, 'ry')
  if (rx <= 0 || ry <= 0) return undefined
  return `M${cx - rx} ${cy} A${rx} ${ry} 0 1 0 ${cx + rx} ${cy} A${rx} ${ry} 0 1 0 ${cx - rx} ${cy} Z`
}

function rectPath(attrs: SvgAttributes): string | undefined {
  const x = readAttr(attrs, 'x')
  const y = readAttr(attrs, 'y')
  const width = readAttr(attrs, 'width')
  const height = readAttr(attrs, 'height')
  if (width <= 0 || height <= 0) return undefined
  const right = x + width
  const bottom = y + height
  const rx = Math.min(readAttr(attrs, 'rx', attrs.ry ?? '0'), width / 2)
  const ry = Math.min(readAttr(attrs, 'ry', attrs.rx ?? '0'), height / 2)
  if (rx <= 0 || ry <= 0) return `M${x} ${y} H${right} V${bottom} H${x} Z`
  return `M${x + rx} ${y} H${right - rx} A${rx} ${ry} 0 0 1 ${right} ${y + ry} V${bottom - ry} A${rx} ${ry} 0 0 1 ${right - rx} ${bottom} H${x + rx} A${rx} ${ry} 0 0 1 ${x} ${bottom - ry} V${y + ry} A${rx} ${ry} 0 0 1 ${x + rx} ${y} Z`
}

function pointsPath(attrs: SvgAttributes, polygon: boolean): string | undefined {
  const points = pointCoordinates(attrs.points ?? '')
  if (!points.length) return undefined
  if (points.length % 2) throw new Error(`Unpaired points on <${polygon ? 'polygon' : 'polyline'}>`)
  return `M${points.join(' ')}${polygon ? ' Z' : ''}`
}

function geometry(name: string, attrs: SvgAttributes): string | undefined {
  if (name === 'path') return attrs.d
  if (name === 'circle') return ellipsePath(attrs, true)
  if (name === 'ellipse') return ellipsePath(attrs, false)
  if (name === 'rect') return rectPath(attrs)
  if (name === 'line') return `M${readAttr(attrs, 'x1')} ${readAttr(attrs, 'y1')} L${readAttr(attrs, 'x2')} ${readAttr(attrs, 'y2')}`
  if (name === 'polygon') return pointsPath(attrs, true)
  if (name === 'polyline') return pointsPath(attrs, false)
  return undefined
}

type Subpath = [number, number][]

function roundCoordinate(value: number): number {
  const rounded = Math.round(value * 1000) / 1000
  return Object.is(rounded, -0) ? 0 : rounded
}

function pointDistance(left: readonly [number, number], right: readonly [number, number]): number {
  return Math.hypot(right[0] - left[0], right[1] - left[1])
}

function dedupe(points: readonly [number, number][]): [number, number][] {
  const result: [number, number][] = []
  for (const point of points) {
    const rounded: [number, number] = [roundCoordinate(point[0]), roundCoordinate(point[1])]
    if (!Number.isFinite(rounded[0]) || !Number.isFinite(rounded[1])) continue
    if (Math.abs(rounded[0]) > 10000 || Math.abs(rounded[1]) > 10000) throw new Error('Atlas geometry exceeds the host path coordinate range')
    const previous = result.at(-1)
    if (previous && pointDistance(previous, rounded) <= 1e-6) continue
    result.push(rounded)
  }
  return result
}

function resample(points: readonly [number, number][], limit: number): [number, number][] {
  if (points.length <= limit) return [...points]
  const cumulative: number[] = [0]
  for (let index = 1; index < points.length; index++) cumulative.push(cumulative[index - 1] + pointDistance(points[index - 1], points[index]))
  const total = cumulative.at(-1) ?? 0
  if (total <= 0) return [points[0], points[points.length - 1]]
  const result: [number, number][] = []
  let cursor = 0
  for (let index = 0; index < limit; index++) {
    const target = (index / (limit - 1)) * total
    while (cursor < cumulative.length - 2 && cumulative[cursor + 1] < target) cursor++
    const span = cumulative[cursor + 1] - cumulative[cursor]
    const unit = span <= 0 ? 0 : Math.min(1, Math.max(0, (target - cumulative[cursor]) / span))
    result.push([roundCoordinate(points[cursor][0] + (points[cursor + 1][0] - points[cursor][0]) * unit), roundCoordinate(points[cursor][1] + (points[cursor + 1][1] - points[cursor][1]) * unit)])
  }
  return dedupe(result)
}

function sampleCubic(...args: [from: [number, number], c1: [number, number], c2: [number, number], to: [number, number], steps: number]): [number, number][] {
  const [from, c1, c2, to, steps] = args
  const result: [number, number][] = []
  for (let index = 1; index <= steps; index++) {
    const t = index / steps
    const inverse = 1 - t
    result.push([inverse ** 3 * from[0] + 3 * inverse ** 2 * t * c1[0] + 3 * inverse * t ** 2 * c2[0] + t ** 3 * to[0], inverse ** 3 * from[1] + 3 * inverse ** 2 * t * c1[1] + 3 * inverse * t ** 2 * c2[1] + t ** 3 * to[1]])
  }
  return result
}

function sampleQuadratic(...args: [from: [number, number], control: [number, number], to: [number, number], steps: number]): [number, number][] {
  const [from, control, to, steps] = args
  const result: [number, number][] = []
  for (let index = 1; index <= steps; index++) {
    const t = index / steps
    const inverse = 1 - t
    result.push([inverse * inverse * from[0] + 2 * inverse * t * control[0] + t * t * to[0], inverse * inverse * from[1] + 2 * inverse * t * control[1] + t * t * to[1]])
  }
  return result
}

function appendSegment(subpath: Subpath, segment: [string, ...number[]], cursor: [number, number]): [number, number] | undefined {
  const [command] = segment
  if (command === 'L') {
    const next: [number, number] = [segment[1] as number, segment[2] as number]
    subpath.push(next)
    return next
  }
  if (command === 'C') {
    const c1: [number, number] = [segment[1] as number, segment[2] as number]
    const c2: [number, number] = [segment[3] as number, segment[4] as number]
    const to: [number, number] = [segment[5] as number, segment[6] as number]
    subpath.push(...sampleCubic(cursor, c1, c2, to, 16))
    return to
  }
  if (command === 'Q') {
    const control: [number, number] = [segment[1] as number, segment[2] as number]
    const to: [number, number] = [segment[3] as number, segment[4] as number]
    subpath.push(...sampleQuadratic(cursor, control, to, 12))
    return to
  }
  return undefined
}

function flattenSvgPath(d: string, transform: string): {subpaths: Subpath[]; simplified: boolean} {
  let source = runtimePath(d)
  if (transform.trim()) source = source.transform(transform)
  const path = source.abs().unshort().unarc()
  if (path.err) throw new Error(`Invalid SVG path geometry: ${path.err}`)
  const subpaths: Subpath[] = []
  let current: Subpath = []
  let start: [number, number] = [0, 0]
  let cursor: [number, number] = [0, 0]
  const finish = (closed: boolean) => {
    if (!current.length) return
    const points = dedupe(current)
    if (closed && points.length > 1 && pointDistance(points[0], points.at(-1)!) > 1e-6) points.push(points[0])
    if (points.length >= 2) subpaths.push(points)
    current = []
  }
  for (const segment of path.segments) {
    const command = segment[0]
    if (command === 'M') {
      finish(false)
      cursor = [segment[1] as number, segment[2] as number]
      start = cursor
      current.push(cursor)
    } else if (command === 'Z') {
      if (current.length > 1) current.push(start)
      finish(true)
      cursor = start
      current = [start]
      finish(false)
    } else {
      cursor = appendSegment(current, segment, cursor) ?? cursor
    }
  }
  finish(false)
  let simplified = false
  const limited = subpaths.map(points => {
    if (points.length <= maxPathPoints) return points
    simplified = true
    return resample(points, maxPathPoints)
  })
  return {subpaths: limited, simplified}
}

function sanitizeId(raw: string, fallback: string, used: Set<string>): string {
  let value = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, '-')
  while (value.startsWith('-')) value = value.slice(1)
  while (value.endsWith('-')) value = value.slice(0, -1)
  if (!value) value = fallback
  if (!/^[a-z]/.test(value)) value = `p-${value}`
  value = value.slice(0, 48)
  let candidate = value
  let index = 2
  while (used.has(candidate)) {
    candidate = `${value.slice(0, 40)}-${index}`
    index++
  }
  used.add(candidate)
  return candidate
}

export type AtlasVectorPath = {id: string; kind: 'polyline'; points: [number, number][]}
export type AtlasVectorFrame = {id: string; viewBox?: string; bounds: {minX: number; minY: number; maxX: number; maxY: number}; paths: string[]}
export type VectorAtlasDocument = {
  format: 'atlas-v1'
  kind: 'vector'
  viewBox: string
  lossless: boolean
  frames: AtlasVectorFrame[]
  paths: AtlasVectorPath[]
  warnings: string[]
  budget: {paths: number; pathLimit: number; pathPoints: number; pathPointLimit: number}
}

type ShapeContext = {frameId: string; viewBox?: string; shapes: {d: string; transform: string; tag: string}[]}
type StackEntry = {skip: boolean; tag: string; transform: string; frame?: ShapeContext; rootFrame?: boolean}
type ParserState = {frames: ShapeContext[]; warnings: Set<string>; lossless: boolean; viewBox: string; rootViewBox?: string; fallbackName: string}

const supportedShapes = new Set(['path', 'circle', 'ellipse', 'rect', 'line', 'polygon', 'polyline'])
const containerTags = new Set(['svg', 'g', 'symbol', 'defs', 'a'])
const unsupportedTags = new Set(['text', 'tspan', 'image', 'use', 'filter', 'linearGradient', 'radialGradient', 'clipPath', 'mask', 'pattern', 'style', 'foreignObject', 'script'])

function warn(state: ParserState, message: string): void {
  if (state.warnings.has(message)) return
  state.warnings.add(message)
  state.lossless = false
}

function skipElement(stack: StackEntry[], name: string, transform = ''): void {
  stack.push({skip: true, tag: name, transform})
}

function readAttributes(attributes: Record<string, {local: string; uri: string; value: string}>): SvgAttributes {
  const result: SvgAttributes = {}
  for (const attr of Object.values(attributes)) if (!attr.uri) result[attr.local] = attr.value
  return result
}

function frameFor(stack: StackEntry[]): ShapeContext | undefined {
  for (let index = stack.length - 1; index >= 0; index--) if (stack[index].frame) return stack[index].frame
  return undefined
}

function checkUnsupportedState(state: ParserState, name: string, attrs: SvgAttributes): boolean {
  if (unsupportedTags.has(name)) {
    warn(state, `已跳过不支持的元素 <${name}>；矢量图集只转换几何路径`)
    return true
  }
  if (!containerTags.has(name) && !supportedShapes.has(name)) {
    warn(state, `已跳过未知元素 <${name}>`)
    return true
  }
  for (const attr of ['fill', 'stroke', 'style']) {
    if ((attrs[attr] ?? '').includes('url(')) warn(state, `元素 <${name}> 使用了渐变或外部引用 ${attr}；矢量图集只保留几何路径`)
  }
  return false
}

function openFrame(...args: [state: ParserState, stack: StackEntry[], frame: ShapeContext, name: string, transform: string]): void {
  const [, stack, frame, name, transform] = args
  stack.push({skip: false, tag: name, transform, frame, rootFrame: true})
}

function appendGeometry(...args: [state: ParserState, frame: ShapeContext, element: {name: string; attrs: SvgAttributes; transform: string}]): void {
  const [state, frame, {name, attrs, transform}] = args
  const d = geometry(name, attrs)
  if (d) frame.shapes.push({d, transform, tag: name})
  else warn(state, `元素 <${name}> 没有可转换的几何`)
}

function handleSvgElement(state: ParserState, stack: StackEntry[], element: {name: string; attrs: SvgAttributes; transform: string; parent?: StackEntry}): void {
  const {name, attrs, transform, parent} = element
  if (name === 'symbol') {
    if (!attrs.id) throw new Error('SVG symbol frames require an id')
    openFrame(state, stack, {frameId: attrs.id, viewBox: attrs.viewBox ?? state.rootViewBox, shapes: []}, name, transform)
    return
  }
  const parentFrame = frameFor(stack)
  const topGroup = name === 'g' && !parentFrame && parent?.tag === 'svg' && attrs.id
  if (topGroup) {
    openFrame(state, stack, {frameId: attrs.id, viewBox: state.rootViewBox, shapes: []}, name, transform)
    return
  }
  if (supportedShapes.has(name)) {
    let frame = parentFrame
    if (!frame) {
      frame = state.frames.find(item => item.frameId === state.fallbackName) ?? {frameId: state.fallbackName, viewBox: state.rootViewBox, shapes: []}
      if (!state.frames.includes(frame)) state.frames.push(frame)
    }
    appendGeometry(state, frame, {name, attrs, transform})
    stack.push({skip: false, tag: name, transform})
    return
  }
  stack.push({skip: false, tag: name, transform})
}

function openSvgTag(...args: [state: ParserState, stack: StackEntry[], tag: {name: string; uri: string; attributes: Record<string, {local: string; uri: string; value: string}>}]): void {
  const [state, stack, {name, uri, attributes}] = args
  const parent = stack.at(-1)
  if (parent?.skip || (uri && uri !== svgNamespace)) {
    skipElement(stack, name)
    return
  }
  if (!containerTags.has(name) && !supportedShapes.has(name)) {
    if (unsupportedTags.has(name)) warn(state, `已跳过不支持的元素 <${name}>；矢量图集只转换几何路径`)
    else warn(state, `已跳过未知元素 <${name}>`)
    skipElement(stack, name)
    return
  }
  if (!parent && name !== 'svg') throw new Error('Expected an SVG root')
  const attrs = readAttributes(attributes)
  const transform = [parent?.transform, attrs.transform].filter(Boolean).join(' ').trim()
  if (!parent) {
    state.rootViewBox = attrs.viewBox ?? `0 0 ${(attrs.width ?? '24').replace(/px$/u, '')} ${(attrs.height ?? '24').replace(/px$/u, '')}`
    state.viewBox = state.rootViewBox
  }
  if (attrs.display === 'none' || attrs.visibility === 'hidden') {
    skipElement(stack, name, transform)
    return
  }
  if (checkUnsupportedState(state, name, attrs)) {
    skipElement(stack, name, transform)
    return
  }
  handleSvgElement(state, stack, {name, attrs, transform, ...(parent ? {parent} : {})})
}

function parseSvgFrames(source: string, fallbackName: string): {frames: ShapeContext[]; viewBox: string; warnings: string[]; lossless: boolean} {
  const parser = new SaxesParser({xmlns: true})
  const state: ParserState = {frames: [], warnings: new Set(), lossless: true, viewBox: '0 0 24 24', fallbackName}
  const stack: StackEntry[] = []
  parser.on('doctype', () => {
    throw new Error('SVG DOCTYPE is unsupported')
  })
  parser.on('opentag', tag => openSvgTag(state, stack, tag))
  parser.on('closetag', () => {
    const entry = stack.pop()
    if (entry?.frame && entry.rootFrame) state.frames.push(entry.frame)
  })
  parser.write(source).close()
  return {frames: state.frames, viewBox: state.viewBox, warnings: [...state.warnings], lossless: state.lossless}
}

type BuildState = {used: Set<string>; paths: AtlasVectorPath[]; simplified: boolean}

function frameBounds(paths: readonly AtlasVectorPath[]): AtlasVectorFrame['bounds'] {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const path of paths) {
    for (const [x, y] of path.points) {
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
  }
  return {minX: roundCoordinate(minX), minY: roundCoordinate(minY), maxX: roundCoordinate(maxX), maxY: roundCoordinate(maxY)}
}

function buildFrame(frame: ShapeContext, state: BuildState): AtlasVectorFrame | undefined {
  const frameId = sanitizeId(frame.frameId, 'frame', state.used)
  const framePaths: AtlasVectorPath[] = []
  let shapeIndex = 0
  for (const shape of frame.shapes) {
    const flat = flattenSvgPath(shape.d, shape.transform)
    if (flat.simplified) state.simplified = true
    for (const points of flat.subpaths) {
      const id = sanitizeId(`${frameId}-${shapeIndex}`, `path-${shapeIndex}`, state.used)
      shapeIndex++
      const path: AtlasVectorPath = {id, kind: 'polyline', points}
      state.paths.push(path)
      framePaths.push(path)
    }
  }
  if (!framePaths.length) return undefined
  return {
    id: frameId,
    ...(frame.viewBox ? {viewBox: frame.viewBox} : {}),
    bounds: frameBounds(framePaths),
    paths: framePaths.map(path => path.id)
  }
}

/** Convert an SVG symbol or group atlas into host-compatible polyline paths. */
export function convertVectorAtlas(source: string, options: {name?: string} = {}): VectorAtlasDocument {
  const parsed = parseSvgFrames(source, options.name ?? 'atlas')
  const state: BuildState = {used: new Set(), paths: [], simplified: false}
  const frames: AtlasVectorFrame[] = []
  const warnings = new Set(parsed.warnings)
  for (const frame of parsed.frames) {
    const built = buildFrame(frame, state)
    if (built) frames.push(built)
    else warnings.add(`图集帧 ${frame.frameId} 没有可转换的几何路径`)
  }
  if (!frames.length) throw new Error('SVG atlas contains no supported visible geometry')
  if (state.simplified) warnings.add(`部分路径超过 ${maxPathPoints} 个点，已按宿主上限重采样（近似）`)
  if (state.paths.length > maxAtlasPaths) warnings.add(`图集共 ${state.paths.length} 条路径，超过单个效果文档 ${maxAtlasPaths} 条路径的上限，请按帧拆分使用`)
  return {
    format: 'atlas-v1',
    kind: 'vector',
    viewBox: parsed.viewBox,
    lossless: parsed.lossless && !state.simplified && warnings.size === 0,
    frames,
    paths: state.paths,
    warnings: [...warnings],
    budget: {paths: state.paths.length, pathLimit: maxAtlasPaths, pathPoints: state.paths.reduce((max, path) => Math.max(max, path.points.length), 0), pathPointLimit: maxPathPoints}
  }
}

export type AtlasRasterFrame = {id: string; x: number; y: number; width: number; height: number; rotated?: boolean; trimmed?: boolean}
export type RasterAtlasDocument = {
  format: 'atlas-v1'
  kind: 'raster'
  image?: string
  size: {width: number; height: number}
  lossless: false
  frames: AtlasRasterFrame[]
  warnings: string[]
  budget: {decodedBytes: number; phoneLimitBytes: number; desktopLimitBytes: number; frameLimit: number; frameCount: number}
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function integer(value: unknown, field: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new Error(`Invalid raster atlas ${field}`)
  return value
}

function parseSize(value: unknown): {width: number; height: number} | undefined {
  if (typeof value === 'string') {
    const match = /^(\d+)x(\d+)$/i.exec(value.trim())
    if (!match) return undefined
    const width = Number(match[1])
    const height = Number(match[2])
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return undefined
    return {width, height}
  }
  const item = record(value)
  if (!item) return undefined
  const width = item.w ?? item.width
  const height = item.h ?? item.height
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return undefined
  return {width, height}
}

function frameIdOf(item: Record<string, unknown>): string | undefined {
  if (typeof item.filename === 'string') return item.filename
  if (typeof item.name === 'string') return item.name
  if (typeof item.id === 'string') return item.id
  return undefined
}

function declarationsFromArray(rawFrames: unknown[]): Array<{id: string; raw: Record<string, unknown>}> {
  return rawFrames.map((entry, index) => {
    const item = record(entry)
    if (!item) throw new Error(`Invalid raster atlas frame at index ${index}`)
    const id = frameIdOf(item)
    if (!id) throw new Error(`Raster atlas frame ${index} requires a name`)
    return {id, raw: item}
  })
}

function declarationsFromObject(rawFrames: Record<string, unknown>): Array<{id: string; raw: Record<string, unknown>}> {
  return Object.entries(rawFrames).map(([id, entry]) => {
    const item = record(entry)
    if (!item) throw new Error(`Invalid raster atlas frame: ${id}`)
    return {id, raw: item}
  })
}

function rasterDeclarations(rawFrames: unknown): Array<{id: string; raw: Record<string, unknown>}> {
  if (Array.isArray(rawFrames)) return declarationsFromArray(rawFrames)
  const object = record(rawFrames)
  if (!object) throw new Error('Raster atlas requires frames')
  return declarationsFromObject(object)
}

function imageNameOf(meta: Record<string, unknown>, root: Record<string, unknown>, explicit?: string): string | undefined {
  if (explicit) return explicit
  if (typeof meta.image === 'string') return meta.image
  if (typeof root.image === 'string') return root.image
  return undefined
}

function buildRasterFrames(declarations: Array<{id: string; raw: Record<string, unknown>}>, size: {width: number; height: number}): AtlasRasterFrame[] {
  const seen = new Set<string>()
  return declarations.map(({id, raw}) => {
    if (!id || seen.has(id)) throw new Error(`Duplicate or missing raster atlas frame id: ${id}`)
    seen.add(id)
    const box = record(raw.frame) ?? raw
    const x = integer(box.x, `${id}.x`)
    const y = integer(box.y, `${id}.y`)
    const width = integer(box.w ?? box.width, `${id}.width`, 1)
    const height = integer(box.h ?? box.height, `${id}.height`, 1)
    if (x + width > size.width || y + height > size.height) throw new Error(`Raster atlas frame ${id} exceeds the atlas size`)
    const rotated = box.rotated === true || raw.rotated === true
    const trimmed = raw.trimmed === true || raw.spriteSourceSize !== undefined
    return {id, x, y, width, height, ...(rotated ? {rotated: true} : {}), ...(trimmed ? {trimmed: true} : {})}
  })
}

function rasterWarnings(state: {metaSize?: {width: number; height: number}; imageSize?: {width: number; height: number}; decodedBytes: number; frameCount: number}): string[] {
  const warnings = ['R26 视觉文档尚不支持栅格图集纹理；该结果仅用于包内资源或后续绘制层，需按明确降级提示使用']
  if (!state.metaSize && state.imageSize) warnings.push('图集声明缺少 meta.size，已从图片文件读取尺寸')
  if (state.decodedBytes > rasterLimits.phoneBytes) warnings.push(`解码纹理约 ${Math.ceil(state.decodedBytes / (1024 * 1024))} MiB，超过手机 32 MiB 的初始绘制预算`)
  if (state.decodedBytes > rasterLimits.desktopBytes) warnings.push(`解码纹理约 ${Math.ceil(state.decodedBytes / (1024 * 1024))} MiB，超过桌面 64 MiB 的初始绘制预算`)
  if (state.frameCount > 256) warnings.push(`图集帧数 ${state.frameCount} 超过常见的 256 个实例上限，请拆分使用`)
  return warnings
}

/** Parse a raster sprite atlas JSON into normalized metadata and memory-budget hints. */
export function convertRasterAtlas(input: unknown, options: {imagePath?: string; imageSize?: {width: number; height: number}; name?: string} = {}): RasterAtlasDocument {
  const root = record(input)
  if (!root) throw new Error('Raster atlas must be a JSON object')
  const meta = record(root.meta) ?? {}
  const declarations = rasterDeclarations(root.frames)
  if (!declarations.length) throw new Error('Raster atlas contains no frames')
  if (declarations.length > 1024) throw new Error('Raster atlas contains too many frames')
  const metaSize = parseSize(meta.size ?? root.size)
  const size = metaSize ?? options.imageSize
  if (!size) throw new Error('Raster atlas requires meta.size or a readable PNG image')
  const frames = buildRasterFrames(declarations, size)
  const decodedBytes = size.width * size.height * 4
  const image = imageNameOf(meta, root, options.imagePath)
  return {
    format: 'atlas-v1',
    kind: 'raster',
    ...(image ? {image} : {}),
    size,
    lossless: false,
    frames,
    warnings: rasterWarnings({...(metaSize ? {metaSize} : {}), ...(options.imageSize ? {imageSize: options.imageSize} : {}), decodedBytes, frameCount: frames.length}),
    budget: {decodedBytes, phoneLimitBytes: rasterLimits.phoneBytes, desktopLimitBytes: rasterLimits.desktopBytes, frameLimit: 256, frameCount: frames.length}
  }
}

/** Read PNG dimensions without decoding pixels; returns undefined for other formats. */
export function pngSize(bytes: Uint8Array): {width: number; height: number} | undefined {
  if (bytes.length < 24) return undefined
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (!signature.every((value, index) => bytes[index] === value)) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(12, false) !== 0x49484452) return undefined
  const width = view.getUint32(16, false)
  const height = view.getUint32(20, false)
  if (!width || !height) return undefined
  return {width, height}
}
