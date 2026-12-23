import {readFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import type {IncomingMessage, Server, ServerResponse} from 'node:http'
import type {AddressInfo} from 'node:net'
import {resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import type {PluginManifest} from '@bilimusic/plugin-sdk'
import type {PluginBudgetReport} from '../dist/budget.js'
import {buildProject, readProjectManifest} from './project.mjs'
import {readPluginArchive} from '../dist/archive.js'
import {analyzePluginBudget} from '../dist/budget.js'
import {authoring, contract} from '../dist/sdk-source.js'
import {expandLayoutFragments} from './fragments.mjs'
import {assertFragmentInteractions} from './fragment-interactions.mjs'
import {formatBudgetHints} from '../dist/budget.js'

const categories = ['layouts', 'widgets', 'effects', 'presets'] as const
type Category = (typeof categories)[number]
const templateRoot = fileURLToPath(new URL('../templates/preview/', import.meta.url))
const enginePath = fileURLToPath(new URL('../dist/preview-engine.mjs', import.meta.url))
const appPath = fileURLToPath(new URL('../dist/preview-app.mjs', import.meta.url))
const expandedLayoutDocs = new WeakSet<object>()

export interface PreviewError {
  code: string
  message: string
  field?: string
}

export interface PreviewContribution {
  category: Category
  id: string
  title: string
  entry: string
  reference: string
}

export interface PreviewLayoutInfo {
  kind: 'full' | 'derived'
  base?: string
  adjustments?: readonly string[]
}

export interface PreviewDocument extends PreviewContribution {
  document?: unknown
  expandedDocument?: unknown
  layout?: PreviewLayoutInfo
  error?: PreviewError
  budget?: ReturnType<typeof authoring.analyzeVisualBudget>
}

export interface PreviewProject {
  id: string
  version: string
  platforms: readonly string[]
  hostApiVersion?: number
  minAppVersion: string
  manifest: PluginManifest
  contributions: PreviewContribution[]
  budget?: PluginBudgetReport
}

export interface VisualPreviewSession {
  url: string
  port: number
  close: () => Promise<void>
  project: PreviewProject
}

function errorInfo(error: unknown): PreviewError {
  if (error && typeof error === 'object') {
    const item = error as {code?: unknown; message?: unknown; field?: unknown}
    return {
      code: typeof item.code === 'string' && item.code ? item.code : 'invalid_argument',
      message: typeof item.message === 'string' && item.message ? item.message : 'Invalid visual document',
      ...(typeof item.field === 'string' && item.field ? {field: item.field} : {})
    }
  }
  return {code: 'invalid_argument', message: typeof error === 'string' && error ? error : 'Invalid visual document'}
}

function layoutAdjustmentOps(document: unknown): string[] {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return []
  const adjustments = (document as {adjustments?: unknown}).adjustments
  if (!Array.isArray(adjustments)) return []
  const ops: string[] = []
  for (const item of adjustments) {
    if (item && typeof item === 'object' && typeof (item as {op?: unknown}).op === 'string') ops.push((item as {op: string}).op)
  }
  return ops
}

function contributionList(manifest: PluginManifest): PreviewContribution[] {
  const list: PreviewContribution[] = []
  for (const category of categories) {
    for (const item of manifest.contributes?.[category] ?? []) {
      list.push({
        category,
        id: item.id,
        title: item.title,
        entry: item.entry,
        reference: `${manifest.id}/${category}/${item.id}`
      })
    }
  }
  return list
}

async function readContributionJson(path: string, category: PreviewContribution['category']): Promise<{ok: true; document: unknown} | {ok: false; error: PreviewError}> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    const document = category === 'layouts' ? expandLayoutFragments(parsed, path) : parsed
    if (category === 'layouts' && document !== parsed && document && typeof document === 'object') {
      expandedLayoutDocs.add(document)
    }
    return {ok: true, document}
  } catch (error) {
    return {ok: false, error: errorInfo(error)}
  }
}

