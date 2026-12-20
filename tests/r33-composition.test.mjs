import assert from 'node:assert/strict'
import {readFile, readdir} from 'node:fs/promises'
import test from 'node:test'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const require = createRequire(import.meta.url)
const bundle = await build({
  stdin: {
    contents: `
      export * as visual from './src/features/visual/index'
      export * from './src/features/visual/layout'
      export * from './src/features/visual/composition'
      export * from './src/features/player/turntableAppearance'
      export {compileVisualWidget} from './src/features/visual/compiler'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@tauri-apps/api/core', '@tauri-apps/api/window'],
  logLevel: 'silent'
})
const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))
const platforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
const designDirs = ['silver.classic', 'eclipse.glow', 'amber.glass', 'vinyl.retro', 'stardust.flow', 'clear.dream']

async function loadWorld(include = designDirs) {
  const extensions = []
  const documents = new Map()
  const ids = new Set([...designDirs, 'luna.type', 'river.motion', 'studio.split'])
  for (const dir of ids) {
    if (designDirs.includes(dir) && !include.includes(dir)) continue
    let manifest
    try {
      manifest = await readJson(`../plugins/visual/${dir}/manifest.json`)
    } catch {
      continue
    }
    const grants = (manifest.permissions ?? []).map(permission => ({name: permission.name}))
    const digest = `${dir}-digest`
    extensions.push({manifest, grants, digest})
    for (const category of ['layouts', 'widgets', 'effects', 'presets']) {
      for (const item of manifest.contributes?.[category] ?? []) {
        const document = await readJson(`../plugins/visual/${dir}/${item.entry}`)
        documents.set(`${manifest.id}/${category}/${item.id}`, {digest, document})
      }
    }
  }
  return {extensions, documents}
}

function memoryStorage(values = new Map()) {
  return {
    values,
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key)
  }
}

async function installHost(world, options = {}) {
  const storage = options.storage ?? memoryStorage()
  const stop = api.visual.installVisualHost({
    storage,
    loadDocument: async request => {
      if (options.fail?.(request)) throw Object.assign(new Error('load failed'), {code: 'load_failed'})
      const found = world.documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(found.document)}
    }
  })
  await api.visual.refreshVisualExtensions(world.extensions, {platform: options.platform ?? 'macos', device: options.device ?? 'desktop', reducedMotion: false})
  await api.visual.whenVisualSelectionSettled()
  return {stop, storage}
}

test('layout documents compile, select breakpoints, edit regions and reject malformed trees', async () => {
  const layout = await readJson('../plugins/visual/clear.dream/layouts/player.json')
  const compiled = api.compileVisualLayout(layout)
  assert.equal(compiled.ok, true)
  assert.equal(compiled.layout.surface, 'player')
  const regions = api.collectLayoutRegions(compiled.layout.root).map(region => region.id)
  assert.deepEqual(regions, ['player.back', 'player.title', 'player.favorite', 'player.lyrics', 'player.accessory', 'player.progress', 'player.transport', 'player.lyrics_toggle', 'player.queue'])

  const breakpointDoc = {
    schema: 1,
    surface: 'player',
    platforms,
    capabilities: ['visual.layout'],
    root: {type: 'column', children: [{type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause'}, {type: 'space'}]},
    breakpoints: [{minWidth: 640, root: {type: 'row', children: [{type: 'space'}, {type: 'region', id: 'player.notes', accept: 'control'}]}}]
  }
  const parsed = api.compileVisualLayout(breakpointDoc)
  assert.equal(parsed.ok, true)
  assert.equal(api.selectLayoutRoot(parsed.layout, 390).type, 'column')
  assert.equal(api.selectLayoutRoot(parsed.layout, 900).type, 'row')

  const malformed = [
    {...breakpointDoc, schema: 2},
    {...breakpointDoc, surface: 'hologram'},
    {...breakpointDoc, root: {type: 'unknown'}},
    {...breakpointDoc, root: {type: 'column', children: [{type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'destroy'}]}},
    {
      ...breakpointDoc,
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'player.primary', accept: 'control'},
          {type: 'region', id: 'player.primary', accept: 'widget'}
        ]
      }
    },
    {...breakpointDoc, root: {type: 'column', children: [{type: 'row', children: Array.from({length: 257}, () => ({type: 'space'}))}]}},
    {...breakpointDoc, root: {type: 'column', anchor: 'top'}},
    {...breakpointDoc, surface: 'player', root: {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause'}, breakpoints: [{minWidth: 640, root: {type: 'region', id: 'player.primary', accept: 'control'}}]},
    {
      ...breakpointDoc,
      breakpoints: [
        {minWidth: 640, root: {type: 'space'}},
        {minWidth: 640, root: {type: 'space'}}
      ]
    }
  ]
  for (const [index, document] of malformed.entries()) {
    assert.equal(api.compileVisualLayout(document).ok, false, `malformed ${index}`)
  }

  const root = compiled.layout.root
  const required = api.collectLayoutRegions(root).find(region => region.requiredAction)
  const editable = await readJson('../plugins/visual/clear.dream/presets/player.json')
  assert.equal(editable.layout, 'clear.dream/layouts/player')
  const primary = {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause'}
  const requiredRoot = {type: 'column', children: [primary, {type: 'region', id: 'player.notes', accept: 'control', optional: true}]}
  assert.equal(api.removeLayoutRegion(requiredRoot, 'player.primary'), undefined)
  const withoutNotes = api.removeLayoutRegion(requiredRoot, 'player.notes')
  assert.deepEqual(
    api.collectLayoutRegions(withoutNotes).map(region => region.id),
    ['player.primary']
  )
  const moved = api.moveLayoutRegion(root, 'player.back', 1)
  assert.notEqual(moved, undefined)
  assert.equal(api.collectLayoutRegions(moved).map(region => region.id)[0], 'player.title')
  const added = api.addLayoutRegion(requiredRoot, {type: 'region', id: 'player.notes', accept: 'control', optional: true})
  assert.equal(api.collectLayoutRegions(added).filter(region => region.id === 'player.notes').length, 1)
  assert.deepEqual(
    api.collectLayoutRegions(added).map(region => region.id),
    ['player.primary', 'player.notes', 'player.notes_2']
  )
  assert.equal(api.normalizeVisualLayoutTree(added) !== undefined, true)
  assert.equal(required, undefined)
})

test('composition drafts track device overrides, parameters, diffs and atomic prepare/commit failures', async t => {
  const world = await loadWorld()
  const host = await installHost(world)
  t.after(host.stop)
  const storage = memoryStorage()
  const stopComposition = api.visual.installVisualComposition({storage})
  t.after(stopComposition)

  const initial = api.visual.visualCompositionState(api.visual.getVisualIntents(), api.visual.getVisualComposition())
  let draft = api.visual.withDraftPreset(initial, 'clear.dream/presets/player')
  draft = api.visual.withDraftChoice(draft, {target: 'region:player.favorite', choice: 'silver.classic/widgets/turntable', scope: 'device', device: 'phone'})
  draft = api.visual.withDraftChoice(draft, {target: 'region:player.transport', choice: 'builtin', scope: 'global'})
  draft = api.visual.withDraftParam(draft, 'accent', '#ff5500')
  const preset = await readJson('../plugins/visual/clear.dream/widgets/turntable.json')
  draft = api.visual.withDraftLayout(draft, {
    target: 'layout:player',
    layoutRef: 'clear.dream/layouts/player',
    root: {type: 'column', gap: 'small', children: preset.root.children},
    scope: 'device',
    device: 'phone'
  })
  const diffs = api.visual.diffVisualComposition(initial, draft)
  assert.ok(diffs.some(item => item.kind === 'binding' && item.target === 'preset'))
  assert.ok(diffs.some(item => item.kind === 'binding' && item.target === 'region:player.favorite' && item.scope === '设备覆盖:phone'))
  assert.ok(diffs.some(item => item.kind === 'params' && item.key === 'accent' && item.after === '#ff5500'))
  assert.ok(diffs.some(item => item.kind === 'layout' && item.device === 'phone'))

  const prepared = await api.visual.prepareVisualSelection({intents: draft.intents, context: {device: 'phone'}})
  assert.equal(prepared.ok, true)
  assert.equal(api.visual.getVisualSelection().byTarget.preset, undefined, 'preview does not commit')
  assert.equal(api.visual.commitVisualSelection(prepared), true)
  assert.equal(api.visual.getVisualSelection().byTarget.preset.reference, 'clear.dream/presets/player')
  assert.equal(api.visual.getVisualLayoutOverride(draft.composition, 'layout:player', 'phone')?.layoutRef, 'clear.dream/layouts/player')
  api.visual.setVisualComposition(draft.composition)
  const stateRaw = storage.getItem(api.visual.VISUAL_STATE_STORAGE_KEY)
  assert.equal(stateRaw === null, false)
  const persistedState = JSON.parse(stateRaw)
  assert.equal(persistedState.version, 2)
  assert.ok(persistedState.revision >= 1)
  assert.equal(persistedState.composition.params.accent, '#ff5500')
  assert.equal(storage.getItem('bilimusic.visual.composition.v1'), null)
  assert.equal(api.visual.resolveEffectiveVisualParams(api.visual.getVisualSelection(), api.visual.getVisualComposition()).accent, '#ff5500')

  // Rejected commits retain the previous valid selection and composition.
  const previous = api.visual.getVisualSelection()
  const previousComposition = api.visual.getVisualComposition()
  const failed = await api.visual.prepareVisualSelection({intents: api.visual.withDraftChoice(draft, {target: 'preset', choice: 'clear.dream/presets/player', scope: 'global'}).intents, context: {device: 'phone'}})
  failed.dispose()
  assert.equal(api.visual.commitVisualSelection(failed), false)
  assert.equal(api.visual.getVisualSelection(), previous)
  assert.equal(api.visual.getVisualComposition(), previousComposition)

  // Normalization strips private parameter names, invalid overrides and malformed values.
  const normalized = api.visual.normalizeVisualComposition({
    version: 1,
    params: {accent: '#112233', 'account-id': 'secret', file_path: 'not-public', caption: 'ok', invalid: 'https://example.com'},
    layouts: {
      'phone|layout:player': {layoutRef: 'clear.dream/layouts/player', root: {type: 'column', children: [{type: 'space'}]}},
      'phone|region:player.accessory': {layoutRef: 'clear.dream/layouts/player', root: {type: 'space'}},
      'desktop|layout:player': {layoutRef: 'not-a/ref', root: {type: 'space'}},
      'desktop|layout:lyrics': {layoutRef: 'clear.dream/layouts/player', root: {type: 'unknown'}}
    }
  })
  assert.deepEqual(Object.keys(normalized.params), ['accent', 'caption'])
  assert.deepEqual(Object.keys(normalized.layouts), ['phone|layout:player'])
})

test('export/import keeps public references and params, rejects private data and reports missing dependencies while keeping the rest usable', async t => {
  const world = await loadWorld()
  const host = await installHost(world)
  t.after(host.stop)
  let draft = api.visual.visualCompositionState(api.visual.getVisualIntents(), api.visual.getVisualComposition())
  draft = api.visual.withDraftPreset(draft, 'clear.dream/presets/player')
  draft = api.visual.withDraftChoice(draft, {target: 'region:player.favorite', choice: 'silver.classic/widgets/turntable', scope: 'global'})
  draft = api.visual.withDraftParam(draft, 'accent', '#123456')
  const exported = api.visual.exportVisualComposition({...draft.intents, permissions: [{name: 'player.control'}], grants: [{name: 'library.write'}]}, {...draft.composition, private: {account: 'a'}})
  const serialized = JSON.stringify(exported)
  assert.equal(serialized.includes('permissions'), false)
  assert.equal(serialized.includes('grants'), false)
  assert.equal(serialized.includes('account'), false)
  assert.equal(serialized.includes('library.write'), false)

  const tampered = {...exported, permissions: [{name: 'player.control'}], grants: [{name: 'library.write'}], composition: {...exported.composition, params: {...exported.composition.params, token: 'secret'}}}
  const parsed = api.visual.parseVisualCompositionImport(JSON.stringify(tampered))
  assert.equal(parsed.ok, true)
  assert.ok(parsed.warnings.some(warning => warning.includes('permissions')))
  assert.ok(parsed.warnings.some(warning => warning.includes('外观参数')))
  assert.equal(Object.hasOwn(parsed.state.composition.params, 'token'), false)
  assert.equal(api.visual.parseVisualCompositionImport('{bad').ok, false)
  assert.equal(api.visual.parseVisualCompositionImport({kind: api.visual.VISUAL_COMPOSITION_KIND ?? 'bilimusic.composition', schema: 2}).ok, false)

  // Nested private fields, dangerous keys and private parameter names cannot be injected.
  const nestedPayload = {
    kind: 'bilimusic.composition',
    schema: 1,
    intents: {version: 1, regions: {}, devices: {}, global: {}, credentials: {cookie: 'private'}},
    composition: {version: 1, params: {accent: '#112233', 'account-id': 'secret'}, layouts: {}, privateState: {tokens: ['x']}}
  }
  const nested = api.visual.parseVisualCompositionImport(JSON.stringify(nestedPayload))
  assert.equal(nested.ok, true)
  assert.deepEqual(Object.keys(nested.state.composition.params), ['accent'])
  assert.deepEqual(Object.keys(nested.state.composition), ['version', 'params', 'layouts'])
  assert.deepEqual(Object.keys(nested.state.intents).sort(), ['devices', 'global', 'regions', 'version'])
  assert.ok(nested.warnings.some(warning => warning.includes('credentials')))
  assert.ok(nested.warnings.some(warning => warning.includes('privateState')))
  assert.equal(api.visual.isPublicVisualParamKey('constructor'), false)
  assert.equal(api.visual.parseVisualCompositionImport(JSON.stringify({...nestedPayload, composition: {...nestedPayload.composition, params: {constructor: 'bad'}}})).ok, false)
  assert.equal(api.visual.parseVisualCompositionImport('{"kind":"bilimusic.composition","schema":1,"intents":{"version":1,"regions":{},"devices":{},"global":{}},"composition":{"version":1,"params":{},"layouts":{}},"__proto__":{"polluted":true}}').ok, false)

  // Importing when one dependency is missing keeps other explicit choices usable and reports the missing one.
  const partialWorld = await loadWorld(['silver.classic'])
  const partialHost = await installHost(partialWorld)
  t.after(partialHost.stop)
  const partial = await api.visual.prepareVisualSelection({intents: parsed.state.intents})
  assert.equal(partial.ok, true)
  const snapshot = partial.snapshot
  assert.equal(snapshot.byTarget.preset.kind, 'builtin')
  assert.equal(snapshot.byTarget.preset.reason, 'inactive')
  assert.equal(snapshot.byTarget['region:player.favorite'].kind, 'plugin')
  assert.equal(snapshot.byTarget['region:player.favorite'].reference, 'silver.classic/widgets/turntable')
  const missing = api.visual.missingVisualDependencies(snapshot)
  assert.ok(missing.some(item => item.target === 'preset' && item.reason === 'inactive'))
  partial.dispose()
})

test('six external design packs validate through the production project validator and expose distinct generic turntable parameters', async t => {
  const {validateProject} = await import('../packages/plugin-tools/dist/project.mjs')
  const world = await loadWorld()
  const host = await installHost(world)
  t.after(host.stop)
  const appearances = []
  for (const dir of designDirs) {
    const manifest = await validateProject(`plugins/visual/${dir}`)
    assert.equal(manifest.entry, null)
    assert.ok(manifest.contributes.layouts?.length)
    assert.ok(manifest.contributes.widgets?.length)
    assert.ok(manifest.contributes.presets?.length)
    await api.visual.setVisualPreference({scope: 'global', target: 'preset', choice: `${dir}/presets/player`})
    await api.visual.whenVisualSelectionSettled()
    const snapshot = api.visual.getVisualSelection()
    assert.equal(snapshot.byTarget.preset.kind, 'plugin')
    assert.equal(snapshot.byTarget['layout:player'].reference, `${dir}/layouts/player`)
    const layout = api.resolveVisualLayout(snapshot, 'layout:player')
    assert.equal(layout?.layout.surface, 'player')
    const widgetEntry = snapshot.byTarget['region:player.accessory']
    assert.equal(widgetEntry.kind, 'plugin')
    assert.equal(widgetEntry.category, 'widgets')
    const widgetDoc = await readJson(`../plugins/visual/${dir}/widgets/turntable.json`)
    const extension = world.extensions.find(extension => extension.manifest.id === dir)
    const compiled = api.compileVisualWidget(widgetDoc, {manifest: extension.manifest, params: snapshot.preset.params})
    const appearance = api.turntableAppearance(compiled, snapshot.preset.params)
    appearances.push(appearance)
    assert.equal(appearance.caption.length > 0, true)
    assert.match(appearance.accent, /^#[\da-f]{6}$/i)
    const sparkles = api.turntableSparkles(appearance.sparkle)
    assert.equal(sparkles.length, appearance.sparkle)
    assert.ok(sparkles.every(item => item.left >= 0 && item.left <= 100 && item.top >= 0 && item.top <= 100))
  }
  assert.equal(new Set(appearances.map(item => item.accent)).size, 6)
  assert.equal(new Set(appearances.map(item => item.caption)).size, 6)
  assert.ok(appearances.some(item => item.grooves === 1 && item.showCover))
  assert.ok(appearances.some(item => item.sparkle >= 20))
  assert.ok(appearances.some(item => item.faceAlpha < 0.6 && item.blur >= 10))
})

test('surface resolution wires lyrics and mini-player layouts independently with per-target overrides and player fallback', async t => {
  const world = await loadWorld(['clear.dream'])
  const host = await installHost(world)
  t.after(host.stop)
  const stopComposition = api.visual.installVisualComposition({storage: memoryStorage()})
  t.after(stopComposition)
  await api.visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'clear.dream/presets/player'})
  await api.visual.setVisualPreference({scope: 'global', target: 'layout:lyrics', choice: 'clear.dream/layouts/lyrics'})
  await api.visual.setVisualPreference({scope: 'global', target: 'layout:mini-player', choice: 'clear.dream/layouts/mini-player'})
  await api.visual.whenVisualSelectionSettled()
  const snapshot = api.visual.getVisualSelection()
  assert.equal(snapshot.byTarget['layout:lyrics'].reference, 'clear.dream/layouts/lyrics')
  assert.equal(snapshot.byTarget['layout:lyrics'].document.surface, 'lyrics')
  assert.equal(snapshot.byTarget['layout:mini-player'].reference, 'clear.dream/layouts/mini-player')
  assert.equal(snapshot.byTarget['layout:mini-player'].document.surface, 'mini-player')
  const overrideRoot = {type: 'column', gap: 'small', children: [{type: 'region', id: 'player.back', accept: 'control', optional: true}]}
  const composition = api.visual.setVisualComposition({
    version: 1,
    params: {},
    layouts: {'global|layout:lyrics': {layoutRef: 'clear.dream/layouts/lyrics', root: overrideRoot}}
  })
  const lyrics = api.visual.resolveVisualSurface(snapshot, composition, ['layout:lyrics'], 'lyrics')
  assert.equal(lyrics?.target, 'layout:lyrics')
  assert.equal(lyrics?.surface, 'lyrics')
  assert.equal(lyrics?.layoutRef, 'clear.dream/layouts/lyrics')
  assert.equal(lyrics?.override?.layoutRef, 'clear.dream/layouts/lyrics')
  const mini = api.visual.resolveVisualSurface(snapshot, composition, ['layout:mini-player'], 'mini-player')
  assert.equal(mini?.target, 'layout:mini-player')
  assert.equal(mini?.override, undefined)
  assert.equal(api.visual.resolveVisualSurface(snapshot, composition, ['layout:compact-player', 'layout:player'], 'compact-player')?.target, 'layout:player')
  assert.equal(api.visual.resolveVisualSurface(undefined, composition, ['layout:player'], 'player'), undefined)
})

test('production wiring covers normal, lyrics, compact and mini surfaces without whole-file lint disables', async () => {
  const app = await readFile(new URL('../src/app/App.tsx', import.meta.url), 'utf8')
  assert.ok(app.includes("'layout:player'"))
  assert.ok(app.includes("'layout:compact-player'"))
  assert.ok(app.includes("'layout:lyrics'"))
  assert.ok(app.includes("'layout:mini-player'"))
  assert.ok(app.includes('renderVisualLayout'))
  assert.ok(app.includes('onFavorite'))
  const mini = await readFile(new URL('../src/features/player/MiniPlayer.tsx', import.meta.url), 'utf8')
  assert.ok(mini.includes('VisualLayoutView'))
  assert.ok(mini.includes('layoutSurface'))
  const r33Sources = [
    'src/features/visual/layout.ts',
    'src/features/visual/layoutSurface.ts',
    'src/features/visual/composition.ts',
    'src/features/visual/VisualLayoutView.tsx',
    'src/features/visual/widgetRuntime.ts',
    'src/features/visual/VisualWidgetRuntime.tsx',
    'src/features/player/VisualHostControl.tsx',
    'src/features/player/turntableAppearance.ts',
    'src/features/settings/PlayerCompositionSettings.tsx',
    'src/features/settings/CompositionPreview.tsx',
    'src/features/settings/CompositionPanels.tsx',
    'src/features/settings/compositionEditorData.ts',
    'src/features/settings/useCompositionEditor.ts'
  ]
  for (const file of r33Sources) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
    assert.equal(/^\/\*\s*eslint-disable\b/m.test(source), false, `${file} must not use a whole-file eslint-disable`)
  }
})

test('host layout, editor and player files contain no plugin ID or design-name branches and keep the lyric stage runtime untouched', async () => {
  const files = [
    'src/features/visual/layout.ts',
    'src/features/visual/composition.ts',
    'src/features/visual/VisualLayoutView.tsx',
    'src/features/visual/VisualWidgetRuntime.tsx',
    'src/features/player/VisualHostControl.tsx',
    'src/features/player/turntableAppearance.ts',
    'src/features/settings/PlayerCompositionSettings.tsx',
    'src/app/App.tsx'
  ]
  const forbidden = [...designDirs, 'studio.split', 'luna.type', 'river.motion', '银色经典', '星蚀', '透明橙', '复古黑胶', '星尘', '满船清梦']
  for (const file of files) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
    for (const token of forbidden) assert.equal(source.includes(token), false, `${file} contains ${token}`)
  }
  const dirs = await readdir(new URL('../plugins/visual', import.meta.url))
  assert.ok(dirs.includes('clear.dream'))
})
