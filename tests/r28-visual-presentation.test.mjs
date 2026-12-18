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
        documents.set(reference, {digest, document: structuredClone(files[contribution.entry])})
      }
    }
    extensions.push(extension)
    return extension
  }
  async function load(request) {
    const key = `${request.pluginId}/${request.category}/${request.id}`
    const found = documents.get(key)
    if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
    return {digest: request.digest, document: structuredClone(found.document)}
  }
  return {documents, extensions, add, load}
}

function worldFor(names, options = {}) {
  const world = createWorld()
  for (const name of names) world.add(name, options[name])
  return world
}

async function install(world, options = {}) {
  const stop = visual.installVisualHost({storage: options.storage ?? memoryStorage(), loadDocument: options.loadDocument ?? (request => world.load(request))})
  await visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', ...(options.context ?? {})})
  await visual.whenVisualSelectionSettled()
  return stop
}

function fakeElement(initial = {}) {
  const values = new Map(Object.entries(initial))
  const style = {
    getPropertyValue(name) {
      return values.get(name) ?? ''
    },
    getPropertyPriority() {
      return ''
    },
    setProperty(name, value) {
      values.set(name, String(value))
    },
    removeProperty(name) {
      const previous = values.get(name) ?? ''
      values.delete(name)
      return previous
    }
  }
  return {style, values}
}

function manualScope() {
  let now = 0
  let next = 1
  const frames = new Map()
  return {
    now: () => now,
    requestAnimationFrame(callback) {
      const id = next++
      frames.set(id, callback)
      return id
    },
    cancelAnimationFrame(id) {
      frames.delete(id)
    },
    setTime(value) {
      now = value
    },
    runFrame(time = now) {
      now = time
      const entries = [...frames.values()]
      frames.clear()
      for (const callback of entries) callback(time)
    },
    pendingFrames: () => frames.size
  }
}

function fakeDocument() {
  const target = new EventTarget()
  target.visibilityState = 'visible'
  return target
}

