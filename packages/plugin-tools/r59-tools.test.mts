import {deepStrictEqual, equal, ok, rejects} from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {initializeProject, runCli} from './dist/cli.mjs'
import {startVisualPreview} from './dist/preview.mjs'
import {buildProject, validateProject} from './dist/project.mjs'
import {contract} from './dist/sdk-source.js'
import {validateResolvedVisualDocument} from './dist/visual-documents.mjs'
import {enhanceVisualReferenceError, formatSafeVisualReference, readFieldPath} from './dist/visual-reference-diagnostics.mjs'

const cliEntry = fileURLToPath(new URL('./dist/cli.mjs', import.meta.url))

async function captureConsoleLog(task: () => Promise<void>): Promise<string> {
  const original = console.log
  const lines: string[] = []
  console.log = (...args: unknown[]) => {
    lines.push(args.map(arg => String(arg)).join(' '))
  }
  try {
    await task()
  } finally {
    console.log = original
  }
  return lines.join('\n')
}

test('CLI help lists components command and player-layout templates', async () => {
  const output = await captureConsoleLog(() => runCli(['--help']))
  ok(output.includes('components [text] [--surface surface] [--json]'))
  ok(output.includes('player-layout'))
  ok(output.includes('compact-player-layout'))
})

test('CLI components renders human-readable and JSON catalog output', async () => {
  const textOutput = await captureConsoleLog(() => runCli(['components', 'playPause', '--surface', 'player']))
  ok(textOutput.includes('[控件 / 可引用] playPause'))
  ok(textOutput.includes('host/controls/playPause'))
  ok(textOutput.includes('主题部件:'))
  ok(textOutput.includes('布局部件:'))
  ok(textOutput.includes('状态:'))
  ok(textOutput.includes('降级:'))

  const regionOutput = await captureConsoleLog(() => runCli(['components', 'slot:lyrics', '--surface', 'player']))
  ok(regionOutput.includes('[仅区域 / 宿主受控]'))
  ok(regionOutput.includes('无（仅区域'))

  const jsonOutput = await captureConsoleLog(() => runCli(['components', 'playPause', '--surface', 'player', '--json']))
  const parsed = JSON.parse(jsonOutput) as Array<{id: string; reference: string | null; layoutParts: string[]; themeParts: string[]; fallback: string}>
  ok(parsed.length >= 1)
  const playPause = parsed.find(entry => entry.id === 'playPause')
  ok(playPause)
  equal(playPause.reference, 'host/controls/playPause')
  ok(Array.isArray(playPause.layoutParts))
  ok(Array.isArray(playPause.themeParts))
  ok(playPause.fallback.length > 0)
})

test('CLI components reports location and suggestions for missing references', async () => {
  await rejects(() => runCli(['components', 'host/controls/playpaus', '--surface', 'player']), /text="host\/controls\/playpaus".*surface="player".*host\/controls\/playPause/)
  await rejects(() => runCli(['components', '--surface', 'nonexistent-surface']), /surface="nonexistent-surface".*可用 surface/)
})

test('player-layout init validates builtin platforms, minimum app version, and empty directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r59-player-layout-guard-'))
  t.after(() => rm(root, {recursive: true, force: true}))

  await rejects(() => initializeProject(join(root, 'with-car'), {id: 'author.car-player', template: 'player-layout', platforms: ['macos', 'car']}), /car/)
  await rejects(() => initializeProject(join(root, 'old-app'), {id: 'author.old-player', template: 'player-layout', minAppVersion: '0.6.3'}), /0\.6\.4/)

  const nonEmpty = join(root, 'non-empty')
  await initializeProject(nonEmpty, {id: 'author.first', template: 'player-layout'})
  await writeFile(join(nonEmpty, 'extra.txt'), 'keep')
  await rejects(() => initializeProject(nonEmpty, {id: 'author.second', template: 'player-layout'}), /empty project directory/)
})

