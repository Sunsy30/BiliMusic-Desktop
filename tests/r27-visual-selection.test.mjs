import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {loadComponent} from './helpers/component-bundle.mjs'

const fixture = JSON.parse(await readFile(new URL('./fixtures/ui-plugin/protocols.json', import.meta.url), 'utf8'))
const api = {
  epoch: 0,
  invoke: async () => {
    throw new Error('unexpected invoke')
  }
}
const visual = await loadComponent('src/features/visual/index.ts', {
  '@tauri-apps/api/core': {invoke: (...args) => api.invoke(...args)},
  '../../services/accountScope': {accountEpoch: () => api.epoch}
})

function memoryStorage() {
  const values = new Map()
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key)
  }
}

const loaderDocuments = new Map()

function createWorld() {
  const documents = new Map()
  const extensions = []
  function add(name, options = {}) {
    const sample = fixture.visual.samples[name]
    const manifest = structuredClone(options.manifest ?? sample.manifest)
    const files = structuredClone(options.files ?? sample.files)
    const digest = options.digest ?? `${name}-digest-1`
    const grants = options.grants ?? (manifest.permissions ?? []).map(permission => ({name: permission.name, ...(permission.scope !== undefined ? {scope: permission.scope} : {})}))
    const extension = {manifest, grants, digest}
    for (const category of ['layouts', 'widgets', 'effects', 'presets']) {
      for (const contribution of manifest.contributes?.[category] ?? []) {
        if (!Object.hasOwn(files, contribution.entry)) continue
        const reference = `${manifest.id}/${category}/${contribution.id}`
        const document = structuredClone(files[contribution.entry])
        documents.set(reference, {digest, document})
        loaderDocuments.set(`${manifest.id}|${digest}|${category}|${contribution.id}`, document)
      }
    }
    extensions.push(extension)
    return extension
  }
  async function load(request, overrides = {}) {
    if (Object.hasOwn(overrides, request.pluginId)) {
      const override = overrides[request.pluginId]
      if (typeof override === 'function') return override(request)
      if (override instanceof Error || (override && typeof override === 'object' && 'code' in override)) throw override
    }
    const key = `${request.pluginId}|${request.digest}|${request.category}|${request.id}`
    if (!loaderDocuments.has(key)) throw Object.assign(new Error('not found'), {code: 'not_found'})
    return {digest: request.digest, document: structuredClone(loaderDocuments.get(key))}
  }
  return {documents, extensions, add, load}
}

function worldFor(names, options = {}) {
  const world = createWorld()
  for (const name of names) world.add(name, options[name])
  return world
}

async function install(world, options = {}) {
  const storage = options.storage ?? memoryStorage()
  const stop = visual.installVisualHost({storage, loadDocument: options.loadDocument ?? (request => world.load(request, options.overrides ?? {}))})
  return {storage, stop}
}

const platformAll = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
const macContext = {platform: 'macos'}

function visualWidgetDocument(root) {
  return {
    schema: 1,
    accessibleName: '测试组件',
    surfaces: ['player'],
    platforms: platformAll,
    capabilities: ['visual.widgets', 'visual.layout'],
    root
  }
}

function visualLayoutDocument(root, breakpoints) {
  return {
    schema: 1,
    surface: 'player',
    platforms: platformAll,
    capabilities: ['visual.layout'],
    root,
    ...(breakpoints ? {breakpoints} : {})
  }
}

function visualPackage(id, options = {}) {
  const contributes = {}
  const files = {}
  for (const category of ['widgets', 'layouts', 'effects', 'presets']) {
    const documents = options[category] ?? {}
    const ids = Object.keys(documents)
    if (!ids.length) continue
    contributes[category] = ids.map(name => ({id: name, title: name, entry: `${category}/${name}.json`}))
    for (const name of ids) files[`${category}/${name}.json`] = documents[name]
  }
  return {
    manifest: {
      format: 'bmplugin/1',
      id,
      version: '1.0.0',
      hostApiVersion: 2,
      minAppVersion: '0.6.0',
      platforms: platformAll,
      entry: null,
      permissions: options.permissions ?? [],
      dependencies: options.dependencies ?? [],
      contributes
    },
    files
  }
}