// eslint-disable-next-line @typescript-eslint/max-params -- Preview validation passes the package document map for cross-file option checks.
function validateContribution(manifest: PluginManifest, item: PreviewContribution, document: unknown, documents: ReadonlyMap<string, unknown>): PreviewError | undefined {
  try {
    contract.validateVisualDocument(manifest, item.category, document, {documents})
    if (item.category === 'layouts' && document && typeof document === 'object' && expandedLayoutDocs.has(document)) {
      assertFragmentInteractions(document, {documents, source: item.entry})
    }
    return undefined
  } catch (error) {
    return errorInfo(error)
  }
}

type LayoutExpansion = {
  expandedDocument?: unknown
  layoutInfo?: PreviewLayoutInfo
  validationError?: PreviewError
}

function expandLayoutContribution(manifest: PluginManifest, document: unknown): LayoutExpansion {
  if (!contract.isVisualDerivedLayoutDocument(document)) {
    return {expandedDocument: document, layoutInfo: {kind: 'full'}}
  }
  const expanded = contract.expandVisualLayoutDocument(document, {manifestPlatforms: manifest.platforms, manifest})
  if (expanded.ok) {
    return {
      expandedDocument: expanded.document,
      layoutInfo: {kind: 'derived', base: expanded.base.reference, adjustments: layoutAdjustmentOps(document)}
    }
  }
  return {
    validationError: {
      code: 'invalid_document',
      message: `Invalid derived visual layout: ${expanded.reason}`,
      ...(expanded.field ? {field: expanded.field} : {})
    }
  }
}

function contributionBudget(item: PreviewContribution, document: unknown, expandedDocument: unknown): ReturnType<typeof authoring.analyzeVisualBudget> | undefined {
  try {
    const target = item.category === 'layouts' && expandedDocument !== undefined ? expandedDocument : document
    return authoring.analyzeVisualBudget(target, item.category)
  } catch {
    return undefined
  }
}

// eslint-disable-next-line @typescript-eslint/max-params -- Preview document reader shares the package document map.
async function readContribution(directory: string, manifest: PluginManifest, item: PreviewContribution, documents: ReadonlyMap<string, unknown>): Promise<PreviewDocument> {
  const path = resolve(directory, item.entry)
  if (!path.startsWith(`${resolve(directory)}${sep}`)) return {...item, error: {code: 'invalid_argument', message: 'Invalid contribution path'}}
  const parsed = await readContributionJson(path, item.category)
  if (!parsed.ok) return {...item, error: parsed.error}
  const document = parsed.document
  let validationError = validateContribution(manifest, item, document, documents)
  let expandedDocument: unknown
  let layoutInfo: PreviewLayoutInfo | undefined
  if (!validationError && item.category === 'layouts') {
    const expanded = expandLayoutContribution(manifest, document)
    validationError = expanded.validationError
    expandedDocument = expanded.expandedDocument
    layoutInfo = expanded.layoutInfo
  }
  const budget = contributionBudget(item, document, expandedDocument)
  return {
    ...item,
    document,
    ...(expandedDocument === undefined ? {} : {expandedDocument}),
    ...(layoutInfo ? {layout: layoutInfo} : {}),
    ...(validationError ? {error: validationError} : {}),
    ...(budget ? {budget} : {})
  }
}

function staticHeaders(type: string): Record<string, string> {
  return {
    'content-type': type,
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff'
  }
}

async function sendStatic(response: ServerResponse, path: string | undefined, type: string): Promise<void> {
  if (!path) {
    response.writeHead(404, {'content-type': 'text/plain; charset=utf-8'}).end('Not found')
    return
  }
  try {
    const contents = await readFile(path)
    response.writeHead(200, {...staticHeaders(type), 'content-length': contents.length})
    response.end(contents)
  } catch {
    response.writeHead(404, {'content-type': 'text/plain; charset=utf-8'}).end('Not found')
  }
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value))
  response.writeHead(status, {...staticHeaders('application/json; charset=utf-8'), 'content-length': body.length})
  response.end(body)
}