test('player-layout template passes init, validate, build, and preview', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r59-player-layout-e2e-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const projectDir = join(root, 'demo-player')
  const pluginId = 'author.demo-player'
  const expectedPlatforms = [...contract.getVisualBuiltinLayout('player', 1)!.platforms]

  await captureConsoleLog(() => runCli(['init', projectDir, '--id', pluginId, '--template', 'player-layout']))

  const manifest = JSON.parse(await readFile(join(projectDir, 'manifest.json'), 'utf8'))
  equal(manifest.id, pluginId)
  equal(manifest.format, 'bmplugin/1')
  equal(manifest.hostApiVersion, 2)
  equal(manifest.entry, null)
  deepStrictEqual(manifest.permissions, [])
  deepStrictEqual(manifest.platforms, expectedPlatforms)
  equal(manifest.platforms.includes('car'), false)
  equal(manifest.minAppVersion, '0.6.4')
  equal(manifest.contributes.layouts[0].id, 'player')
  equal(manifest.contributes.presets[0].id, 'player')

  const layout = JSON.parse(await readFile(join(projectDir, 'layouts/player.json'), 'utf8'))
  equal(layout.schema, 1)
  equal(layout.surface, 'player')
  equal(layout.base, 'builtin/player@1')
  deepStrictEqual(layout.adjustments, [])
  deepStrictEqual(layout.capabilities, ['visual.layout'])

  const preset = JSON.parse(await readFile(join(projectDir, 'presets/player.json'), 'utf8'))
  equal(preset.layout, `${pluginId}/layouts/player`)
  equal(preset.options[0].type, 'color')
  deepStrictEqual(preset.options[0].bindings[0], {
    type: 'style',
    target: 'layout:player',
    instancePath: 'player.page',
    contributionRef: `${pluginId}/layouts/player`,
    part: 'playPause',
    property: 'background'
  })

  const validateOutput = await captureConsoleLog(() => runCli(['validate', projectDir]))
  ok(validateOutput.includes(`${pluginId} 1.0.0 valid`))

  const buildOutput = await captureConsoleLog(() => runCli(['build', projectDir]))
  const built = JSON.parse(buildOutput) as {path: string; sha256: string}
  ok(built.path.endsWith('.bmplugin'))
  ok(built.sha256.length > 0)

  const preview = await startVisualPreview(projectDir, {port: 0})
  try {
    ok(preview.url.startsWith('http://127.0.0.1:'))
    const reference = `${pluginId}/layouts/player`
    const response = await fetch(`${preview.url}/api/document?reference=${encodeURIComponent(reference)}`)
    equal(response.status, 200)
    const doc = (await response.json()) as {error?: unknown; layout?: {kind: string; base?: string}}
    equal(doc.error, undefined)
    equal(doc.layout?.kind, 'derived')
    equal(doc.layout?.base, 'builtin/player@1')
  } finally {
    await preview.close()
  }
})

test('compact-player-layout init validates builtin platforms and minimum app version', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r59-compact-player-guard-'))
  t.after(() => rm(root, {recursive: true, force: true}))

  await rejects(() => initializeProject(join(root, 'with-macos'), {id: 'author.desktop-compact', template: 'compact-player-layout', platforms: ['ios', 'macos']}), /macos/)
  await rejects(() => initializeProject(join(root, 'with-car'), {id: 'author.car-compact', template: 'compact-player-layout', platforms: ['android', 'car']}), /car/)
  await rejects(() => initializeProject(join(root, 'old-app'), {id: 'author.old-compact', template: 'compact-player-layout', minAppVersion: '0.6.3'}), /0\.6\.4/)
})