test('selection hierarchy: legacy region -> device -> global -> preset default, local device override outranks legacy, explicit off wins, intents survive revocation', async t => {
  const world = worldFor(['river', 'luna', 'studio'])
  const host = await install(world)
  t.after(host.stop)
  await visual.refreshVisualExtensions(world.extensions, macContext)
  assert.equal(visual.getVisualSelection().entries.length, 0)

  const depth = 'river.motion/effects/depth'
  const highlight = 'luna.type/effects/word-highlight'

  await visual.setVisualPreference({scope: 'global', target: 'navigation.stack.back', choice: depth})
  let snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reference, depth)
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].source, 'global')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].kind, 'plugin')
  assert.ok(snapshot.byTarget['region:navigation.stack.back'].document)

  await visual.setVisualPreference({scope: 'region', target: 'region:navigation.stack.back', choice: 'off'})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].kind, 'off')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].source, 'region')

  await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'region:navigation.stack.back', choice: highlight})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reference, highlight)
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].source, 'device')

  // Clearing the local override re-inherits the legacy region value.
  await visual.clearVisualPreference({scope: 'device', device: 'desktop', target: 'region:navigation.stack.back'})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].kind, 'off')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].source, 'region')
  assert.deepEqual(snapshot.intents.regions['region:navigation.stack.back'], {kind: 'off'})

  await visual.clearVisualPreference({scope: 'region', target: 'region:navigation.stack.back'})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reference, depth)
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].source, 'global')
  await visual.clearVisualPreference({scope: 'global', target: 'region:navigation.stack.back'})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:navigation.stack.back'], undefined)

  // Legacy v1 device records stay below legacy regions; explicit local device
  // values form the newer layer above both.
  const legacyConflict = visual.resolveVisualSelection({
    intents: visual.normalizeVisualIntents({
      version: 1,
      regions: {'region:navigation.stack.back': {kind: 'off'}},
      inheritedDevices: {desktop: {'region:navigation.stack.back': highlight}},
      devices: {},
      global: {}
    }),
    extensions: world.extensions,
    documents: world.documents,
    context: macContext
  })
  assert.equal(legacyConflict.byTarget['region:navigation.stack.back'].kind, 'off')
  assert.equal(legacyConflict.byTarget['region:navigation.stack.back'].source, 'region')
  const localConflict = visual.resolveVisualSelection({
    intents: visual.normalizeVisualIntents({
      version: 1,
      regions: {'region:navigation.stack.back': {kind: 'off'}},
      devices: {desktop: {'region:navigation.stack.back': highlight}},
      global: {}
    }),
    extensions: world.extensions,
    documents: world.documents,
    context: macContext
  })
  assert.equal(localConflict.byTarget['region:navigation.stack.back'].reference, highlight)
  assert.equal(localConflict.byTarget['region:navigation.stack.back'].source, 'device')

  const preset = 'studio.split/presets/clear-dream'
  await visual.setVisualPreference({scope: 'global', target: 'preset', choice: {kind: 'plugin', ref: preset}})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget.preset.kind, 'plugin')
  assert.equal(snapshot.preset.reference, preset)
  assert.equal(snapshot.preset.params.density, 0.6)
  assert.equal(snapshot.byTarget['layout:player'].source, 'preset')
  assert.equal(snapshot.byTarget['layout:player'].reference, 'studio.split/layouts/compact')
  assert.equal(snapshot.byTarget['region:player.lyrics'].reference, highlight)
  assert.equal(snapshot.byTarget['region:player.accessory'].reference, 'studio.split/widgets/dial')
  assert.equal(snapshot.byTarget['region:player.primary'].reference, 'host/controls/playPause')
  assert.equal(snapshot.byTarget['region:player.primary'].kind, 'host')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reference, 'river.motion/effects/depth')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].source, 'preset')

  const revisionBefore = snapshot.revision
  await visual.refreshVisualExtensions(
    world.extensions.filter(extension => extension.manifest.id !== 'studio.split'),
    macContext
  )
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget.preset.kind, 'builtin')
  assert.equal(snapshot.byTarget.preset.reason, 'inactive')
  assert.equal(snapshot.byTarget['layout:player'], undefined)
  assert.deepEqual(snapshot.intents.global.preset, {kind: 'plugin', ref: preset})
  assert.ok(snapshot.revision > revisionBefore)

  await visual.refreshVisualExtensions(world.extensions, macContext)
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget.preset.reference, preset)
  assert.equal(snapshot.byTarget['layout:player'].reference, 'studio.split/layouts/compact')
})

test('install order does not change resolved selection', () => {
  const world = worldFor(['river', 'luna', 'studio'])
  const normalized = visual.normalizeVisualIntents({version: 1, global: {preset: {kind: 'plugin', ref: 'studio.split/presets/clear-dream'}}, regions: {'navigation.stack.back': 'river.motion/effects/depth'}})
  const orders = [world.extensions, [...world.extensions].reverse(), [world.extensions[1], world.extensions[2], world.extensions[0]]]
  const results = orders.map(extensions => visual.resolveVisualSelection({intents: normalized, extensions, documents: world.documents, context: macContext, revision: 1}))
  assert.deepEqual(results[0].entries, results[1].entries)
  assert.deepEqual(results[0].entries, results[2].entries)
  assert.equal(results[0].byTarget['layout:player'].reference, 'studio.split/layouts/compact')
})

