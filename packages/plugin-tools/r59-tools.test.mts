import {deepStrictEqual, equal, ok, rejects} from 'node:assert/strict'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {initializeProject, runCli} from './dist/cli.mjs'
import {startVisualPreview} from './dist/preview.mjs'
import {contract} from './dist/sdk-source.js'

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