test('compact-player-layout template passes init, validate, and build', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r59-compact-player-e2e-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const projectDir = join(root, 'demo-compact-player')
  const pluginId = 'author.demo-compact-player'
  const expectedPlatforms = [...contract.getVisualBuiltinLayout('compact-player', 1)!.platforms]

  await captureConsoleLog(() => runCli(['init', projectDir, '--id', pluginId, '--template', 'compact-player-layout']))

  const manifest = JSON.parse(await readFile(join(projectDir, 'manifest.json'), 'utf8'))
  equal(manifest.id, pluginId)
  equal(manifest.format, 'bmplugin/1')
  equal(manifest.hostApiVersion, 2)
  equal(manifest.entry, null)
  deepStrictEqual(manifest.permissions, [])
  deepStrictEqual(manifest.platforms, expectedPlatforms)
  deepStrictEqual(manifest.platforms, ['ios', 'android', 'harmony'])
  equal(manifest.minAppVersion, '0.6.4')
  equal(manifest.contributes.layouts[0].id, 'player')
  equal(manifest.contributes.layouts[0].entry, 'layouts/player.json')
  equal(manifest.contributes.presets[0].id, 'player')
  equal(manifest.contributes.presets[0].entry, 'presets/player.json')

  const layout = JSON.parse(await readFile(join(projectDir, 'layouts/player.json'), 'utf8'))
  equal(layout.schema, 1)
  equal(layout.surface, 'compact-player')
  equal(layout.base, 'builtin/compact-player@1')
  deepStrictEqual(layout.adjustments, [])
  deepStrictEqual(layout.platforms, expectedPlatforms)
  deepStrictEqual(layout.capabilities, ['visual.layout'])

  const preset = JSON.parse(await readFile(join(projectDir, 'presets/player.json'), 'utf8'))
  equal(preset.layout, `${pluginId}/layouts/player`)
  deepStrictEqual(preset.platforms, expectedPlatforms)
  equal(preset.options[0].type, 'color')
  deepStrictEqual(preset.options[0].bindings[0], {
    type: 'style',
    target: 'layout:compact-player',
    instancePath: 'player.page',
    contributionRef: `${pluginId}/layouts/player`,
    part: 'playPause',
    property: 'background'
  })

  const validateOutput = await captureConsoleLog(() => runCli(['validate', projectDir]))
  ok(validateOutput.includes(`${pluginId} 1.0.0 valid`))

  const buildOutput = await captureConsoleLog(() => runCli(['build', projectDir]))
  const built = JSON.parse(buildOutput) as {path: string; sha256: string}
  ok(built.path.endsWith('.bmplugin'))
  ok(built.sha256.length > 0)
})

function runCliSubprocess(args: string[]): {status: number | null; stderr: string; stdout: string} {
  const result = spawnSync(process.execPath, [cliEntry, ...args], {encoding: 'utf8'})
  return {status: result.status, stderr: result.stderr ?? '', stdout: result.stdout ?? ''}
}

test('validate, build, and preview report file, field, reference, and candidates for invalid host visual ref', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r59-host-ref-diag-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const projectDir = join(root, 'bad-player')
  const pluginId = 'author.bad-player'
  const badRef = 'host/controls/playPaus'

  await captureConsoleLog(() => runCli(['init', projectDir, '--id', pluginId, '--template', 'player-layout']))
  const presetPath = join(projectDir, 'presets/player.json')
  const preset = JSON.parse(await readFile(presetPath, 'utf8')) as {bindings: Record<string, string>}
  preset.bindings['player.primary'] = badRef
  const mutatedText = `${JSON.stringify(preset, null, 2)}\n`
  await writeFile(presetPath, mutatedText, 'utf8')

  await rejects(
    () => validateProject(projectDir),
    (error: unknown) => {
      ok(error instanceof contract.PluginError)
      equal(error.code, 'invalid_argument')
      equal(error.field, 'presets.bindings.player.primary')
      ok(error.message.includes('file=presets/player.json'))
      ok(error.message.includes('field=presets.bindings.player.primary'))
      ok(error.message.includes(`reference=${badRef}`))
      ok(error.message.includes('host/controls/playPause'))
      return true
    }
  )

  await rejects(
    () => buildProject(projectDir, {write: false}),
    (error: unknown) => {
      ok(error instanceof contract.PluginError)
      equal(error.code, 'invalid_argument')
      equal(error.field, 'presets.bindings.player.primary')
      return true
    }
  )

  for (const command of ['validate', 'build'] as const) {
    const result = runCliSubprocess([command, projectDir])
    equal(result.status, 1)
    ok(result.stderr.includes('Unknown host visual reference'))
    ok(result.stderr.includes('file=presets/player.json'))
    ok(result.stderr.includes('field=presets.bindings.player.primary'))
    ok(result.stderr.includes(`reference=${badRef}`))
    ok(result.stderr.includes('host/controls/playPause'))
  }

  const preview = await startVisualPreview(projectDir, {port: 0})
  try {
    const reference = `${pluginId}/presets/player`
    const response = await fetch(`${preview.url}/api/document?reference=${encodeURIComponent(reference)}`)
    equal(response.status, 200)
    const doc = (await response.json()) as {error?: {code: string; field?: string; message: string}}
    ok(doc.error)
    equal(doc.error.code, 'invalid_argument')
    equal(doc.error.field, 'presets.bindings.player.primary')
    ok(doc.error.message.includes('Unknown host visual reference'))
    ok(doc.error.message.includes('file=presets/player.json'))
    ok(doc.error.message.includes('field=presets.bindings.player.primary'))
    ok(doc.error.message.includes(`reference=${badRef}`))
    ok(doc.error.message.includes('host/controls/playPause'))
  } finally {
    await preview.close()
  }

  // Input must never be rewritten automatically.
  equal(await readFile(presetPath, 'utf8'), mutatedText)
})