test('reduced motion and host protection take priority while preserving intents', async t => {
  const world = worldFor(['river', 'luna', 'studio'])
  const host = await install(world)
  t.after(host.stop)
  await visual.refreshVisualExtensions(world.extensions, macContext)
  await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream'})
  let snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].category, 'effects')

  await visual.refreshVisualExtensions(world.extensions, {...macContext, reducedMotion: true})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.reducedMotion, true)
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].kind, 'builtin')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reason, 'reduced_motion')
  assert.equal(snapshot.byTarget['region:player.lyrics'].reason, 'reduced_motion')
  assert.equal(snapshot.byTarget['layout:player'].kind, 'plugin')
  assert.equal(snapshot.byTarget['region:player.primary'].kind, 'host')
  assert.deepEqual(snapshot.intents.global.preset, {kind: 'plugin', ref: 'studio.split/presets/clear-dream'})

  await visual.refreshVisualExtensions(world.extensions, {...macContext, reducedMotion: false})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.reducedMotion, false)
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].kind, 'plugin')

  await visual.refreshVisualExtensions(world.extensions, {...macContext, protectedTargets: ['region:navigation.stack.back']})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].kind, 'builtin')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reason, 'host_protected')
  assert.equal(snapshot.byTarget['region:player.lyrics'].kind, 'plugin')

  await visual.refreshVisualExtensions(world.extensions, {...macContext, protectedTargets: []})
  await visual.setVisualPreference({scope: 'region', target: 'region:player.primary', choice: 'studio.split/widgets/dial'})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:player.primary'].kind, 'host')
  assert.equal(snapshot.byTarget['region:player.primary'].reference, 'host/controls/playPause')
  assert.equal(snapshot.byTarget['region:player.primary'].source, 'preset')
  await visual.setVisualPreference({scope: 'region', target: 'region:player.primary', choice: 'off'})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:player.primary'].kind, 'builtin')
  assert.equal(snapshot.byTarget['region:player.primary'].hostControl, 'host/controls/playPause')
  assert.deepEqual(snapshot.intents.regions['region:player.primary'], {kind: 'off'})
})

test('eligibility checks platform, action permission grants, references, cycles and cross-package authorization', async t => {
  const world = worldFor(['river', 'luna', 'studio'])
  const host = await install(world)
  t.after(host.stop)
  await visual.refreshVisualExtensions(world.extensions, macContext)

  await visual.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'studio.split/widgets/dial'})
  let snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:player.accessory'].kind, 'plugin')

  const denied = worldFor(['river', 'luna'], {})
  const studioDenied = denied.add('studio', {digest: 'studio-denied', grants: []})
  await visual.refreshVisualExtensions(denied.extensions, macContext)
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:player.accessory'].kind, 'builtin')
  assert.equal(snapshot.byTarget['region:player.accessory'].reason, 'permission_denied')
  assert.deepEqual(snapshot.intents.regions['region:player.accessory'], {kind: 'plugin', ref: 'studio.split/widgets/dial'})

  // Platform mismatch.
  await visual.refreshVisualExtensions([{...studioDenied, manifest: {...studioDenied.manifest, platforms: ['macos']}}], {platform: 'windows'})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:player.accessory'].kind, 'builtin')
  assert.equal(snapshot.byTarget['region:player.accessory'].reason, 'platform_excluded')

  // Embedded ref to an inactive cross-package contribution is rejected.
  const layoutDoc = structuredClone(fixture.visual.samples.studio.files['layouts/compact.json'])
  layoutDoc.root.children.push({type: 'component', ref: 'other.pkg/widgets/missing'})
  const layoutWorld = createWorld()
  const layoutManifest = structuredClone(fixture.visual.samples.studio.manifest)
  layoutManifest.dependencies = [...(layoutManifest.dependencies ?? []), {id: 'other.pkg', range: '>=1.0.0'}]
  const layoutExtension = layoutWorld.add('studio', {digest: 'layout-deps', manifest: layoutManifest, files: {'layouts/compact.json': layoutDoc, 'widgets/dial.json': fixture.visual.samples.studio.files['widgets/dial.json'], 'presets/clear-dream.json': fixture.visual.samples.studio.files['presets/clear-dream.json']}})
  await visual.resetVisualPreferences()
  await visual.refreshVisualExtensions([layoutExtension], macContext)
  await visual.setVisualPreference({scope: 'region', target: 'layout:player', choice: 'studio.split/layouts/compact'})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['layout:player'].kind, 'builtin')
  assert.match(snapshot.byTarget['layout:player'].reason, /reference/)

  // Cross-contribution reference cycle between two widgets.
  const cyclic = createWorld()
  const cycleManifest = structuredClone(fixture.visual.samples.studio.manifest)
  cycleManifest.contributes = {
    widgets: [
      {id: 'a', title: 'A', entry: 'widgets/a.json'},
      {id: 'b', title: 'B', entry: 'widgets/b.json'}
    ]
  }
  cycleManifest.permissions = []
  const widgetDocument = ref => ({
    schema: 1,
    accessibleName: '循环',
    surfaces: ['player'],
    platforms: platformAll,
    capabilities: ['visual.widgets', 'visual.layout'],
    root: {type: 'column', children: [{type: 'component', ref}]}
  })
  const cycleExtension = cyclic.add('studio', {
    digest: 'cycle',
    manifest: cycleManifest,
    files: {'widgets/a.json': widgetDocument('studio.split/widgets/b'), 'widgets/b.json': widgetDocument('studio.split/widgets/a')}
  })
  await visual.resetVisualPreferences()
  await visual.refreshVisualExtensions([cycleExtension], macContext)
  await visual.setVisualPreference({scope: 'region', target: 'region:other', choice: 'studio.split/widgets/a'})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:other'].kind, 'builtin')
  assert.equal(snapshot.byTarget['region:other'].reason, 'reference_cycle')
})

