import {deepStrictEqual, equal, ok, rejects} from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {runCli} from './dist/cli.mjs'
import * as core from './dist/index.js'
import {contract} from './dist/sdk-source.js'
import {compileVisualSources} from './dist/vite.mjs'

type ParityCase = {
  id: string
  manifest: Record<string, unknown>
  files: Record<string, unknown>
  expected: {accepted: boolean}
}
const fixture = JSON.parse(await readFile(new URL('../../tests/fixtures/m13-parity.json', import.meta.url), 'utf8')) as {
  cases: ParityCase[]
  archivePathCases?: ParityCase[]
}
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

test('core forwards the R49 option contract surface by reference', () => {
  for (const name of ['VISUAL_OPTIONS_MIN_APP', 'parseVisualPresetOptions', 'validateVisualDocument', 'visualDocumentMinimumApp'] as const) {
    equal(core[name], contract[name])
  }
  equal(core.VISUAL_OPTIONS_MIN_APP, '0.6.4')
  deepStrictEqual(core.parseVisualPresetOptions({options: []}), [])
})

test('CLI validate accepts and rejects every shared R49 package sample', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r49-tools-cli-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const originalLog = console.log
  console.log = () => {}
  try {
    for (const candidate of fixture.cases) {
      const directory = join(root, candidate.id)
      await writeProject(directory, candidate.manifest, candidate.files)
      const accepted = await runCli(['validate', directory]).then(
        () => true,
        () => false
      )
      equal(accepted, candidate.expected.accepted, `${candidate.id}: CLI validate expectation`)
    }
  } finally {
    console.log = originalLog
  }
})

test('Vite authoring validates option bindings across generated package documents', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r49-tools-vite-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const positive = fixture.cases.find(item => item.id === 'options-valid-and-basic-all-types')!
  const project = join(root, 'positive')
  await writeProject(project, positive.manifest, {})
  await linkSdk(project)
  const sources = ['src/layouts/player.ts', 'src/widgets/dial.ts', 'src/effects/glow.ts', 'src/presets/player.ts']
  for (const path of sources) {
    const category = path.split('/')[1]
    const id = path.split('/')[2].replace('.ts', '')
    const file = `${category}/${id}.json`
    const content = `export default ${JSON.stringify(positive.files[file])}\n`
    const target = join(project, path)
    await mkdir(dirname(target), {recursive: true})
    await writeFile(target, content)
  }
  const compiled = await compileVisualSources({root: project, sourceDir: 'src'})
  equal(compiled.length, 4)
  const invalid = join(root, 'invalid')
  await writeProject(invalid, positive.manifest, {})
  await linkSdk(invalid)
  for (const path of sources) {
    const category = path.split('/')[1]
    const id = path.split('/')[2].replace('.ts', '')
    const document = structuredClone(positive.files[`${category}/${id}.json`]) as Record<string, unknown>
    if (category === 'presets') {
      const options = document.options as Record<string, unknown>[]
      ;(options[0].bindings as Record<string, unknown>[])[0].param = 'missing'
    }
    const target = join(invalid, path)
    await mkdir(dirname(target), {recursive: true})
    await writeFile(target, `export default ${JSON.stringify(document)}\n`)
  }
  await rejects(() => compileVisualSources({root: invalid, sourceDir: 'src'}), /Unknown option target parameter/)
})

test('Vite authoring exposes the R49 option contract types', async () => {
  const declaration = await readFile(new URL('./dist/contract.d.ts', import.meta.url), 'utf8')
  ok(declaration.includes('VISUAL_OPTIONS_MIN_APP'))
  ok(declaration.includes('VisualOptionDeclaration'))
})

test('archive builder aligns com0/lpt0, >120-char segment, and nested .zip rules with shared parity fixture', () => {
  const cases = fixture.archivePathCases ?? []
  ok(cases.length >= 8)
  for (const candidate of cases) {
    const entries = new Map<string, Uint8Array>([['manifest.json', Buffer.from(JSON.stringify(candidate.manifest), 'utf8')]])
    for (const [path, content] of Object.entries(candidate.files)) {
      entries.set(path, Buffer.from(typeof content === 'string' ? content : JSON.stringify(content), 'utf8'))
    }
    let accepted = true
    try {
      const bytes = core.buildPluginArchive(entries)
      core.readPluginArchive(bytes)
    } catch {
      accepted = false
    }
    equal(accepted, candidate.expected.accepted, `${candidate.id}: archive build/read expectation`)
  }
})
