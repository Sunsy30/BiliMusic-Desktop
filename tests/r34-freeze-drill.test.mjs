import assert from 'node:assert/strict'
import {readFile, readdir} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'
import {validateProject} from '../packages/plugin-tools/dist/project.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
dom.window.matchMedia = query => ({matches: false, media: query, addEventListener() {}, removeEventListener() {}})
dom.window.HTMLCanvasElement.prototype.getContext = () => ({drawImage() {}})

const bundle = await build({
  stdin: {
    contents: `
      export * as visual from './src/features/visual/index'
      export * as compiler from './src/features/visual/compiler'
      export * as sampler from './src/features/visual/sampler'
      export * as motion from './src/features/visual/motion'
      export * as navigation from './src/features/motion/navigationRuntime'
      export * as shared from './src/features/motion/sharedElements'
      export * as volume from './src/features/player/visualVolumeModel'
      export * as arbiter from './src/features/motion/visualGestureArbiter'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
  plugins: [
    {
      name: 'r34-drill-tauri',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri-core', namespace: 'r34'}))
        builder.onLoad({filter: /.*/, namespace: 'r34'}, () => ({contents: 'export const isTauri=()=>false;export const invoke=async()=>null;', loader: 'js'}))
      }
    }
  ]
})
const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

const readJson = async path => JSON.parse(await readFile(new URL(`../${path}`, import.meta.url), 'utf8'))
const platforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
const authorProjects = ['aurora.light', 'tide.flight', 'ridge.nav']
const visualDirs = ['silver.classic', 'eclipse.glow', 'amber.glass', 'vinyl.retro', 'stardust.flow', 'clear.dream', 'luna.type', 'river.motion', 'studio.split']

test.after(() => removeDom(dom))

async function loadPackages() {
  const extensions = []
  const documents = new Map()
  for (const project of authorProjects) {
    const base = `plugins/visual-r34/authors/${project}`
    const manifest = await readJson(`${base}/manifest.json`)
    const digest = `${project}-digest`
    extensions.push({manifest, grants: [], digest})
    for (const item of manifest.contributes.effects ?? []) {
      documents.set(`${manifest.id}/effects/${item.id}`, {digest, document: await readJson(`${base}/${item.entry}`)})
    }
  }
  for (const dir of visualDirs) {
    const base = `plugins/visual/${dir}`
    const manifest = await readJson(`${base}/manifest.json`)
    const digest = `${dir}-digest`
    extensions.push({manifest, grants: (manifest.permissions ?? []).map(permission => ({name: permission.name})), digest})
    for (const category of ['layouts', 'widgets', 'effects', 'presets']) {
      for (const item of manifest.contributes?.[category] ?? []) {
        documents.set(`${manifest.id}/${category}/${item.id}`, {digest, document: await readJson(`${base}/${item.entry}`)})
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
      const found = world.documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(found.document)}
    }
  })
  try {
    await api.visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
    await api.visual.whenVisualSelectionSettled()
  } catch (error) {
    stop()
    throw error
  }
  return stop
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
    runFrame(time = now) {
      now = time
      const entries = [...frames.values()]
      frames.clear()
      for (const callback of entries) callback(time)
    },
    pendingFrames: () => frames.size
  }
}

function rect(x, y, width, height) {
  return {x, y, width, height, left: x, top: y, right: x + width, bottom: y + height, toJSON: () => ({x, y, width, height})}
}

function box(rectValue, options = {}) {
  const element = document.createElement(options.tag ?? 'div')
  element.getBoundingClientRect = () => rect(rectValue.x, rectValue.y, rectValue.width, rectValue.height)
  if (options.radius !== undefined) {
    for (const property of ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius']) element.style[property] = `${options.radius}px`
  }
  return element
}

function artworkItem(key, rectValue, radius = 12) {
  const element = box(rectValue, {radius})
  element.dataset.visualRole = 'artwork'
  element.dataset.visualKey = key
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', {value: true, configurable: true})
  Object.defineProperty(image, 'naturalWidth', {value: 120, configurable: true})
  Object.defineProperty(image, 'naturalHeight', {value: 120, configurable: true})
  image.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>'
  element.append(image)
  return element
}

test('external author projects validate and all eight effects plus six R33 presets are present', async () => {
  const effects = new Map()
  for (const project of authorProjects) {
    const manifest = await validateProject(`plugins/visual-r34/authors/${project}`)
    for (const item of manifest.contributes.effects ?? []) effects.set(`${manifest.id}/effects/${item.id}`, item.title)
  }
  assert.deepEqual([...effects.values()].sort(), ['双语错峰', '下载掠光', '频段背景', '封面弧线飞行', '弧形逐字', '返回回拖', '页面景深', '黑胶舞台'].sort())
  assert.equal(effects.size, 8)

  for (const dir of visualDirs) {
    const manifest = await validateProject(`plugins/visual/${dir}`)
    assert.equal(manifest.entry, null, dir)
  }
  for (const dir of visualDirs.slice(0, 6)) {
    const manifest = await readJson(`plugins/visual/${dir}/manifest.json`)
    assert.equal(manifest.contributes.presets.length, 1, dir)
    assert.equal(manifest.contributes.presets[0].entry, 'presets/player.json', dir)
  }
})

test('host sources contain no new effect names, plugin IDs or theme branches', async () => {
  const roots = ['src/features/visual', 'src/features/motion', 'src/features/lyrics', 'src/features/downloads']
  const files = []
  async function walk(relative) {
    for (const entry of await readdir(new URL(`../${relative}`, import.meta.url), {withFileTypes: true})) {
      const path = `${relative}/${entry.name}`
      if (entry.isDirectory()) await walk(path)
      else if (/\.(?:ts|tsx)$/.test(entry.name)) files.push(path)
    }
  }
  for (const root of roots) await walk(root)
  files.push('src/app/App.tsx')
  const forbidden = [...authorProjects, 'arc-word', 'bilingual-stagger', 'vinyl-stage', 'bands-backdrop', 'page-depth', 'back-scrub', 'cover-arc', 'download-gleam', '弧形逐字', '双语错峰', '黑胶舞台', '频段背景', '页面景深', '返回回拖', '封面弧线飞行', '下载掠光']
  for (const file of files) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
    for (const token of forbidden) assert.equal(source.includes(token), false, `${file} contains ${token}`)
  }
})

test('turntable input replay drives the production gesture model through wrap, deadzone, clamp, tap, cancel and keyboard paths', async () => {
  const fixture = await readJson('plugins/visual-r34/replay/turntable-input.json')
  const manifest = await readJson('plugins/visual/studio.split/manifest.json')
  const widget = api.compiler.compileVisualWidget(await readJson('plugins/visual/studio.split/widgets/dial.json'), {manifest, platforms})
  const geometry = fixture.geometry
  const pointAt = angle => ({
    x: geometry.center.x + Math.cos((angle * Math.PI) / 180) * geometry.radius,
    y: geometry.center.y + Math.sin((angle * Math.PI) / 180) * geometry.radius,
    time: 0
  })
  for (const item of fixture.cases) {
    const state = {volume: item.initialVolume ?? fixture.initialVolume, calls: []}
    const scope = manualScope()
    const scheduler = new api.sampler.VisualFrameScheduler(scope)
    const model = api.volume.createVisualVolumeModel({
      widget,
      manifest,
      platforms,
      getVolume: () => state.volume,
      onVolume: value => {
        state.volume = value
        state.calls.push({action: 'player.setVolume', value})
      },
      onAction: (action, value) => state.calls.push({action, value}),
      scheduler,
      scope,
      now: () => scope.now(),
      dialGeometry: () => ({left: 0, top: 0, width: 200, height: 200, center: geometry.center, radius: geometry.radius}),
      barGeometry: () => geometry.bar
    })
    const sweep = step => {
      if (step.point) return step.point
      if (step.angle !== undefined) return pointAt(step.angle)
      return {x: step.x ?? 0, y: geometry.bar.top + 18, time: 0}
    }
    for (const step of item.steps) replayTestStep({model, item, step, state, sweep})
    model.destroy(true)
  }
})

function replayTestStep({model, item, step, state, sweep}) {
  if (step.op === 'begin') {
    assert.equal(model.begin(step.kind ?? item.kind, sweep(step)), true, `${item.id}.begin`)
    return
  }
  if (step.op === 'move') {
    const preview = model.move(step.kind ?? item.kind, sweep(step))
    const runtime = model.stats().runtime
    if (step.expect?.delta !== undefined) assert.equal(runtime.delta, step.expect.delta, `${item.id} delta`)
    if (step.expect?.angle !== undefined) assert.equal(runtime.angle, step.expect.angle, `${item.id} angle`)
    if (step.expect?.inDeadzone !== undefined) assert.equal(runtime.inDeadzone, step.expect.inDeadzone, `${item.id} deadzone`)
    if (step.expect?.preview !== undefined) assert.ok(Math.abs(preview - step.expect.preview) < 1e-9, `${item.id} preview ${preview}`)
    return
  }
  if (step.op === 'end') {
    model.end(step.kind ?? item.kind, sweep(step))
    if (step.expect?.actions)
      assert.deepEqual(
        state.calls.map(call => call.action),
        step.expect.actions,
        item.id
      )
    if (step.expect?.dispatched !== undefined) assert.equal(model.gateway.stats().dispatched, step.expect.dispatched, item.id)
    return
  }
  if (step.op === 'cancel') {
    if (step.reason === 'system-back') api.arbiter.cancelLocalVisualGestures(step.reason)
    else model.cancel(step.kind ?? item.kind, step.reason)
    if (step.expect?.dispatched !== undefined) assert.equal(model.gateway.stats().dispatched, step.expect.dispatched, item.id)
    assert.equal(state.calls.length, 0, `${item.id} cancel commits zero`)
    return
  }
  if (step.op === 'step') {
    const result = model.step(step.kind, step.direction)
    assert.equal(result?.action, step.expect.action, item.id)
    assert.equal(result?.value, step.expect.value, item.id)
  }
}

test('cover arc flight and navigation effects run through production navigation, shared-element and path sampling', async t => {
  const world = await loadPackages()
  const stop = await installHost(world)
  t.after(stop)
  await api.visual.setVisualPreference({scope: 'region', target: 'artwork.back', choice: 'tide.flight/effects/cover-arc'})
  await api.visual.setVisualPreference({scope: 'region', target: 'navigation.stack.back', choice: 'ridge.nav/effects/back-scrub'})
  await api.visual.whenVisualSelectionSettled()
  const snapshot = api.visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:artwork.back'].reference, 'tide.flight/effects/cover-arc')
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reference, 'ridge.nav/effects/back-scrub')

  const scope = manualScope()
  const scheduler = new api.sampler.VisualFrameScheduler(scope)
  const registry = new api.motion.VisualWriterRegistry()
  const controller = api.navigation.createNavigationVisualController({scope, scheduler, writerRegistry: registry, document, now: () => scheduler.now()})
  t.after(() => controller.dispose())

  const sourceRoot = box({x: 0, y: 0, width: 390, height: 700})
  const targetRoot = box({x: 0, y: 0, width: 390, height: 700})
  const sourceCover = artworkItem('track:cover', {x: 20, y: 40, width: 120, height: 120}, 16)
  const targetCover = artworkItem('track:cover', {x: 70, y: 250, width: 250, height: 250}, 12)
  sourceRoot.append(sourceCover)
  targetRoot.append(targetCover)
  document.body.append(sourceRoot, targetRoot)
  t.after(() => {
    sourceRoot.remove()
    targetRoot.remove()
  })

  const session = controller.begin({
    kind: 'route',
    intent: 'back',
    role: 'navigation.stack',
    shared: true,
    sourceRoot,
    targetRoot,
    trigger: sourceCover,
    durationMs: 300,
    reducedMotion: false
  })
  assert.equal(session.effectEntry.reference, 'ridge.nav/effects/back-scrub')
  assert.equal(session.flight.pairs.length, 1)
  const proxy = session.flight.layer.children[0]
  const effectLayer = proxy.querySelector('.visual-shared-effect-layer')
  assert.ok(effectLayer)
  const samples = [0, 0.25, 0.7, 0.25, 0, 1]
  const styles = samples.map(value => {
    session.seek(value)
    return {
      proxy: proxy.style.transform,
      effect: effectLayer.style.transform,
      roundTrip: `${proxy.style.left}|${proxy.style.top}|${proxy.style.width}|${proxy.style.height}|${proxy.style.borderRadius}`
    }
  })
  assert.equal(styles[1].proxy, styles[3].proxy)
  assert.equal(styles[0].proxy, styles[4].proxy)
  assert.ok(styles[2].effect.includes('translate3d('))
  assert.notEqual(styles[2].effect, styles[3].effect)
  assert.ok(effectLayer.style.opacity !== '')
  session.seek(0.5)
  assert.match(effectLayer.style.transform, /translate3d\([^)]*px,\s*-\d/)
  session.cancel({durationMs: 0, restoreFocus: true, restoreScroll: true})
  assert.equal(session.released, true)
  assert.equal(session.cancelled, true)
  assert.equal(session.commitCount, 0)
  assert.equal(registry.activeLeases, 0)
  assert.ok(document.querySelector('.visual-motion-proxy-layer') === null)

  const confirmed = controller.begin({
    kind: 'portal',
    intent: 'back',
    role: 'navigation.stack',
    shared: true,
    sourceRoot,
    targetRoot,
    trigger: sourceCover,
    durationMs: 0,
    reducedMotion: false
  })
  confirmed.seek(0.4)
  confirmed.markCommitted()
  confirmed.confirm({durationMs: 0, release: true})
  assert.equal(confirmed.commitCount, 1)
  assert.equal(confirmed.released, true)
  assert.equal(registry.activeLeases, 0)
})

test('download gleam renders through production task progress runtime with deterministic seek, indeterminate loop and cleanup', async t => {
  const world = await loadPackages()
  const stop = await installHost(world)
  t.after(stop)
  await api.visual.setVisualPreference({scope: 'region', target: 'task.download', choice: 'tide.flight/effects/download-gleam'})
  await api.visual.whenVisualSelectionSettled()
  const snapshot = api.visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:task.download'].reference, 'tide.flight/effects/download-gleam')

  const scope = manualScope()
  const scheduler = new api.sampler.VisualFrameScheduler(scope)
  const registry = new api.motion.VisualWriterRegistry()
  const root = document.createElement('div')
  document.body.append(root)
  t.after(() => root.remove())
  const controller = api.visual.createVisualTaskProgressController({root, target: 'task.download', snapshot, scope, scheduler, writerRegistry: registry})
  assert.equal(controller.stats().active, true)
  controller.setProgress(0.35)
  const progress = root.querySelector('[data-task-target="progress"]')
  const gleam = root.querySelector('[data-task-target="self.gleam"]')
  const marker = root.querySelector('.visual-task-path-marker')
  assert.ok(progress && gleam && marker)
  assert.match(progress.style.getPropertyValue('clip-path'), /inset\(0 65/)
  assert.match(progress.style.getPropertyValue('background-color'), /^rgb/)
  assert.equal(Number.parseFloat(marker.style.getPropertyValue('left')), 35)
  assert.equal(controller.stats().markers, 1)

  const before = marker.style.getPropertyValue('left')
  controller.setProgress(undefined)
  for (let index = 0; index < 4; index++) scope.runFrame(scope.now() + 40)
  assert.notEqual(marker.style.getPropertyValue('left'), before)
  assert.equal(controller.stats().executor?.playing, true)

  controller.destroy()
  assert.equal(controller.destroyed, true)
  assert.ok(root.querySelector('.visual-task-decoration') === null)
  assert.equal(registry.activeLeases, 0)
  assert.equal(scheduler.getStats().subscribers, 0)
})

test('three-author selection mixes lyrics, layout and widget, keeps rest on single disable and restores intent', async t => {
  const world = await loadPackages()
  const stop = await installHost(world)
  t.after(stop)
  await api.visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'clear.dream/presets/player'})
  await api.visual.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'studio.split/widgets/dial'})
  await api.visual.whenVisualSelectionSettled()
  let snapshot = api.visual.getVisualSelection()
  assert.equal(snapshot.byTarget['layout:player'].plugin, 'clear.dream')
  assert.equal(snapshot.byTarget['region:player.lyrics'].plugin, 'luna.type')
  assert.equal(snapshot.byTarget['region:player.accessory'].plugin, 'studio.split')
  assert.equal(new Set([snapshot.byTarget['layout:player'].plugin, snapshot.byTarget['region:player.lyrics'].plugin, snapshot.byTarget['region:player.accessory'].plugin]).size, 3)

  await api.visual.refreshVisualExtensions(
    world.extensions.filter(extension => extension.manifest.id !== 'studio.split'),
    {platform: 'macos', device: 'desktop', reducedMotion: false}
  )
  await api.visual.whenVisualSelectionSettled()
  snapshot = api.visual.getVisualSelection()
  assert.equal(snapshot.byTarget['layout:player'].plugin, 'clear.dream')
  assert.equal(snapshot.byTarget['region:player.lyrics'].plugin, 'luna.type')
  assert.equal(snapshot.byTarget['region:player.accessory'].plugin, 'clear.dream')
  assert.notEqual(snapshot.byTarget['region:player.accessory'].reference, 'studio.split/widgets/dial')

  await api.visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
  await api.visual.whenVisualSelectionSettled()
  snapshot = api.visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:player.accessory'].reference, 'studio.split/widgets/dial')
})