test('one layout owner per surface and one primary transition per navigation direction', async t => {
  const world = createWorld()
  const studioManifest = structuredClone(fixture.visual.samples.studio.manifest)
  studioManifest.contributes.layouts.push({id: 'wide', title: '宽屏', entry: 'layouts/wide.json'})
  const deep = structuredClone(fixture.visual.samples.river.files['effects/depth.json'])
  const riverManifest = structuredClone(fixture.visual.samples.river.manifest)
  riverManifest.contributes.effects.push({id: 'depth-two', title: '景深返回 2', entry: 'effects/depth-two.json'})
  world.add('river', {digest: 'river-two', manifest: riverManifest, files: {'effects/depth.json': fixture.visual.samples.river.files['effects/depth.json'], 'effects/depth-two.json': deep}})
  world.add('studio', {
    digest: 'studio-wide',
    manifest: studioManifest,
    files: {
      ...fixture.visual.samples.studio.files,
      'layouts/wide.json': fixture.visual.samples.studio.files['layouts/compact.json'],
      'layouts/compact.json': fixture.visual.samples.studio.files['layouts/compact.json']
    }
  })
  const host = await install(world)
  t.after(host.stop)
  await visual.refreshVisualExtensions(world.extensions, macContext)
  await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream'})
  await visual.setVisualPreference({scope: 'region', target: 'layout:player', choice: 'studio.split/layouts/wide'})
  let snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['layout:player'].reference, 'studio.split/layouts/wide')
  assert.equal(snapshot.byTarget['layout:player'].source, 'region')

  await visual.setVisualPreference({scope: 'global', target: 'region:navigation.stack.back', choice: 'river.motion/effects/depth'})
  await visual.setVisualPreference({scope: 'global', target: 'region:navigation.stack.zz', choice: 'river.motion/effects/depth-two'})
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reference, 'river.motion/effects/depth')
  assert.equal(snapshot.byTarget['region:navigation.stack.zz'].kind, 'builtin')
  assert.equal(snapshot.byTarget['region:navigation.stack.zz'].reason, 'duplicate_transition')
  assert.equal(snapshot.conflicts.length, 1)
  assert.equal(snapshot.conflicts[0].route, 'navigation.stack.back')
})

test('prepare/commit/dispose, failed prepare keeps last valid selection, and notifications unsubscribe', async t => {
  const world = worldFor(['river', 'luna'])
  const failures = new Map()
  const host = await install(world, {
    overrides: undefined,
    loadDocument: request => {
      if (failures.has(request.pluginId)) {
        const failure = failures.get(request.pluginId)
        if (failure) throw failure
      }
      return world.load(request)
    }
  })
  t.after(host.stop)
  await visual.refreshVisualExtensions(world.extensions, macContext)

  const changes = []
  const unsubscribe = visual.subscribeVisualSelection((snapshot, change) => changes.push({snapshot, change}))
  await visual.setVisualPreference({scope: 'global', target: 'navigation.stack.back', choice: 'river.motion/effects/depth'})
  const first = visual.getVisualSelection()
  assert.equal(first.byTarget['region:navigation.stack.back'].reference, 'river.motion/effects/depth')
  assert.equal(changes.at(-1).change.kind, 'commit')
  assert.equal(visual.isVisualSelectionCurrent(first), true)

  // New configuration prepare failure keeps the last valid snapshot.
  failures.set('luna.type', new Error('transport failed'))
  await visual.setVisualPreference({scope: 'global', target: 'text.word.highlight', choice: 'luna.type/effects/word-highlight'})
  assert.equal(visual.getVisualSelection(), first)
  assert.equal(visual.getVisualSelection().revision, first.revision)
  assert.equal(visual.getVisualIntents().global['region:text.word.highlight'].ref, 'luna.type/effects/word-highlight')
  failures.delete('luna.type')

  // Public prepare does not change current until committed, and disposed candidates cannot commit.
  const prepared = await visual.prepareVisualSelection()
  assert.equal(prepared.ok, true)
  assert.equal(visual.getVisualSelection(), first)
  const disposed = prepared
  disposed.dispose()
  assert.equal(visual.commitVisualSelection(disposed), false)
  assert.equal(visual.getVisualSelection(), first)

  const secondPrepared = await visual.prepareVisualSelection()
  assert.equal(secondPrepared.ok, true)
  assert.equal(visual.isVisualSelectionCurrent(secondPrepared.snapshot), false)
  assert.equal(visual.commitVisualSelection(secondPrepared), true)
  const second = visual.getVisualSelection()
  assert.equal(second, secondPrepared.snapshot)
  assert.equal(visual.isVisualSelectionCurrent(first), false)
  assert.equal(visual.isVisualSelectionCurrent(second), true)
  assert.equal(second.byTarget['region:text.word.highlight'].reference, 'luna.type/effects/word-highlight')
  assert.equal(second.byTarget['region:navigation.stack.back'].reference, 'river.motion/effects/depth')

  unsubscribe()
  const count = changes.length
  await visual.clearVisualPreference({scope: 'global', target: 'navigation.stack.back'})
  assert.equal(changes.length, count)
  assert.equal(visual.isVisualSelectionCurrent(second), false)

  const beforeDispose = visual.getVisualSelection()
  visual.disposeVisualSelection('test_dispose')
  const afterDispose = visual.getVisualSelection()
  assert.notEqual(afterDispose, beforeDispose)
  assert.equal(afterDispose.entries.length, 0)
  assert.equal(afterDispose.intents.global['region:text.word.highlight'].ref, 'luna.type/effects/word-highlight')
})

