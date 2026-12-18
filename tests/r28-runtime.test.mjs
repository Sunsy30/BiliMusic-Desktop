import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {VISUAL, validateVisualDocument} from '../packages/plugin-sdk/contract.mjs'

const bundle = await build({
  stdin: {
    contents: "export * from './compiler'; export * from './motion'; export * from './sampler'; export * from './executor'; export * from './gesture'",
    resolveDir: 'src/features/visual'
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent'
})
const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
})()

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))
const riverManifest = await readJson('../plugins/visual/river.motion/manifest.json')
const lunaManifest = await readJson('../plugins/visual/luna.type/manifest.json')
const studioManifest = await readJson('../plugins/visual/studio.split/manifest.json')
const depthDocument = await readJson('../plugins/visual/river.motion/effects/depth.json')
const highlightDocument = await readJson('../plugins/visual/luna.type/effects/word-highlight.json')
const dialDocument = await readJson('../plugins/visual/studio.split/widgets/dial.json')
const fixture = await readJson('./fixtures/ui-plugin/protocols.json')

function caseDocument(caseId) {
  const item = fixture.visual.cases.find(entry => entry.id === caseId)
  assert.ok(item, `missing fixture case ${caseId}`)
  for (const category of ['effects', 'widgets', 'layouts', 'presets']) {
    for (const entry of item.manifest.contributes?.[category] ?? []) {
      if (item.files[entry.entry]) return {manifest: structuredClone(item.manifest), category, document: structuredClone(item.files[entry.entry])}
    }
  }
  throw new Error(`No document in fixture case ${caseId}`)
}

function fakeElement(options = {}) {
  const values = new Map()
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
  const animations = []
  const element = {
    style,
    values,
    animations,
    animate: options.animate
  }
  return element
}