test('visual reference diagnostics handle arrays, dotted keys, node.ref, same-path multi-doc, safe refs, and unrelated errors', () => {
  const variantDoc = {variants: [{bindings: {'player.primary': 'host/controls/playPaus'}}]}
  deepStrictEqual(readFieldPath(variantDoc, 'variants[0].bindings.player.primary'), {found: true, value: 'host/controls/playPaus'})

  const variantError = new contract.PluginError('invalid_argument', 'Unknown host visual reference', {
    field: 'presets.variants[0].bindings.player.primary'
  })
  enhanceVisualReferenceError(variantError, {
    category: 'presets',
    source: 'presets/alt.json',
    document: variantDoc,
    surface: 'player'
  })
  equal(variantError.code, 'invalid_argument')
  equal(variantError.field, 'presets.variants[0].bindings.player.primary')
  ok(variantError.message.includes('file=presets/alt.json'))
  ok(variantError.message.includes('reference=host/controls/playPaus'))
  ok(variantError.message.includes('host/controls/playPause'))

  const layoutDoc = {root: {type: 'column', children: [{type: 'component', ref: 'host/controls/playPaus'}]}}
  const layoutError = new contract.PluginError('invalid_argument', 'Unknown host visual reference', {
    field: 'layouts.root.children[0].ref'
  })
  enhanceVisualReferenceError(layoutError, {
    category: 'layouts',
    source: 'layouts/custom.json',
    document: layoutDoc,
    surface: 'player'
  })
  equal(layoutError.code, 'invalid_argument')
  equal(layoutError.field, 'layouts.root.children[0].ref')
  ok(layoutError.message.includes('file=layouts/custom.json'))
  ok(layoutError.message.includes('reference=host/controls/playPaus'))
  ok(layoutError.message.includes('host/controls/playPause'))

  // Same field path across two documents: only the failing document is inspected.
  const goodDoc = {bindings: {'player.primary': 'host/controls/playPause'}}
  const badDoc = {bindings: {'player.primary': 'host/controls/nex'}}
  const multiError = new contract.PluginError('invalid_argument', 'Unknown host visual reference', {
    field: 'presets.bindings.player.primary'
  })
  enhanceVisualReferenceError(multiError, {
    category: 'presets',
    source: 'presets/second.json',
    document: badDoc,
    documents: new Map<string, unknown>([
      ['author.demo/presets/first', goodDoc],
      ['author.demo/presets/second', badDoc]
    ])
  })
  ok(multiError.message.includes('file=presets/second.json'))
  ok(multiError.message.includes('reference=host/controls/nex'))
  equal(multiError.message.includes('reference=host/controls/playPause'), false)

  // Unsafe values must not be echoed.
  const unsafe = 'host/controls/secret token\nwith-newline'
  equal(formatSafeVisualReference(unsafe), undefined)
  equal(formatSafeVisualReference('not-a-host-ref'), undefined)
  equal(formatSafeVisualReference(123), undefined)
  const unsafeError = new contract.PluginError('invalid_argument', 'Unknown host visual reference', {
    field: 'presets.bindings.player.primary'
  })
  enhanceVisualReferenceError(unsafeError, {
    category: 'presets',
    source: 'presets/unsafe.json',
    document: {bindings: {'player.primary': unsafe}}
  })
  ok(unsafeError.message.includes('file=presets/unsafe.json'))
  equal(unsafeError.message.includes('secret'), false)
  equal(unsafeError.message.includes('reference='), false)

  // Unrelated errors stay untouched.
  const unrelated = new contract.PluginError('invalid_argument', 'Unresolved local visual reference', {
    field: 'presets.layout'
  })
  const returned = enhanceVisualReferenceError(unrelated, {
    category: 'presets',
    source: 'presets/player.json',
    document: {layout: 'author.demo/layouts/missing'}
  })
  ok(returned === unrelated)
  equal(unrelated.message, 'Unresolved local visual reference')
})

