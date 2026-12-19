import {existsSync} from 'node:fs'
import {cp, mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {compileFunction} from 'node:vm'
import {build} from 'esbuild'
import {afterAll, expect, test} from 'vitest'
import {analyzeVisualBudget} from '../packages/plugin-sdk/authoring.mjs'
import {expandVisualLayoutDocument, validateVisualDocument} from '../packages/plugin-sdk/contract.mjs'
import type {PluginManifest} from '../packages/plugin-sdk/sdk.mjs'
import type {VisualManifest} from '../src/features/visual/rules'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
type VisualHost = typeof import('../src/features/visual/index')
type PluginToolsArchive = {
  readPluginArchive(input: Uint8Array): {manifest: PluginManifest; files: Map<string, Uint8Array>}
}
type PluginToolsProject = {
  validateProject(root: string): Promise<PluginManifest>
  buildProject(root: string, options?: {write?: boolean}): Promise<{bytes: Uint8Array; sha256: string}>
}
type PluginToolsVite = {
  compileVisualSources(options: {root: string; sourceDir: string}): Promise<{category: string; output: string}[]>
}
const toolsDist = join(repoRoot, 'packages/plugin-tools/dist')
const toolFiles = ['archive.js', 'project.mjs', 'vite.mjs']
const toolsDistReady = toolFiles.every(file => existsSync(join(toolsDist, file)))
let temporaryToolsDist: string | undefined

const compileToolsToTemporaryDirectory = async (): Promise<string> => {
  const directory = await mkdtemp(join(repoRoot, 'packages/.r40-plugin-tools-'))
  temporaryToolsDist = directory
  const output = join(directory, 'dist')
  const sourceRoot = join(repoRoot, 'packages/plugin-tools')
  await mkdir(output, {recursive: true})
  await cp(join(sourceRoot, 'package.json'), join(directory, 'package.json'))
  await build({
    absWorkingDir: sourceRoot,
    entryPoints: ['core/archive.ts', 'core/sdk-source.ts', 'core/standard-preact.ts', 'core/visual-graph.ts'],
    outdir: output,
    outbase: join(sourceRoot, 'core'),
    bundle: false,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    logLevel: 'silent'
  })
  await build({
    absWorkingDir: sourceRoot,
    entryPoints: ['src/project.mts', 'src/vite.mts'],
    outdir: output,
    outbase: join(sourceRoot, 'src'),
    outExtension: {'.js': '.mjs'},
    bundle: false,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    logLevel: 'silent'
  })
  return output
}

let toolsPromise: Promise<{archive: PluginToolsArchive; project: PluginToolsProject; vite: PluginToolsVite}> | undefined
const loadTools = () => {
  toolsPromise ??= (async () => {
    const directory = toolsDistReady ? toolsDist : await compileToolsToTemporaryDirectory()
    const loadTool = async <T>(file: string): Promise<T> => (await import(/* @vite-ignore */ pathToFileURL(join(directory, file)).href)) as T
    const [archive, project, vite] = await Promise.all([loadTool<PluginToolsArchive>('archive.js'), loadTool<PluginToolsProject>('project.mjs'), loadTool<PluginToolsVite>('vite.mjs')])
    return {archive, project, vite}
  })()
  return toolsPromise
}

afterAll(async () => {
  if (temporaryToolsDist) await rm(temporaryToolsDist, {recursive: true, force: true})
})

const bundle = await build({
  stdin: {
    contents: "export * as visual from './src/features/visual/index'",
    resolveDir: repoRoot
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
  plugins: [
    {
      name: 'r40-derived-tauri',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri-core', namespace: 'r40'}))
        builder.onLoad({filter: /.*/, namespace: 'r40'}, () => ({contents: 'export const isTauri=()=>false;export const invoke=async()=>null;', loader: 'js'}))
      }
    }
  ]
})
const bundled: {exports: {visual?: VisualHost}} = {exports: {}}
compileFunction(bundle.outputFiles[0].text, ['require', 'module', 'exports'])(require, bundled, bundled.exports)
if (!bundled.exports.visual) throw new Error('visual host bundle did not export visual')
const api = {visual: bundled.exports.visual}

const authorRoot = fileURLToPath(new URL('../plugins/visual-r34/authors/thirdparty.derived', import.meta.url))
const readJson = async <T = unknown>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T

test('a third-party derived package compiles, packs, validates and loads with published base metadata', async () => {
  const {archive: archiveTool, project} = await loadTools()
  const manifest = await project.validateProject(authorRoot)
  const built = await project.buildProject(authorRoot, {write: false})
  const archive = archiveTool.readPluginArchive(built.bytes)
  expect(archive.manifest.id).toBe('thirdparty.derived')
  const source = archive.files.get('layouts/player.json')
  expect(source).toBeTruthy()
  if (!source) throw new Error('derived package is missing layouts/player.json')
  const document = JSON.parse(Buffer.from(source).toString('utf8'))
  expect(document.base).toBe('builtin/player@1')
  expect(validateVisualDocument(manifest, 'layouts', document)).toEqual(document)

  const expanded = expandVisualLayoutDocument(document, {manifestPlatforms: manifest.platforms})
  expect(expanded.ok).toBe(true)
  if (!expanded.ok) throw new Error(`derived layout failed to expand: ${expanded.reason}`)
  expect(expanded.document.platforms).toEqual(['macos', 'windows', 'linux', 'ios', 'android', 'harmony'])
  expect(expanded.document.adjustments).toBeUndefined()
  expect(expanded.document.base).toBeUndefined()
  expect(JSON.stringify(expanded.document.root)).toMatch(/studio\.split\/widgets\/dial/)
  expect(JSON.stringify(expanded.document.root)).toMatch(/player\.favorite/)
  expect(JSON.stringify(expanded.document.root)).not.toMatch(/player\.queue/)
  expect(analyzeVisualBudget(document, 'layouts').metrics.layoutNodes.used).toBeGreaterThan(0)

  const studioManifest = await readJson<VisualManifest>(join(repoRoot, 'plugins/visual/studio.split/manifest.json'))
  const studioWidget = await readJson<Record<string, unknown>>(join(repoRoot, 'plugins/visual/studio.split/widgets/dial.json'))
  const extensions = [
    {manifest, grants: [], digest: built.sha256},
    {manifest: studioManifest, grants: [{name: 'player.control'}], digest: 'studio-digest'}
  ]
  const documents = new Map([
    ['thirdparty.derived/layouts/player', {digest: built.sha256, document}],
    ['studio.split/widgets/dial', {digest: 'studio-digest', document: studioWidget}]
  ])
  const intents = api.visual.normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {'layout:player': {kind: 'plugin', ref: 'thirdparty.derived/layouts/player'}}})
  const context = {platform: 'macos', device: 'desktop'}
  const snapshot = api.visual.resolveVisualSelection({intents, extensions, documents, context})
  expect(snapshot.byTarget['layout:player'].kind).toBe('plugin')
  expect(snapshot.byTarget['layout:player'].reference).toBe('thirdparty.derived/layouts/player')
  expect(snapshot.byTarget['layout:player'].base?.reference).toBe('builtin/player@1')
  expect(JSON.stringify(snapshot.byTarget['layout:player'].document?.root)).toMatch(/studio\.split\/widgets\/dial/)
  const resolved = api.visual.resolveVisualSurfaceLayout(snapshot, undefined, 'player')
  expect(resolved?.origin).toBe('selection')
  expect(resolved?.layoutRef).toBe('thirdparty.derived/layouts/player')
  expect(resolved?.base?.reference).toBe('builtin/player@1')

  const noDependency = api.visual.resolveVisualSelection({
    intents,
    extensions: [{manifest: {...manifest, dependencies: []}, grants: [], digest: built.sha256}, extensions[1]],
    documents,
    context
  })
  expect(noDependency.byTarget['layout:player'].kind).toBe('builtin')
  expect(['invalid_document', 'reference_denied']).toContain(noDependency.byTarget['layout:player'].reason)

  const platformLimited = api.visual.resolveVisualSelection({
    intents,
    extensions: [{manifest: {...manifest, dependencies: [{id: 'studio.split', range: '>=1.0.0', platforms: ['windows']}]}, grants: [], digest: built.sha256}, extensions[1]],
    documents,
    context
  })
  expect(platformLimited.byTarget['layout:player'].kind).toBe('builtin')
  expect(platformLimited.byTarget['layout:player'].reason).toBe('reference_denied')
})