test('R27 selection precompiles and mounts controlled roles with styles, fallback and cleanup', async t => {
  const world = worldFor(['river', 'luna', 'studio'])
  const savedDocument = globalThis.document
  const doc = fakeDocument()
  globalThis.document = doc
  const stop = await install(world)
  const presenter = visual.createVisualPresenter({mode: 'base'})
  t.after(() => {
    presenter.destroy()
    stop()
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
  })

  const content = fakeElement({'transform': 'translateZ(0)'})
  const scrim = fakeElement({'opacity': '0.5'})
  const decoration = fakeElement()
  const depth = presenter.mount({
    target: 'region:navigation.stack.back',
    role: 'navigation.stack',
    targets: {'destination.content': content, 'destination.scrim': scrim, 'source.decoration': decoration}
  })
  assert.equal(depth.status.kind, 'fallback')
  assert.equal(depth.status.reason, 'not_selected')

  await visual.setVisualPreference({scope: 'region', target: 'navigation.stack.back', choice: 'river.motion/effects/depth'})
  await visual.whenVisualSelectionSettled()
  assert.equal(depth.status.kind, 'active')
  assert.equal(depth.status.reference, 'river.motion/effects/depth')
  assert.equal(depth.status.role, 'navigation.stack')
  assert.equal(depth.compiled.kind, 'effect')
  assert.ok(depth.executor)
  assert.equal(presenter.stats().budget.tracks, 3)
  assert.equal(presenter.stats().compileFailures, 0)

  depth.executor.seek(0.5)
  const midScale = Number(/scale\(([0-9.]+)\)/.exec(content.style.getPropertyValue('transform'))?.[1])
  assert.ok(midScale > 0.96 && midScale < 1, `expected eased scale between 0.96 and 1, got ${midScale}`)
  assert.match(scrim.style.getPropertyValue('opacity'), /^0\.07/)
  assert.match(decoration.style.getPropertyValue('border-radius'), /^18px/)
  assert.equal(depth.executor.stats().activeLeases, 3)

  // Removing every bound target falls back to the host and restores inline styles.
  depth.setTargets({})
  assert.equal(depth.status.kind, 'fallback')
  assert.equal(depth.status.reason, 'no_targets')
  assert.equal(depth.executor, undefined)
  assert.equal(content.style.getPropertyValue('transform'), 'translateZ(0)')
  assert.equal(scrim.style.getPropertyValue('opacity'), '0.5')
  assert.equal(decoration.style.getPropertyValue('border-radius'), '')

  // Re-binding mounts a fresh executor for the same compiled effect.
  depth.bindTarget('destination.content', content)
  assert.equal(depth.status.kind, 'active')
  depth.executor.seek(1)
  assert.match(content.style.getPropertyValue('transform'), /scale\(1\)/)
  assert.equal(scrim.style.getPropertyValue('opacity'), '0.5')

  // Role mismatch falls back instead of writing into a role the effect did not match.
  await visual.setVisualPreference({scope: 'region', target: 'region:navigation.stack.back', choice: 'luna.type/effects/word-highlight'})
  await visual.whenVisualSelectionSettled()
  assert.equal(depth.status.kind, 'fallback')
  assert.equal(depth.status.reason, 'role_mismatch')
  assert.equal(content.style.getPropertyValue('transform'), 'translateZ(0)')

  // A selected widget compiles for controlled gesture metadata without creating an executor.
  await visual.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'studio.split/widgets/dial'})
  await visual.whenVisualSelectionSettled()
  const widget = presenter.mount({target: 'region:player.accessory'})
  assert.equal(widget.status.kind, 'active')
  assert.equal(widget.status.category, 'widgets')
  assert.equal(widget.compiled.kind, 'widget')
  assert.equal(widget.compiled.gestures.length, 2)
  assert.equal(widget.executor, undefined)

  // Revocation releases the active executor, restores styles and clears scheduler subscribers.
  await visual.setVisualPreference({scope: 'region', target: 'navigation.stack.back', choice: 'river.motion/effects/depth'})
  await visual.whenVisualSelectionSettled()
  assert.equal(depth.status.kind, 'active')
  depth.executor.seek(0.2)
  const previous = depth.status
  await visual.refreshVisualExtensions(
    world.extensions.filter(extension => extension.manifest.id !== 'river.motion'),
    {platform: 'macos', device: 'desktop'}
  )
  await visual.whenVisualSelectionSettled()
  assert.equal(visual.isVisualSelectionCurrent(presenter.snapshot), true)
  assert.equal(depth.status.kind, 'fallback')
  assert.equal(depth.status.reason, 'inactive')
  assert.notEqual(depth.status, previous)
  assert.equal(depth.executor, undefined)
  assert.equal(content.style.getPropertyValue('transform'), 'translateZ(0)')
  assert.equal(presenter.stats().compiled, 1)
  assert.equal(presenter.stats().scheduler.subscribers, 0)
})

