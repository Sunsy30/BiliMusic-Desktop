import {mkdir, readdir, readFile, writeFile} from 'node:fs/promises'
import {dirname, join, relative, resolve} from 'node:path'
import {build} from 'esbuild'
import type {PluginManifest} from '@bilimusic/plugin-sdk'
import {authoring, contract} from '../dist/sdk-source.js'
import {expandLayoutFragments} from './fragments.mjs'
import {assertFragmentInteractions} from './fragment-interactions.mjs'

const visualCategories = ['effects', 'widgets', 'layouts', 'presets'] as const
type VisualCategory = (typeof visualCategories)[number]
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

type ViteContext = {warn?: (message: string) => void}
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

async function evaluateVisualModule(root: string, source: string): Promise<unknown> {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [source],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
    minifyWhitespace: false
  })
  const js = result.outputFiles.find(file => file.path.endsWith('.js')) ?? result.outputFiles[0]
  if (!js || !js.text) throw new Error(`Visual source produced no JavaScript: ${source}`)
  const encoded = Buffer.from(js.text).toString('base64')
  const module = (await import(`data:text/javascript;base64,${encoded}`)) as {default?: unknown; document?: unknown}
  const value = module.default ?? module.document
  if (typeof value === 'function') return await (value as () => unknown)()
  if (value === undefined) throw new Error(`Visual source must export a document as default: ${source}`)
  return value
}

async function writeIfChanged(path: string, contents: string): Promise<boolean> {
  const existing = await readFile(path, 'utf8').catch(() => undefined)
  if (existing === contents) return false
  await mkdir(dirname(path), {recursive: true})
  await writeFile(path, contents, 'utf8')
  return true
}

/** Compile TypeScript or JavaScript visual sources into validated package JSON documents. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- Two-pass compilation collects package documents before cross-file option validation.
export async function compileVisualSources(options: VisualAuthoringOptions = {}): Promise<CompiledVisualSource[]> {
  const root = resolve(options.root ?? process.cwd())
  const sourceRoot = resolve(root, options.sourceDir ?? 'src')
  const manifest = await readManifest(root)
  const pending: {category: (typeof visualCategories)[number]; source: string; relativeSource: string; output: string; id: string; document: unknown; expanded: boolean}[] = []
  const documents = new Map<string, unknown>()
  for (const category of visualCategories) {
    const sources = await listSources(join(sourceRoot, category))
    for (const source of sources) {
      const relativeSource = relative(sourceRoot, source)
      const base = relativeSource.slice(category.length + 1).replace(/\.(?:[cm]?[jt]sx?)$/u, '')
      const id = base.replaceAll(/[\\/]+/g, '-').toLowerCase()
      const evaluated = await evaluateVisualModule(root, source)
      const document = category === 'layouts' ? expandLayoutFragments(evaluated, relativeSource) : evaluated
      const expanded = category === 'layouts' && document !== evaluated
      const output = join(root, relativeSource.replace(/\.(?:[cm]?[jt]sx?)$/u, '.json'))
      pending.push({category, source, relativeSource, output, id, document, expanded})
      if (manifest) documents.set(`${manifest.id}/${category}/${id}`, document)
    }
  }
  if (manifest) {
    for (const item of pending) {
      try {
        contract.validateVisualDocument(manifest, item.category, item.document, {documents})
        if (item.expanded) {
          assertFragmentInteractions(item.document, {documents, source: item.relativeSource})
        }
      } catch (error) {
        throw new Error(`Invalid ${item.category} document ${item.relativeSource}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  const compiled: CompiledVisualSource[] = []
  for (const item of pending) {
    const report = authoring.analyzeVisualBudget(item.document, item.category)
    const contents = `${JSON.stringify(item.document, null, 2)}\n`
    await writeIfChanged(item.output, contents)
    compiled.push({category: item.category, source: item.source, output: item.output, id: item.id, warnings: report.hints.map(hint => hint.message)})
  }
  return compiled
}

async function compileWithReporting(options: VisualAuthoringOptions, context?: ViteContext): Promise<void> {
  const items = await compileVisualSources(options)
  for (const item of items) {
    for (const warning of item.warnings) {
      if (context?.warn) context.warn(`[bilimusic-visual] ${relative(process.cwd(), item.output)}: ${warning}`)
      else console.warn(`[bilimusic-visual] ${relative(process.cwd(), item.output)}: ${warning}`)
    }
  }
}

/** Vite plugin that compiles src/{effects,widgets,layouts,presets} sources into package JSON. */
export function visualAuthoring(options: VisualAuthoringOptions = {}) {
  let root = resolve(options.root ?? process.cwd())
  let queue: Promise<void> = Promise.resolve()
  const run = (context?: ViteContext) => {
    const pending = queue.then(() => compileWithReporting({...options, root}, context))
    queue = pending.catch(() => {})
    return pending
  }
  const matchesSource = (file: string) => {
    const relativeFile = relative(resolve(root, options.sourceDir ?? 'src'), resolve(file)).replaceAll('\\', '/')
    if (relativeFile.startsWith('../') || relativeFile.startsWith('..\\')) return false
    const category = relativeFile.split('/')[0]
    return (visualCategories as readonly string[]).includes(category) && sourceExtensions.some(extension => file.endsWith(extension))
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
      if (options.root === undefined && server.config.root) root = resolve(server.config.root)
      const sourceRoot = resolve(root, options.sourceDir ?? 'src')
      server.watcher.add(sourceRoot)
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
