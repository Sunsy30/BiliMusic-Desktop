import {deepStrictEqual, equal, match, ok, rejects} from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {readPluginArchive} from './dist/archive.js'
import {runCli} from './dist/cli.mjs'
import * as core from './dist/index.js'
import {startVisualPreview} from './dist/preview.mjs'
import {buildProject} from './dist/project.mjs'
import {contract} from './dist/sdk-source.js'
import {compileVisualSources} from './dist/vite.mjs'

type ParityCase = {
  id: string
  description: string
  manifest: Record<string, unknown>
  files: Record<string, unknown>
  archive?: {drop?: string[]; tamperByte?: boolean}
  expected: {accepted: boolean}
}

type LayoutNode = {
  type?: string
  id?: string
  ref?: string
  hidden?: boolean
  children?: LayoutNode[]
}

type PreviewDocumentPayload = {
  document?: unknown
  expandedDocument?: unknown
  layout?: {kind?: string; base?: string; adjustments?: string[]}
  error?: {code?: string; message?: string; field?: string}
  budget?: {metrics: Record<string, {used: number}>}
}

const fixture = JSON.parse(await readFile(new URL('../../tests/fixtures/m12-parity.json', import.meta.url), 'utf8')) as {cases: ParityCase[]}
const sdkRoot = fileURLToPath(new URL('../plugin-sdk', import.meta.url))