export async function loadPreviewProject(directory: string): Promise<{manifest: PluginManifest; contributions: PreviewContribution[]; budget?: PluginBudgetReport}> {
  const manifest = await readProjectManifest(directory)
  const contributions = contributionList(manifest)
  let budget: PluginBudgetReport | undefined
  try {
    const built = await buildProject(directory, {write: false})
    budget = analyzePluginBudget({manifest, files: readPluginArchive(built.bytes).files, archiveBytes: built.bytes.byteLength})
  } catch {
    // A rejected visual document must not prevent the preview from explaining
    // the rejection. Package-level limits remain available only when the
    // package itself builds.
  }
  return {manifest, contributions, ...(budget ? {budget} : {})}
}

export async function createVisualPreviewServer(directory: string): Promise<{server: Server; project: PreviewProject; readDocument: (reference: string) => Promise<PreviewDocument | undefined>}> {
  const root = resolve(directory)
  const {manifest, contributions, budget} = await loadPreviewProject(root)
  const project: PreviewProject = {
    id: manifest.id,
    version: manifest.version,
    platforms: manifest.platforms,
    ...(manifest.hostApiVersion === undefined ? {} : {hostApiVersion: manifest.hostApiVersion}),
    minAppVersion: manifest.minAppVersion,
    manifest,
    contributions,
    ...(budget ? {budget} : {})
  }
  const byReference = new Map(contributions.map(item => [item.reference, item]))
  const readPackageDocuments = async (): Promise<Map<string, unknown>> => {
    const documents = new Map<string, unknown>()
    for (const item of contributions) {
      const path = resolve(root, item.entry)
      if (!path.startsWith(`${resolve(root)}${sep}`)) continue
      const parsed = await readContributionJson(path, item.category)
      if (parsed.ok) documents.set(item.reference, parsed.document)
    }
    return documents
  }
  const readDocument = async (reference: string): Promise<PreviewDocument | undefined> => {
    const item = byReference.get(reference)
    if (!item) return undefined
    const documents = await readPackageDocuments()
    return readContribution(root, manifest, item, documents)
  }
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const localPort = (server.address() as AddressInfo | null)?.port
    if (request.headers.host !== `127.0.0.1:${localPort}`) {
      response.writeHead(403, {'content-type': 'text/plain; charset=utf-8'}).end('Use 127.0.0.1 for the preview.')
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405, {'content-type': 'text/plain; charset=utf-8'}).end('Preview is read-only.')
      return
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    switch (url.pathname) {
      case '/':
        await sendStatic(response, resolve(templateRoot, 'index.html'), 'text/html; charset=utf-8')
        return
      case '/preview.css':
        await sendStatic(response, resolve(templateRoot, 'preview.css'), 'text/css; charset=utf-8')
        return
      case '/preview-app.mjs':
        await sendStatic(response, appPath, 'text/javascript; charset=utf-8')
        return
      case '/preview-engine.mjs':
        await sendStatic(response, enginePath, 'text/javascript; charset=utf-8')
        return
      case '/api/project':
        sendJson(response, 200, project)
        return
      case '/api/document': {
        const reference = url.searchParams.get('reference')
        const document = reference ? await readDocument(reference) : undefined
        if (!document) sendJson(response, 404, {error: 'Unknown visual contribution'})
        else sendJson(response, 200, document)
        return
      }
      default:
        response.writeHead(404, {'content-type': 'text/plain; charset=utf-8'}).end('Not found')
    }
  })
  return {server, project, readDocument}
}

export async function startVisualPreview(directory: string, options: {port?: number} = {}): Promise<VisualPreviewSession> {
  const port = options.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port number')
  const {server, project} = await createVisualPreviewServer(directory)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  const actualPort = (server.address() as AddressInfo).port
  const url = `http://127.0.0.1:${actualPort}`
  const hints = project.budget?.hints ?? []
  for (const line of formatBudgetHints(hints)) console.error(line)
  return {
    url,
    port: actualPort,
    project,
    close: () => new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))
  }
}