test('in-flight prepare is invalidated by account/session change and late loader results never commit', async t => {
  const world = worldFor(['river', 'luna'])
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  let hold = false
  const host = await install(world, {
    loadDocument: async request => {
      if (hold && request.pluginId === 'luna.type') {
        started.resolve()
        await gate.promise
      }
      return world.load(request)
    }
  })
  t.after(host.stop)
  await visual.refreshVisualExtensions(world.extensions, macContext)
  await visual.setVisualPreference({scope: 'global', target: 'navigation.stack.back', choice: 'river.motion/effects/depth'})
  const before = visual.getVisualSelection()
  assert.equal(before.byTarget['region:navigation.stack.back'].kind, 'plugin')

  hold = true
  const pending = visual.setVisualPreference({scope: 'global', target: 'text.word.highlight', choice: 'luna.type/effects/word-highlight'})
  await started.promise
  const invalidated = []
  const unsubscribe = visual.subscribeVisualSelection((snapshot, change) => invalidated.push({snapshot, change}))
  api.epoch += 1
  visual.invalidateVisualSession('account_changed')
  assert.equal(visual.getVisualSelection().entries.length, 0)
  assert.equal(visual.isVisualSelectionCurrent(before), false)
  assert.equal(invalidated.at(-1).change.kind, 'invalidate')
  assert.equal(invalidated.at(-1).change.reason, 'account_changed')
  unsubscribe()
  gate.resolve()
  await pending
  assert.equal(visual.getVisualSelection().entries.length, 0)
  hold = false

  // A fresh refresh after the account session change prepares again with the preserved intent.
  await visual.refreshVisualExtensions(world.extensions, macContext)
  const restored = visual.getVisualSelection()
  assert.equal(restored.byTarget['region:text.word.highlight'].reference, 'luna.type/effects/word-highlight')
  assert.equal(restored.reducedMotion, false)
})

test('default Rust document loader sends digest and account session and rejects stale digests', async t => {
  const world = worldFor(['river'])
  const storage = memoryStorage()
  const calls = []
  let currentDigest = 'river-digest-1'
  let mismatchDigest = false
  api.invoke = async (command, args) => {
    calls.push({command, args})
    if (command === 'account_session') return 'session-A'
    if (command === 'extension_visual_document') {
      assert.equal(args.pluginId, 'river.motion')
      assert.equal(args.digest, currentDigest)
      assert.equal(args.category, 'effects')
      assert.equal(args.id, 'depth')
      assert.equal(args.expectedAccountSession, 'session-A')
      return {digest: mismatchDigest ? 'river-digest-1' : currentDigest, category: 'effects', id: 'depth', document: structuredClone(fixture.visual.samples.river.files['effects/depth.json'])}
    }
    throw new Error('unexpected command ' + command)
  }
  const stop = visual.installVisualHost({storage})
  t.after(() => {
    stop()
    api.invoke = async () => {
      throw new Error('unexpected invoke')
    }
  })
  await visual.refreshVisualExtensions(world.extensions, macContext)
  await visual.setVisualPreference({scope: 'global', target: 'navigation.stack.back', choice: 'river.motion/effects/depth'})
  const snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reference, 'river.motion/effects/depth')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].digest, currentDigest)
  assert.ok(calls.some(call => call.command === 'account_session'))
  assert.ok(calls.some(call => call.command === 'extension_visual_document'))

  // A digest rotated by the native package is stale; the selected entry is not accepted.
  currentDigest = 'river-digest-2'
  mismatchDigest = true
  await visual.refreshVisualExtensions(
    world.extensions.map(extension => ({...extension, digest: 'river-digest-2'})),
    macContext
  )
  const next = visual.getVisualSelection()
  assert.equal(next.byTarget['region:navigation.stack.back'].kind, 'builtin')
  assert.equal(next.intents.global['region:navigation.stack.back'].ref, 'river.motion/effects/depth')
})

