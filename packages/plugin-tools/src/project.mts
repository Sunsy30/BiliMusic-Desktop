import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat, mkdir, open, readFile, readdir, writeFile} from 'node:fs/promises'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import type {PluginManifest} from '@bilimusic/plugin-sdk'
import {build, type BuildOptions as EsbuildOptions, type Metafile, type Plugin} from 'esbuild'
import {buildPluginArchive, getVisualValidationFailure, LIMITS, readPluginArchive} from '../dist/archive.js'
import {expandLayoutJsonBytes} from './fragments.mjs'
import {assertFragmentInteractions, collectLayoutWidgetRefs} from './fragment-interactions.mjs'
import {contract, sdkRoot} from '../dist/sdk-source.js'
import {enhanceVisualReferenceError} from './visual-reference-diagnostics.mjs'
import {classifyStandardPreactSpecifier, resolveStandardPreactRuntime, standardPreactSubpathMessage, STANDARD_PREACT_ERRORS, StandardPreactError, validateAuthorPreactProject, type StandardPreactRuntime, type StandardPreactRuntimeSubpath} from '../dist/standard-preact.js'

export {sdkRoot}
const {PLUGIN_VIEW_TARGETS, isPackagePath, validateManifest} = contract
const entryExtensions = ['.ts', '.tsx', '.jsx', '.js', '.mjs']
const packageDirectories = ['code', 'views', 'assets', 'themes', 'icons', 'layouts', 'widgets', 'effects', 'presets']
const outputName = (name: string): string => name.replace(/\.(?:ts|tsx|jsx|mjs)$/, '.js')
const toolchainAnchor = fileURLToPath(new URL('../package.json', import.meta.url))
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

