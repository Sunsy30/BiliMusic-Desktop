import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {createElement, StrictMode, useState} from 'react'
import {loadComponent} from './helpers/component-bundle.mjs'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
const {act, cleanup, fireEvent, render, waitFor} = await import('@testing-library/react')

const bundle = await build({
  stdin: {
    contents: `
      export * from './src/features/player/visualVolumeModel'
      export * from './src/features/motion/visualGestureArbiter'
      export * from './src/features/visual/compiler'
      export * from './src/features/visual/gesture'
      export * as sampler from './src/features/visual/sampler'
    `,
    resolveDir: process.cwd()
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
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

const integrationBundle = await build({
  stdin: {
    contents: `
      export {PlayerVolumeAccessory} from './src/features/player/VisualVolumeControl'
      export * as visual from './src/features/visual/index'
      export * as account from './src/services/accountScope'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom'],
  logLevel: 'silent',
  plugins: [
    {
      name: 'r29-volume-integration',
      setup(builder) {
        builder.onResolve({filter: /\/playerStore$/}, () => ({path: 'player-store', namespace: 'r29-volume'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri-core', namespace: 'r29-volume'}))
        builder.onLoad({filter: /.*/, namespace: 'r29-volume'}, args => {
          if (args.path === 'player-store') {
            return {
              contents: `
                import {useSyncExternalStore} from 'react'
                let state = {volume: 0.5, setVolume(value) { state = {...state, volume: Math.max(0, Math.min(1, value))}; for (const listener of listeners) listener() }}
                const listeners = new Set()
                export const usePlayerStore = selector => useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener) }, () => selector(state))
              `
            }
          }
          return {contents: 'export const isTauri = () => false; export const invoke = async () => null'}
        })
      }
    }
  ]
})
const integration = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', integrationBundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))
const studioManifest = await readJson('../plugins/visual/studio.split/manifest.json')
const dialDocument = await readJson('../plugins/visual/studio.split/widgets/dial.json')
const widget = api.compileVisualWidget(dialDocument, {manifest: studioManifest, platforms: studioManifest.platforms})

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

function pointAt(angleDeg, radius = 70, center = {x: 100, y: 100}) {
  const radians = (angleDeg * Math.PI) / 180
  return {x: center.x + Math.cos(radians) * radius, y: center.y + Math.sin(radians) * radius, time: 0}
}

function volumeHarness(initial = 0.5) {
  const state = {volume: initial, calls: [], rejected: []}
  const scope = manualScope()
  const scheduler = new api.sampler.VisualFrameScheduler(scope)
  const model = api.createVisualVolumeModel({
    widget,
    manifest: studioManifest,
    platforms: studioManifest.platforms,
    getVolume: () => state.volume,
    onVolume: value => {
      state.volume = value
      state.calls.push({action: 'player.setVolume', value})
    },
    onAction: (action, value) => {
      state.calls.push({action, value})
    },
    onRejected: result => state.rejected.push(result),
    scheduler,
    scope,
    now: () => scope.now(),
    dialGeometry: () => ({left: 0, top: 0, width: 200, height: 200, center: {x: 100, y: 100}, radius: 80}),
    barGeometry: () => ({left: 0, top: 0, width: 200, height: 36})
  })
  return {model, state, scope, scheduler}
}

test.after(() => {
  cleanup()
  removeDom(dom)
})

test('rotation crosses 359 -> 1 -> 359 with +2 / -2 deltas, keeps the deadzone stable and clamps without wrapping', () => {
  const {model, scheduler} = volumeHarness(0.5)
  assert.equal(model.dial.kind, 'rotation')
  assert.equal(model.bar.kind, 'drag')
  assert.equal(model.begin('dial', pointAt(359)), true)
  model.move('dial', pointAt(1))
  assert.equal(model.stats().runtime.delta, 2)
  assert.ok(Math.abs(model.preview - 0.51) < 1e-9, String(model.preview))
  model.move('dial', pointAt(359))
  assert.equal(model.stats().runtime.delta, -2)
  assert.ok(Math.abs(model.preview - 0.5) < 1e-9, String(model.preview))
  model.cancel('dial', 'test')

  const deadzone = volumeHarness(0.5)
  deadzone.model.begin('dial', pointAt(180))
  deadzone.model.move('dial', {x: 100, y: 100, time: 0})
  assert.equal(deadzone.model.stats().runtime.angle, 0)
  assert.equal(deadzone.model.stats().runtime.inDeadzone, true)
  deadzone.model.move('dial', pointAt(180))
  assert.equal(deadzone.model.stats().runtime.angle, 0)
  assert.equal(deadzone.model.stats().runtime.inDeadzone, false)
  assert.equal(deadzone.model.preview, 0.5)
  deadzone.model.cancel('dial', 'test')

  const high = volumeHarness(0.99)
  high.model.begin('dial', pointAt(170))
  high.model.move('dial', pointAt(200))
  assert.equal(high.model.preview, 1)
  high.model.cancel('dial', 'test')
  const low = volumeHarness(0.01)
  low.model.begin('dial', pointAt(-170))
  low.model.move('dial', pointAt(-200))
  assert.equal(low.model.preview, 0)
  low.model.cancel('dial', 'test')
  assert.equal(scheduler.getStats().coalescedRuns, 0)
})

test('tap fires display.next once, continuous drag updates coalesce per frame and system back/revoke commit zero', () => {
  const tap = volumeHarness(0.5)
  tap.model.begin('dial', {x: 100, y: 100, time: 0})
  tap.model.end('dial', {x: 100, y: 100, time: 8})
  assert.deepEqual(
    tap.state.calls.map(call => call.action),
    ['display.next']
  )
  assert.equal(tap.model.gateway.stats().dispatched, 1)
  tap.model.destroy(true)

  const drag = volumeHarness(0.5)
  drag.model.begin('dial', pointAt(0))
  drag.model.move('dial', pointAt(30))
  drag.model.move('dial', pointAt(60))
  assert.equal(drag.state.calls.length, 0)
  assert.equal(drag.scheduler.getStats().pendingCoalesced, 1)
  drag.scope.runFrame(16)
  assert.equal(drag.state.calls.length, 1)
  const moved = drag.state.calls[0]
  assert.equal(moved.action, 'player.setVolume')
  assert.ok(Math.abs(moved.value - 0.67) < 1e-9, String(moved.value))
  drag.model.end('dial', pointAt(60))
  assert.equal(drag.state.calls.filter(call => call.action === 'display.next').length, 0)
  drag.model.destroy(true)

  const back = volumeHarness(0.5)
  back.model.begin('dial', pointAt(0))
  back.model.move('dial', pointAt(30))
  back.model.move('dial', pointAt(60))
  assert.equal(back.scheduler.getStats().pendingCoalesced, 1)
  api.cancelLocalVisualGestures('system-back')
  assert.equal(back.model.active, undefined)
  assert.equal(back.model.stats().arbiter.active, 0)
  back.scope.runFrame(32)
  assert.equal(back.state.calls.length, 0)
  assert.equal(back.model.gateway.stats().dispatched, 0)
  back.model.destroy(true)

  const revoked = volumeHarness(0.5)
  revoked.model.begin('dial', pointAt(0))
  revoked.model.move('dial', pointAt(40))
  revoked.model.destroy(true)
  assert.equal(revoked.model.gateway.revoked, true)
  revoked.scope.runFrame(48)
  assert.equal(revoked.state.calls.length, 0)
  assert.equal(revoked.model.begin('dial', pointAt(0)), false)
  assert.equal(revoked.model.step('dial', 1), undefined)
})

test('the horizontal slider previews during drag, commits once on end, cancels without commit and matches keyboard steps', () => {
  const bar = volumeHarness(0.5)
  bar.model.begin('bar', {x: 50, y: 18, time: 0})
  assert.ok(Math.abs(bar.model.preview - 0.25) < 1e-9, String(bar.model.preview))
  bar.model.move('bar', {x: 100, y: 18, time: 8})
  assert.ok(Math.abs(bar.model.preview - 0.5) < 1e-9, String(bar.model.preview))
  assert.equal(bar.state.calls.length, 0)
  bar.model.move('bar', {x: 140, y: 18, time: 16})
  assert.ok(Math.abs(bar.model.preview - 0.7) < 1e-9, String(bar.model.preview))
  assert.equal(bar.state.calls.length, 0)
  bar.model.end('bar', {x: 120, y: 18, time: 24})
  assert.equal(bar.model.preview, undefined)
  assert.deepEqual(bar.state.calls, [{action: 'player.setVolume', value: 0.6}])
  bar.model.destroy(true)

  const canceled = volumeHarness(0.5)
  canceled.model.begin('bar', {x: 50, y: 18, time: 0})
  canceled.model.move('bar', {x: 160, y: 18, time: 16})
  canceled.model.cancel('bar', 'system-back')
  canceled.scope.runFrame(32)
  assert.equal(canceled.state.calls.length, 0)
  assert.equal(canceled.model.gateway.stats().dispatched, 0)
  canceled.model.destroy(true)

  const dialSteps = volumeHarness(0.5)
  const dialUp = dialSteps.model.step('dial', 1)
  assert.deepEqual(dialUp, {accepted: true, action: 'player.setVolume', value: 0.51})
  const dialDown = dialSteps.model.step('dial', -1)
  assert.deepEqual(dialDown, {accepted: true, action: 'player.setVolume', value: 0.5})
  dialSteps.model.destroy(true)
  const barSteps = volumeHarness(0.5)
  const barUp = barSteps.model.step('bar', 1)
  assert.deepEqual(barUp, {accepted: true, action: 'player.setVolume', value: 0.51})
  const barDown = barSteps.model.step('bar', -1)
  assert.deepEqual(barDown, {accepted: true, action: 'player.setVolume', value: 0.5})
  barSteps.model.destroy(true)
})

test('the production dial and slider expose equivalent accessible slider semantics and keyboard control', async () => {
  const {VolumeDialControl} = await loadComponent('src/features/player/VolumeDialControl.tsx')
  const actions = []
  function Harness() {
    const [volume, setVolume] = useState(0.5)
    return createElement(VolumeDialControl, {
      widget,
      manifest: studioManifest,
      platforms: studioManifest.platforms,
      volume,
      onVolume: value => setVolume(value),
      onAction: (action, value) => actions.push({action, value})
    })
  }
  const view = render(createElement(Harness))
  const dial = view.getByRole('slider', {name: '音量转盘'})
  const slider = view.getByRole('slider', {name: '音量转盘滑杆'})
  assert.equal(dial.getAttribute('aria-valuemin'), '0')
  assert.equal(dial.getAttribute('aria-valuemax'), '100')
  assert.equal(dial.getAttribute('aria-valuenow'), '50')
  assert.equal(dial.getAttribute('aria-valuetext'), '50%')
  assert.equal(slider.getAttribute('aria-valuenow'), '50')
  assert.equal(slider.getAttribute('aria-orientation'), 'horizontal')
  assert.equal(dial.getAttribute('data-focus'), 'volume-dial')
  assert.equal(slider.getAttribute('data-focus'), 'volume-slider')

  fireEvent.keyDown(dial, {key: 'ArrowRight'})
  await waitFor(() => assert.equal(dial.getAttribute('aria-valuenow'), '51'))
  assert.equal(slider.getAttribute('aria-valuenow'), '51')
  fireEvent.keyDown(slider, {key: 'ArrowLeft'})
  await waitFor(() => assert.equal(slider.getAttribute('aria-valuenow'), '50'))
  fireEvent.keyDown(dial, {key: 'End'})
  await waitFor(() => assert.equal(dial.getAttribute('aria-valuenow'), '100'))
  fireEvent.keyDown(slider, {key: 'Home'})
  await waitFor(() => assert.equal(slider.getAttribute('aria-valuenow'), '0'))
  fireEvent.keyDown(dial, {key: 'PageUp'})
  await waitFor(() => assert.equal(dial.getAttribute('aria-valuenow'), '5'))
  assert.equal(actions.length, 0)
  view.unmount()
})

test('production drag nodes declare touch-action from capability detection and keep keyboard fallback when unsupported', async t => {
  const {VolumeDialControl} = await loadComponent('src/features/player/VolumeDialControl.tsx')
  const original = Object.getOwnPropertyDescriptor(globalThis, 'CSS')
  let activeView
  t.after(() => {
    activeView?.unmount()
    if (original) Object.defineProperty(globalThis, 'CSS', original)
    else delete globalThis.CSS
  })
  const renderControl = () => {
    const values = []
    const view = render(
      createElement(VolumeDialControl, {
        widget,
        manifest: studioManifest,
        platforms: studioManifest.platforms,
        volume: 0.5,
        onVolume: value => values.push(value)
      })
    )
    activeView = view
    return {view, values}
  }
  Object.defineProperty(globalThis, 'CSS', {value: {supports: (property, value) => property === 'touch-action' && value === 'none'}, configurable: true, writable: true})
  const supported = renderControl()
  assert.equal(supported.view.getByRole('slider', {name: '音量转盘'}).style.touchAction, 'none')
  assert.equal(supported.view.getByRole('slider', {name: '音量转盘滑杆'}).style.touchAction, 'none')
  supported.view.unmount()
  activeView = undefined

  Object.defineProperty(globalThis, 'CSS', {value: {supports: () => false}, configurable: true, writable: true})
  const unsupported = renderControl()
  const dial = unsupported.view.getByRole('slider', {name: '音量转盘'})
  const slider = unsupported.view.getByRole('slider', {name: '音量转盘滑杆'})
  assert.ok(!dial.style.touchAction)
  assert.ok(!slider.style.touchAction)
  fireEvent.keyDown(dial, {key: 'ArrowRight'})
  assert.ok(
    unsupported.values.some(value => Math.abs(value - 0.51) < 1e-9),
    String(unsupported.values)
  )
})

test('production VisualVolumeControl follows real R27 selection, current manifest/grants, grant revocation, account switch and extension revoke', async t => {
  const {PlayerVolumeAccessory, visual, account} = integration
  const values = new Map()
  const intents = {version: 1, regions: {'player.accessory': {kind: 'plugin', ref: 'studio.split/widgets/dial'}}}
  values.set('bilimusic.visual.intents.v1', JSON.stringify(intents))
  const storage = {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key)
  }
  const documentMap = new Map([['studio.split/widgets/dial', structuredClone(dialDocument)]])
  const manifest = structuredClone(studioManifest)
  const world = {extensions: [{manifest, grants: [{name: 'player.control'}], digest: 'studio-digest'}]}
  const stop = visual.installVisualHost({
    storage,
    loadDocument: async request => {
      const document = documentMap.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (!document) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(document)}
    }
  })
  t.after(() => {
    cleanup()
    stop()
  })
  const refresh = async () => {
    await visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
    await visual.whenVisualSelectionSettled()
  }
  await refresh()
  function Player({surface}) {
    const [lyrics, setLyrics] = useState(false)
    const [available, onAvailable] = useState(false)
    return createElement('section', {'data-lyrics': lyrics, 'data-available': available}, createElement(PlayerVolumeAccessory, {surface, setLyrics, onAvailable}))
  }
  const view = render(createElement(StrictMode, null, createElement(Player, {surface: 'compact-player'})))
  await waitFor(() => assert.equal(view.queryByRole('slider', {name: '音量转盘'}) !== null, true, 'volume dial should be visible'))
  const dial = view.getByRole('slider', {name: '音量转盘'})
  const tap = () => {
    dial.getBoundingClientRect = () => ({left: 0, top: 0, width: 64, height: 64})
    for (const name of ['pointerdown', 'pointerup']) {
      const event = new window.MouseEvent(name, {bubbles: true, button: 0, clientX: 32, clientY: 32})
      Object.defineProperties(event, {isPrimary: {value: true}, pointerId: {value: 1}})
      fireEvent(dial, event)
    }
  }
  const surface = view.container.firstChild
  assert.equal(surface.dataset.available, 'true')
  tap()
  assert.equal(surface.dataset.lyrics, 'true')
  assert.equal(dial.getAttribute('aria-valuenow'), '50')
  view.rerender(createElement(StrictMode, null, createElement(Player, {surface: 'mini-player'})))
  tap()
  assert.equal(surface.dataset.lyrics, 'false')
  assert.ok(view.getByRole('slider', {name: '音量转盘滑杆'}))
  fireEvent.keyDown(dial, {key: 'ArrowRight'})
  await waitFor(() => assert.equal(view.getByRole('slider', {name: '音量转盘'}).getAttribute('aria-valuenow'), '51'))

  // Explicit off at the host region wins over another region selecting the same widget.
  await act(async () => {
    await visual.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'off'})
    await visual.setVisualPreference({scope: 'region', target: 'region:extra.accessory', choice: 'studio.split/widgets/dial'})
    await visual.whenVisualSelectionSettled()
  })
  await waitFor(() => assert.equal(view.queryByRole('slider', {name: '音量转盘'}) === null, true, 'volume dial should be hidden'))
  assert.equal(surface.dataset.available, 'false')

  await act(async () => {
    await visual.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'studio.split/widgets/dial'})
    await visual.setVisualPreference({scope: 'region', target: 'region:extra.accessory', choice: 'off'})
    await visual.whenVisualSelectionSettled()
  })
  await waitFor(() => assert.equal(view.queryByRole('slider', {name: '音量转盘'}) !== null, true, 'volume dial should be visible'))

  // Removing the grant while keeping the same digest revokes the widget.
  // Production refreshes pass fresh extension snapshots from extension_active.
  await act(async () => {
    world.extensions = [{manifest, grants: [], digest: 'studio-digest'}]
    await refresh()
  })
  await waitFor(() => assert.equal(view.queryByRole('slider', {name: '音量转盘'}) === null, true, 'volume dial should be hidden after grant revocation'))

  await act(async () => {
    world.extensions = [{manifest, grants: [{name: 'player.control'}], digest: 'studio-digest'}]
    await refresh()
  })
  await waitFor(() => assert.equal(view.queryByRole('slider', {name: '音量转盘'}) !== null, true, 'volume dial should be visible after re-grant'))

  // A grant whose action scope excludes player.setVolume must not authorize the dial.
  await act(async () => {
    world.extensions = [{manifest, grants: [{name: 'player.control', scope: {actions: ['play']}}], digest: 'studio-digest'}]
    await refresh()
  })
  await waitFor(() => assert.equal(view.queryByRole('slider', {name: '音量转盘'}) === null, true, 'volume dial should be hidden for out-of-scope grant'))

  // Missing manifest permission declaration must deny even when a grant exists.
  await act(async () => {
    world.extensions = [{manifest: {...manifest, permissions: []}, grants: [{name: 'player.control'}], digest: 'studio-digest'}]
    await refresh()
  })
  await waitFor(() => assert.equal(view.queryByRole('slider', {name: '音量转盘'}) === null, true, 'volume dial should be hidden without manifest permission'))

  await act(async () => {
    world.extensions = [{manifest, grants: [{name: 'player.control'}], digest: 'studio-digest'}]
    await refresh()
  })
  await waitFor(() => assert.equal(view.queryByRole('slider', {name: '音量转盘'}) !== null, true, 'volume dial should be visible after manifest restore'))
  await act(async () => {
    account.advanceAccountEpoch()
    visual.getVisualSelection()
  })
  await waitFor(() => assert.equal(view.queryByRole('slider', {name: '音量转盘'}) === null, true, 'volume dial should be hidden after account switch'))

  await act(async () => {
    await refresh()
  })
  await waitFor(() => assert.equal(view.queryByRole('slider', {name: '音量转盘'}) !== null, true, 'volume dial should be visible'))
  world.extensions = []
  await act(async () => {
    await refresh()
  })
  await waitFor(() => assert.equal(view.queryByRole('slider', {name: '音量转盘'}) === null, true, 'volume dial should be hidden'))
  assert.equal(surface.dataset.available, 'false')
  view.unmount()
})