test('intent persistence is isolated from effective selection and revocation invalidates old snapshots and listeners', async t => {
  const world = worldFor(['river', 'luna', 'studio'])
  const shared = memoryStorage()
  const first = await install(world, {storage: shared})
  await visual.refreshVisualExtensions(world.extensions, macContext)
  await visual.setVisualPreference({
    scope: 'global',
    target: 'preset',
    choice: {
      kind: 'plugin',
      ref: 'studio.split/presets/clear-dream',
      document: {private: true},
      digest: 'untrusted-digest',
      permissions: ['player.control']
    }
  })
  assert.equal(shared.getItem('bilimusic.visual.intents.v1'), null)
  const raw = shared.getItem('bilimusic.visual.state.v2')
  assert.ok(raw)
  const persisted = JSON.parse(raw)
  assert.equal(persisted.version, 2)
  assert.equal(persisted.revision, 1)
  assert.deepEqual(persisted.intents.global.preset, {kind: 'plugin', ref: 'studio.split/presets/clear-dream'})
  const intentsRaw = JSON.stringify(persisted.intents)
  assert.deepEqual(Object.keys(persisted.intents).sort(), ['devices', 'global', 'regions', 'version'])
  assert.equal(intentsRaw.includes('revision'), false)
  assert.equal(intentsRaw.includes('document'), false)
  assert.equal(intentsRaw.includes('digest'), false)
  assert.equal(intentsRaw.includes('permissions'), false)
  assert.equal(raw.includes('document'), false)
  assert.equal(raw.includes('digest'), false)
  first.stop()

  const second = await install(world, {storage: shared})
  t.after(second.stop)
  await visual.refreshVisualExtensions(world.extensions, macContext)
  let snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget.preset.reference, 'studio.split/presets/clear-dream')
  assert.equal(snapshot.byTarget['layout:player'].reference, 'studio.split/layouts/compact')

  const changes = []
  const unsubscribe = visual.subscribeVisualSelection((next, change) => changes.push({next, change}))
  const previous = snapshot
  await visual.refreshVisualExtensions(
    world.extensions.filter(extension => extension.manifest.id !== 'river.motion'),
    macContext
  )
  snapshot = visual.getVisualSelection()
  assert.equal(visual.isVisualSelectionCurrent(previous), false)
  assert.ok(changes.some(item => item.change.kind === 'invalidate' && item.change.previous === previous))
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].kind, 'builtin')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reason, 'inactive')
  assert.equal(snapshot.byTarget['layout:player'].reference, 'studio.split/layouts/compact')
  assert.equal(snapshot.intents.global.preset.ref, 'studio.split/presets/clear-dream')
  unsubscribe()
})