async function fileMetadata(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function projectFiles(directory: string): Promise<string[]> {
  const files: string[] = []
  async function walk(folder: string): Promise<void> {
    const metadata = await fileMetadata(join(directory, folder))
    if (!metadata) return
    if (!metadata.isDirectory()) throw new Error(`Expected a plugin project directory: ${folder}`)
    for (const name of (await readdir(join(directory, folder))).sort()) {
      const relative = `${folder}/${name}`
      if (!isPackagePath(relative)) throw new Error(`Invalid source path: ${relative}`)
      const entry = await lstat(join(directory, relative))
      if (entry.isDirectory()) await walk(relative)
      else if (entry.isFile() && entry.size <= LIMITS.expanded) files.push(relative)
      else throw new Error(`Unsupported plugin project file: ${relative}`)
      if (files.length > LIMITS.files - 1) throw new Error('Plugin project contains too many files')
    }
  }
  for (const folder of packageDirectories) await walk(folder)
  return files
}

function isolateStandardView(runtime: StandardPreactRuntime): Plugin {
  const runtimeEntries: Record<StandardPreactRuntimeSubpath, string> = {
    'preact/hooks': runtime.hooks,
    'preact/jsx-runtime': runtime.jsxRuntime,
    'preact/jsx-dev-runtime': runtime.jsxDevRuntime
  }
  return {
    name: 'bilimusic-standard-boundary',
    setup(api) {
      // Only the exact core module is supplied by the host; hooks and JSX
      // runtimes come from the toolchain's pinned Preact, never the author's.
      api.onResolve({filter: /^preact(?:\/|$)/}, ({path}) => {
        const specifier = classifyStandardPreactSpecifier(path)
        if (specifier.kind === 'external') return {path: specifier.specifier, external: true}
        if (specifier.kind === 'runtime') return {path: runtimeEntries[specifier.specifier]}
        return {errors: [{text: standardPreactSubpathMessage(path)}]}
      })
      api.onResolve({filter: /^(?:node:|@bilimusic\/plugin-sdk(?:\/|$))/}, ({path}) => ({errors: [{text: 'Standard UI cannot import ' + path + '; send an action to the logic entry'}]}))
    }
  }
}

interface BundleInput {
  directory: string
  relative: string
  kind: 'logic' | 'standard' | 'webview'
  viewTargets: readonly string[]
  runtime?: StandardPreactRuntime
}

function standardBuildError(error: unknown): StandardPreactError | undefined {
  const failure = error as {errors?: {text?: unknown}[]}
  if (!Array.isArray(failure?.errors)) return undefined
  const message = failure.errors.map(item => (typeof item?.text === 'string' ? item.text : '')).find(text => text.startsWith('Standard UI cannot import "') && text.endsWith('(bundled by the toolchain)'))
  return message ? new StandardPreactError(STANDARD_PREACT_ERRORS.subpath, message) : undefined
}

function buildPlugins(kind: BundleInput['kind'], runtime?: StandardPreactRuntime): Plugin[] {
  if (runtime) return [isolateStandardView(runtime)]
  if (kind !== 'webview') return []
  return [
    {
      name: 'bilimusic-public-sdk',
      setup(api) {
        api.onResolve({filter: /^@bilimusic\/plugin-sdk(?:\/view)?$/}, ({path}) => ({path: join(sdkRoot, path.endsWith('/view') ? 'view.mjs' : 'sdk.mjs')}))
      }
    }
  ]
}

function buildOptions({directory, relative, kind, viewTargets, runtime}: BundleInput): EsbuildOptions {
  const logic = kind === 'logic'
  const standard = kind === 'standard'
  return {
    metafile: standard,
    ...(standard ? {jsx: 'automatic', jsxImportSource: 'preact', conditions: ['browser', 'import'], define: {'process.env.NODE_ENV': '"production"'}} : {}),
    absWorkingDir: directory,
    entryPoints: [relative],
    outdir: 'dist',
    bundle: true,
    format: 'esm',
    platform: kind === 'webview' ? 'browser' : 'neutral',
    target: kind === 'webview' ? [...viewTargets] : 'es2022',
    // esbuild's development comments contain paths relative to the author
    // checkout. Strip those paths so the signed bytes are location independent.
    minifyWhitespace: true,
    write: false,
    logLevel: 'silent',
    external: logic ? ['@bilimusic/plugin-sdk'] : [],
    plugins: buildPlugins(kind, runtime)
  }
}

async function runBundle(input: BundleInput) {
  try {
    return await build(buildOptions(input))
  } catch (error) {
    const subpath = input.kind === 'standard' ? standardBuildError(error) : undefined
    if (subpath) throw subpath
    throw error
  }
}

function assertStandardImports(outputs: Metafile['outputs'][string][]): void {
  for (const output of outputs) {
    for (const imported of output.imports ?? []) {
      if (imported.path === 'preact') {
        if (!imported.external) throw new StandardPreactError(STANDARD_PREACT_ERRORS.runtime, 'Unable to resolve the preact@11.3.0 toolchain runtime: preact core is not a host import')
        continue
      }
      if (imported.external || imported.path.startsWith('preact/')) {
        throw new StandardPreactError(STANDARD_PREACT_ERRORS.runtime, 'Unable to resolve the preact@11.3.0 toolchain runtime: unsupported runtime import layout')
      }
    }
  }
}

function assertNoToolchainPath(source: string, runtime: StandardPreactRuntime): void {
  // The pinned runtime is bundled into the view. A path from the build
  // machine would make the signed bytes depend on the toolchain location.
  for (const file of [runtime.packageRoot, runtime.core, runtime.hooks, runtime.jsxRuntime, runtime.jsxDevRuntime]) {
    if (source.includes(file)) throw new StandardPreactError(STANDARD_PREACT_ERRORS.runtime, 'Unable to resolve the preact@11.3.0 toolchain runtime: toolchain path leaked into output')
  }
}

async function bundle(input: BundleInput): Promise<Buffer> {
  const {relative, kind, runtime} = input
  if (kind === 'standard' && !runtime) throw new Error('Standard UI runtime is required')
  const {outputFiles = [], metafile} = await runBundle(input)
  const code = outputFiles.filter(file => file.path.endsWith('.js'))
  if (code.length !== 1 || outputFiles.length !== 1) {
    throw new Error(`Build ${relative} as one JS module; use dedicated package resources for styles and images`)
  }
  const outputs = Object.values(metafile?.outputs ?? {})
  if (kind === 'standard' && !outputs.some(o => o.exports.includes('default'))) throw new Error('Standard UI must export a default view: ' + relative)
  if (runtime) {
    assertStandardImports(outputs)
    assertNoToolchainPath(Buffer.from(code[0].contents).toString('utf8'), runtime)
  }
  return Buffer.from(code[0].contents)
}

async function readAuthorPackageJson(directory: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function prepareStandardRuntime(directory: string, manifest: PluginManifest, entries: Map<string, Uint8Array>): Promise<StandardPreactRuntime | undefined> {
  if (!(manifest.contributes?.views ?? []).some(view => 'uiEntry' in view && !entries.has(view.uiEntry))) return undefined
  const validation = await validateAuthorPreactProject(directory, await readAuthorPackageJson(directory))
  if (!validation.ok) throw new StandardPreactError(validation.issue.code, validation.issue.message)
  return resolveStandardPreactRuntime(toolchainAnchor)
}

async function readManifestFile(path: string): Promise<string> {
  // Keep the validated handle through the read. Windows has no O_NOFOLLOW.
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await file.stat({bigint: true})
    const entry = await lstat(path, {bigint: true})
    if (!stat.isFile() || !entry.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size <= 0n || stat.size > LIMITS.manifest) {
      throw new Error('Invalid plugin project manifest file')
    }
    const bytes = Buffer.alloc(Number(stat.size) + 1)
    let used = 0
    while (used < bytes.length) {
      const {bytesRead} = await file.read(bytes, used, bytes.length - used, null)
      if (!bytesRead) break
      used += bytesRead
    }
    if (used !== Number(stat.size)) throw new Error('Plugin manifest changed during read')
    return bytes.toString('utf8', 0, used)
  } finally {
    await file.close()
  }
}

export async function readProjectManifest(directory: string): Promise<PluginManifest> {
  const manifest = validateManifest(JSON.parse(await readManifestFile(join(directory, 'manifest.json'))))
  // Check author input here, never when opening an already signed archive.
  const {views = [], commands = [], slots = []} = manifest.contributes ?? {}
  for (const {icon} of [...views, ...commands, ...slots]) {
    if (icon && typeof icon !== 'string' && icon.kind === 'host' && !contract.HOST_ICON_SLOTS.includes(icon.id)) {
      throw new contract.PluginError('invalid_argument', 'Unknown host icon slot: ' + icon.id, {field: 'contributes'})
    }
  }
  return manifest
}

export interface BuildOptions {
  version?: string
  write?: boolean
  output?: string
}

export interface ProjectBuild {
  manifest: PluginManifest
  bytes: Uint8Array
  sha256: string
  path: string
}

interface ExpandedLayout {
  entry: string
  document: unknown
}

function parseJsonBytes(bytes: Uint8Array | undefined): unknown {
  if (!bytes) return undefined
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    return undefined
  }
}