test('validateResolvedVisualDocument enhances layout node.ref errors for preview and Vite', () => {
  const manifest = contract.validateManifest({
    id: 'author.node-ref-demo',
    platforms: ['macos'],
    minAppVersion: '0.6.4',
    format: 'bmplugin/1',
    hostApiVersion: 2,
    version: '1.0.0',
    entry: null,
    permissions: [],
    contributes: {
      layouts: [{id: 'custom', title: 'Custom', entry: 'layouts/custom.json'}]
    }
  })
  const document = {
    schema: 1,
    surface: 'player',
    platforms: ['macos'],
    capabilities: ['visual.layout'],
    root: {
      type: 'column',
      children: [{type: 'component', ref: 'host/controls/playPaus'}]
    }
  }
  const documents = new Map<string, unknown>([['author.node-ref-demo/layouts/custom', document]])
  try {
    validateResolvedVisualDocument({
      manifest,
      category: 'layouts',
      document,
      documents,
      source: 'layouts/custom.json'
    })
    ok(false, 'Expected validateResolvedVisualDocument to reject unknown host control')
  } catch (error) {
    ok(error instanceof contract.PluginError)
    equal(error.code, 'invalid_argument')
    equal(error.field, 'layouts.root.children[0].ref')
    ok(error.message.includes('file=layouts/custom.json'))
    ok(error.message.includes('field=layouts.root.children[0].ref'))
    ok(error.message.includes('reference=host/controls/playPaus'))
    ok(error.message.includes('host/controls/playPause'))
  }
})

test('validateProject rejects second preset at same dotted path without blaming first preset', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r59-multi-preset-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const projectDir = join(root, 'multi-preset')
  const pluginId = 'author.multi-preset'

  await captureConsoleLog(() => runCli(['init', projectDir, '--id', pluginId, '--template', 'player-layout']))
  const manifestPath = join(projectDir, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    contributes: {presets: Array<{id: string; title: string; entry: string}>}
  }
  manifest.contributes.presets.push({id: 'second', title: 'Second', entry: 'presets/second.json'})
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  const firstPreset = JSON.parse(await readFile(join(projectDir, 'presets/player.json'), 'utf8')) as {bindings: Record<string, string>}
  const secondPreset = {...firstPreset, bindings: {'player.primary': 'host/controls/playPaus'}}
  await writeFile(join(projectDir, 'presets/second.json'), `${JSON.stringify(secondPreset, null, 2)}\n`, 'utf8')

  await rejects(
    () => validateProject(projectDir),
    (error: unknown) => {
      ok(error instanceof contract.PluginError)
      equal(error.code, 'invalid_argument')
      equal(error.field, 'presets.bindings.player.primary')
      ok(error.message.includes('file=presets/second.json'))
      equal(error.message.includes('file=presets/player.json'), false)
      ok(error.message.includes('reference=host/controls/playPaus'))
      ok(error.message.includes('host/controls/playPause'))
      return true
    }
  )
})
