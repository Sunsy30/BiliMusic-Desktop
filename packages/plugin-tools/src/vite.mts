import {mkdir, readdir, readFile, writeFile} from 'node:fs/promises'
import {dirname, join, relative, resolve} from 'node:path'
import {build} from 'esbuild'
import type {PluginManifest} from '@bilimusic/plugin-sdk'
import {authoring, contract} from '../dist/sdk-source.js'
import {expandLayoutFragments} from './fragments.mjs'
import {listVisualContributions, normalizePackageEntry, readSafePackageFile, validateResolvedVisualDocument, VISUAL_CATEGORIES, type VisualCategory, type VisualContribution} from './visual-documents.mjs'

const sourceExtensions = ['.ts', '.mts', '.js', '.mjs']

export interface VisualAuthoringOptions {
  /** Directory scanned for authoring sources, relative to the Vite project root. */
  sourceDir?: string
  /** Optional explicit plugin project root; defaults to the Vite config root. */
  root?: string
}

export interface CompiledVisualSource {
  category: VisualCategory
  source: string
  output: string
  id: string
  warnings: string[]
}

type ViteContext = {warn?: (message: string) => void; addWatchFile?: (id: string) => void}
type ViteServer = {
  config: {root?: string}
  watcher: {
    add(path: string): void
    on(event: 'add' | 'change' | 'unlink', listener: (file: string) => void): void
  }
}

async function listSources(directory: string): Promise<string[]> {
  let entries: import('node:fs').Dirent[]
  try {
    entries = await readdir(directory, {withFileTypes: true})
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const files: string[] = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await listSources(path)))
    else if (entry.isFile() && !entry.name.endsWith('.d.ts') && sourceExtensions.some(extension => entry.name.endsWith(extension))) files.push(path)
  }
  return files.sort()
}