test('Vite authoring compiles a derived TypeScript layout through the published SDK helper', async () => {
  const {archive: archiveTool, project, vite} = await loadTools()
  const directory = await mkdtemp(join(tmpdir(), 'r40-derived-author-'))
  try {
    await mkdir(join(directory, 'src/layouts'), {recursive: true})
    await mkdir(join(directory, 'node_modules/@bilimusic'), {recursive: true})
    await cp(join(repoRoot, 'packages/plugin-sdk'), join(directory, 'node_modules/@bilimusic/plugin-sdk'), {recursive: true})
    await writeFile(join(directory, 'manifest.json'), await readFile(join(authorRoot, 'manifest.json')))
    await writeFile(join(directory, 'src/layouts/player.ts'), await readFile(join(authorRoot, 'src/layouts/player.ts')))
    const compiled = await vite.compileVisualSources({root: directory, sourceDir: 'src'})
    expect(compiled).toHaveLength(1)
    expect(compiled[0].category).toBe('layouts')
    const document = await readJson<{base?: unknown; adjustments: {op: string}[]}>(join(directory, 'layouts/player.json'))
    expect(document.base).toBe('builtin/player@1')
    expect(document.adjustments.map(item => item.op)).toEqual(['replace', 'hide', 'move', 'remove'])
    const built = await project.buildProject(directory, {write: false})
    const archive = archiveTool.readPluginArchive(built.bytes)
    expect(archive.files.has('layouts/player.json')).toBe(true)
    expect(validateVisualDocument(archive.manifest, 'layouts', document)).toEqual(document)
  } finally {
    await rm(directory, {recursive: true, force: true})
  }
})