test('word highlight compiles with preset params, seeks backwards and cleans up on dispose', async t => {
  const world = worldFor(['luna', 'studio'])
  const stop = await install(world)
  const presenter = visual.createVisualPresenter({mode: 'base'})
  t.after(() => {
    presenter.destroy()
    stop()
  })
  const word = fakeElement({'color': 'rgb(1, 2, 3)'})
  const translation = fakeElement({'opacity': '0.2'})
  const mount = presenter.mount({
    target: 'region:player.lyrics',
    role: 'text.word',
    targets: {'text.word': word, 'text.translation': translation}
  })
  await visual.setVisualPreference({scope: 'region', target: 'region:player.lyrics', choice: 'luna.type/effects/word-highlight'})
  await visual.whenVisualSelectionSettled()
  assert.equal(mount.status.kind, 'active')
  assert.equal(mount.status.reference, 'luna.type/effects/word-highlight')

  const first = mount.executor.seek(0.25, {inputs: {'lyrics.word': 0.25}})
  const firstColor = word.style.getPropertyValue('color')
  const firstOpacity = translation.style.getPropertyValue('opacity')
  mount.executor.seek(1, {inputs: {'lyrics.word': 1}})
  mount.executor.seek(0.25, {inputs: {'lyrics.word': 0.25}})
  assert.equal(word.style.getPropertyValue('color'), firstColor)
  assert.equal(translation.style.getPropertyValue('opacity'), firstOpacity)
  assert.match(firstColor, /^rgba\(/)
  assert.ok(first.values['text.word'].scale > 1)

  // Explicit revocation keeps the host-builtin fallback and restores original styles.
  visual.disposeVisualSelection('test_dispose')
  assert.equal(mount.status.kind, 'fallback')
  assert.equal(mount.status.reason, 'not_selected')
  assert.equal(mount.executor, undefined)
  assert.equal(word.style.getPropertyValue('color'), 'rgb(1, 2, 3)')
  assert.equal(translation.style.getPropertyValue('opacity'), '0.2')
  assert.equal(presenter.stats().scheduler.subscribers, 0)
})

test('compile failure does not replace the last valid presentation and reports retained failure', async t => {
  const badPreset = structuredClone(fixture.visual.samples.studio.files['presets/clear-dream.json'])
  badPreset.params.accent = 'not-a-color'
  const studioManifest = structuredClone(fixture.visual.samples.studio.manifest)
  studioManifest.contributes.presets.push({id: 'clear-dream-bad', title: '错误参数', entry: 'presets/clear-dream-bad.json'})
  const world = createWorld()
  world.add('luna')
  world.add('studio', {
    manifest: studioManifest,
    files: {
      ...fixture.visual.samples.studio.files,
      'presets/clear-dream-bad.json': badPreset
    }
  })
  const stop = await install(world)
  const failures = []
  const presenter = visual.createVisualPresenter({
    mode: 'base',
    onError: failure => failures.push(failure)
  })
  t.after(() => {
    presenter.destroy()
    stop()
  })
  const word = fakeElement()
  const translation = fakeElement()
  const mount = presenter.mount({
    target: 'region:player.lyrics',
    role: 'text.word',
    targets: {'text.word': word, 'text.translation': translation}
  })
  await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream'})
  await visual.whenVisualSelectionSettled()
  const selection = visual.getVisualSelection()
  assert.equal(selection.byTarget['region:player.lyrics'].reference, 'luna.type/effects/word-highlight')
  assert.equal(selection.byTarget['region:player.lyrics'].source, 'preset')
  assert.equal(mount.status.kind, 'active')
  const activeExecutor = mount.executor
  activeExecutor.seek(1, {inputs: {'lyrics.word': 1}})
  const highlighted = word.style.getPropertyValue('color')
  assert.match(highlighted, /^rgba\(/)

  // Switching to a preset with an invalid color override fails compilation
  // after R27 resolves it; the previous compiled presentation stays active.
  await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream-bad'})
  await visual.whenVisualSelectionSettled()
  const changed = visual.getVisualSelection()
  assert.equal(changed.preset.reference, 'studio.split/presets/clear-dream-bad')
  assert.equal(changed.byTarget['region:player.lyrics'].reference, 'luna.type/effects/word-highlight')
  assert.equal(changed.byTarget['region:player.lyrics'].source, 'preset')
  assert.equal(changed.preset.params.accent, 'not-a-color')

  assert.equal(mount.status.kind, 'active')
  assert.equal(mount.status.reference, 'luna.type/effects/word-highlight')
  assert.equal(mount.executor, activeExecutor)
  assert.equal(mount.executor.released, false)
  assert.equal(word.style.getPropertyValue('color'), highlighted)
  assert.ok(failures.some(failure => failure.phase === 'compile' && failure.retained === true))
  assert.equal(presenter.stats().lastFailure.retained, true)
  assert.equal(presenter.stats().compileFailures >= 1, true)

  // The retained config stays controllable and still restores on revocation.
  mount.executor.seek(0.25, {inputs: {'lyrics.word': 0.25}})
  assert.notEqual(word.style.getPropertyValue('color'), '')
  visual.invalidateVisualSession('account_changed')
  assert.equal(mount.status.kind, 'fallback')
  assert.equal(mount.executor, undefined)
  assert.equal(word.style.getPropertyValue('color'), '')
  assert.equal(translation.style.getPropertyValue('opacity'), '')
})

function retainedSourceWorld() {
  const altManifest = structuredClone(fixture.visual.samples.luna.manifest)
  altManifest.id = 'luna.alt'
  const badPreset = structuredClone(fixture.visual.samples.studio.files['presets/clear-dream.json'])
  badPreset.bindings['player.lyrics'] = 'luna.alt/effects/word-highlight'
  badPreset.params.accent = 'not-a-color'
  const studioManifest = structuredClone(fixture.visual.samples.studio.manifest)
  studioManifest.dependencies.push({id: 'luna.alt', range: '>=1.0.0'})
  studioManifest.contributes.presets.push({id: 'clear-dream-bad', title: '错误参数', entry: 'presets/clear-dream-bad.json'})
  const world = createWorld()
  world.add('luna')
  world.add('luna-alt', {manifest: altManifest, files: fixture.visual.samples.luna.files})
  world.add('studio', {
    manifest: studioManifest,
    files: {...fixture.visual.samples.studio.files, 'presets/clear-dream-bad.json': badPreset}
  })
  return world
}

test('retained compile failure releases the previous mount when its source is uninstalled', async t => {
  const world = retainedSourceWorld()
  const stop = await install(world)
  const failures = []
  const presenter = visual.createVisualPresenter({mode: 'base', onError: failure => failures.push(failure)})
  t.after(() => {
    presenter.destroy()
    stop()
  })
  const word = fakeElement()
  const translation = fakeElement()
  const mount = presenter.mount({
    target: 'region:player.lyrics',
    role: 'text.word',
    targets: {'text.word': word, 'text.translation': translation}
  })
  await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream'})
  await visual.whenVisualSelectionSettled()
  assert.equal(mount.status.kind, 'active')
  assert.equal(mount.status.reference, 'luna.type/effects/word-highlight')
  const executor = mount.executor
  executor.seek(1, {inputs: {'lyrics.word': 1}})
  assert.match(word.style.getPropertyValue('color'), /^rgba\(/)

  // The selected preset now resolves to another plugin whose params fail to
  // compile; the previous luna.type mount is retained for the moment.
  await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream-bad'})
  await visual.whenVisualSelectionSettled()
  assert.equal(visual.getVisualSelection().byTarget['region:player.lyrics'].reference, 'luna.alt/effects/word-highlight')
  assert.equal(mount.status.kind, 'active')
  assert.equal(mount.status.reference, 'luna.type/effects/word-highlight')
  assert.equal(mount.executor, executor)
  assert.ok(failures.some(failure => failure.phase === 'compile' && failure.retained === true))

  // A refresh while the retained source is still installed and unchanged keeps it.
  presenter.refresh()
  assert.equal(mount.status.kind, 'active')
  assert.equal(mount.executor, executor)

  // Uninstalling luna.type no longer invalidates the R27 snapshot (it points
  // at luna.alt), so the next presenter refresh must verify the retained source.
  await visual.refreshVisualExtensions(
    world.extensions.filter(extension => extension.manifest.id !== 'luna.type'),
    {platform: 'macos', device: 'desktop'}
  )
  await visual.whenVisualSelectionSettled()
  assert.equal(visual.getVisualSelection().byTarget['region:player.lyrics'].reference, 'luna.alt/effects/word-highlight')
  presenter.refresh()
  assert.equal(mount.status.kind, 'fallback')
  assert.equal(mount.status.reason, 'compile_failed')
  assert.equal(mount.executor, undefined)
  assert.equal(executor.released, true)
  assert.equal(word.style.getPropertyValue('color'), '')
  assert.equal(translation.style.getPropertyValue('opacity'), '')
  assert.equal(presenter.stats().scheduler.subscribers, 0)
  assert.equal(presenter.stats().lastFailure.retained, false)
})

test('retained compile failure releases the previous mount when its source changes', async t => {
  const world = retainedSourceWorld()
  const stop = await install(world)
  const presenter = visual.createVisualPresenter({mode: 'base'})
  t.after(() => {
    presenter.destroy()
    stop()
  })
  const word = fakeElement()
  const mount = presenter.mount({
    target: 'region:player.lyrics',
    role: 'text.word',
    targets: {'text.word': word, 'text.translation': fakeElement()}
  })
  await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream'})
  await visual.whenVisualSelectionSettled()
  const executor = mount.executor
  await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream-bad'})
  await visual.whenVisualSelectionSettled()
  assert.equal(mount.executor, executor)

  // Reinstalling luna.type with a new digest does not invalidate the snapshot
  // either; the old retained reference must not survive the refresh.
  await visual.refreshVisualExtensions(
    world.extensions.map(extension => (extension.manifest.id === 'luna.type' ? {...extension, digest: 'luna-digest-2'} : extension)),
    {platform: 'macos', device: 'desktop'}
  )
  await visual.whenVisualSelectionSettled()
  presenter.refresh()
  assert.equal(mount.status.kind, 'fallback')
  assert.equal(mount.status.reason, 'compile_failed')
  assert.equal(mount.executor, undefined)
  assert.equal(executor.released, true)
  assert.equal(word.style.getPropertyValue('color'), '')
})

test('compile failure without a valid previous config stays on builtin fallback', async t => {
  const badPreset = structuredClone(fixture.visual.samples.studio.files['presets/clear-dream.json'])
  badPreset.params.accent = '#12'
  const world = createWorld()
  world.add('luna')
  world.add('studio', {digest: 'studio-bad-first', files: {...fixture.visual.samples.studio.files, 'presets/clear-dream.json': badPreset}})
  const stop = await install(world)
  const failures = []
  const presenter = visual.createVisualPresenter({onError: failure => failures.push(failure)})
  t.after(() => {
    presenter.destroy()
    stop()
  })
  await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream'})
  await visual.whenVisualSelectionSettled()
  const mount = presenter.mount({
    target: 'region:player.lyrics',
    role: 'text.word',
    targets: {'text.word': fakeElement(), 'text.translation': fakeElement()}
  })
  assert.equal(mount.status.kind, 'fallback')
  assert.equal(mount.status.reason, 'compile_failed')
  assert.equal(mount.status.code, 'invalid_document')
  assert.equal(mount.executor, undefined)
  assert.equal(mount.compiled, undefined)
  assert.ok(failures.some(failure => failure.phase === 'compile' && failure.retained === false))
})

test('reduced motion suppresses decoration mounts while preserving direct selection and re-enables after', async t => {
  const world = worldFor(['river', 'luna'])
  const stop = await install(world, {context: {reducedMotion: true}})
  const presenter = visual.createVisualPresenter({mode: 'auto'})
  t.after(() => {
    presenter.destroy()
    stop()
  })
  const content = fakeElement()
  const mount = presenter.mount({
    target: 'region:navigation.stack.back',
    role: 'navigation.stack',
    targets: {'destination.content': content, 'destination.scrim': fakeElement(), 'source.decoration': fakeElement()}
  })
  await visual.setVisualPreference({scope: 'region', target: 'navigation.stack.back', choice: 'river.motion/effects/depth'})
  await visual.whenVisualSelectionSettled()
  assert.equal(mount.status.kind, 'fallback')
  assert.equal(mount.status.reason, 'reduced_motion')
  assert.equal(mount.executor, undefined)
  assert.equal(content.style.getPropertyValue('transform'), '')

  await visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
  await visual.whenVisualSelectionSettled()
  assert.equal(mount.status.kind, 'active')
  assert.equal(mount.executor.stats().reducedMotion, false)
  mount.executor.seek(1)
  assert.match(content.style.getPropertyValue('transform'), /scale\(1\)/)
})

test('one shared scheduler drives multiple presenters, visibility pauses and resumes, and rapid cycles restore baseline', async t => {
  const world = worldFor(['river'])
  const savedDocument = globalThis.document
  const doc = fakeDocument()
  globalThis.document = doc
  const stop = await install(world)
  const scope = manualScope()
  const presenterA = visual.createVisualPresenter({scope, mode: 'base'})
  const presenterB = visual.createVisualPresenter({scope, mode: 'base'})
  t.after(() => {
    presenterA.destroy()
    presenterB.destroy()
    stop()
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
  })
  await visual.setVisualPreference({scope: 'region', target: 'navigation.stack.back', choice: 'river.motion/effects/depth'})
  await visual.whenVisualSelectionSettled()
  const elementA = fakeElement()
  const elementB = fakeElement()
  const mountA = presenterA.mount({target: 'region:navigation.stack.back', role: 'navigation.stack', targets: {'destination.content': elementA}})
  const mountB = presenterB.mount({target: 'region:navigation.stack.back', role: 'navigation.stack', targets: {'destination.content': elementB}})
  assert.equal(mountA.status.kind, 'active')
  assert.equal(mountB.status.kind, 'active')
  mountA.executor.play({durationMs: 200, from: 0, to: 1})
  mountB.executor.play({durationMs: 300, from: 0, to: 1})
  assert.equal(scope.pendingFrames(), 1, 'one shared rAF loop for the window')

  // Hidden documents pause active playback without releasing compiled mounts.
  doc.visibilityState = 'hidden'
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(mountA.executor.stats().playing, false)
  assert.equal(mountA.executor.stats().paused, true)
  assert.equal(mountB.executor.stats().paused, true)
  assert.equal(scope.pendingFrames(), 0)
  doc.visibilityState = 'visible'
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(mountA.executor.stats().paused, false)
  assert.equal(mountB.executor.stats().paused, false)
  assert.equal(scope.pendingFrames(), 1)
  scope.runFrame(16)
  assert.ok(presenterA.stats().executors[0].progress >= 0)
  presenterA.destroy()
  presenterB.destroy()
  assert.equal(scope.pendingFrames(), 0)

  // 50 open/close cycles keep styles, leases and scheduler at baseline.
  const original = fakeElement({'transform': 'none'})
  for (let index = 0; index < 50; index++) {
    const presenter = visual.createVisualPresenter({scope, mode: 'base'})
    const mount = presenter.mount({target: 'region:navigation.stack.back', role: 'navigation.stack', targets: {'destination.content': original}})
    assert.equal(mount.status.kind, 'active')
    mount.executor.seek(index % 2 === 0 ? 0.25 : 0.75)
    presenter.destroy()
  }
  assert.equal(original.style.getPropertyValue('transform'), 'none')
  assert.equal(scope.pendingFrames(), 0)
  const finalPresenter = visual.createVisualPresenter({scope, mode: 'base'})
  const finalMount = finalPresenter.mount({target: 'region:navigation.stack.back', role: 'navigation.stack', targets: {'destination.content': original}})
  finalMount.executor.seek(1)
  assert.equal(finalMount.status.kind, 'active')
  assert.match(original.style.getPropertyValue('transform'), /scale\(1\)/)
  assert.equal(finalPresenter.stats().executors[0].activeLeases, 1)
  finalPresenter.destroy()
  assert.equal(original.style.getPropertyValue('transform'), 'none')
  assert.equal(scope.pendingFrames(), 0)
})

test('single-writer registry preserves the active owner when two presenters target the same role element', async t => {
  const world = worldFor(['river'])
  const stop = await install(world)
  const presenterA = visual.createVisualPresenter({mode: 'base'})
  const presenterB = visual.createVisualPresenter({mode: 'base'})
  t.after(() => {
    presenterA.destroy()
    presenterB.destroy()
    stop()
  })
  await visual.setVisualPreference({scope: 'region', target: 'navigation.stack.back', choice: 'river.motion/effects/depth'})
  await visual.whenVisualSelectionSettled()
  const shared = fakeElement()
  const mountA = presenterA.mount({target: 'region:navigation.stack.back', role: 'navigation.stack', targets: {'destination.content': shared}})
  const mountB = presenterB.mount({target: 'region:navigation.stack.back', role: 'navigation.stack', targets: {'destination.content': shared}})
  mountA.executor.seek(0.5)
  const owned = shared.style.getPropertyValue('transform')
  mountB.executor.seek(0.1)
  assert.equal(shared.style.getPropertyValue('transform'), owned)
  assert.ok(mountB.executor.stats().errors >= 1)
  assert.equal(mountB.executor.stats().lastError.code, 'writer_conflict')
  assert.equal(mountA.executor.stats().errors, 0)

  presenterA.destroy()
  assert.equal(shared.style.getPropertyValue('transform'), '')
  const presenterC = visual.createVisualPresenter({mode: 'base'})
  const mountC = presenterC.mount({target: 'region:navigation.stack.back', role: 'navigation.stack', targets: {'destination.content': shared}})
  mountC.executor.seek(1)
  assert.equal(mountC.executor.stats().errors, 0)
  assert.match(shared.style.getPropertyValue('transform'), /scale\(1\)/)
  presenterC.destroy()
  assert.equal(shared.style.getPropertyValue('transform'), '')
})
