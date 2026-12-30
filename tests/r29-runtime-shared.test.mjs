import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)

const bundle = await build({
  stdin: {
    contents: `
      export * from './src/features/motion/navigationRuntime'
      export * from './src/features/motion/sharedElements'
      export * from './src/features/motion/visualBridge'
      export * from './src/services/visualPriority'
      export * from './src/features/motion/visualGestureArbiter'
      export * as rules from './src/features/visual/rules'
      export * as compiler from './src/features/visual/compiler'
      export * as gesture from './src/features/visual/gesture'
      export * as sampler from './src/features/visual/sampler'
      export * as motion from './src/features/visual/motion'
      export * as executor from './src/features/visual/executor'
      export * as visual from './src/features/visual/index'
      export * as memory from './src/shared/memoryBudget'
      export * as account from './src/services/accountScope'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  external: ['react', 'react/jsx-runtime'],
  logLevel: 'silent',
  plugins: [
    {
      name: 'r29-test-boundaries',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri-core', namespace: 'r29'}))
        builder.onLoad({filter: /.*/, namespace: 'r29'}, () => ({contents: 'export const isTauri = () => false; export const invoke = async () => null'}))
      }
    }
  ]
})
const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))
const riverManifest = await readJson('../plugins/visual/river.motion/manifest.json')
const lunaManifest = await readJson('../plugins/visual/luna.type/manifest.json')
const studioManifest = await readJson('../plugins/visual/studio.split/manifest.json')
const depthDocument = await readJson('../plugins/visual/river.motion/effects/depth.json')
const highlightDocument = await readJson('../plugins/visual/luna.type/effects/word-highlight.json')
const dialDocument = await readJson('../plugins/visual/studio.split/widgets/dial.json')
const compactDocument = await readJson('../plugins/visual/studio.split/layouts/compact.json')
const presetDocument = await readJson('../plugins/visual/studio.split/presets/clear-dream.json')

const defaultIntents = {
  version: 1,
  global: {preset: {kind: 'plugin', ref: 'studio.split/presets/clear-dream'}}
}

function memoryStorage(intents = defaultIntents) {
  const values = new Map()
  if (intents) values.set('bilimusic.visual.intents.v1', JSON.stringify(intents))
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key)
  }
}

function createVisualWorld() {
  const documents = new Map()
  const extensions = []
  function add(manifest, digest, files, grants = []) {
    const extension = {manifest: structuredClone(manifest), grants: structuredClone(grants), digest}
    for (const category of ['layouts', 'widgets', 'effects', 'presets']) {
      for (const contribution of extension.manifest.contributes?.[category] ?? []) {
        const document = files[contribution.entry]
        if (document) documents.set(`${extension.manifest.id}/${category}/${contribution.id}`, {digest, document: structuredClone(document)})
      }
    }
    extensions.push(extension)
    return extension
  }
  function addDefault() {
    add(riverManifest, 'river-digest', {'effects/depth.json': depthDocument})
    add(lunaManifest, 'luna-digest', {'effects/word-highlight.json': highlightDocument})
    add(
      studioManifest,
      'studio-digest',
      {
        'layouts/compact.json': compactDocument,
        'widgets/dial.json': dialDocument,
        'presets/clear-dream.json': presetDocument
      },
      [{name: 'player.control'}]
    )
    return world
  }
  const world = {
    documents,
    extensions,
    add,
    addDefault,
    remove(id) {
      const index = extensions.findIndex(extension => extension.manifest.id === id)
      if (index >= 0) extensions.splice(index, 1)
    },
    grant(id, grants) {
      const extension = extensions.find(item => item.manifest.id === id)
      if (extension) extension.grants = structuredClone(grants)
    },
    async load(request) {
      const found = documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(found.document)}
    }
  }
  return world
}

async function installVisualHost(world, options = {}) {
  const stop = api.visual.installVisualHost({
    storage: memoryStorage(options.intents ?? defaultIntents),
    loadDocument: request => world.load(request)
  })
  try {
    await api.visual.refreshVisualExtensions(world.extensions, {
      platform: options.platform ?? 'macos',
      device: 'desktop',
      reducedMotion: options.reducedMotion ?? false
    })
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

function rect(x, y, width, height) {
  return {x, y, width, height, left: x, top: y, right: x + width, bottom: y + height, toJSON: () => ({x, y, width, height})}
}

function box(rectValue, options = {}) {
  const element = document.createElement(options.tag ?? 'div')
  element.getBoundingClientRect = () => rect(rectValue.x, rectValue.y, rectValue.width, rectValue.height)
  if (options.radius !== undefined) {
    for (const property of ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius']) element.style[property] = `${options.radius}px`
  }
  if (options.className) element.className = options.className
  return element
}

function artworkItem(role, key, rectValue, src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>') {
  const element = box(rectValue, {radius: role === 'avatar' ? 18 : 12})
  element.dataset.visualRole = role
  element.dataset.visualKey = key
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', {value: true, configurable: true})
  Object.defineProperty(image, 'naturalWidth', {value: 120, configurable: true})
  Object.defineProperty(image, 'naturalHeight', {value: 120, configurable: true})
  image.src = src
  element.append(image)
  return element
}

function textItem(role, key, rectValue, text) {
  const element = box(rectValue, {radius: 6})
  element.dataset.visualRole = role
  element.dataset.visualKey = key
  element.textContent = text
  element.style.fontSize = '18px'
  element.style.fontWeight = '650'
  element.style.color = 'rgb(35, 51, 70)'
  return element
}

function parseProxyRect(proxy) {
  const left = Number.parseFloat(proxy.style.left)
  const top = Number.parseFloat(proxy.style.top)
  const width = Number.parseFloat(proxy.style.width)
  const height = Number.parseFloat(proxy.style.height)
  const transform = proxy.style.transform
  if (!transform || transform === 'none') return {x: left, y: top, width, height}
  const translate = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0\)/.exec(transform)
  const scale = /scale\(([-\d.]+),\s*([-\d.]+)\)/.exec(transform)
  assert.ok(translate && scale, transform)
  const x = left + Number(translate[1])
  const y = top + Number(translate[2])
  return {x, y, width: width * Number(scale[1]), height: height * Number(scale[2])}
}

test.after(() => removeDom(dom))

test('navigation sessions drive the selected R26 effect through the shared scheduler, coalesce input and restore on cancel/confirm', async t => {
  const world = createVisualWorld().addDefault()
  const stopHost = await installVisualHost(world)
  const snapshot = api.visual.getVisualSelection()
  assert.equal(snapshot.byTarget['region:navigation.stack.back'].reference, 'river.motion/effects/depth')
  const scope = manualScope()
  const scheduler = new api.sampler.VisualFrameScheduler(scope)
  const registry = new api.motion.VisualWriterRegistry()
  const controller = api.createNavigationVisualController({scope, scheduler, writerRegistry: registry, document, now: () => scheduler.now()})
  t.after(() => {
    controller.dispose()
    stopHost()
  })
  const destination = box({x: 0, y: 0, width: 320, height: 640})
  const scrim = box({x: 0, y: 0, width: 320, height: 640})
  const sourceDecoration = box({x: 0, y: 0, width: 320, height: 640})
  const targets = {'destination.content': destination, 'destination.scrim': scrim, 'source.decoration': sourceDecoration}
  const session = controller.begin({kind: 'route', intent: 'back', role: 'navigation.stack', interactive: true, targets, durationMs: 300, reducedMotion: false})
  assert.equal(session.effectEntry.reference, 'river.motion/effects/depth')
  assert.equal(session.compiled.tracks.length, 3)
  assert.equal(session.descriptor.kind, 'route')
  assert.ok(session.executor)
  assert.equal(session.stats().hasExecutor, true)

  session.pushProgress(0.25)
  session.pushProgress(0.7)
  assert.equal(session.progress, 0)
  assert.equal(scheduler.getStats().frames, 0)
  scope.runFrame(16)
  assert.equal(session.progress, 0.7)
  assert.equal(scheduler.getStats().frames, 1)
  assert.match(destination.style.getPropertyValue('transform'), /scale\(/)
  assert.ok(Math.abs(Number(scrim.style.opacity) - 0.042) < 1e-9)
  const samples = [0, 0.25, 0.7, 0.25, 0, 1]
  const transforms = samples.map(value => {
    session.seek(value)
    return destination.style.getPropertyValue('transform')
  })
  assert.equal(transforms[1], transforms[3])
  assert.equal(transforms[0], transforms[4])
  assert.equal(transforms[5], 'scale(1)')
  assert.equal(session.executor.stats().frames, 7)
  assert.equal(controller.stats().inputToVisualMs.length, 1)
  assert.ok(controller.stats().frameCostMs.length >= 1)

  session.cancel({durationMs: 0, restoreFocus: true, restoreScroll: true})
  assert.equal(session.released, true)
  assert.equal(session.cancelled, true)
  assert.equal(session.commitCount, 0)
  assert.equal(session.cancelCount, 1)
  assert.equal(destination.style.getPropertyValue('transform'), '')
  assert.equal(scrim.style.opacity, '')
  assert.equal(sourceDecoration.style.getPropertyValue('border-radius'), '')
  assert.equal(registry.activeLeases, 0)
  assert.equal(scheduler.getStats().subscribers, 0)
  assert.equal(controller.stats().activeSessions, 0)

  const confirmed = controller.begin({kind: 'portal', intent: 'back', role: 'navigation.stack', targets, durationMs: 120, reducedMotion: false})
  confirmed.seek(0.4)
  confirmed.markCommitted()
  confirmed.confirm({durationMs: 120, easing: 'linear'})
  assert.equal(confirmed.commitCount, 1)
  assert.equal(confirmed.cancelCount, 0)
  assert.equal(controller.stats().commits, 1)
  for (let index = 0; index < 12 && !confirmed.released; index++) scope.runFrame(scope.now() + 16)
  assert.equal(confirmed.released, true)
  assert.equal(confirmed.progress, 1)
  assert.equal(confirmed.commitCount, 1)
  assert.equal(registry.activeLeases, 0)
  assert.equal(scheduler.getStats().subscribers, 0)
})

test('interactive navigation interrupts old sessions, supports independent decoration speed, reduced motion and rapid teardown', async t => {
  const world = createVisualWorld().addDefault()
  const stopHost = await installVisualHost(world)
  const scope = manualScope()
  const scheduler = new api.sampler.VisualFrameScheduler(scope)
  const registry = new api.motion.VisualWriterRegistry()
  const controller = api.createNavigationVisualController({scope, scheduler, writerRegistry: registry, document})
  t.after(() => {
    controller.dispose()
    stopHost()
  })
  const destination = box({x: 0, y: 0, width: 320, height: 640})
  const scrim = box({x: 0, y: 0, width: 320, height: 640})
  const sourceDecoration = box({x: 0, y: 0, width: 320, height: 640})
  const targets = {'destination.content': destination, 'destination.scrim': scrim, 'source.decoration': sourceDecoration}
  const first = controller.begin({kind: 'route', intent: 'back', role: 'navigation.stack', targets, reducedMotion: false})
  first.seek(0.5)
  const second = controller.begin({kind: 'route', intent: 'back', role: 'navigation.stack', targets, reducedMotion: false, decorationRate: 2})
  assert.equal(first.released, true)
  assert.equal(first.cancelled, true)
  assert.equal(controller.stats().interrupts, 1)
  assert.equal(registry.activeLeases, 0)
  second.seek(0.5)
  const expectedScale = api.sampler.sampleCompiledEffect(second.compiled, 0.5).values['destination.content'].scale
  assert.ok(destination.style.getPropertyValue('transform').includes(`scale(${expectedScale}`))
  const radius = Number.parseFloat(sourceDecoration.style.getPropertyValue('border-radius'))
  assert.ok(Math.abs(radius - 15) < 0.001, String(radius))
  assert.equal(api.decorativeProgress(0.5, 2), 0.25)
  second.cancel({durationMs: 0})
  assert.equal(registry.activeLeases, 0)

  const reduced = controller.begin({kind: 'portal', intent: 'back', role: 'navigation.stack', targets, reducedMotion: true})
  reduced.seek(0.5)
  assert.equal(destination.style.getPropertyValue('transform'), '')
  assert.ok(Math.abs(Number(scrim.style.opacity) - 0.07) < 1e-9)
  reduced.confirm({durationMs: 200})
  assert.equal(reduced.released, true)
  assert.equal(reduced.commitCount, 1)
  assert.equal(scheduler.getStats().subscribers, 0)

  for (let round = 0; round < 50; round++) {
    const session = controller.begin({kind: 'route', intent: round % 2 ? 'back' : 'push', role: 'navigation.stack', targets, reducedMotion: false})
    session.pushProgress(0.45)
    if (round % 3 === 0) scope.runFrame(scope.now() + 16)
    session.cancel({durationMs: 0, restoreFocus: true, restoreScroll: true})
  }
  assert.equal(controller.stats().activeSessions, 0)
  assert.equal(controller.stats().sessions, 53)
  assert.equal(registry.activeLeases, 0)
  assert.equal(scheduler.getStats().subscribers, 0)
  assert.equal(scheduler.getStats().pendingCoalesced, 0)
  assert.equal(document.querySelectorAll('[data-visual-navigation-layer],[data-visual-proxy-layer]').length, 0)
})

test('shared elements pair covers, avatars, titles and containers, interpolate rects within 1 px and restore focus/scroll on abort', async t => {
  const CanvasElement = window.HTMLCanvasElement
  const originalGetContext = CanvasElement.prototype.getContext
  const drawCalls = []
  CanvasElement.prototype.getContext = function patchedGetContext(type) {
    if (type !== '2d') return null
    return {
      drawImage: (...args) => {
        drawCalls.push(args)
      }
    }
  }
  t.after(() => {
    CanvasElement.prototype.getContext = originalGetContext
  })
  const sourceRoot = box({x: 0, y: 0, width: 390, height: 700})
  const targetRoot = box({x: 0, y: 0, width: 390, height: 700})
  const scrollContainer = box({x: 0, y: 0, width: 390, height: 300})
  scrollContainer.style.overflowY = 'auto'
  Object.defineProperty(scrollContainer, 'scrollHeight', {value: 600, configurable: true})
  Object.defineProperty(scrollContainer, 'clientHeight', {value: 200, configurable: true})
  sourceRoot.append(scrollContainer)
  document.body.append(sourceRoot, targetRoot)

  const sourceCover = artworkItem('artwork', 'track:1', {x: 20, y: 40, width: 120, height: 120})
  const focused = box({x: 20, y: 20, width: 80, height: 32})
  focused.tabIndex = 0
  scrollContainer.append(focused, sourceCover)
  const sourceAvatar = artworkItem('avatar', 'creator:9', {x: 160, y: 40, width: 80, height: 80})
  const sourceTitle = textItem('title', 'track-title:1', {x: 20, y: 170, width: 160, height: 28}, '满船清梦')
  const sourceContainer = textItem('container', 'track-row:1', {x: 10, y: 30, width: 240, height: 180}, '')
  sourceRoot.append(sourceAvatar, sourceTitle, sourceContainer)

  const targetCover = artworkItem('artwork', 'track:1', {x: 60, y: 220, width: 260, height: 260})
  const targetAvatar = artworkItem('avatar', 'creator:9', {x: 300, y: 20, width: 48, height: 48})
  const targetTitle = textItem('title', 'track-title:1', {x: 60, y: 500, width: 280, height: 44}, '满船清梦')
  const targetContainer = textItem('container', 'track-row:1', {x: 40, y: 200, width: 300, height: 360}, '')
  targetRoot.append(targetCover, targetAvatar, targetTitle, targetContainer)
  focused.focus()
  assert.ok(document.activeElement === focused)
  scrollContainer.scrollTop = 40
  const sourceCapture = api.captureSharedVisual(sourceRoot, {trigger: sourceCover, document})
  const targetCapture = api.captureSharedVisual(targetRoot, {document})
  assert.equal(sourceCapture.focus, focused)
  assert.equal(sourceCapture.scroll.get(scrollContainer)?.top, 40)

  const pairs = api.pairSharedVisualItems(sourceCapture.items, targetCapture.items, {trigger: sourceCover, maxPairs: 4})
  assert.deepEqual(
    pairs.map(pair => [pair.role, pair.key]),
    [
      ['artwork', 'track:1'],
      ['avatar', 'creator:9'],
      ['title', 'track-title:1'],
      ['container', 'track-row:1']
    ]
  )
  const duplicateRoot = box({x: 0, y: 0, width: 390, height: 700})
  duplicateRoot.append(artworkItem('artwork', 'track:1', {x: 10, y: 10, width: 50, height: 50}), artworkItem('artwork', 'track:1', {x: 70, y: 10, width: 50, height: 50}))
  const duplicatePairs = api.pairSharedVisualItems(sourceCapture.items, api.captureSharedVisual(duplicateRoot, {document}).items, {maxPairs: 4})
  assert.equal(
    duplicatePairs.some(pair => pair.key === 'track:1'),
    false
  )

  const baselineDraw = api.memory.memorySnapshot().draw
  const flight = api.createSharedElementFlight({source: sourceCapture, targetRoot, trigger: sourceCover, maxPairs: 4, document, host: document.body})
  assert.equal(flight.pairs.length, 4)
  assert.ok(flight.layer)
  assert.equal(flight.layer.getAttribute('aria-hidden'), 'true')
  assert.equal(flight.layer.hasAttribute('inert'), true)
  assert.equal(flight.layer.style.pointerEvents, 'none')
  assert.equal(flight.layer.children.length, 4)
  assert.equal(flight.layer.children[0].getAttribute('aria-hidden'), 'true')
  const canvasProxies = flight.layer.querySelectorAll('canvas.visual-shared-image')
  assert.equal(canvasProxies.length, 2)
  assert.equal(flight.layer.querySelectorAll('img').length, 0)
  for (const canvas of canvasProxies) {
    assert.ok(canvas.width > 0 && canvas.height > 0)
    assert.ok(canvas.width <= 1024 && canvas.height <= 1024)
  }
  assert.ok(api.memory.memorySnapshot().draw.used > baselineDraw.used)
  await Promise.resolve()
  assert.ok(drawCalls.length >= 2)
  const proxyImages = new Set([sourceCover.querySelector('img'), sourceAvatar.querySelector('img'), targetCover.querySelector('img'), targetAvatar.querySelector('img')])
  for (const call of drawCalls) assert.ok(proxyImages.has(call[0]))
  assert.equal(sourceCover.hasAttribute('data-visual-proxied'), true)
  assert.equal(sourceCover.style.opacity, '0')
  assert.equal(targetTitle.style.opacity, '0')
  const sequence = [0, 0.25, 0.7, 0.25, 0, 1]
  const expectedRects = sequence.map(progress => api.interpolateVisualRect(pairs[0].sourceRect, pairs[0].targetRect, progress))
  const measuredRects = sequence.map(progress => {
    flight.seek(progress)
    const proxy = flight.layer.children[0]
    const measured = parseProxyRect(proxy)
    const error = api.visualRectError(measured, api.interpolateVisualRect(pairs[0].sourceRect, pairs[0].targetRect, flight.progress))
    assert.ok(error <= 1, `rect error ${error} at ${progress}`)
    return measured
  })
  assert.ok(api.visualRectError(measuredRects[1], measuredRects[3]) <= 1)
  assert.ok(api.visualRectError(measuredRects[0], measuredRects[4]) <= 1)
  assert.ok(api.visualRectError(expectedRects[5], measuredRects[5]) <= 1)
  for (const proxy of [...flight.layer.children]) {
    assert.ok(Number.parseFloat(proxy.style.borderRadius) >= 0)
  }

  flight.release({restoreFocus: false, restoreScroll: false})
  assert.equal(sourceAvatar.hasAttribute('data-visual-proxied'), false)
  assert.equal(sourceAvatar.style.opacity, '')
  assert.equal(api.memory.memorySnapshot().draw.used, baselineDraw.used)
  assert.equal(api.memory.memorySnapshot().draw.entries, baselineDraw.entries)
  scrollContainer.scrollTop = 120
  let abortReason
  const abortedFlight = api.createSharedElementFlight({
    source: sourceCapture,
    targetRoot,
    trigger: sourceCover,
    document,
    host: document.body,
    onAbort: reason => {
      abortReason = reason
    }
  })
  scrollContainer.scrollTop = 120
  focused.blur()
  const removedTarget = targetCover
  removedTarget.remove()
  abortedFlight.seek(0.4)
  assert.equal(abortedFlight.released, true)
  assert.equal(abortReason, 'target_changed')
  assert.equal(document.querySelector('.visual-motion-proxy-layer') === null, true)
  assert.equal(sourceAvatar.hasAttribute('data-visual-proxied'), false)
  assert.equal(sourceAvatar.style.opacity, '')
  assert.equal(api.memory.memorySnapshot().draw.used, baselineDraw.used)
  assert.equal(api.memory.memorySnapshot().draw.entries, baselineDraw.entries)
  assert.equal(scrollContainer.scrollTop, 40)
  assert.ok(document.activeElement === focused)

  // Restore the shared DOM for the remaining checks.
  targetRoot.append(removedTarget)
  scrollContainer.append(sourceCover)
  assert.equal(document.querySelector('.visual-motion-proxy-layer') === null, true)
  sourceRoot.remove()
  targetRoot.remove()
  duplicateRoot.remove()
})

test('native view transitions are idempotent, clean unique names on ready rejection and never rerun navigation after failure', async () => {
  const sourceRoot = box({x: 0, y: 0, width: 390, height: 700})
  const targetRoot = box({x: 0, y: 0, width: 390, height: 700})
  const source = box({x: 0, y: 0, width: 80, height: 80}, {radius: 8})
  source.dataset.visualRole = 'artwork'
  source.dataset.visualKey = 'track:native'
  source.style.viewTransitionName = 'preexisting'
  const target = box({x: 100, y: 100, width: 160, height: 160}, {radius: 16})
  target.dataset.visualRole = 'artwork'
  target.dataset.visualKey = 'track:native'
  sourceRoot.append(source)
  targetRoot.append(target)
  document.body.append(sourceRoot, targetRoot)
  // captureSharedVisual requires a ready image; attach one to the source/target wrappers.
  for (const element of [source, target]) {
    const image = document.createElement('img')
    Object.defineProperty(image, 'complete', {value: true})
    Object.defineProperty(image, 'naturalWidth', {value: 64})
    Object.defineProperty(image, 'naturalHeight', {value: 64})
    image.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>'
    element.append(image)
  }
  const nativeSource = api.captureSharedVisual(sourceRoot, {document})
  const nativeTarget = api.captureSharedVisual(targetRoot, {document})
  const pairs = api.pairSharedVisualItems(nativeSource.items, nativeTarget.items, {})
  assert.equal(pairs.length, 1)

  let updateCount = 0
  let transitionUpdate
  let finishTransition
  let readyRejected
  let finishedCalled = 0
  const ready = Promise.withResolvers()
  const finished = new Promise(resolve => {
    finishTransition = resolve
  })
  const fakeDocument = {
    visibilityState: 'visible',
    startViewTransition(update) {
      transitionUpdate = update
      return {ready: ready.promise, finished}
    }
  }
  const result = api.startNativeSharedTransition({
    pairs: [{pair: pairs[0], target: () => target}],
    update: () => {
      updateCount++
    },
    document: fakeDocument,
    onReadyRejected: () => {
      readyRejected = true
    },
    onFinished: () => {
      finishedCalled++
    }
  })
  assert.equal(result.handled, true)
  assert.equal(result.names.length, 1)
  assert.equal(source.style.getPropertyValue('view-transition-name'), result.names[0])
  assert.equal(updateCount, 0)
  transitionUpdate()
  transitionUpdate()
  assert.equal(updateCount, 1)
  assert.equal(target.style.getPropertyValue('view-transition-name'), result.names[0])
  ready.reject(new Error('not ready'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(readyRejected, true)
  finishTransition()
  await result.finished
  assert.equal(finishedCalled, 1)
  assert.equal(source.style.getPropertyValue('view-transition-name'), 'preexisting')
  assert.equal(target.style.getPropertyValue('view-transition-name'), '')
  assert.equal(updateCount, 1)

  let throwUpdate = 0
  const throwing = api.startNativeSharedTransition({
    pairs: [{pair: pairs[0], target: () => target}],
    update: () => {
      throwUpdate++
    },
    document: {
      visibilityState: 'visible',
      startViewTransition() {
        throw new Error('unsupported')
      }
    }
  })
  assert.equal(throwing.handled, false)
  assert.equal(throwUpdate, 0)
  assert.equal(source.style.getPropertyValue('view-transition-name'), 'preexisting')
  const reduced = api.startNativeSharedTransition({
    pairs: [{pair: pairs[0], target: () => target}],
    update: () => {
      throwUpdate++
    },
    document: fakeDocument,
    reducedMotion: true
  })
  assert.equal(reduced.handled, false)
  sourceRoot.remove()
  targetRoot.remove()
})

test('host runtime arbitrates local gestures on system back, aborts shared flights on rotation and coordinates theme priority', async t => {
  const CanvasElement = window.HTMLCanvasElement
  const originalGetContext = CanvasElement.prototype.getContext
  CanvasElement.prototype.getContext = function patchedGetContext(type) {
    if (type !== '2d') return null
    return {drawImage: () => undefined}
  }
  t.after(() => {
    CanvasElement.prototype.getContext = originalGetContext
  })
  const scope = manualScope()
  const scheduler = new api.sampler.VisualFrameScheduler(scope)
  const themeManifest = {
    id: 'test.theme',
    version: '1.0.0',
    hostApiVersion: 2,
    platforms: ['macos'],
    permissions: [],
    contributes: {effects: [{id: 'theme-soft', title: 'soft theme', entry: 'effects/theme-soft.json'}]}
  }
  const themeDocument = {
    schema: 1,
    match: {role: 'scene', intent: 'theme'},
    driver: 'theme.mode',
    capabilities: ['theme.materials', 'visual.keyframes'],
    platforms: ['macos'],
    tracks: [
      {
        target: 'source.content',
        property: 'opacity',
        keys: [
          [0, 0.4],
          [1, 1]
        ]
      }
    ],
    fallback: 'host'
  }
  const world = createVisualWorld()
  world.add(themeManifest, 'theme-digest', {'effects/theme-soft.json': themeDocument})
  const stopHost = await installVisualHost(world, {
    intents: {version: 1, regions: {'scene.theme': {kind: 'plugin', ref: 'test.theme/effects/theme-soft'}}}
  })
  const appShell = document.createElement('div')
  appShell.className = 'app-shell'
  document.body.append(appShell)

  const sourceRoot = box({x: 0, y: 0, width: 390, height: 700})
  const targetRoot = box({x: 0, y: 0, width: 390, height: 700})
  const sourceCover = artworkItem('artwork', 'track:rotation', {x: 10, y: 10, width: 90, height: 90})
  const targetCover = artworkItem('artwork', 'track:rotation', {x: 80, y: 120, width: 220, height: 220})
  sourceRoot.append(sourceCover)
  targetRoot.append(targetCover)
  document.body.append(sourceRoot, targetRoot)

  const runtime = api.installNavigationVisualRuntime({scope, scheduler, writerRegistry: new api.motion.VisualWriterRegistry(), document})
  try {
    const themeSnapshot = api.visual.getVisualSelection()
    assert.equal(themeSnapshot.byTarget['region:scene.theme'].reference, 'test.theme/effects/theme-soft')
    const canceled = []
    const unregister = api.registerLocalVisualGesture(reason => canceled.push(reason))
    window.dispatchEvent(new Event('bilimusic-back'))
    assert.deepEqual(canceled, ['system-back'])
    assert.equal(api.systemBackOwnsVisualInput(), true)
    unregister()

    const flightSession = runtime.controller.begin({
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
    assert.equal(flightSession.flight.pairs.length, 1)
    flightSession.seek(0.4)
    assert.ok(document.querySelector('.visual-motion-proxy-layer'))
    window.dispatchEvent(new Event('resize'))
    assert.equal(flightSession.flight.released, true)
    assert.equal(document.querySelector('.visual-motion-proxy-layer') === null, true)
    assert.equal(sourceCover.style.opacity, '')
    flightSession.cancel({durationMs: 0})

    const busySession = runtime.controller.begin({kind: 'route', intent: 'push', role: 'navigation.stack', reducedMotion: false})
    let applied = 0
    assert.equal(api.coordinateVisualThemeTransition({target: 'dark', animate: true, apply: () => applied++}), 'busy')
    assert.equal(applied, 0)
    busySession.cancel({durationMs: 0})
    assert.equal(api.coordinateVisualThemeTransition({target: 'dark', animate: true, apply: () => applied++}), 'handled')
    assert.equal(applied, 1)
    for (let index = 0; index < 40 && runtime.controller.active(); index++) scope.runFrame(scope.now() + 16)
    assert.equal(runtime.controller.active(), undefined)
    assert.ok(runtime.stats().themeTransitions >= 1)
    assert.equal(runtime.stats().activeSessions, 0)
  } finally {
    runtime.stop()
    stopHost()
    sourceRoot.remove()
    targetRoot.remove()
    appShell.remove()
  }
})

test('R29 effect authorization uses current extension manifest/grants and R27 selection without region bypass, revocation or account switch bypass', async t => {
  const world = createVisualWorld().addDefault()
  const stopHost = await installVisualHost(world)
  const scope = manualScope()
  const scheduler = new api.sampler.VisualFrameScheduler(scope)
  const registry = new api.motion.VisualWriterRegistry()
  const controller = api.createNavigationVisualController({scope, scheduler, writerRegistry: registry, document})
  t.after(() => {
    controller.dispose()
    stopHost()
  })
  const destination = box({x: 0, y: 0, width: 320, height: 640})
  const scrim = box({x: 0, y: 0, width: 320, height: 640})
  const decoration = box({x: 0, y: 0, width: 320, height: 640})
  const targets = {'destination.content': destination, 'destination.scrim': scrim, 'source.decoration': decoration}

  const baseline = controller.begin({kind: 'route', intent: 'back', role: 'navigation.stack', targets, reducedMotion: false})
  assert.equal(baseline.effectEntry.reference, 'river.motion/effects/depth')
  baseline.seek(0.5)
  assert.match(destination.style.getPropertyValue('transform'), /scale\(/)
  baseline.cancel({durationMs: 0})
  assert.equal(registry.activeLeases, 0)
  assert.equal(destination.style.getPropertyValue('transform'), '')

  // An explicit off selection must win even though another region selects the
  // same effect route: visualBridge must read only the canonical R27 target.
  await api.visual.setVisualPreference({scope: 'region', target: 'region:navigation.stack.back', choice: 'off'})
  await api.visual.setVisualPreference({scope: 'region', target: 'region:extra.back', choice: 'river.motion/effects/depth'})
  await api.visual.whenVisualSelectionSettled()
  const offSnapshot = api.visual.getVisualSelection()
  assert.equal(offSnapshot.byTarget['region:navigation.stack.back'].kind, 'off')
  assert.equal(offSnapshot.byTarget['region:extra.back'].reference, 'river.motion/effects/depth')
  assert.equal(api.resolveVisualEffect(offSnapshot, {role: 'navigation.stack', intent: 'back', driver: 'navigation.progress'}), undefined)
  const offSession = controller.begin({kind: 'route', intent: 'back', role: 'navigation.stack', targets, reducedMotion: false})
  assert.equal(offSession.effectEntry, undefined)
  assert.equal(offSession.compiled, undefined)
  assert.equal(offSession.executor, undefined)
  offSession.seek(0.5)
  assert.equal(destination.style.getPropertyValue('transform'), '')
  offSession.cancel({durationMs: 0})

  // Restore the selection, then revoke the extension with the same digest while
  // a session is active: styles, leases and subscriptions must release.
  await api.visual.setVisualPreference({scope: 'region', target: 'region:navigation.stack.back', choice: 'river.motion/effects/depth'})
  await api.visual.setVisualPreference({scope: 'region', target: 'region:extra.back', choice: 'off'})
  await api.visual.whenVisualSelectionSettled()
  const active = controller.begin({kind: 'route', intent: 'back', role: 'navigation.stack', targets, reducedMotion: false})
  assert.equal(active.effectEntry.reference, 'river.motion/effects/depth')
  active.seek(0.5)
  assert.ok(registry.activeLeases > 0)
  const revokedEntry = active.effectEntry
  world.remove('river.motion')
  await api.visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop'})
  await api.visual.whenVisualSelectionSettled()
  assert.equal(active.released, true)
  assert.equal(active.cancelled, true)
  assert.equal(active.commitCount, 0)
  assert.equal(active.executor, undefined)
  assert.equal(destination.style.getPropertyValue('transform'), '')
  assert.equal(scrim.style.opacity, '')
  assert.equal(registry.activeLeases, 0)
  assert.equal(scheduler.getStats().subscribers, 0)
  assert.equal(api.visualExtensionForEntry(revokedEntry, api.visual.getVisualSelection()), undefined)
  assert.equal(api.findVisualEffectEntry(api.visual.getVisualSelection(), {role: 'navigation.stack', intent: 'back', driver: 'navigation.progress'}), undefined)

  // Re-registering a fresh epoch and then switching accounts invalidates the
  // active instance as well as the host extension table.
  world.add(riverManifest, 'river-digest', {'effects/depth.json': depthDocument})
  await api.visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop'})
  await api.visual.whenVisualSelectionSettled()
  const beforeSwitch = controller.begin({kind: 'route', intent: 'back', role: 'navigation.stack', targets, reducedMotion: false})
  assert.equal(beforeSwitch.effectEntry.reference, 'river.motion/effects/depth')
  beforeSwitch.seek(0.5)
  assert.match(destination.style.getPropertyValue('transform'), /scale\(/)
  api.account.advanceAccountEpoch()
  api.visual.getVisualSelection()
  assert.equal(beforeSwitch.released, true)
  assert.equal(beforeSwitch.cancelled, true)
  assert.equal(beforeSwitch.commitCount, 0)
  assert.equal(destination.style.getPropertyValue('transform'), '')
  assert.equal(registry.activeLeases, 0)
  assert.equal(scheduler.getStats().subscribers, 0)
  assert.equal(api.visualExtensionForEntry(revokedEntry, api.visual.getVisualSelection()), undefined)
  assert.equal(api.findVisualEffectEntry(api.visual.getVisualSelection(), {role: 'navigation.stack', intent: 'back', driver: 'navigation.progress'}), undefined)

  // With no selection the host path is untouched: no status writes, while the
  // host commit point still fires exactly once.
  const fallback = controller.begin({kind: 'route', intent: 'push', role: 'navigation.stack', targets, reducedMotion: false})
  assert.equal(fallback.effectEntry, undefined)
  assert.equal(fallback.executor, undefined)
  fallback.seek(0.4)
  assert.equal(destination.style.getPropertyValue('transform'), '')
  fallback.confirm({durationMs: 0})
  assert.equal(fallback.commitCount, 1)
  assert.equal(fallback.cancelCount, 0)
  assert.equal(fallback.released, true)

  // A cancelled settle returns to 0 and releases instead of leaving a
  // scheduler subscriber behind.
  await api.visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop'})
  await api.visual.whenVisualSelectionSettled()
  const bounced = controller.begin({kind: 'route', intent: 'back', role: 'navigation.stack', targets, reducedMotion: false})
  bounced.seek(0.5)
  assert.match(destination.style.getPropertyValue('transform'), /scale\(/)
  bounced.cancel({durationMs: 120, restoreFocus: true, restoreScroll: true})
  assert.equal(bounced.released, false)
  for (let index = 0; index < 12 && !bounced.released; index++) scope.runFrame(scope.now() + 20)
  assert.equal(bounced.released, true)
  assert.equal(bounced.progress, 0)
  assert.equal(bounced.commitCount, 0)
  assert.equal(bounced.cancelCount, 1)
  assert.equal(destination.style.getPropertyValue('transform'), '')
  assert.equal(registry.activeLeases, 0)
  assert.equal(scheduler.getStats().subscribers, 0)

  // R-BUG-20: deferred commitAt: 'end' keeps the overlay mounted while its
  // compiled exit visual runs 0 -> 1, then commits and releases busy state.
  let deferredCommits = 0
  let deferredReleases = 0
  const deferred = controller.begin({
    kind: 'portal',
    intent: 'back',
    role: 'navigation.stack',
    targets,
    durationMs: 120,
    reducedMotion: false,
    onCommit: () => {
      deferredCommits++
    },
    onRelease: () => {
      deferredReleases++
    }
  })
  assert.ok(deferred.executor)
  deferred.confirm({durationMs: 120, easing: 'linear', release: true, commitAt: 'end'})
  assert.equal(deferredCommits, 0)
  assert.equal(deferred.committed, false)
  assert.equal(deferred.released, false)
  for (let index = 0; index < 12 && !deferred.released; index++) scope.runFrame(scope.now() + 20)
  assert.equal(deferredCommits, 1)
  assert.equal(deferredReleases, 1)
  assert.equal(deferred.progress, 1)
  assert.equal(deferred.committed, true)
  assert.equal(deferred.released, true)
  assert.equal(registry.activeLeases, 0)
  assert.equal(scheduler.getStats().subscribers, 0)
})