async function writeProject(directory: string, manifest: unknown, files: Record<string, unknown>): Promise<void> {
  await mkdir(directory, {recursive: true})
  await writeFile(join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  for (const [path, content] of Object.entries(files)) {
    const target = join(directory, path)
    await mkdir(dirname(target), {recursive: true})
    await writeFile(target, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`)
  }
}

function linkSdk(directory: string): Promise<void> {
  const scope = join(directory, 'node_modules/@bilimusic')
  return mkdir(scope, {recursive: true}).then(() => symlink(sdkRoot, join(scope, 'plugin-sdk'), 'dir'))
}

function collectLayoutNodes(value: unknown, nodes: LayoutNode[] = []): LayoutNode[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return nodes
  const node = value as LayoutNode
  nodes.push(node)
  if (Array.isArray(node.children)) for (const child of node.children) collectLayoutNodes(child, nodes)
  return nodes
}

function layoutRoot(document: unknown): LayoutNode | undefined {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return undefined
  const root = (document as {root?: unknown}).root
  return root && typeof root === 'object' && !Array.isArray(root) ? (root as LayoutNode) : undefined
}

function layoutTree(document: unknown): LayoutNode[] {
  const root = layoutRoot(document)
  return root ? collectLayoutNodes(root) : []
}

test('core forwards the shared R47 visual version and host-control helpers by reference', async () => {
  for (const name of ['VISUAL_MIN_APP', 'VISUAL_LAYOUT_DERIVATION_MIN_APP', 'isVisualHostControl', 'visualDocumentMinimumApp', 'visualVersionAtLeast'] as const) {
    equal(core[name], contract[name])
  }
  equal(core.VISUAL_MIN_APP, '0.6.0')
  equal(core.VISUAL_LAYOUT_DERIVATION_MIN_APP, '0.6.3')
  equal(core.visualDocumentMinimumApp('layouts', {base: 'builtin/player@1'}), '0.6.3')
  equal(core.visualDocumentMinimumApp('layouts', {schema: 1, surface: 'player', root: {type: 'column'}}), '0.6.0')
  equal(core.visualVersionAtLeast('0.6.3', '0.6.3'), true)
  equal(core.visualVersionAtLeast('0.6.2', '0.6.3'), false)
  equal(core.isVisualHostControl('playPause'), true)
  equal(core.isVisualHostControl('teleport'), false)
  const declaration = await readFile(new URL('./dist/contract.d.ts', import.meta.url), 'utf8')
  match(declaration, /VISUAL_LAYOUT_DERIVATION_MIN_APP/)
  match(declaration, /visualDocumentMinimumApp/)
  match(declaration, /VisualBuiltinLayoutRecord/)
})

test('CLI validate accepts and rejects every shared R47 package sample', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r47-tools-cli-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const originalLog = console.log
  console.log = () => {}
  try {
    for (const candidate of fixture.cases) {
      // These two archive-only samples cannot be represented as a single
      // source directory on case-insensitive filesystems; the archive reader
      // tests cover them directly.
      if (candidate.id === 'archive-rejected-tampered-byte' || candidate.id === 'archive-rejected-case-insensitive-duplicate') continue
      const directory = join(root, candidate.id)
      await writeProject(directory, candidate.manifest, candidate.files)
      if (candidate.expected.accepted) {
        await doesNotThrowAsync(() => runCli(['validate', directory]), candidate.id)
        const built = await buildProject(directory, {write: false})
        const archive = readPluginArchive(built.bytes)
        equal(archive.manifest.id, candidate.manifest.id, `${candidate.id}: archive manifest`)
      } else {
        const accepted = await runCli(['validate', directory]).then(
          () => true,
          () => false
        )
        equal(accepted, false, `${candidate.id}: CLI must reject the sample`)
      }
    }
  } finally {
    console.log = originalLog
  }
})

async function doesNotThrowAsync(action: () => Promise<void>, label: string): Promise<void> {
  try {
    await action()
  } catch (error) {
    throw new Error(`${label}: CLI validate rejected a valid sample: ${error instanceof Error ? error.message : String(error)}`)
  }
}

test('Vite authoring validates derived layouts with the shared 0.6.3 gate and keeps 0.6.0 authors compatible', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r47-tools-vite-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const derivedManifest = {
    format: 'bmplugin/1',
    id: 'r47-tools.derived',
    version: '1.0.0',
    hostApiVersion: 2,
    minAppVersion: '0.6.3',
    platforms: ['macos', 'windows', 'linux', 'ios', 'android', 'harmony'],
    entry: null,
    permissions: [],
    dependencies: [{id: 'studio.split', range: '>=1.0.0'}],
    contributes: {layouts: [{id: 'player', title: '局部替换播放页', entry: 'layouts/player.json'}]}
  }
  const derivedSource = `import {defineLayout} from '@bilimusic/plugin-sdk/visual'

export default defineLayout({
  schema: 1,
  surface: 'player',
  base: 'builtin/player@1',
  adjustments: [
    {
      op: 'replace',
      region: 'player.accessory',
      node: {
        type: 'region',
        id: 'player.accessory',
        accept: 'widget',
        optional: true,
        children: [{type: 'component', ref: 'studio.split/widgets/dial'}]
      }
    },
    {op: 'hide', region: 'player.lyrics_toggle'},
    {op: 'move', region: 'player.favorite', before: 'player.back'},
    {op: 'remove', region: 'player.queue'}
  ],
  capabilities: ['visual.layout']
})
`
  const derivedProject = join(root, 'derived')
  await writeProject(derivedProject, derivedManifest, {})
  await linkSdk(derivedProject)
  await mkdir(join(derivedProject, 'src/layouts'), {recursive: true})
  await writeFile(join(derivedProject, 'src/layouts/player.ts'), derivedSource)
  const compiled = await compileVisualSources({root: derivedProject, sourceDir: 'src'})
  equal(compiled.length, 1)
  equal(compiled[0].category, 'layouts')
  const document = JSON.parse(await readFile(join(derivedProject, 'layouts/player.json'), 'utf8'))
  equal(document.base, 'builtin/player@1')
  deepStrictEqual(
    document.adjustments.map((item: {op: string}) => item.op),
    ['replace', 'hide', 'move', 'remove']
  )
  const built = await buildProject(derivedProject, {write: false})
  const archive = readPluginArchive(built.bytes)
  ok(archive.files.has('layouts/player.json'))
  equal(archive.manifest.minAppVersion, '0.6.3')

  await writeFile(join(derivedProject, 'manifest.json'), `${JSON.stringify({...derivedManifest, minAppVersion: '0.6.2'}, null, 2)}\n`)
  await rejects(compileVisualSources({root: derivedProject, sourceDir: 'src'}), /0\.6\.3|minAppVersion/)

  const legacyProject = join(root, 'legacy')
  const legacyManifest = {
    format: 'bmplugin/1',
    id: 'r47-tools.legacy',
    version: '1.0.0',
    hostApiVersion: 2,
    minAppVersion: '0.6.0',
    platforms: ['macos'],
    entry: null,
    permissions: [],
    contributes: {
      effects: [{id: 'focus', title: '旧作者动效', entry: 'effects/focus.json'}],
      layouts: [{id: 'full', title: '旧作者完整布局', entry: 'layouts/full.json'}]
    }
  }
  await writeProject(legacyProject, legacyManifest, {})
  await linkSdk(legacyProject)
  await mkdir(join(legacyProject, 'src/effects'), {recursive: true})
  await mkdir(join(legacyProject, 'src/layouts'), {recursive: true})
  await writeFile(
    join(legacyProject, 'src/effects/focus.ts'),
    `export default {
  schema: 1,
  match: {role: 'text.line'},
  driver: 'lyrics.line',
  capabilities: ['visual.keyframes', 'text.measure'],
  platforms: ['macos'],
  tracks: [{target: 'text.line', property: 'opacity', keys: [[0, 0.2], [1, 1]]}]
}
`
  )
  await writeFile(
    join(legacyProject, 'src/layouts/full.ts'),
    `export default {
  schema: 1,
  surface: 'player',
  capabilities: ['visual.layout'],
  platforms: ['macos'],
  root: {
    type: 'column',
    children: [
      {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause'}
    ]
  }
}
`
  )
  const legacyCompiled = await compileVisualSources({root: legacyProject, sourceDir: 'src'})
  equal(legacyCompiled.length, 2)
  const legacyBuilt = await buildProject(legacyProject, {write: false})
  const legacyArchive = readPluginArchive(legacyBuilt.bytes)
  equal(legacyArchive.manifest.minAppVersion, '0.6.0')
})

test('preview expands derived layouts through shared rules and exposes the real local replacement', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r47-tools-preview-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const manifest = {
    format: 'bmplugin/1',
    id: 'r47-tools.preview',
    version: '1.0.0',
    hostApiVersion: 2,
    minAppVersion: '0.6.3',
    platforms: ['macos', 'windows', 'linux', 'ios', 'android', 'harmony'],
    entry: null,
    permissions: [],
    dependencies: [{id: 'studio.split', range: '>=1.0.0'}],
    contributes: {layouts: [{id: 'player', title: '派生播放页', entry: 'layouts/player.json'}]}
  }
  const layout = {
    schema: 1,
    surface: 'player',
    base: 'builtin/player@1',
    adjustments: [
      {
        op: 'replace',
        region: 'player.accessory',
        node: {
          type: 'region',
          id: 'player.accessory',
          accept: 'widget',
          optional: true,
          children: [{type: 'component', ref: 'studio.split/widgets/dial'}]
        }
      },
      {op: 'hide', region: 'player.lyrics_toggle'},
      {op: 'move', region: 'player.favorite', before: 'player.back'},
      {op: 'remove', region: 'player.queue'}
    ],
    capabilities: ['visual.layout']
  }
  const directory = join(root, 'derived')
  await writeProject(directory, manifest, {'layouts/player.json': layout})
  const session = await startVisualPreview(directory, {port: 0})
  t.after(() => session.close())
  const page = await (await fetch(`${session.url}/`)).text()
  match(page, /id="layout-preview-shell"/)
  const response = await fetch(`${session.url}/api/document?reference=${encodeURIComponent('r47-tools.preview/layouts/player')}`)
  equal(response.status, 200)
  const payload = (await response.json()) as PreviewDocumentPayload
  equal(payload.error, undefined)
  deepStrictEqual(payload.layout, {kind: 'derived', base: 'builtin/player@1', adjustments: ['replace', 'hide', 'move', 'remove']})
  ok(payload.budget && payload.budget.metrics.layoutNodes.used > 0)
  const nodes = layoutTree(payload.expandedDocument)
  const accessory = nodes.find(node => node.type === 'region' && node.id === 'player.accessory')
  const dial = nodes.find(node => node.type === 'component' && node.ref === 'studio.split/widgets/dial')
  ok(accessory, 'expanded layout keeps player.accessory')
  ok(dial, 'expanded layout contains the replacement component')
  ok(accessory.children?.includes(dial), 'replacement component lives inside player.accessory')
  equal(
    nodes.find(node => node.id === 'player.queue'),
    undefined,
    'removed region is absent from the expanded layout'
  )
  equal(nodes.find(node => node.id === 'player.lyrics_toggle')?.hidden, true, 'hidden region is marked hidden in the expanded layout')
  const favoriteIndex = nodes.findIndex(node => node.id === 'player.favorite')
  const backIndex = nodes.findIndex(node => node.id === 'player.back')
  ok(favoriteIndex >= 0 && backIndex >= 0 && favoriteIndex < backIndex, 'move adjustment is applied to the expanded tree')

  const oldDirectory = join(root, 'old-version')
  await writeProject(oldDirectory, {...manifest, minAppVersion: '0.6.2'}, {'layouts/player.json': layout})
  const oldSession = await startVisualPreview(oldDirectory, {port: 0})
  t.after(() => oldSession.close())
  const oldPayload = (await (await fetch(`${oldSession.url}/api/document?reference=${encodeURIComponent('r47-tools.preview/layouts/player')}`)).json()) as PreviewDocumentPayload
  equal(oldPayload.error?.field, 'minAppVersion')
  match(oldPayload.error?.message ?? '', /0\.6\.3/)
  equal(oldPayload.expandedDocument, undefined)

  const legacyDirectory = join(root, 'legacy')
  const legacyManifest = {
    format: 'bmplugin/1',
    id: 'r47-tools.legacy-preview',
    version: '1.0.0',
    hostApiVersion: 2,
    minAppVersion: '0.6.0',
    platforms: ['macos'],
    entry: null,
    permissions: [],
    contributes: {layouts: [{id: 'full', title: '旧作者完整布局', entry: 'layouts/full.json'}]}
  }
  const legacyLayout = {
    schema: 1,
    surface: 'player',
    capabilities: ['visual.layout'],
    platforms: ['macos'],
    root: {
      type: 'column',
      children: [{type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause'}]
    }
  }
  await writeProject(legacyDirectory, legacyManifest, {'layouts/full.json': legacyLayout})
  const legacySession = await startVisualPreview(legacyDirectory, {port: 0})
  t.after(() => legacySession.close())
  const legacyPayload = (await (await fetch(`${legacySession.url}/api/document?reference=${encodeURIComponent('r47-tools.legacy-preview/layouts/full')}`)).json()) as PreviewDocumentPayload
  equal(legacyPayload.error, undefined)
  deepStrictEqual(legacyPayload.layout, {kind: 'full'})
  deepStrictEqual(legacyPayload.expandedDocument, legacyLayout)
})

test('preview layout surface wraps flows, keeps controls readable, and exposes a keyboard-focusable scroll region', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r47-tools-preview-ui-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const manifest = {
    format: 'bmplugin/1',
    id: 'r47-tools.preview-ui',
    version: '1.0.0',
    hostApiVersion: 2,
    minAppVersion: '0.6.3',
    platforms: ['macos', 'windows', 'linux', 'ios', 'android', 'harmony'],
    entry: null,
    permissions: [],
    contributes: {layouts: [{id: 'player', title: '预览布局', entry: 'layouts/player.json'}]}
  }
  const layout = {
    schema: 1,
    surface: 'player',
    capabilities: ['visual.layout'],
    root: {
      type: 'row',
      id: 'r47.preview-ui-row',
      children: [
        {type: 'region', id: 'player.mode', accept: 'control'},
        {type: 'region', id: 'player.transport', accept: 'control', requiredAction: 'playPause'},
        {type: 'region', id: 'player.queue', accept: 'control'}
      ]
    }
  }
  const directory = join(root, 'preview-ui')
  await writeProject(directory, manifest, {'layouts/player.json': layout})
  const session = await startVisualPreview(directory, {port: 0})
  t.after(() => session.close())
  const page = await (await fetch(`${session.url}/`)).text()
  match(page, /id="layout-preview"[^>]*tabindex="0"/)
  match(page, /id="layout-preview"[^>]*role="region"/)
  match(page, /id="layout-preview"[^>]*aria-label="布局展开预览内容"/)
  const css = await (await fetch(`${session.url}/preview.css`)).text()
  match(css, /\.layout-preview-row\s*\{[^}]*flex-wrap:\s*wrap/)
  match(css, /\.layout-preview-node\s*\{[^}]*max-width:\s*100%/)
  match(css, /\.layout-preview-control\s*\{[^}]*white-space:\s*normal/)
  match(css, /\.layout-preview-control\s*\{[^}]*overflow-wrap:\s*anywhere/)
  match(css, /\.layout-replace-badge\s*\{[^}]*position:\s*static/)
  equal(/\.layout-replace-badge\s*\{[^}]*position:\s*absolute/.test(css), false)
})