test('cached assessments keep intrinsic expansion depth and transitive DAG budgets', () => {
  const chainWorld = createWorld()
  const chainWidgets = {}
  for (let index = 1; index <= 12; index++) {
    chainWidgets[`w${index}`] = visualWidgetDocument(index === 12 ? {type: 'space'} : {type: 'component', ref: `depth.pkg/widgets/w${index + 1}`})
  }
  const chainPackage = visualPackage('depth.pkg', {
    widgets: chainWidgets,
    layouts: {wrap: visualLayoutDocument({type: 'component', ref: 'depth.pkg/widgets/w1'})}
  })
  const chainExtension = chainWorld.add('studio', {digest: 'depth-pkg', ...chainPackage})
  const chainCatalog = visual.buildVisualCatalog({extensions: [chainExtension], documents: chainWorld.documents, context: macContext})
  assert.equal(chainCatalog.assess('depth.pkg/widgets/w1').ok, true)
  const tooDeep = chainCatalog.assess('depth.pkg/layouts/wrap')
  assert.equal(tooDeep.ok, false)
  assert.equal(tooDeep.reason, 'reference_depth')
  assert.equal(chainCatalog.assess('depth.pkg/widgets/w1').ok, true)

  const layoutWorld = createWorld()
  const block = visualWidgetDocument({
    type: 'row',
    children: Array.from({length: 127}, () => ({type: 'component', ref: 'limit.pkg/widgets/base'}))
  })
  const layoutPackage = visualPackage('limit.pkg', {
    widgets: {base: visualWidgetDocument({type: 'space'}), block},
    layouts: {
      exact: visualLayoutDocument({type: 'component', ref: 'limit.pkg/widgets/block'}),
      over: visualLayoutDocument({type: 'component', ref: 'limit.pkg/widgets/block'}, [{minWidth: 0, root: {type: 'space'}}])
    }
  })
  const layoutExtension = layoutWorld.add('studio', {digest: 'limit-pkg', ...layoutPackage})
  const layoutCatalog = visual.buildVisualCatalog({extensions: [layoutExtension], documents: layoutWorld.documents, context: macContext})
  assert.equal(layoutCatalog.assess('limit.pkg/layouts/exact').ok, true)
  const overBudget = layoutCatalog.assess('limit.pkg/layouts/over')
  assert.equal(overBudget.ok, false)
  assert.equal(overBudget.reason, 'unavailable')

  const dagWorld = createWorld()
  const alphaPackage = visualPackage('alpha.one', {
    dependencies: [{id: 'beta.two', range: '>=1.0.0'}],
    widgets: {
      base: visualWidgetDocument({type: 'space'}),
      reused: visualWidgetDocument({
        type: 'row',
        children: [
          {type: 'component', ref: 'beta.two/widgets/wide'},
          {type: 'widget', ref: 'beta.two/widgets/wide'}
        ]
      })
    }
  })
  const betaPackage = visualPackage('beta.two', {
    dependencies: [{id: 'alpha.one', range: '>=1.0.0'}],
    widgets: {
      wide: visualWidgetDocument({
        type: 'row',
        children: Array.from({length: 127}, () => ({type: 'component', ref: 'alpha.one/widgets/base'}))
      })
    }
  })
  const alpha = dagWorld.add('studio', {digest: 'alpha-dag', ...alphaPackage})
  const beta = dagWorld.add('studio', {digest: 'beta-dag', ...betaPackage})
  const dagCatalog = visual.buildVisualCatalog({extensions: [alpha, beta], documents: dagWorld.documents, context: macContext})
  assert.equal(dagCatalog.assess('beta.two/widgets/wide').ok, true)
  const duplicated = dagCatalog.assess('alpha.one/widgets/reused')
  assert.equal(duplicated.ok, false)
  assert.equal(duplicated.reason, 'unavailable')

  const deepWorld = createWorld()
  const deepAlphaWidgets = {}
  for (let index = 1; index <= 7; index++) {
    deepAlphaWidgets[`a${index}`] = visualWidgetDocument(index === 7 ? {type: 'component', ref: 'deep.beta/widgets/b1'} : {type: 'component', ref: `deep.alpha/widgets/a${index + 1}`})
  }
  const deepBetaWidgets = {}
  for (let index = 1; index <= 6; index++) {
    deepBetaWidgets[`b${index}`] = visualWidgetDocument(index === 6 ? {type: 'space'} : {type: 'component', ref: `deep.beta/widgets/b${index + 1}`})
  }
  deepAlphaWidgets.cycle = visualWidgetDocument({type: 'component', ref: 'deep.beta/widgets/cycle'})
  deepBetaWidgets.cycle = visualWidgetDocument({type: 'component', ref: 'deep.alpha/widgets/cycle'})
  const deepAlpha = deepWorld.add('studio', {
    digest: 'deep-alpha',
    ...visualPackage('deep.alpha', {dependencies: [{id: 'deep.beta', range: '>=1.0.0'}], widgets: deepAlphaWidgets})
  })
  const deepBeta = deepWorld.add('studio', {
    digest: 'deep-beta',
    ...visualPackage('deep.beta', {dependencies: [{id: 'deep.alpha', range: '>=1.0.0'}], widgets: deepBetaWidgets})
  })
  const deepCatalog = visual.buildVisualCatalog({extensions: [deepAlpha, deepBeta], documents: deepWorld.documents, context: macContext})
  const crossDeep = deepCatalog.assess('deep.alpha/widgets/a1')
  assert.equal(crossDeep.ok, false)
  assert.equal(crossDeep.reason, 'reference_depth')
  const crossCycle = deepCatalog.assess('deep.alpha/widgets/cycle')
  assert.equal(crossCycle.ok, false)
  assert.equal(crossCycle.reason, 'reference_cycle')
})

test('action permission scope rejects gestures outside the granted actions', async t => {
  const world = createWorld()
  const scopedManifest = structuredClone(fixture.visual.samples.studio.manifest)
  scopedManifest.permissions = [{name: 'player.control', scope: {actions: ['play']}}]
  const scoped = world.add('studio', {
    digest: 'studio-scoped',
    manifest: scopedManifest,
    grants: [{name: 'player.control', scope: {actions: ['play']}}]
  })
  const scopedCatalog = visual.buildVisualCatalog({extensions: [scoped], documents: world.documents, context: macContext})
  const denied = scopedCatalog.assess('studio.split/widgets/dial')
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'permission_denied')

  const volumeWorld = createWorld()
  const volumeManifest = structuredClone(fixture.visual.samples.studio.manifest)
  volumeManifest.permissions = [{name: 'player.control'}]
  const volume = volumeWorld.add('studio', {
    digest: 'studio-volume',
    manifest: volumeManifest,
    grants: [{name: 'player.control', scope: {actions: ['setVolume']}}]
  })
  const volumeCatalog = visual.buildVisualCatalog({extensions: [volume], documents: volumeWorld.documents, context: macContext})
  assert.equal(volumeCatalog.assess('studio.split/widgets/dial').ok, true)

  const revokedWorld = worldFor(['river', 'luna', 'studio'])
  const host = await install(revokedWorld)
  t.after(host.stop)
  await visual.refreshVisualExtensions(revokedWorld.extensions, macContext)
  await visual.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'studio.split/widgets/dial'})
  assert.equal(visual.getVisualSelection().byTarget['region:player.accessory'].kind, 'plugin')
  await visual.refreshVisualExtensions(
    revokedWorld.extensions.map(extension => (extension.manifest.id === 'studio.split' ? {...extension, grants: [{name: 'player.control', scope: {actions: ['play']}}]} : extension)),
    macContext
  )
  const snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:player.accessory'].kind, 'builtin')
  assert.equal(snapshot.byTarget['region:player.accessory'].reason, 'permission_denied')
})

