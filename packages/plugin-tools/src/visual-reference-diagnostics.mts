import {suggestEntries} from './components-cli.mjs'
import type {VisualCategory} from './visual-documents.mjs'

const SAFE_HOST_REFERENCE = /^host\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/
const MAX_REFERENCE_LENGTH = 200
const UNKNOWN_HOST_REFERENCE_MESSAGE = 'Unknown host visual reference'

export interface VisualReferenceDiagnosticContext {
  category: VisualCategory
  source?: string
  document: unknown
  documents?: ReadonlyMap<string, unknown>
  surface?: string
}

interface LookupResult {
  found: boolean
  value?: unknown
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readArraySegment(current: unknown[], path: string): LookupResult {
  const match = /^\[(\d+)\](?:\.(.*)|(\[.*)|)$/.exec(path)
  if (!match) return {found: false}
  const index = Number(match[1])
  if (index < 0 || index >= current.length) return {found: false}
  const rest = match[2] ?? match[3] ?? ''
  return readFieldPath(current[index], rest)
}

function candidateSplits(path: string): Array<{key: string; rest: string}> {
  const splits: Array<{key: string; rest: string}> = []
  for (let i = 0; i < path.length; i += 1) {
    if (path[i] === '.') splits.push({key: path.slice(0, i), rest: path.slice(i + 1)})
    else if (path[i] === '[') splits.push({key: path.slice(0, i), rest: path.slice(i)})
  }
  return splits
}

function readObjectSegment(current: Record<string, unknown>, path: string): LookupResult {
  if (Object.hasOwn(current, path)) return {found: true, value: current[path]}
  // Prefer longer keys first so keys containing literal dots (e.g. "player.primary") match intact.
  const splits = candidateSplits(path).reverse()
  for (const {key, rest} of splits) {
    if (!key || !Object.hasOwn(current, key)) continue
    const nested = readFieldPath(current[key], rest)
    if (nested.found) return nested
  }
  return {found: false}
}

export function readFieldPath(current: unknown, path: string): LookupResult {
  if (!path) return {found: true, value: current}
  if (Array.isArray(current)) return readArraySegment(current, path)
  if (isPlainRecord(current)) return readObjectSegment(current, path)
  return {found: false}
}

export function formatSafeVisualReference(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.length > MAX_REFERENCE_LENGTH || !SAFE_HOST_REFERENCE.test(value)) return undefined
  return value
}

function resolveSurface(context: VisualReferenceDiagnosticContext): string | undefined {
  if (context.surface) return context.surface
  if (!isPlainRecord(context.document)) return undefined
  if (typeof context.document.surface === 'string') return context.document.surface
  if (context.category === 'presets' && typeof context.document.layout === 'string' && context.documents) {
    const layout = context.documents.get(context.document.layout)
    if (isPlainRecord(layout) && typeof layout.surface === 'string') return layout.surface
  }
  return undefined
}

function isUnknownHostRefError(error: unknown): error is Error & {code: string; field: string} {
  if (!error || typeof error !== 'object') return false
  const item = error as {code?: unknown; message?: unknown; field?: unknown}
  return item.code === 'invalid_argument' && item.message === UNKNOWN_HOST_REFERENCE_MESSAGE && typeof item.field === 'string' && item.field.length > 0
}

function buildDiagnosticMessage(error: {message: string; field: string}, context: VisualReferenceDiagnosticContext): string {
  const prefix = `${context.category}.`
  const relativeField = error.field.startsWith(prefix) ? error.field.slice(prefix.length) : error.field
  const lookup = readFieldPath(context.document, relativeField)
  const safeRef = lookup.found ? formatSafeVisualReference(lookup.value) : undefined
  const locationParts = [...(context.source ? [`file=${context.source}`] : []), `field=${error.field}`, ...(safeRef ? [`reference=${safeRef}`] : [])]
  const details = [`${error.message} (${locationParts.join(', ')})`]
  if (safeRef) {
    const suggestions = suggestEntries(safeRef, resolveSurface(context))
    if (suggestions.length) {
      details.push(`Did you mean: ${suggestions.join(', ')}? Run bilimusic-plugin components to list available references.`)
    }
  }
  return details.join('. ')
}

export function enhanceVisualReferenceError(error: unknown, context: VisualReferenceDiagnosticContext): unknown {
  if (!isUnknownHostRefError(error)) return error
  const message = buildDiagnosticMessage(error, context)
  const descriptor = Object.getOwnPropertyDescriptor(error, 'message')
  if (!descriptor || descriptor.writable) {
    error.message = message
  }
  return error
}