function collectReferencedWidgets(manifest: PluginManifest, layouts: readonly ExpandedLayout[], entries: ReadonlyMap<string, Uint8Array>): Map<string, unknown> {
  const widgetEntries = new Map<string, string>()
  for (const item of manifest.contributes?.widgets ?? []) {
    widgetEntries.set(`${manifest.id}/widgets/${item.id}`, item.entry)
  }
  const documents = new Map<string, unknown>()
  const queue: unknown[] = layouts.map(item => item.document)
  while (queue.length > 0) {
    const current = queue.shift()
    for (const ref of collectLayoutWidgetRefs(current)) {
      if (documents.has(ref)) continue
      const entryPath = widgetEntries.get(ref)
      if (!entryPath) continue
      const parsed = parseJsonBytes(entries.get(entryPath))
      if (parsed === undefined) continue
      documents.set(ref, parsed)
      queue.push(parsed)
    }
  }
  return documents
}

interface AssetBuildContext {
  directory: string
  viewTargets: string[]
  layoutEntries: ReadonlySet<string>
  entries: Map<string, Uint8Array>
}

const isJsFile = (name: string): boolean => entryExtensions.some(ext => name.endsWith(ext))

function addEntry(entries: Map<string, Uint8Array>, name: string, content: Uint8Array): void {
  if (entries.has(name)) throw new Error(`Multiple project sources produce ${name}`)
  entries.set(name, content)
}