test('same-digest revocation and account switch discard in-flight and cached documents', async t => {
  const world = worldFor(['river', 'luna', 'studio'])
  let gate = Promise.withResolvers()
  let started = Promise.withResolvers()
  let holdStudio = false
  let holdLuna = false
  const calls = []
  const host = await install(world, {
    loadDocument: async request => {
      calls.push(`${request.pluginId}|${request.digest}|${request.category}|${request.id}`)
      if (holdStudio && request.pluginId === 'studio.split') {
        started.resolve()
        await gate.promise
      }
      if (holdLuna && request.pluginId === 'luna.type') {
        started.resolve()
        await gate.promise
      }
      return world.load(request)
    }
  })
  t.after(host.stop)
  await visual.refreshVisualExtensions(world.extensions, macContext)
  await visual.setVisualPreference({scope: 'global', target: 'navigation.stack.back', choice: 'river.motion/effects/depth'})
  const before = visual.getVisualSelection()
  assert.equal(before.byTarget['region:navigation.stack.back'].kind, 'plugin')

  holdStudio = true
  const studioGate = gate
  const revoked = world.extensions.map(extension => (extension.manifest.id === 'studio.split' ? {...extension, grants: []} : extension))
  const pending = visual.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'studio.split/widgets/dial'})
  await started.promise
  const refresh = visual.refreshVisualExtensions(revoked, macContext)
  studioGate.resolve()
  await pending
  await refresh
  holdStudio = false
  let snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:player.accessory'].kind, 'builtin')
  assert.equal(snapshot.byTarget['region:player.accessory'].reason, 'permission_denied')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reference, 'river.motion/effects/depth')

  await visual.refreshVisualExtensions(world.extensions, macContext)
  await visual.clearVisualPreference({scope: 'region', target: 'region:player.accessory'})
  const callsBeforeEpoch = calls.filter(call => call.startsWith('luna.type|')).length
  const changes = []
  const unsubscribe = visual.subscribeVisualSelection((next, change) => changes.push({next, change}))
  gate = Promise.withResolvers()
  started = Promise.withResolvers()
  const lunaGate = gate
  holdLuna = true
  const switched = visual.setVisualPreference({scope: 'global', target: 'text.word.highlight', choice: 'luna.type/effects/word-highlight'})
  await started.promise
  api.epoch += 1
  const afterEpoch = visual.refreshVisualExtensions(world.extensions, macContext)
  assert.equal(visual.getVisualSelection().entries.length, 0)
  assert.equal(changes.at(-1).change.kind, 'invalidate')
  assert.equal(changes.at(-1).change.reason, 'account_changed')
  lunaGate.resolve()
  await switched
  await afterEpoch
  holdLuna = false
  snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:text.word.highlight'].reference, 'luna.type/effects/word-highlight')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reference, 'river.motion/effects/depth')
  assert.ok(calls.filter(call => call.startsWith('luna.type|')).length > callsBeforeEpoch)
  assert.equal(visual.isVisualSelectionCurrent(before), false)
  unsubscribe()
})

test('transitive cross-package references are not loaded before dependency authorization', async t => {
  const world = createWorld()
  const luna = world.add('luna', {digest: 'luna-present'})
  const rogueLayout = visualLayoutDocument({type: 'component', ref: 'luna.type/effects/word-highlight'})
  const roguePackage = visualPackage('rogue.pkg', {
    dependencies: [{id: 'luna.type', range: '>=1.0.0', platforms: ['windows']}],
    layouts: {bad: rogueLayout}
  })
  const rogue = world.add('studio', {digest: 'rogue-layout', ...roguePackage})
  const calls = []
  const host = await install(world, {
    loadDocument: request => {
      calls.push(`${request.pluginId}|${request.category}|${request.id}`)
      return world.load(request)
    }
  })
  t.after(host.stop)
  await visual.refreshVisualExtensions([rogue, luna], macContext)
  await visual.setVisualPreference({scope: 'region', target: 'layout:player', choice: 'rogue.pkg/layouts/bad'})
  const snapshot = visual.getVisualSelection()
  assert.equal(snapshot.byTarget['layout:player'].kind, 'builtin')
  assert.equal(snapshot.byTarget['layout:player'].reason, 'reference_denied')
  assert.equal(
    calls.some(call => call.startsWith('luna.type|')),
    false
  )
})