async function readManifest(root: string): Promise<PluginManifest | undefined> {
  try {
    return contract.validateManifest(JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function collectMetafileDependencies(root: string, metafile: {inputs?: Record<string, unknown>} | undefined): string[] {
  if (!metafile?.inputs) return []
  const dependencies: string[] = []
  for (const input of Object.keys(metafile.inputs)) {
    if (!input || input.includes('\0') || /^[a-z][a-z0-9+.-]+:/iu.test(input)) continue
    if (/(?:^|[\\/])node_modules(?:[\\/]|$)/u.test(input)) continue
    dependencies.push(resolve(root, input))
  }
  return dependencies
}

async function evaluateVisualModule(root: string, source: string): Promise<{value: unknown; dependencies: string[]}> {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [source],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    write: false,
    metafile: true,
    logLevel: 'silent',
    minifyWhitespace: false
  })
  const dependencies = collectMetafileDependencies(root, result.metafile)
  const js = result.outputFiles.find(file => file.path.endsWith('.js')) ?? result.outputFiles[0]
  if (!js || !js.text) throw new Error(`Visual source produced no JavaScript: ${source}`)
  const encoded = Buffer.from(js.text).toString('base64')
  const module = (await import(`data:text/javascript;base64,${encoded}`)) as {default?: unknown; document?: unknown}
  const value = module.default ?? module.document
  if (typeof value === 'function') return {value: await (value as () => unknown)(), dependencies}
  if (value === undefined) throw new Error(`Visual source must export a document as default: ${source}`)
  return {value, dependencies}
}

async function writeIfChanged(path: string, contents: string): Promise<boolean> {
  const existing = await readFile(path, 'utf8').catch(() => undefined)
  if (existing === contents) return false
  await mkdir(dirname(path), {recursive: true})
  await writeFile(path, contents, 'utf8')
  return true
}

interface PendingVisualSource {
  category: VisualCategory
  source: string
  relativeSource: string
  relativeOutput: string
  output: string
  id: string
  reference?: string
  document: unknown
  expanded: boolean
  dependencies: string[]
}

interface StaticVisualDocument {
  category: VisualCategory
  entry: string
  document: unknown
  expanded: boolean
}

function sourceFallbackId(category: VisualCategory, relativeSource: string): string {
  const base = relativeSource.slice(category.length + 1).replace(/\.(?:[cm]?[jt]sx?)$/u, '')
  return base.replaceAll(/[\\/]+/g, '-').toLowerCase()
}

interface CollectPendingOptions {
  root: string
  sourceRoot: string
  manifest?: PluginManifest
  onDependencies?: (dependencies: readonly string[]) => void
}

async function collectPendingSources({root, sourceRoot, manifest, onDependencies}: CollectPendingOptions): Promise<PendingVisualSource[]> {
  const byEntry = new Map<string, VisualContribution>()
  if (manifest) {
    for (const item of listVisualContributions(manifest)) byEntry.set(item.entry, item)
  }
  const pending: PendingVisualSource[] = []
  const seenOutputs = new Map<string, string>()
  for (const category of VISUAL_CATEGORIES) {
    const sources = await listSources(join(sourceRoot, category))
    for (const source of sources) {
      const relativeSource = relative(sourceRoot, source)
      const relativeOutput = normalizePackageEntry(relativeSource.replace(/\.(?:[cm]?[jt]sx?)$/u, '.json'))
      const previousSource = seenOutputs.get(relativeOutput)
      if (previousSource) {
        throw new Error(`Multiple visual sources produce ${relativeOutput}: ${previousSource}, ${relativeSource}`)
      }
      seenOutputs.set(relativeOutput, relativeSource)
      const matched = byEntry.get(relativeOutput)
      const id = matched?.id ?? sourceFallbackId(category, relativeSource)
      const {value: evaluated, dependencies} = await evaluateVisualModule(root, source)
      onDependencies?.(dependencies)
      const document = category === 'layouts' ? expandLayoutFragments(evaluated, relativeSource) : evaluated
      const expanded = category === 'layouts' && document !== evaluated
      pending.push({
        category,
        source,
        relativeSource,
        relativeOutput,
        output: join(root, relativeOutput),
        id,
        reference: matched?.reference,
        document,
        expanded,
        dependencies
      })
    }
  }
  return pending
}

async function collectValidationDocuments(root: string, manifest: PluginManifest, pending: readonly PendingVisualSource[]): Promise<{documents: Map<string, unknown>; staticDocuments: StaticVisualDocument[]}> {
  const pendingByEntry = new Map(pending.map(item => [item.relativeOutput, item]))
  const documents = new Map<string, unknown>()
  const staticDocuments: StaticVisualDocument[] = []

  for (const item of listVisualContributions(manifest)) {
    const compiled = pendingByEntry.get(item.entry)
    if (compiled) {
      documents.set(item.reference, compiled.document)
      continue
    }
    const raw = await readSafePackageFile(root, item.entry)
    if (raw === undefined) continue
    const parsed = JSON.parse(raw) as unknown
    if (item.category === 'layouts') {
      const expanded = expandLayoutFragments(parsed, item.entry)
      documents.set(item.reference, expanded)
      if (expanded !== parsed) {
        staticDocuments.push({category: 'layouts', entry: item.entry, document: expanded, expanded: true})
      }
      continue
    }
    documents.set(item.reference, parsed)
    if (item.category === 'widgets') {
      staticDocuments.push({category: 'widgets', entry: item.entry, document: parsed, expanded: false})
    }
  }

  return {documents, staticDocuments}
}

async function validateVisualCompilation(root: string, manifest: PluginManifest, pending: readonly PendingVisualSource[]): Promise<void> {
  const {documents, staticDocuments} = await collectValidationDocuments(root, manifest, pending)
  for (const item of pending) {
    try {
      validateResolvedVisualDocument({
        manifest,
        category: item.category,
        document: item.document,
        documents,
        expanded: item.expanded,
        source: item.relativeSource
      })
    } catch (error) {
      throw new Error(`Invalid ${item.category} document ${item.relativeSource}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (const doc of staticDocuments) {
    try {
      validateResolvedVisualDocument({
        manifest,
        category: doc.category,
        document: doc.document,
        documents,
        expanded: doc.expanded,
        source: doc.entry
      })
    } catch (error) {
      throw new Error(`Invalid ${doc.category} document ${doc.entry}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

async function compileVisualSourcesWithDependencies(options: VisualAuthoringOptions = {}, onDependencies?: (dependencies: readonly string[]) => void): Promise<{compiled: CompiledVisualSource[]; dependencies: Set<string>}> {
  const root = resolve(options.root ?? process.cwd())
  const sourceRoot = resolve(root, options.sourceDir ?? 'src')
  const manifest = await readManifest(root)
  const dependencies = new Set<string>()
  const pending = await collectPendingSources({
    root,
    sourceRoot,
    manifest,
    onDependencies: items => {
      for (const item of items) dependencies.add(item)
      onDependencies?.(items)
    }
  })
  if (manifest) {
    await validateVisualCompilation(root, manifest, pending)
  }
  const compiled: CompiledVisualSource[] = []
  for (const item of pending) {
    const report = authoring.analyzeVisualBudget(item.document, item.category)
    const contents = `${JSON.stringify(item.document, null, 2)}\n`
    await writeIfChanged(item.output, contents)
    compiled.push({category: item.category, source: item.source, output: item.output, id: item.id, warnings: report.hints.map(hint => hint.message)})
  }
  return {compiled, dependencies}
}

/** Compile TypeScript or JavaScript visual sources into validated package JSON documents. */
export async function compileVisualSources(options: VisualAuthoringOptions = {}): Promise<CompiledVisualSource[]> {
  const {compiled} = await compileVisualSourcesWithDependencies(options)
  return compiled
}

async function compileWithReporting(options: VisualAuthoringOptions, context?: ViteContext, onDependencies?: (dependencies: readonly string[]) => void): Promise<Set<string>> {
  const {compiled: items, dependencies} = await compileVisualSourcesWithDependencies(options, onDependencies)
  for (const item of items) {
    for (const warning of item.warnings) {
      if (context?.warn) context.warn(`[bilimusic-visual] ${relative(process.cwd(), item.output)}: ${warning}`)
      else console.warn(`[bilimusic-visual] ${relative(process.cwd(), item.output)}: ${warning}`)
    }
  }
  return dependencies
}

/** Vite plugin that compiles src/{effects,widgets,layouts,presets} sources into package JSON. */
export function visualAuthoring(options: VisualAuthoringOptions = {}) {
  let root = resolve(options.root ?? process.cwd())
  let queue: Promise<void> = Promise.resolve()
  let trackedDependencies = new Set<string>()
  const watchedDependencies = new Set<string>()
  let activeServer: ViteServer | undefined

  const registerDependencies = (dependencies: Iterable<string>, context?: ViteContext) => {
    for (const dependency of dependencies) {
      trackedDependencies.add(dependency)
      context?.addWatchFile?.(dependency)
      if (activeServer && !watchedDependencies.has(dependency)) {
        watchedDependencies.add(dependency)
        activeServer.watcher.add(dependency)
      }
    }
  }

  const run = (context?: ViteContext) => {
    const pending = queue.then(async () => {
      const dependencies = await compileWithReporting({...options, root}, context, discovered => registerDependencies(discovered, context))
      trackedDependencies = new Set(dependencies)
      registerDependencies(trackedDependencies, context)
      return undefined
    })
    queue = pending.catch(() => {})
    return pending
  }
  const matchesSource = (file: string) => {
    const resolvedFile = resolve(file)
    if (trackedDependencies.has(resolvedFile)) return true
    const relativeFile = relative(resolve(root, options.sourceDir ?? 'src'), resolvedFile).replaceAll('\\', '/')
    if (relativeFile.startsWith('../') || relativeFile.startsWith('..\\')) return false
    const category = relativeFile.split('/')[0]
    return (VISUAL_CATEGORIES as readonly string[]).includes(category) && sourceExtensions.some(extension => file.endsWith(extension))
  }
  return {
    name: 'bilimusic-visual-authoring',
    configResolved(config: {root?: string}) {
      if (options.root === undefined && config.root) root = resolve(config.root)
    },
    async buildStart(this: ViteContext) {
      await run(this)
    },
    configureServer(server: ViteServer) {
      activeServer = server
      if (options.root === undefined && server.config.root) root = resolve(server.config.root)
      const sourceRoot = resolve(root, options.sourceDir ?? 'src')
      server.watcher.add(sourceRoot)
      registerDependencies(trackedDependencies)
      const onChange = (file: string) => {
        if (!matchesSource(file)) return
        void run().catch(error => console.error(error instanceof Error ? error.message : String(error)))
      }
      server.watcher.on('change', onChange)
      server.watcher.on('add', onChange)
      server.watcher.on('unlink', onChange)
      void run().catch(error => console.error(error instanceof Error ? error.message : String(error)))
    },
    async handleHotUpdate(context: {file: string}) {
      if (!matchesSource(context.file)) return
      await run().catch(error => console.error(error instanceof Error ? error.message : String(error)))
    }
  }
}

export default visualAuthoring