async function readProjectAsset(directory: string, name: string, layoutEntries: ReadonlySet<string>): Promise<{content: Uint8Array; expanded?: ExpandedLayout}> {
  const raw = await readFile(join(directory, name))
  if (!layoutEntries.has(name) || !name.endsWith('.json')) {
    return {content: raw}
  }
  const expanded = expandLayoutJsonBytes(raw, name)
  if (expanded !== raw) {
    return {content: expanded, expanded: {entry: name, document: parseJsonBytes(expanded)}}
  }
  return {content: expanded}
}

async function collectProjectAssets(sourceFiles: readonly string[], context: AssetBuildContext): Promise<ExpandedLayout[]> {
  const expandedLayouts: ExpandedLayout[] = []
  for (const name of sourceFiles) {
    if (name.startsWith('code/')) continue
    if (name.startsWith('views/') && isJsFile(name)) {
      addEntry(context.entries, outputName(name), await bundle({directory: context.directory, relative: name, kind: 'webview', viewTargets: context.viewTargets}))
      continue
    }
    const asset = await readProjectAsset(context.directory, name, context.layoutEntries)
    if (asset.expanded) expandedLayouts.push(asset.expanded)
    addEntry(context.entries, name, asset.content)
  }
  return expandedLayouts
}

function validateExpandedLayouts(manifest: PluginManifest, expandedLayouts: readonly ExpandedLayout[], entries: ReadonlyMap<string, Uint8Array>): void {
  if (expandedLayouts.length === 0) return
  const documents = collectReferencedWidgets(manifest, expandedLayouts, entries)
  for (const layout of expandedLayouts) {
    assertFragmentInteractions(layout.document, {documents, source: layout.entry, pluginId: manifest.id})
  }
}

export async function buildProject(root: string, {version, write = true, output}: BuildOptions = {}): Promise<ProjectBuild> {
  const directory = resolve(root)
  const manifest = {...(await readProjectManifest(directory))}
  if (version !== undefined) manifest.version = version
  validateManifest(manifest)
  const sourceFiles = await projectFiles(directory)
  const viewTargets = [...new Set(manifest.platforms.map(platform => PLUGIN_VIEW_TARGETS[platform]))].sort()
  const entries = new Map<string, Uint8Array>([['manifest.json', Buffer.from(json(manifest))]])

  const standardRuntime = await prepareStandardRuntime(directory, manifest, entries)

  async function compile(entry: string, kind: 'logic' | 'standard') {
    const candidates = sourceFiles.filter(name => isJsFile(name) && outputName(name) === entry)
    if (candidates.length !== 1) throw new Error('Provide exactly one source file for ' + entry)
    addEntry(entries, entry, await bundle({directory, relative: candidates[0], kind, viewTargets, runtime: kind === 'standard' ? standardRuntime : undefined}))
  }
  if (manifest.entry) await compile(manifest.entry, 'logic')
  for (const view of manifest.contributes?.views ?? []) {
    if ('uiEntry' in view && !entries.has(view.uiEntry)) await compile(view.uiEntry, 'standard')
  }
  const layoutEntries = new Set((manifest.contributes?.layouts ?? []).map(item => item.entry))
  const expandedLayouts = await collectProjectAssets(sourceFiles, {directory, viewTargets, layoutEntries, entries})
  validateExpandedLayouts(manifest, expandedLayouts, entries)

  let bytes: Uint8Array
  try {
    bytes = buildPluginArchive(entries)
  } catch (error) {
    const failure = getVisualValidationFailure(error)
    if (failure) {
      throw enhanceVisualReferenceError(error, {
        category: failure.category,
        source: failure.entry,
        document: failure.document,
        ...(failure.surface ? {surface: failure.surface} : {})
      })
    }
    throw error
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const path = resolve(directory, output ?? join('.bilimusic', 'build', `${manifest.id}-${manifest.version}.bmplugin`))
  if (write) {
    await mkdir(dirname(path), {recursive: true})
    await writeFile(path, bytes)
  }
  return {manifest, bytes, sha256, path}
}

export async function validateProject(root: string): Promise<PluginManifest> {
  const {bytes} = await buildProject(root, {write: false})
  return readPluginArchive(bytes).manifest
}

export function testProject(directory: string): void {
  const env = {...process.env}
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--test'], {cwd: directory, env, stdio: 'inherit'})
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('Author project tests failed')
}
