import '../scripts/test-guard.mjs'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))
const manifests = {
  luna: await readJson('../plugins/visual/luna.type/manifest.json'),
  river: await readJson('../plugins/visual/river.motion/manifest.json')
}
const documents = {
  'bilingual-stagger': await readJson('../plugins/visual/luna.type/effects/bilingual-stagger.json'),
  'vertical-columns': await readJson('../plugins/visual/luna.type/effects/vertical-columns.json'),
  'curve-lyrics': await readJson('../plugins/visual/luna.type/effects/curve-lyrics.json'),
  'rowboat-path': await readJson('../plugins/visual/river.motion/effects/rowboat-path.json'),
  stardust: await readJson('../plugins/visual/river.motion/effects/stardust.json')
}
const digests = {'luna.type': 'luna-digest-r32', 'river.motion': 'river-digest-r32'}

const observed = {invoke: [], listeners: new Map(), snapshot: null, drag: 0}
globalThis.__r32Window = observed

const bundle = await build({
  stdin: {
    contents: `
      export {PluginLyricsWindow} from './src/features/lyrics/FloatingLyricsWindow'
      export {
        buildHostClock,
        buildHostStageRequest,
        buildWindowStage,
        createPluginWindowTimeline,
        createWindowExtensionResolver,
        validateWindowClock,
        validateWindowStagePayload
      } from './src/features/lyrics/pluginWindowStage'
      export {resolveLyricStage} from './src/features/lyrics/lyricStageRuntime'
      export {getSharedVisualScheduler} from './src/features/visual/sampler'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@testing-library/react'],
  plugins: [
    {
      name: 'r32-window-mocks',
      setup(builder) {
        builder.onLoad({filter: /\.css$/}, () => ({contents: '', loader: 'js'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'core', namespace: 'r32window'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/event$/}, () => ({path: 'event', namespace: 'r32window'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/window$/}, () => ({path: 'window', namespace: 'r32window'}))
        builder.onLoad({filter: /.*/, namespace: 'r32window'}, args => {
          const contents = {
            core: `export const isTauri=()=>true;export const invoke=(command,args)=>{globalThis.__r32Window.invoke.push([command,args]);return Promise.resolve(globalThis.__r32Window.handler(command,args))};`,
            event: `export const listen=async(name,callback)=>{const map=globalThis.__r32Window.listeners;map.set(name,callback);return()=>{if(map.get(name)===callback)map.delete(name)}};export const emit=async()=>undefined;export const emitTo=async()=>undefined;`,
            window: `export const getCurrentWindow=()=>({startDragging:async()=>{globalThis.__r32Window.drag++}});`
          }[args.path]
          return {contents, loader: 'js'}
        })
      }
    }
  ],
  logLevel: 'silent'
})
const bootstrap = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {url: 'http://localhost', pretendToBeVisual: true})
const globals = ['window', 'document', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'HTMLElement', 'ResizeObserver']
for (const name of globals) {
  const value = name === 'window' ? bootstrap.window : bootstrap.window[name]
  Object.defineProperty(globalThis, name, {configurable: true, writable: true, value})
}
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
}
bootstrap.window.matchMedia = () => ({matches: false, addEventListener() {}, removeEventListener() {}})
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
})()

const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {act, cleanup, render, waitFor} = require('@testing-library/react')

const emitEvent = (name, payload) => {
  const listener = observed.listeners.get(name)
  assert.ok(listener, `window listens to ${name}`)
  listener({payload})
}

test.afterEach(cleanup)
test.after(() => bootstrap.window.close())

const lines = [
  {timeMs: 0, text: '还没开口', translation: 'Before'},
  {
    timeMs: 1000,
    text: '你好',
    translation: 'Hello',
    words: [
      {text: '你', startTimeMs: 1000, endTimeMs: 1500},
      {text: '好', startTimeMs: 1500, endTimeMs: 2000}
    ]
  },
  {
    timeMs: 2000,
    text: '世界',
    translation: 'World',
    words: [
      {text: '世', startTimeMs: 2000, endTimeMs: 2500},
      {text: '界', startTimeMs: 2500, endTimeMs: 3000}
    ]
  }
]

function frame(overrides = {}) {
  return {
    id: 'track-1',
    title: '测试歌曲',
    artist: '测试歌手',
    lines,
    position: 1.25,
    rate: 1,
    playing: false,
    biasMs: 0,
    subtitles: false,
    theme: 'dark',
    fontSize: 28,
    alignment: 'edges',
    language: 'bilingual',
    activeColor: '#b4f3e9',
    inactiveColor: '#91a6b5',
    capturedAt: Date.now(),
    ...overrides
  }
}

function clock(overrides = {}) {
  return {
    id: 'track-1',
    session: 'session-1',
    sequence: 1,
    position: 1.25,
    playing: false,
    rate: 1,
    capturedAt: Date.now(),
    durationSeconds: 100,
    ...overrides
  }
}

function stagePayload(entries, extra = {}) {
  const used = new Set(entries.map(entry => entry.plugin))
  return {
    revision: extra.revision ?? 1,
    platform: 'macos',
    device: 'desktop',
    reducedMotion: extra.reducedMotion ?? false,
    entries: entries.map(entry => {
      const manifest = manifests[entry.plugin === 'luna.type' ? 'luna' : 'river']
      const title = manifest.contributes.effects.find(item => item.id === entry.id)?.title ?? entry.id
      return {
        target: entry.target,
        kind: 'plugin',
        source: entry.source ?? 'preset',
        reference: `${entry.plugin}/effects/${entry.id}`,
        plugin: entry.plugin,
        category: 'effects',
        id: entry.id,
        title,
        digest: digests[entry.plugin],
        document: documents[entry.id] ?? documents[{bilingual: 'bilingual-stagger', curve: 'curve-lyrics', rowboat: 'rowboat-path'}[entry.id] ?? entry.id]
      }
    }),
    extensions: [...used].map(plugin => ({
      manifest: structuredClone(manifests[plugin === 'luna.type' ? 'luna' : 'river']),
      grants: [],
      digest: digests[plugin]
    })),
    ...(extra.params ? {params: extra.params} : {})
  }
}

test('host stage request keeps only authorized lyric-stage effects and validates strict payloads', () => {
  const snapshot = {
    revision: 9,
    platform: 'macos',
    device: 'desktop',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries: [
      {
        target: 'region:player.lyrics',
        kind: 'plugin',
        source: 'preset',
        reference: 'luna.type/effects/bilingual-stagger',
        plugin: 'luna.type',
        category: 'effects',
        id: 'bilingual-stagger',
        title: '双语错峰',
        digest: digests['luna.type'],
        document: documents['bilingual-stagger']
      },
      {
        target: 'region:lyrics.background',
        kind: 'plugin',
        source: 'preset',
        reference: 'river.motion/effects/stardust',
        plugin: 'river.motion',
        category: 'effects',
        id: 'stardust',
        title: '星尘粒子与仪表',
        digest: digests['river.motion'],
        document: documents.stardust
      },
      {
        target: 'region:player.primary',
        kind: 'host',
        source: 'preset',
        reference: 'host/controls/playPause',
        hostControl: 'playPause'
      }
    ],
    byTarget: {},
    preset: {reference: 'studio.split/presets/clear-dream-stage', plugin: 'studio.split', id: 'clear-dream-stage', title: '满堂', digest: 'studio-d', params: {accent: '#51dbea', density: 0.6}, bindings: {}},
    conflicts: []
  }
  const request = api.buildHostStageRequest(snapshot)
  assert.equal(request.revision, 9)
  assert.equal(request.entries.length, 2)
  assert.deepEqual(
    request.entries.map(entry => entry.reference),
    ['luna.type/effects/bilingual-stagger', 'river.motion/effects/stardust']
  )
  assert.deepEqual(request.params, {accent: '#51dbea', density: 0.6})
  assert.deepEqual(api.buildHostStageRequest({...snapshot, reducedMotion: true}).entries, [])

  const payload = stagePayload(
    [
      {target: 'region:player.lyrics', plugin: 'luna.type', id: 'bilingual-stagger'},
      {target: 'region:lyrics.background', plugin: 'river.motion', id: 'stardust'}
    ],
    {params: {accent: '#51dbea', density: 0.6}}
  )
  const validated = api.validateWindowStagePayload(payload)
  assert.ok(validated)
  const built = api.buildWindowStage(validated)
  assert.equal(built.selection.effects.length, 2)
  assert.equal(built.selection.layout, 'horizontal')
  assert.equal(built.selection.primary?.reference, 'luna.type/effects/bilingual-stagger')
  const resolve = api.createWindowExtensionResolver(built.extensions)
  assert.ok(resolve('luna.type', digests['luna.type']))
  assert.equal(resolve('luna.type', 'other-digest'), undefined)

  const invalid = [
    {...payload, url: 'https://example.com'},
    {...payload, platform: 'android'},
    {...payload, entries: [{...payload.entries[0], target: 'region:other'}]},
    {...payload, entries: [{...payload.entries[0], digest: 'wrong'}]},
    {...payload, extensions: [{...payload.extensions[0], manifest: {...payload.extensions[0].manifest, id: 'unknown'}}, payload.extensions[1]]},
    {...payload, params: {accent: 'https://example.com'}}
  ]
  for (const value of invalid) assert.equal(api.validateWindowStagePayload(value), null)
})

test('host clock anchors accept only minimal finite snapshots', () => {
  const value = api.buildHostClock({id: 'track-1', session: 'session-1', position: 12.5, playing: true, rate: 1, capturedAt: 1_700_000_000_000, durationSeconds: 240}, 3)
  assert.ok(value)
  assert.equal(value.sequence, 3)
  assert.ok(api.validateWindowClock(value))
  for (const invalid of [
    {...value, url: 'https://example.com'},
    {...value, position: -1},
    {...value, rate: 9},
    {...value, sequence: 0},
    {...value, durationSeconds: Number.NaN}
  ]) {
    assert.equal(api.validateWindowClock(invalid), null)
  }
  assert.equal(api.buildHostClock({id: 'track-1', session: 'session-1', position: -1, playing: true, rate: 1, capturedAt: 1, durationSeconds: 1}, 1), null)
})

test('plugin window reuses the R30 lyric stage for two authors, samples host anchors locally and falls back', async () => {
  const stage = stagePayload(
    [
      {target: 'region:player.lyrics', plugin: 'luna.type', id: 'bilingual-stagger'},
      {target: 'region:lyrics.background', plugin: 'river.motion', id: 'stardust'},
      {target: 'region:lyrics.boat', plugin: 'river.motion', id: 'rowboat-path'}
    ],
    {params: {accent: '#51dbea', density: 0.6}}
  )
  observed.snapshot = {...frame(), stage, clock: clock()}
  observed.invoke = []
  observed.listeners.clear()
  observed.handler = (command, args) => {
    if (command === 'plugin_window_snapshot') return structuredClone(observed.snapshot)
    if (command === 'plugin_window_close') return null
    observed.handlerCalls = (observed.handlerCalls ?? []).concat([{command, args}])
    return null
  }
  const view = render(createElement(api.PluginLyricsWindow))
  const document = bootstrap.window.document
  try {
    await waitFor(() => assert.ok(document.querySelector('.floating-lyrics-window[data-lyric-stage="active"]')))
    assert.equal(document.querySelector('.floating-lyrics-window')?.getAttribute('data-lyric-layout'), 'horizontal')
    const active = document.querySelector('.lyric-original[data-stage-active]')
    assert.ok(active)
    assert.equal(active.getAttribute('data-stage-line'), '1')
    const words = [...active.querySelectorAll('[data-stage-word]')]
    assert.equal(words.map(word => word.textContent).join(''), '你好')
    assert.equal(words[0].style.getPropertyValue('--word-progress'), '50.00%')
    assert.equal(words[1].style.getPropertyValue('--word-progress'), '0.00%')
    const translation = document.querySelector('.lyric-secondary[data-stage-translation="1"]')
    assert.ok(translation)
    assert.ok(Number(translation.style.getPropertyValue('opacity')) > 0)
    const decoration = document.querySelector('.floating-stage-layer .lyric-stage-decoration')
    assert.ok(decoration)
    assert.ok(decoration.querySelector('[data-stage-target="background"]'))
    assert.ok(decoration.querySelector('[data-stage-target="progress"]'))
    assert.ok(decoration.querySelector('[data-stage-target="self.star-1"]'))
    assert.ok(decoration.querySelector('.lyric-stage-path-marker[data-stage-path="river"]'))
    assert.equal(document.querySelectorAll('.floating-lyric-line').length, 0, 'stage text replaces the base two-line surface')

    // Host anchors move the window; the plugin does not send another frame.
    await act(async () => {
      emitEvent('plugin-window-clock', clock({sequence: 2, position: 1.75}))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(document.querySelector('.lyric-original[data-stage-active] [data-stage-word="0"]').style.getPropertyValue('--word-progress'), '100.00%')
    assert.equal(document.querySelector('.lyric-original[data-stage-active] [data-stage-word="1"]').style.getPropertyValue('--word-progress'), '50.00%')
    // A stale sequence is ignored.
    await act(async () => {
      emitEvent('plugin-window-clock', clock({sequence: 1, position: 0.1}))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(document.querySelector('.lyric-original[data-stage-active] [data-stage-word="1"]').style.getPropertyValue('--word-progress'), '50.00%')
    // Pause/seek followed by local playback sampling advances from the last host anchor.
    await act(async () => {
      emitEvent('plugin-window-clock', clock({sequence: 3, position: 1.75, playing: true}))
    })
    await act(async () => {
      emitEvent('plugin-window-clock', clock({sequence: 4, position: 1.81, playing: true}))
    })
    // React commits the anchor before the presentation scheduler samples the next frame.
    await waitFor(() => {
      const word = document.querySelector('.lyric-original[data-stage-active] [data-stage-word="1"]')
      assert.ok(word && parseFloat(word.style.getPropertyValue('--word-progress')) > 50)
    })
    await act(async () => {
      emitEvent('plugin-window-clock', clock({sequence: 5, position: 1.8, playing: false}))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(document.querySelector('.lyric-original[data-stage-active] [data-stage-word="1"]').style.getPropertyValue('--word-progress'), '60.00%')

    // A second author's path layout arrives through the same host stage channel.
    await act(async () => {
      emitEvent(
        'plugin-window-stage',
        stagePayload(
          [
            {target: 'region:lyrics.path', plugin: 'luna.type', id: 'curve-lyrics'},
            {target: 'region:lyrics.background', plugin: 'river.motion', id: 'stardust'}
          ],
          {revision: 2}
        )
      )
      await new Promise(resolve => setImmediate(resolve))
    })
    await waitFor(() => assert.equal(document.querySelector('.floating-lyrics-window')?.getAttribute('data-lyric-layout'), 'path'))
    const clusters = [...document.querySelectorAll('.lyric-original[data-stage-active] [data-stage-cluster]')]
    assert.ok(clusters.length >= 1)
    assert.ok(clusters.every(cluster => cluster.style.getPropertyValue('left') && cluster.style.getPropertyValue('top')))

    // Clearing the stage falls back to the original floating lyrics surface.
    await act(async () => {
      emitEvent('plugin-window-stage', null)
      await new Promise(resolve => setImmediate(resolve))
    })
    await waitFor(() => assert.equal(document.querySelector('.floating-lyrics-window')?.hasAttribute('data-lyric-stage'), false))
    assert.ok(document.querySelectorAll('.floating-lyric-line').length >= 2)
    assert.ok(document.querySelector('.lyric-stage-decoration') === null)

    // Reduced motion and malformed payloads never activate the stage.
    await act(async () => {
      emitEvent('plugin-window-stage', stagePayload([{target: 'region:player.lyrics', plugin: 'luna.type', id: 'bilingual-stagger'}], {revision: 3, reducedMotion: true}))
      emitEvent('plugin-window-stage', {...stage, revision: 4, extra: 'https://example.com'})
      emitEvent('plugin-window-frame', frame({theme: 'light'}))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(document.querySelector('.floating-lyrics-window')?.hasAttribute('data-lyric-stage'), false)
    assert.equal(document.documentElement.dataset.theme, 'light')
    assert.equal((observed.handlerCalls ?? []).filter(call => call.command === 'plugin_window_host_clock').length, 0, 'the plugin window does not drive host clocks')
    assert.equal((observed.handlerCalls ?? []).length, 0, 'the window never calls plugin window host commands')
  } finally {
    view.unmount()
  }
})

test('opening and closing the plugin window fifty times releases listeners, stages and scheduler leases', async () => {
  const stage = stagePayload([{target: 'region:player.lyrics', plugin: 'luna.type', id: 'bilingual-stagger'}])
  observed.snapshot = {...frame(), stage, clock: clock()}
  observed.listeners.clear()
  observed.invoke = []
  observed.handler = command => (command === 'plugin_window_snapshot' ? structuredClone(observed.snapshot) : null)
  const document = bootstrap.window.document
  const scheduler = api.getSharedVisualScheduler()
  for (let index = 0; index < 50; index++) {
    const view = render(createElement(api.PluginLyricsWindow))
    await waitFor(() => assert.ok(document.querySelector('.floating-lyrics-window[data-lyric-stage="active"]')))
    view.unmount()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(observed.listeners.size, 0, `listeners released after cycle ${index}`)
    assert.equal(document.querySelectorAll('.lyric-stage-decoration').length, 0)
    assert.equal(document.querySelectorAll('.lyric-original[data-stage-active]').length, 0)
    assert.equal(scheduler.getStats().subscribers, 0)
    assert.equal(scheduler.getStats().scheduledFrame, false)
  }
})

test('late snapshots and out-of-order stage or clock events cannot overwrite newer state', async () => {
  let resolveSnapshot
  observed.snapshot = null
  observed.listeners.clear()
  observed.invoke = []
  observed.handler = command => {
    if (command === 'plugin_window_snapshot') return new Promise(resolve => (resolveSnapshot = resolve))
    return null
  }
  const view = render(createElement(api.PluginLyricsWindow))
  const document = bootstrap.window.document
  const newerStage = stagePayload(
    [
      {target: 'region:lyrics.path', plugin: 'luna.type', id: 'curve-lyrics'},
      {target: 'region:lyrics.background', plugin: 'river.motion', id: 'stardust'}
    ],
    {revision: 2}
  )
  const olderStage = stagePayload([{target: 'region:player.lyrics', plugin: 'luna.type', id: 'bilingual-stagger'}], {revision: 1})
  try {
    await waitFor(() => assert.ok(resolveSnapshot && observed.listeners.size >= 3))
    await act(async () => {
      // A clock can arrive before the frame; an older clock must not replace it in the meantime.
      emitEvent('plugin-window-clock', clock({sequence: 2, position: 1.75, playing: false}))
      emitEvent('plugin-window-clock', clock({sequence: 1, position: 0.1, playing: false}))
      emitEvent('plugin-window-frame', frame({position: 0.1}))
      emitEvent('plugin-window-stage', newerStage)
      emitEvent('plugin-window-stage', olderStage)
      await new Promise(resolve => setImmediate(resolve))
    })
    await waitFor(() => assert.equal(document.querySelector('.floating-lyrics-window')?.getAttribute('data-lyric-layout'), 'path'))
    assert.equal(document.querySelector('.lyric-original[data-stage-active] [data-stage-word="1"]')?.style.getPropertyValue('--word-progress'), '50.00%')

    await act(async () => {
      resolveSnapshot({...frame({position: 0.1}), stage: olderStage, clock: clock({sequence: 1, position: 0.1, playing: false})})
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(document.querySelector('.floating-lyrics-window')?.getAttribute('data-lyric-layout'), 'path')
    assert.equal(document.querySelector('.lyric-original[data-stage-active] [data-stage-word="1"]')?.style.getPropertyValue('--word-progress'), '50.00%')
  } finally {
    view.unmount()
  }
})

test('a late snapshot after unmount does not mount windows, stages or scheduler leases', async () => {
  let resolveSnapshot
  observed.snapshot = null
  observed.listeners.clear()
  observed.invoke = []
  observed.handler = command => {
    if (command === 'plugin_window_snapshot') return new Promise(resolve => (resolveSnapshot = resolve))
    return null
  }
  const view = render(createElement(api.PluginLyricsWindow))
  const document = bootstrap.window.document
  try {
    await waitFor(() => assert.ok(resolveSnapshot && observed.listeners.size >= 3))
    view.unmount()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(observed.listeners.size, 0)
    await act(async () => {
      resolveSnapshot({
        ...frame(),
        stage: stagePayload([{target: 'region:player.lyrics', plugin: 'luna.type', id: 'bilingual-stagger'}]),
        clock: clock()
      })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(document.querySelectorAll('.floating-lyrics-window').length, 0)
    assert.equal(document.querySelectorAll('.lyric-stage-decoration').length, 0)
    assert.equal(api.getSharedVisualScheduler().getStats().subscribers, 0)
  } finally {
    if (document.querySelectorAll('.floating-lyrics-window').length) view.unmount()
  }
})