function fakeAnimationFactory(log) {
  return (keyframes, options) => {
    let resolveFinished
    const finished = new Promise(resolve => {
      resolveFinished = resolve
    })
    const animation = {
      keyframes,
      options,
      currentTime: 0,
      playbackRate: 1,
      playState: 'paused',
      finished,
      pauseCalls: 0,
      playCalls: 0,
      cancelCalls: 0,
      pause() {
        this.pauseCalls++
        this.playState = 'paused'
      },
      play() {
        this.playCalls++
        this.playState = 'running'
      },
      cancel() {
        this.cancelCalls++
        this.playState = 'idle'
      },
      finish() {
        resolveFinished()
      }
    }
    log.push({keyframes, options, animation})
    return animation
  }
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

function schedulerFor(scope) {
  return new api.VisualFrameScheduler(scope)
}

function recordedGateway(manifest, platforms, extra = {}) {
  const calls = []
  const gateway = api.createLocalActionGateway({
    manifest,
    platforms,
    dispatch: (action, value) => calls.push({action, value}),
    ...extra
  })
  return {calls, gateway}
}

test('real R26 effect and widget samples compile through the bounded graph using contract metadata', () => {
  assert.doesNotThrow(() => validateVisualDocument(riverManifest, 'effects', depthDocument))
  assert.doesNotThrow(() => validateVisualDocument(lunaManifest, 'effects', highlightDocument))
  assert.doesNotThrow(() => validateVisualDocument(studioManifest, 'widgets', dialDocument))
  const depth = api.compileVisualDocument(riverManifest, 'effects', depthDocument)
  assert.equal(depth.kind, 'effect')
  assert.equal(depth.match.role, 'navigation.stack')
  assert.equal(depth.driver, 'navigation.progress')
  assert.equal(depth.driverUnit, 'ratio')
  assert.equal(depth.tracks.length, 3)
  assert.equal(depth.summary.tracks, 3)
  assert.equal(depth.summary.keyframes, 7)
  assert.equal(depth.platforms.length, VISUAL.platforms.length)
  const highlight = api.compileVisualDocument(lunaManifest, 'effects', highlightDocument)
  assert.equal(highlight.params.get('accent').default, '#51dbea')
  assert.equal(highlight.tracks.find(track => track.property === 'color').kind, 'color')
  assert.equal(highlight.tracks.find(track => track.property === 'color').easing, 'ease-out')
  assert.equal(highlight.tracks.find(track => track.property === 'color').cssEasing, 'ease-out')
  assert.equal(highlight.tracks.find(track => track.property === 'color').unit, 'color')
  assert.equal(highlight.tracks.find(track => track.property === 'scale').cssEasing, 'ease-out')
  const widget = api.compileVisualDocument(studioManifest, 'widgets', dialDocument)
  assert.equal(widget.kind, 'widget')
  assert.equal(widget.accessibleName, '音量转盘')
  assert.equal(widget.focusable, true)
  assert.equal(widget.gestures.length, 2)
  assert.equal(widget.gestures[0].thresholdPx, 6)
  assert.equal(widget.gestures[0].deadzone, 0.04)
  assert.deepEqual(
    widget.gestures[0].bindings.map(binding => binding.event),
    ['update', 'tap']
  )
  assert.equal(widget.gestures[0].bindings[0].action, 'player.setVolume')
  assert.equal(widget.gestures[0].bindings[0].mapping.input, 'angle')
  assert.equal(widget.gestures[1].bindings[0].mapping.input, 'progress')
})

test('sampling interpolates units, colors and easings deterministically', () => {
  const depth = api.compileVisualDocument(riverManifest, 'effects', depthDocument)
  const start = api.sampleCompiledEffect(depth, 0)
  const middle = api.sampleCompiledEffect(depth, 0.5)
  const end = api.sampleCompiledEffect(depth, 1)
  assert.equal(start.values['destination.content'].scale, 0.96)
  assert.equal(start.values['destination.scrim'].opacity, 0.14)
  assert.equal(start.values['source.decoration'].radiusPx, 0)
  assert.equal(end.values['destination.content'].scale, 1)
  assert.equal(end.values['destination.scrim'].opacity, 0)
  assert.equal(end.values['source.decoration'].radiusPx, 18)
  assert.ok(middle.values['destination.content'].scale > 0.96 && middle.values['destination.content'].scale < 1)
  assert.ok(middle.values['destination.scrim'].opacity > 0 && middle.values['destination.scrim'].opacity < 0.14)

  const highlight = api.compileVisualDocument(lunaManifest, 'effects', highlightDocument)
  const colorStart = api.sampleCompiledEffect(highlight, 0).values['text.word'].color
  const colorEnd = api.sampleCompiledEffect(highlight, 1).values['text.word'].color
  const colorMiddle = api.sampleCompiledEffect(highlight, 0.5).values['text.word'].color
  assert.equal(api.formatVisualColor(api.parseVisualColor('#82909e')), colorStart)
  assert.equal(api.formatVisualColor(api.parseVisualColor('#51dbea')), colorEnd)
  const expected = api.formatVisualColor(api.mixVisualColor(api.parseVisualColor('#82909e'), api.parseVisualColor('#51dbea'), api.easingValue('ease-out', 0.5)))
  assert.equal(colorMiddle, expected)
  assert.notEqual(colorMiddle, colorStart)
  assert.notEqual(colorMiddle, colorEnd)
  assert.ok(api.sampleCompiledEffect(highlight, 0.5).values['text.word'].scale > 1 && api.sampleCompiledEffect(highlight, 0.5).values['text.word'].scale < 1.06)

  // seek backwards returns exactly the same values at the same progress.
  const path = [0, 0.25, 0.7, 0.25, 0, 1]
  const seen = path.map(progress => api.sampleCompiledEffect(depth, progress))
  assert.deepEqual(seen[1].values, seen[3].values)
  assert.deepEqual(seen[0].values, seen[4].values)
  assert.equal(api.sampleCompiledEffect(depth, Number.NaN).progress, 0)

  for (const easing of VISUAL.easings) {
    assert.ok(Number.isFinite(api.easingValue(easing, 0)))
    assert.ok(Number.isFinite(api.easingValue(easing, 0.5)))
    assert.ok(Number.isFinite(api.easingValue(easing, 1)))
  }
  assert.equal(api.easingValue('linear', 0.5), 0.5)
  assert.ok(api.easingValue('cubic-out', 0.5) > 0.5)
  assert.ok(api.easingValue('back-out', 0.8) > 1)
  assert.equal(api.cssEasingForVisualEasing('cubic-out'), 'cubic-bezier(0.22, 1, 0.36, 1)')
  assert.equal(api.cssEasingForVisualEasing('bounce-out'), undefined)
  assert.equal(api.visualPropertyForWaapi('translateX', 12).value, 'translate3d(12px, 0px, 0px)')
  assert.equal(api.visualPropertyForWaapi('opacity', 0.5).value, 0.5)
  assert.equal(api.visualPropertyForWaapi('color', '#51dbea').key, 'color')
})

test('general R26 feature graph evaluates nodes, paths, masks and finite states', () => {
  const {manifest, category, document} = caseDocument('features-nodes-paths-masks-states')
  const compiled = api.compileVisualDocument(manifest, category, document)
  assert.equal(compiled.nodes.length, 9)
  assert.equal(compiled.summary.maxNodeDepth, 6)
  assert.equal(compiled.paths.size, 3)
  assert.equal(compiled.masks.size, 2)
  assert.equal(compiled.states.initial, 'idle')
  const sample = api.sampleCompiledEffect(compiled, 0.25)
  assert.ok(Number.isFinite(sample.nodes.wave))
  assert.equal(sample.nodes.seed, sample.nodes.seed)
  assert.equal(sample.nodes.seed, api.sampleCompiledEffect(compiled, 0.9).nodes.seed)
  assert.ok(sample.nodes.offset >= 0 && sample.nodes.offset <= 24)
  assert.equal(sample.values['node.clamped'].value, 0.25)
  assert.equal(sample.values['path.curve'].offsetDistance, 0.25)
  assert.equal(sample.values['mask.wipe'].progress, 0.25)

  const curve = compiled.paths.get('curve')
  assert.equal(curve.kind, 'cubic')
  assert.ok(curve.length > 1)
  const curveStart = api.sampleCompiledPath(curve, 0)
  const curveEnd = api.sampleCompiledPath(curve, 1)
  const curveMiddle = api.sampleCompiledPath(curve, 0.5)
  assert.deepEqual([Math.round(curveStart.x), Math.round(curveStart.y)], [0, 1])
  assert.deepEqual([Math.round(curveEnd.x), Math.round(curveEnd.y)], [1, 1])
  assert.ok(curveMiddle.y < 1 && curveMiddle.y > 0)
  assert.match(api.compiledPathCss(curve), /^M 0 1 L /)
  const wipe = api.maskCss(compiled.masks.get('wipe'), compiled.paths)
  assert.match(wipe.maskImage, /^linear-gradient\(/)
  const shape = api.maskCss(compiled.masks.get('shape'), compiled.paths)
  assert.match(shape.clipPath, /^path\('M 0 1 L /)

  const executor = api.createVisualEffectExecutor(compiled, {
    mode: 'none',
    scheduler: schedulerFor(manualScope()),
    reducedMotion: false,
    writerRegistry: new api.VisualWriterRegistry()
  })
  const states = []
  const withCallback = api.createVisualEffectExecutor(compiled, {
    mode: 'none',
    scheduler: schedulerFor(manualScope()),
    reducedMotion: false,
    writerRegistry: new api.VisualWriterRegistry(),
    onStateChange: (state, event) => states.push([state, event])
  })
  assert.equal(executor.state, 'idle')
  assert.equal(executor.dispatch('pointer.down'), 'pressed')
  assert.equal(executor.dispatch('pointer.down'), 'pressed')
  assert.equal(executor.dispatch('pointer.up'), 'released')
  assert.equal(executor.dispatch('release'), 'idle')
  assert.equal(executor.dispatch('unknown.event'), 'idle')
  assert.equal(withCallback.dispatch('pointer.down'), 'pressed')
  assert.deepEqual(states, [['pressed', 'pointer.down']])
  assert.equal(withCallback.seek(0.5).state, 'pressed')
  assert.equal(executor.release(), undefined)
  assert.equal(executor.dispatch('pointer.down'), undefined)
  withCallback.release()
})

test('all R26 path and mask kinds compile into bounded geometry and safe CSS', () => {
  const document = {
    schema: 1,
    match: {role: 'navigation.stack', intent: 'back'},
    driver: 'navigation.progress',
    capabilities: ['navigation.progress', 'visual.keyframes', 'visual.paths', 'visual.masks'],
    platforms: [...VISUAL.platforms],
    paths: [
      {id: 'line', kind: 'line', from: [0, 0], to: [1, 1]},
      {
        id: 'poly',
        kind: 'polyline',
        points: [
          [0, 0],
          [1, 0],
          [1, 1]
        ]
      },
      {id: 'arc', kind: 'arc', center: [0.5, 0.5], radius: 0.4, startAngle: -90, endAngle: 90},
      {id: 'arc-ccw', kind: 'arc', center: [0.5, 0.5], radius: 0.4, startAngle: -90, endAngle: 90, clockwise: false},
      {id: 'circle', kind: 'circle', center: [0.5, 0.5], radius: 0.4},
      {id: 'ellipse', kind: 'ellipse', center: [0.5, 0.5], radiusX: 0.4, radiusY: 0.2},
      {id: 'rect', kind: 'rect', x: 0, y: 0, width: 1, height: 1},
      {id: 'quad', kind: 'quadratic', from: [0, 0], control: [0.5, 1], to: [1, 0]}
    ],
    masks: [
      {id: 'mr', kind: 'rect', x: 0.1, y: 0.1, width: 0.8, height: 0.8},
      {id: 'me', kind: 'ellipse', x: 0.1, y: 0.1, width: 0.8, height: 0.8},
      {
        id: 'ml',
        kind: 'linear-gradient',
        from: [0, 0],
        to: [1, 0],
        stops: [
          {at: 0, color: '#000000ff'},
          {at: 1, color: '#00000000'}
        ]
      },
      {
        id: 'mg',
        kind: 'radial-gradient',
        center: [0.5, 0.5],
        radius: 0.5,
        stops: [
          {at: 0, color: '#000'},
          {at: 1, color: '#0000'}
        ]
      },
      {id: 'mp', kind: 'path', path: 'circle', fillRule: 'evenodd'}
    ],
    tracks: [
      {
        target: 'path.circle',
        property: 'offsetDistance',
        keys: [
          [0, 0],
          [1, 1]
        ]
      }
    ]
  }
  assert.doesNotThrow(() => validateVisualDocument(riverManifest, 'effects', document))
  const compiled = api.compileVisualDocument(riverManifest, 'effects', document)
  assert.equal(compiled.paths.size, 8)
  assert.equal(compiled.masks.size, 5)
  assert.ok(compiled.paths.get('arc').length > 1)
  assert.ok(compiled.paths.get('arc-ccw').length > 1)
  assert.notEqual(api.sampleCompiledPath(compiled.paths.get('arc'), 0.5).x, api.sampleCompiledPath(compiled.paths.get('arc-ccw'), 0.5).x)
  for (const path of compiled.paths.values()) {
    assert.ok(path.points.length <= 65)
    const start = api.sampleCompiledPath(path, 0)
    const end = api.sampleCompiledPath(path, 1)
    assert.ok(Number.isFinite(start.x) && Number.isFinite(start.y) && Number.isFinite(end.x) && Number.isFinite(end.y))
    assert.ok(api.compiledPathCss(path).startsWith('M '))
  }
  assert.match(api.maskCss(compiled.masks.get('mr'), compiled.paths).clipPath, /^inset\(/)
  assert.match(api.maskCss(compiled.masks.get('me'), compiled.paths).clipPath, /^ellipse\(/)
  assert.match(api.maskCss(compiled.masks.get('ml'), compiled.paths).maskImage, /^linear-gradient\(/)
  assert.match(api.maskCss(compiled.masks.get('mg'), compiled.paths).maskImage, /^radial-gradient\(/)
  assert.match(api.maskCss(compiled.masks.get('mp'), compiled.paths).clipPath, /^path\('M /)
})

test('compiler rejects unbounded graphs, bad references and unauthorized gestures', async () => {
  const base = structuredClone(depthDocument)
  const tooManyTracks = {
    ...base,
    tracks: Array.from({length: VISUAL.limits.tracks + 1}, (_, index) => ({
      target: `self.t${index}`,
      property: 'value',
      keys: [
        [0, 0],
        [1, 1]
      ]
    }))
  }
  assert.throws(
    () => api.compileVisualEffect(tooManyTracks),
    error => error.code === 'budget_exceeded'
  )
  const tooManyKeys = {...base, tracks: [{target: 'destination.content', property: 'opacity', keys: Array.from({length: VISUAL.limits.keyframes + 1}, (_, index) => [index / VISUAL.limits.keyframes, 0.5])}]}
  assert.throws(
    () => api.compileVisualEffect(tooManyKeys),
    error => error.code === 'budget_exceeded'
  )
  const duplicate = {
    ...base,
    tracks: [
      ...base.tracks,
      {
        target: 'destination.content',
        property: 'scale',
        keys: [
          [0, 0.5],
          [1, 1]
        ]
      }
    ]
  }
  assert.throws(
    () => api.compileVisualEffect(duplicate),
    error => error.code === 'writer_conflict'
  )
  const cycle = {
    ...base,
    nodes: [
      {id: 'a', op: 'sin', inputs: ['b']},
      {id: 'b', op: 'sin', inputs: ['a']}
    ]
  }
  assert.throws(
    () => api.compileVisualEffect(cycle),
    error => error.code === 'invalid_document'
  )
  const deep = Array.from({length: VISUAL.limits.depth + 1}, (_, index) => (index === 0 ? {id: 'n0', op: 'const', value: 0} : {id: `n${index}`, op: 'sin', inputs: [`n${index - 1}`]}))
  assert.throws(
    () => api.compileVisualEffect({...base, nodes: deep}),
    error => error.code === 'budget_exceeded'
  )
  const tooManyNodes = Array.from({length: VISUAL.limits.nodes + 1}, (_, index) => ({id: `n${index}`, op: 'const', value: 0}))
  assert.throws(
    () => api.compileVisualEffect({...base, nodes: tooManyNodes}),
    error => error.code === 'budget_exceeded'
  )
  const unknownTarget = {
    ...base,
    tracks: [
      {
        target: 'node.missing',
        property: 'value',
        keys: [
          [0, 0],
          [1, 1]
        ]
      }
    ]
  }
  assert.throws(
    () => api.compileVisualEffect(unknownTarget),
    error => error.code === 'invalid_reference'
  )
  const oversized = {...base, params: Array.from({length: VISUAL.limits.params + 1}, (_, index) => ({id: `p${index}`, type: 'number', default: 0}))}
  assert.throws(
    () => api.compileVisualEffect(oversized),
    error => error.code === 'budget_exceeded'
  )

  const noPermissionManifest = structuredClone(studioManifest)
  noPermissionManifest.permissions = []
  assert.throws(
    () => api.compileVisualDocument(noPermissionManifest, 'widgets', dialDocument),
    error => error.code === 'permission_denied'
  )
  const unknownAction = structuredClone(dialDocument)
  unknownAction.gestures = [{id: 'tap', kind: 'tap', bindings: [{event: 'tap', action: 'player.destroy'}]}]
  assert.throws(
    () => api.compileVisualDocument(studioManifest, 'widgets', unknownAction),
    error => error.code === 'invalid_action'
  )
  const unsupported = structuredClone(dialDocument)
  unsupported.gestures = [{id: 'hero', kind: 'tap', bindings: [{event: 'tap', action: 'window.toggleFloating', value: true}]}]
  assert.throws(
    () => api.compileVisualDocument(studioManifest, 'widgets', unsupported),
    error => error.code === 'unsupported_capability'
  )
  const outOfRange = structuredClone(dialDocument)
  outOfRange.gestures[0].bindings[0].mapping.outMax = 2
  assert.throws(
    () => api.compileVisualDocument(studioManifest, 'widgets', outOfRange),
    error => error.code === 'invalid_document'
  )
  assert.throws(
    () => api.compileVisualEffect({...base, unexpected: true}),
    error => error.code === 'invalid_document'
  )

  // No runtime module uses dynamic evaluation or DOM injection sinks.
  for (const file of ['compiler.ts', 'motion.ts', 'sampler.ts', 'executor.ts', 'gesture.ts']) {
    const source = await readFile(new URL(`../src/features/visual/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /\beval\s*\(|new\s+Function\s*\(|innerHTML|dangerouslySetInnerHTML/)
  }
})

test('base renderer writes bounded styles, isolates single-writer conflicts, restores and toggles cleanly', () => {
  const depth = api.compileVisualDocument(riverManifest, 'effects', depthDocument)
  const content = fakeElement()
  const scrim = fakeElement()
  scrim.style.setProperty('opacity', '0.4')
  const decoration = fakeElement()
  const registry = new api.VisualWriterRegistry()
  const scope = manualScope()
  const scheduler = schedulerFor(scope)
  const executor = api.createVisualEffectExecutor(depth, {
    mode: 'base',
    reducedMotion: false,
    scheduler,
    writerRegistry: registry,
    targets: {'destination.content': content, 'destination.scrim': scrim, 'source.decoration': decoration}
  })
  const samples = []
  for (const progress of [0, 0.25, 0.7, 0.25, 0, 1]) {
    executor.seek(progress)
    samples.push({
      scale: content.style.getPropertyValue('transform'),
      opacity: scrim.style.getPropertyValue('opacity'),
      radius: decoration.style.getPropertyValue('border-radius')
    })
  }
  assert.equal(samples[1].scale, samples[3].scale)
  assert.equal(samples[1].opacity, samples[3].opacity)
  assert.equal(samples[0].scale, samples[4].scale)
  const expectedMidScale = 0.96 + 0.04 * api.easingValue('ease-out', 0.25)
  assert.equal(samples[1].scale, `scale(${expectedMidScale})`)
  assert.equal(samples[5].scale, 'scale(1)')
  assert.equal(samples[5].radius, '18px')
  assert.equal(registry.activeLeases, 3)

  const conflicting = api.createVisualEffectExecutor(depth, {
    mode: 'base',
    reducedMotion: false,
    scheduler,
    writerRegistry: registry,
    targets: {'destination.content': content, 'destination.scrim': scrim, 'source.decoration': decoration}
  })
  conflicting.seek(0.5)
  assert.ok(conflicting.stats().errors >= 1)
  assert.equal(conflicting.stats().lastError?.code, 'writer_conflict')
  assert.equal(scrim.style.getPropertyValue('opacity'), samples[5].opacity)
  assert.equal(registry.activeLeases, 3)
  conflicting.release()
  assert.equal(registry.activeLeases, 3)

  executor.release()
  assert.equal(registry.activeLeases, 0)
  assert.equal(scrim.style.getPropertyValue('opacity'), '0.4')
  assert.equal(content.style.getPropertyValue('transform'), '')
  assert.equal(scheduler.getStats().subscribers, 0)
  assert.equal(scheduler.getStats().pendingCoalesced, 0)
  assert.equal(executor.released, true)
  executor.seek(0.5)
  assert.equal(content.style.getPropertyValue('transform'), '')

  // Releasing and opening 50 quick sessions returns every temporary resource to baseline.
  for (let index = 0; index < 50; index++) {
    const element = fakeElement()
    element.style.setProperty('opacity', '0.8')
    const session = api.createVisualEffectExecutor(depth, {
      mode: 'base',
      reducedMotion: false,
      scheduler,
      writerRegistry: registry,
      targets: {'destination.content': element, 'destination.scrim': element, 'source.decoration': element}
    })
    session.seek((index % 10) / 10)
    session.release()
    assert.equal(element.style.getPropertyValue('opacity'), '0.8')
    assert.equal(element.style.getPropertyValue('transform'), '')
  }
  assert.equal(registry.activeLeases, 0)
  assert.equal(scheduler.getStats().subscribers, 0)
  assert.equal(scheduler.getStats().scheduledFrame, false)
  assert.equal(scheduler.getStats().pendingCoalesced, 0)
})

test('WAAPI holds partial and single-key tracks at their boundaries just like the base sampler', () => {
  for (const keys of [
    [
      [0.25, 0.2],
      [0.75, 0.8]
    ],
    [[0.5, 0.4]],
    [[0, 0.3]],
    [[1, 0.6]]
  ]) {
    const compiled = api.compileVisualDocument(riverManifest, 'effects', {...depthDocument, tracks: [{...depthDocument.tracks[1], keys}]})
    const log = []
    const scrim = fakeElement({animate: fakeAnimationFactory(log)})
    scrim.style.setProperty('opacity', '1')
    const executor = api.createVisualEffectExecutor(compiled, {mode: 'auto', reducedMotion: false, scheduler: schedulerFor(manualScope()), targets: {'destination.scrim': scrim}})
    executor.seek(0.5)
    const frames = log[0].keyframes
    assert.deepEqual([frames[0].offset, frames.at(-1).offset], [0, 1])
    assert.deepEqual(
      frames.map(frame => Number(frame.opacity)),
      frames.map(frame => api.sampleCompiledTrack(compiled.tracks[0], frame.offset))
    )
    executor.release()
    assert.equal(scrim.style.getPropertyValue('opacity'), '1')
  }
})

test('WAAPI renderer seeks, plays, falls back to base transforms and cleans up', async () => {
  const depth = api.compileVisualDocument(riverManifest, 'effects', depthDocument)
  const log = []
  const animate = fakeAnimationFactory(log)
  const content = fakeElement({animate})
  const scrim = fakeElement({animate})
  scrim.style.setProperty('opacity', '0.35')
  const decoration = fakeElement({animate})
  const scope = manualScope()
  const scheduler = schedulerFor(scope)
  const registry = new api.VisualWriterRegistry()
  const executor = api.createVisualEffectExecutor(depth, {
    mode: 'auto',
    reducedMotion: false,
    scheduler,
    writerRegistry: registry,
    durationMs: 500,
    targets: {'destination.content': content, 'destination.scrim': scrim, 'source.decoration': decoration}
  })
  executor.seek(0.25)
  assert.equal(log.length, 3)
  for (const entry of log) {
    assert.equal(entry.options.duration, 500)
    assert.equal(entry.animation.currentTime, 125)
    assert.ok(entry.animation.pauseCalls >= 1)
  }
  const colorTrack = log.find(entry => entry.options && entry.keyframes.some(frame => 'transform' in frame))
  assert.ok(colorTrack)
  assert.equal(colorTrack.keyframes[0].easing, 'ease-out')
  assert.equal(colorTrack.keyframes.at(-1).offset, 1)

  let completed = 0
  const auto = api.createVisualEffectExecutor(depth, {
    mode: 'auto',
    reducedMotion: false,
    scheduler,
    writerRegistry: registry,
    durationMs: 500,
    targets: {
      'destination.content': fakeElement({animate: fakeAnimationFactory(log)}),
      'destination.scrim': fakeElement({animate: fakeAnimationFactory(log)}),
      'source.decoration': fakeElement({animate: fakeAnimationFactory(log)})
    },
    onComplete: () => completed++
  })
  auto.play({durationMs: 500, rate: 1})
  assert.equal(auto.stats().playing, true)
  assert.equal(scheduler.getStats().autoFrameSubscribers, 0)
  const autoLog = log.slice(-3)
  assert.ok(autoLog.every(entry => entry.animation.playCalls === 1))
  autoLog[0].animation.finish()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(completed, 1)
  assert.equal(auto.stats().progress, 1)
  assert.equal(auto.stats().playing, false)
  autoLog.forEach(entry => assert.equal(entry.animation.cancelCalls, 0))
  auto.release()
  autoLog.forEach(entry => assert.equal(entry.animation.cancelCalls, 1))

  executor.release()
  for (const entry of log.slice(0, 3)) assert.equal(entry.animation.cancelCalls, 1)
  assert.equal(scrim.style.getPropertyValue('opacity'), '0.35')
  assert.equal(content.style.getPropertyValue('transform'), '')
  assert.equal(registry.activeLeases, 0)

  // An animate() failure falls back to base style writes.
  const fallbackElement = fakeElement({
    animate: () => {
      throw new Error('no waapi')
    }
  })
  const fallback = api.createVisualEffectExecutor(depth, {
    mode: 'auto',
    reducedMotion: false,
    scheduler,
    writerRegistry: registry,
    targets: {'destination.content': fallbackElement, 'destination.scrim': fallbackElement, 'source.decoration': fallbackElement}
  })
  fallback.seek(0.5)
  assert.ok(fallback.stats().waapiFallbacks >= 1)
  assert.match(fallbackElement.style.getPropertyValue('transform'), /^scale\(/)
  fallback.release()
  assert.equal(fallbackElement.style.getPropertyValue('transform'), '')
})

test('reduced motion suppresses WAAPI and decorative tracks while retaining direct feedback', () => {
  const highlight = api.compileVisualDocument(lunaManifest, 'effects', highlightDocument)
  const log = []
  const animate = fakeAnimationFactory(log)
  const word = fakeElement({animate})
  const translation = fakeElement({animate})
  const scope = manualScope()
  const scheduler = schedulerFor(scope)
  let completed = 0
  const executor = api.createVisualEffectExecutor(highlight, {
    mode: 'auto',
    reducedMotion: true,
    scheduler,
    writerRegistry: new api.VisualWriterRegistry(),
    targets: {'text.word': word, 'text.translation': translation},
    onComplete: () => completed++
  })
  executor.seek(1)
  assert.equal(log.length, 0)
  assert.match(word.style.getPropertyValue('color'), /^rgba\(/)
  assert.equal(word.style.getPropertyValue('transform'), '')
  assert.equal(translation.style.getPropertyValue('opacity'), '1')
  executor.play({durationMs: 300})
  assert.equal(completed, 1)
  assert.equal(executor.stats().playing, false)
  assert.equal(executor.stats().samples, 2)
  assert.equal(scheduler.getStats().subscribers, 0)

  executor.setReducedMotion(false)
  executor.seek(0.5)
  assert.equal(log.length, 3)
  assert.equal(executor.stats().waapiAnimations, 3)
  executor.release()
  assert.equal(executor.stats().activeLeases, 0)
  assert.equal(executor.stats().waapiAnimations, 0)
  assert.equal(scheduler.getStats().subscribers, 0)
  for (const entry of log) assert.equal(entry.animation.cancelCalls, 1)
})

test('one shared scheduler per window coalesces inputs, isolates errors and drives base playback', () => {
  const scope = manualScope()
  const first = api.getSharedVisualScheduler(scope)
  const second = api.getSharedVisualScheduler(scope)
  assert.equal(first, second)
  const calls = []
  const badUnsubscribe = first.subscribe(() => {
    calls.push('bad')
    throw new Error('boom')
  })
  const good = first.subscribe(() => calls.push('good'))
  first.flush(10)
  assert.deepEqual(calls, ['bad', 'good'])
  assert.equal(first.getStats().subscriberErrors, 1)
  assert.equal(first.getStats().subscribers, 1)
  good()
  badUnsubscribe()
  assert.equal(first.getStats().subscribers, 0)

  const depth = api.compileVisualDocument(riverManifest, 'effects', depthDocument)
  const registry = new api.VisualWriterRegistry()
  const scheduler = schedulerFor(scope)
  const element = fakeElement()
  const executor = api.createVisualEffectExecutor(depth, {
    mode: 'base',
    reducedMotion: false,
    scheduler,
    writerRegistry: registry,
    targets: {'destination.content': element, 'destination.scrim': element, 'source.decoration': element}
  })
  executor.pushProgress(0.1)
  executor.pushProgress(0.5)
  executor.pushProgress(0.9)
  assert.equal(executor.stats().samples, 0)
  assert.equal(scheduler.getStats().pendingCoalesced, 1)
  scheduler.flush(20)
  assert.equal(executor.stats().samples, 1)
  assert.equal(executor.stats().progress, 0.9)
  assert.equal(element.style.getPropertyValue('transform'), `scale(${0.96 + 0.04 * api.easingValue('ease-out', 0.9)})`)

  let completed = 0
  const player = api.createVisualEffectExecutor(depth, {
    mode: 'base',
    reducedMotion: false,
    scheduler,
    writerRegistry: new api.VisualWriterRegistry(),
    targets: {'destination.content': element, 'destination.scrim': fakeElement(), 'source.decoration': fakeElement()},
    onComplete: () => completed++
  })
  player.play({durationMs: 200, from: 0, to: 1, rate: 1})
  scheduler.flush(1000)
  scheduler.flush(1050)
  assert.ok(player.stats().progress > 0.2 && player.stats().progress < 0.3)
  player.pause()
  const pausedAt = player.stats().progress
  scheduler.flush(1100)
  assert.equal(player.stats().progress, pausedAt)
  player.resume()
  scheduler.flush(1200)
  scheduler.flush(1400)
  assert.equal(completed, 1)
  assert.equal(player.stats().progress, 1)
  assert.equal(scheduler.getStats().autoFrameSubscribers, 0)
  player.release()
  executor.release()
  assert.equal(scheduler.getStats().subscribers, 0)
  assert.equal(scheduler.getStats().scheduledFrame, false)
})

test('#248 rotation and drag primitives handle wrap, deadzone, bounds, tap suppression and cancel', () => {
  const widget = api.compileVisualDocument(studioManifest, 'widgets', dialDocument)
  const dial = widget.gestures.find(gesture => gesture.id === 'dial')
  const bar = widget.gestures.find(gesture => gesture.id === 'volume-bar')
  assert.equal(api.normalizeAngleDelta(359, 1), 2)
  assert.equal(api.normalizeAngleDelta(1, 359), -2)
  assert.equal(api.normalizeAngleDelta(350, 10), 20)
  assert.equal(api.normalizeAngleDelta(10, 350), -20)

  const {calls, gateway} = recordedGateway(studioManifest, studioManifest.platforms)
  const scope = manualScope()
  const scheduler = schedulerFor(scope)
  const dialRuntime = api.createVisualGestureRuntime(dial, {
    gateway,
    scheduler,
    center: {x: 0, y: 0},
    radius: 100,
    initialAngle: 0,
    thresholdPx: 0
  })
  dialRuntime.begin({angle: 359, time: 0})
  dialRuntime.move({angle: 1, time: 10})
  assert.equal(dialRuntime.delta, 2)
  assert.equal(dialRuntime.angle, 2)
  dialRuntime.move({angle: 359, time: 20})
  assert.equal(dialRuntime.delta, -2)
  assert.equal(dialRuntime.angle, 0)
  scheduler.flush(20)
  assert.equal(calls.length, 1)
  dialRuntime.cancel()

  // Passing through the center deadzone re-anchors without a 180-degree jump.
  const deadCalls = []
  const deadRuntime = api.createVisualGestureRuntime(dial, {
    dispatch: (action, value) => deadCalls.push({action, value}),
    manifest: studioManifest,
    scheduler: schedulerFor(manualScope()),
    center: {x: 0, y: 0},
    radius: 100,
    thresholdPx: 0,
    initialAngle: 0
  })
  deadRuntime.begin({x: 100, y: 0, time: 0})
  deadRuntime.move({x: 2, y: 0, time: 10})
  assert.equal(deadRuntime.stats().inDeadzone, true)
  const before = deadRuntime.angle
  deadRuntime.move({x: -2, y: 0, time: 20})
  assert.equal(deadRuntime.stats().inDeadzone, true)
  deadRuntime.move({x: -100, y: 0, time: 30})
  assert.equal(deadRuntime.angle, before)
  deadRuntime.move({x: -99.9, y: 0.2, time: 40})
  assert.ok(Math.abs(deadRuntime.angle - before) < 2)
  deadRuntime.cancel()
  assert.equal(deadCalls.filter(entry => entry.action === 'player.setVolume').length, 0)

  // Mapping clamps at the volume limits without wrapping around.
  const boundedCalls = []
  const bounded = api.createVisualGestureRuntime(dial, {
    manifest: studioManifest,
    dispatch: (action, value) => boundedCalls.push({action, value}),
    scheduler: schedulerFor(manualScope()),
    initialAngle: -180,
    thresholdPx: 0
  })
  bounded.begin({angle: 0, time: 0})
  for (let angle = 20; angle <= 360; angle += 20) bounded.move({angle, time: angle})
  bounded.flush()
  const maxVolume = boundedCalls.filter(entry => entry.action === 'player.setVolume').at(-1).value
  assert.equal(maxVolume, 1)
  for (let angle = 340; angle >= -360; angle -= 20) bounded.move({angle, time: 1000 + Math.abs(angle)})
  bounded.flush()
  const minVolume = boundedCalls.filter(entry => entry.action === 'player.setVolume').at(-1).value
  assert.equal(minVolume, 0)
  assert.ok(boundedCalls.every(entry => entry.value >= 0 && entry.value <= 1))
  bounded.cancel()

  // Tap fires once; a drag suppresses tap and cancel drops end commits.
  const tapCalls = []
  const tapRuntime = api.createVisualGestureRuntime(dial, {
    manifest: studioManifest,
    dispatch: (action, value) => tapCalls.push({action, value}),
    scheduler: schedulerFor(manualScope()),
    thresholdPx: 6
  })
  tapRuntime.begin({angle: 0, time: 0})
  tapRuntime.move({angle: 1, time: 10})
  tapRuntime.end({angle: 1, time: 20})
  assert.deepEqual(
    tapCalls.map(entry => entry.action),
    ['display.next']
  )
  tapRuntime.end()
  assert.deepEqual(
    tapCalls.map(entry => entry.action),
    ['display.next']
  )

  const draggedCalls = []
  const dragged = api.createVisualGestureRuntime(dial, {
    manifest: studioManifest,
    dispatch: (action, value) => draggedCalls.push({action, value}),
    scheduler: schedulerFor(manualScope()),
    thresholdPx: 6
  })
  dragged.begin({angle: 0, time: 0})
  dragged.move({angle: 30, time: 10})
  dragged.end({angle: 30, time: 20})
  assert.equal(
    draggedCalls.some(entry => entry.action === 'display.next'),
    false
  )

  const barCalls = []
  const barRuntime = api.createVisualGestureRuntime(bar, {
    manifest: studioManifest,
    dispatch: (action, value) => barCalls.push({action, value}),
    scheduler: schedulerFor(manualScope()),
    range: 100,
    thresholdPx: 8
  })
  barRuntime.begin({x: 0, time: 0})
  barRuntime.move({x: 40, time: 10})
  barRuntime.end({x: 80, time: 20})
  assert.deepEqual(barCalls, [{action: 'player.setVolume', value: 0.8}])
  const cancelCalls = []
  const cancelledBar = api.createVisualGestureRuntime(bar, {
    manifest: studioManifest,
    dispatch: (action, value) => cancelCalls.push({action, value}),
    scheduler: schedulerFor(manualScope()),
    range: 100
  })
  cancelledBar.begin({x: 0, time: 0})
  cancelledBar.move({x: 60, time: 10})
  cancelledBar.cancel()
  cancelledBar.end({x: 90, time: 20})
  assert.equal(cancelCalls.length, 0)
  assert.equal(cancelledBar.active, false)
})

test('continuous input is coalesced per frame and keyboard steps are equivalent across dial and slider', () => {
  const widget = api.compileVisualDocument(studioManifest, 'widgets', dialDocument)
  const dial = widget.gestures.find(gesture => gesture.id === 'dial')
  const bar = widget.gestures.find(gesture => gesture.id === 'volume-bar')
  const scope = manualScope()
  const scheduler = schedulerFor(scope)
  const calls = []
  const runtime = api.createVisualGestureRuntime(dial, {
    manifest: studioManifest,
    dispatch: (action, value) => calls.push({action, value}),
    scheduler,
    initialAngle: 0,
    thresholdPx: 0
  })
  runtime.begin({angle: 0, time: 0})
  runtime.move({angle: 10, time: 10})
  runtime.move({angle: 20, time: 20})
  runtime.move({angle: 30, time: 30})
  assert.equal(calls.length, 0)
  assert.equal(runtime.stats().pending, 1)
  scheduler.flush(30)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'player.setVolume')
  assert.equal(calls[0].value, 0.58)
  runtime.move({angle: 50, time: 40})
  runtime.end({angle: 60, time: 50})
  assert.ok(calls.length >= 1 && calls.every(entry => entry.action === 'player.setVolume'))
  assert.equal(runtime.stats().pending, 0)

  const dialSink = []
  const sliderSink = []
  const dialKeys = api.createVisualGestureRuntime(dial, {
    manifest: studioManifest,
    dispatch: (action, value) => dialSink.push({action, value}),
    scheduler: schedulerFor(manualScope()),
    initialValue: 0
  })
  const sliderKeys = api.createVisualGestureRuntime(bar, {
    manifest: studioManifest,
    dispatch: (action, value) => sliderSink.push({action, value}),
    scheduler: schedulerFor(manualScope()),
    initialValue: 0
  })
  dialKeys.step(1)
  sliderKeys.step(1)
  assert.deepEqual(dialSink, [{action: 'player.setVolume', value: 0.01}])
  assert.deepEqual(sliderSink, [{action: 'player.setVolume', value: 0.01}])
  for (let index = 0; index < 150; index++) {
    dialKeys.step(1)
    sliderKeys.step(1)
  }
  assert.equal(dialSink.at(-1).value, 1)
  assert.equal(sliderSink.at(-1).value, 1)
  for (let index = 0; index < 150; index++) {
    dialKeys.step(-1)
    sliderKeys.step(-1)
  }
  assert.equal(dialSink.at(-1).value, 0)
  assert.equal(sliderSink.at(-1).value, 0)
  assert.ok(dialSink.every(entry => entry.value >= 0 && entry.value <= 1))
  assert.ok(sliderSink.every(entry => entry.value >= 0 && entry.value <= 1))
})

test('trusted local action gateway enforces permission, range, session and revoke without IPC', () => {
  const accepted = []
  const unknown = api.createLocalActionGateway({
    manifest: studioManifest,
    dispatch: (action, value) => accepted.push({action, value})
  })
  assert.equal(unknown.dispatch('player.destroy').reason, 'unknown_action')
  assert.equal(unknown.dispatch('player.setVolume', 0.5).accepted, true)
  assert.equal(unknown.dispatch('player.setVolume', 2).reason, 'invalid_value')
  assert.equal(unknown.dispatch('player.setVolume', Number.NaN).reason, 'invalid_value')
  assert.equal(unknown.dispatch('window.toggleFloating', true).reason, 'unsupported_capability')
  assert.deepEqual(accepted, [{action: 'player.setVolume', value: 0.5}])

  const noPermission = api.createLocalActionGateway({
    manifest: riverManifest,
    dispatch: () => assert.fail('must not dispatch without permission')
  })
  assert.equal(noPermission.dispatch('player.setVolume', 0.5).reason, 'permission_denied')

  const modeCalls = []
  const noParam = api.createLocalActionGateway({
    manifest: studioManifest,
    dispatch: (action, value) => modeCalls.push({action, value})
  })
  assert.equal(noParam.dispatch('display.next', 1).reason, 'invalid_value')
  assert.equal(noParam.dispatch('player.setMode', 'bad').reason, 'invalid_value')
  assert.equal(noParam.dispatch('player.setMode', 'repeat').accepted, true)
  assert.equal(noParam.dispatch('player.favorite', true).reason, 'permission_denied')
  assert.deepEqual(modeCalls, [{action: 'player.setMode', value: 'repeat'}])

  let session = 'a'
  let trusted = true
  const calls = []
  const sessionGateway = api.createLocalActionGateway({
    manifest: studioManifest,
    dispatch: (action, value) => calls.push({action, value}),
    session: () => session,
    isTrusted: () => trusted
  })
  assert.equal(sessionGateway.dispatch('display.next').accepted, true)
  session = 'b'
  assert.equal(sessionGateway.dispatch('display.next').reason, 'stale_session')
  session = 'a'
  trusted = false
  assert.equal(sessionGateway.dispatch('display.next').reason, 'stale_session')
  trusted = true
  assert.equal(sessionGateway.dispatch('display.next').accepted, true)
  sessionGateway.revoke()
  assert.equal(sessionGateway.dispatch('display.next').reason, 'revoked')
  assert.equal(calls.length, 2)
  assert.equal(sessionGateway.stats().dispatched, 2)

  const throwing = api.createLocalActionGateway({
    manifest: studioManifest,
    dispatch: () => {
      throw new Error('sink failed')
    }
  })
  assert.equal(throwing.dispatch('display.next').reason, 'sink_error')
  assert.equal(throwing.stats().dispatched, 0)

  // Preemption or unmount drops pending updates and all later input.
  const unmountCalls = []
  const runtime = api.createVisualGestureRuntime(api.compileVisualDocument(studioManifest, 'widgets', dialDocument).gestures[0], {
    manifest: studioManifest,
    dispatch: (action, value) => unmountCalls.push({action, value}),
    scheduler: schedulerFor(manualScope()),
    thresholdPx: 0
  })
  runtime.begin({angle: 0, time: 0})
  runtime.move({angle: 15, time: 10})
  assert.equal(unmountCalls.length, 0)
  runtime.cancel()
  runtime.flush()
  runtime.end({angle: 20, time: 20})
  assert.equal(unmountCalls.length, 0)
  runtime.begin({angle: 0, time: 30})
  runtime.move({angle: 15, time: 40})
  runtime.destroy(true)
  runtime.end({angle: 20, time: 50})
  assert.equal(unmountCalls.length, 0)
  assert.equal(runtime.stats().phase, 'destroyed')
})
