import assert from 'node:assert/strict'
import {mkdir, writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'
import {components, preactView} from '@bilimusic/plugin-ui/preact'
import {h} from 'preact'

const dom = installDom()
globalThis.customElements ??= dom.window.customElements
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.window.ResizeObserver ??= globalThis.ResizeObserver
globalThis.window.matchMedia ??= () => ({matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}})
const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {cleanup, render, waitFor} = require('@testing-library/react')

const stubs = {
  '@tauri-apps/api/core': `export const isTauri = () => false; export const invoke = (command, args) => globalThis.timelineSamples.invoke(command, args); export const addPluginListener = async () => ({unregister: async () => {}}); export class Channel { onmessage = null }`,
  '@tauri-apps/api/event': `export const listen = async () => () => {}; export const emitTo = async () => undefined`,
  '@tauri-apps/plugin-dialog': `export const open = async () => null; export const save = async () => null; export const ask = async () => false`,
  '../../services/desktopApi': `export const listPlaylists = null; export const inDesktopShell = false; export const configureLoudnessMode = async () => ({gainDb: 0}); export const getTrackPlaybackPlan = async () => ({url: ''}); export const preparePlayedTrack = async t => t; export const recordPlayedTrack = async track => track; export const getVideoParts = async () => ({parts: []}); export const commandErrorMessage = error => String(error); export const FAVORITES_PLAYLIST_ID = 'favorites'; export const replacePlaylistVideo = async () => undefined; export const getAccountProfile = async () => ({loggedIn: false})`,
  '../../services/pluginPrivateStorage': `export const legacyPluginRows = () => undefined`,
  '../../services/recommendations': `export const listRecommendationSources = async () => []`,
  '../player/playerStore': `export const logicalPlaybackIdentity = () => 'test'; export const usePlayerStore = {getState: () => ({})}`,
  '../../services/platform': `export const isLargeScreen = false; export const isMobile = false; export const isIOS = false; export const isAndroid = false; export const isOHOS = false`,
  '../../shared/artworkThumbnail': `export const artworkThumbnail = () => undefined`,
  '../../shared/ActionMenu': `export const ActionMenu = () => null`,
  '../../shared/ListBackToTop': `export const ListBackToTop = () => null`,
  '../../shared/ListSkeleton': `import {createElement} from 'react'; export const ListSkeleton = ({label}) => createElement('div', {'aria-label': label || '加载中', role: 'status'}, label || '加载中')`,
  '../../shared/Artwork': `export const Artwork = () => null`,
  '../../shared/useStickyState': `export const useStickyState = () => false`,
  '../../shared/WindowedRows': `import {createElement} from 'react'; export const WindowedRows = ({rows, children}) => createElement('div', null, rows.map((entry, index) => children(entry, index, {})))`,
  '../../shared/artworkQueue': `export const artworkQueue = {has: () => false}`,
  '../../shared/playbackClick': `export const playbackClick = handler => handler`,
  '../../shared/overlayStack': `export const dispatchBack = () => false; export const hasActiveOverlay = () => false; export const subscribeOverlayPresence = () => () => {}`,
  '../../shared/icons': `import {createElement} from 'react';
    const Icon = () => createElement('span');
    export const ResourceIcon = Icon;
    export const ChevronDown = Icon;
    export const ChevronRight = Icon;
    export const ListVideo = Icon;
    export const Music2 = Icon;
    export const Check = Icon;`,
  './ReplacementDialog': `export const ReplacementDialog = () => null; export const ReplacementSearch = () => null`,
  '../library/ReplacementDialog': `export const ReplacementDialog = () => null; export const ReplacementSearch = () => null`,
  './ContentDetails': `export const ContentDetails = () => null`,
  './music': `export const musicHandlers = {}; export const queueNextFromWorkspace = null`,
  './library': `export const libraryHandlers = {}; export const playlistInfo = null; export const pluginPlaylistTracks = null`,
  './externalEvidence': `export const rememberExternalSongs = () => undefined`,
  './serviceRoutes': `export const applicationRoutes = {}; export const dataAt = () => undefined; export const localReadArguments = () => ({}); export const projectReadOnlyData = () => null; export const validateRemoteRead = () => undefined`,
  './fileTypes': `export const fileExtensions = () => []; export const matchesExtension = () => true`
}

const {outputFiles} = await build({
  stdin: {
    contents: `
      export {StandardView} from './src/features/plugins/StandardView'
      export {createApplicationHandlers} from './src/features/plugins/workspace'
      export {PluginSession} from './src/features/plugins/context'
      export {useStandardPages} from './src/features/plugins/standardPages'
      export {createContentRegistry} from './src/features/plugins/contentProviders'
      export {createCallContext} from './src/features/plugins/callContext'
      export {ioHandlers} from './src/features/plugins/io'
      export {beginOperationTimeline, setOperationTimelineEnabled, localOperationTimeline, clearOperationTimelines} from './src/services/operationTimeline'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime', 'preact', 'zustand', 'zustand/middleware'],
  define: {'import.meta.env.DEV': 'true'},
  plugins: [
    {
      name: 'timeline-samples',
      setup(builder) {
        builder.onLoad({filter: /\.css$/}, () => ({contents: '', loader: 'js'}))
        builder.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'timeline-samples'} : null))
        builder.onLoad({filter: /.*/, namespace: 'timeline-samples'}, args => ({contents: stubs[args.path], loader: 'js'}))
      }
    }
  ]
})
const api = {exports: {}}
new Function('require', 'module', 'exports', outputFiles[0].text)(require, api, api.exports)
const {StandardView, createApplicationHandlers, PluginSession, useStandardPages, createContentRegistry, createCallContext, ioHandlers, beginOperationTimeline, setOperationTimelineEnabled, localOperationTimeline, clearOperationTimelines} = api.exports

test.afterEach(cleanup)
test.after(() => removeDom(dom))

function deferred() {
  const value = Promise.withResolvers()
  return value
}

function timelineEnabled() {
  assert.equal(setOperationTimelineEnabled(true), true)
  clearOperationTimelines()
}

function snapshot(handle) {
  const [value] = localOperationTimeline(handle.id)
  assert.ok(value)
  return value
}

function sample(name, mode, entry, timelines, measurements = {}) {
  assert.ok(timelines.length > 0)
  for (const item of timelines) {
    assert.ok(item.events.length > 0)
    assert.ok(item.summary && typeof item.summary === 'object')
  }
  return {name, mode, entry, measurements, timelines}
}

function manifest(views, providers = [], grants = [{name: 'views.open', scope: {renderers: ['standard']}}]) {
  return {
    id: 'sample.ui',
    version: '1.0.0',
    hostApiVersion: 2,
    entry: null,
    platforms: [],
    permissions: grants,
    contributes: {views, ...(providers.length ? {providers} : {})}
  }
}

function ports(registry) {
  return {
    send() {},
    broadcast() {},
    run: async () => undefined,
    contentProviders: registry,
    installed: () => [{manifest: manifest([], [], []), grants: []}],
    isInstalled: () => true
  }
}

function openCall(value, args) {
  return {
    request: `request-${Math.random().toString(16).slice(2)}`,
    plugin: value.id,
    version: value.version,
    instance: 'instance-1',
    method: 'views.open',
    args,
    context: {userInitiated: true, actionAt: Date.now()},
    manifest: value,
    permissions: value.permissions,
    grants: value.permissions,
    signal: new AbortController().signal
  }
}

function standardTree(page, state, label) {
  return preactView(({state: current}) => h(components.Stack, null, h(components.Text, {value: current?.title ?? label}), h(components.Button, {label: '播放', onPress: () => 'played'})))(page, state)
}

function pageFixture() {
  const uis = new Map()
  const gates = new Map()
  const labels = new Map()
  const operations = []
  globalThis.timelineSamples = {
    async invoke(command, payload) {
      operations.push(command)
      if (command === 'extension_standard_view') {
        if (payload.message.kind === 'suspend' || payload.message.kind === 'resume') return undefined
        if (payload.message.kind === 'open') {
          const gate = gates.get(payload.id)
          if (gate) await gate.promise
          uis.set(payload.page, await standardTree(payload.page, payload.message.value, labels.get(payload.id) ?? '页面内容'))
        }
        return uis.get(payload.page)(payload.message)
      }
      if (command === 'extension_close_view') return undefined
      throw new Error(`unexpected command ${command}`)
    }
  }
  return {uis, gates, labels, operations}
}

async function runPageSamples() {
  timelineEnabled()
  const fixture = pageFixture()
  try {
    const coldView = {id: 'primitives', title: '基础页面', renderer: 'standard', components: ['Stack', 'Text', 'Button']}
    const value = manifest([coldView])
    const session = new PluginSession('instance-1', value, value.permissions)
    const handlers = createApplicationHandlers(ports({forPlugin: () => ({})}))

    fixture.labels.set('primitives', '冷启动页面')
    const coldId = await handlers['views.open'](session, openCall(value, ['primitives', {title: '冷启动页面'}]))
    const coldTimeline = localOperationTimeline()[0]
    const coldPage = useStandardPages.getState().pages.find(item => item.id === coldId)
    assert.ok(coldPage)
    const coldRender = render(createElement(StandardView, {page: coldPage}))
    await waitFor(() => assert.equal(coldPage.status.getState().loading, false))
    await waitFor(() => {
      const events = localOperationTimeline(coldTimeline.id)[0].events
      assert.ok(events.some(event => event.event === 'content' && event.outcome === 'succeeded'))
      assert.ok(events.some(event => event.event === 'interactive' && event.outcome === 'succeeded'))
    })
    assert.ok(coldRender.container.querySelector('button'))
    await handlers['views.close'](session, {...openCall(value, ['primitives']), args: [coldId]})
    const cold = sample('page', 'cold', 'workspace views.open + StandardView render', [localOperationTimeline(coldTimeline.id)[0]], {renderedControls: 1})

    fixture.labels.set('primitives', '热启动页面')
    const warmId = await handlers['views.open'](session, openCall(value, ['primitives', {title: '预热'}]))
    const warmPage = useStandardPages.getState().pages.find(item => item.id === warmId)
    assert.ok(warmPage)
    await waitFor(() => assert.equal(warmPage.status.getState().loading, false))
    const warm = render(createElement(StandardView, {page: warmPage}))
    await waitFor(() => assert.ok(localOperationTimeline().some(item => item.events.some(event => event.event === 'content'))))
    warm.unmount()
    clearOperationTimelines()
    fixture.labels.set('primitives', '热启动页面')
    const hotId = await handlers['views.open'](session, openCall(value, ['primitives', {title: '热启动页面'}]))
    assert.equal(hotId, warmId)
    const hotTimeline = localOperationTimeline()[0]
    const hotRender = render(createElement(StandardView, {page: warmPage}))
    await waitFor(() => {
      const events = localOperationTimeline(hotTimeline.id)[0].events
      assert.ok(events.some(event => event.event === 'content' && event.outcome === 'succeeded'))
      assert.ok(events.some(event => event.event === 'interactive' && event.outcome === 'succeeded'))
    })
    assert.ok(hotRender.container.querySelector('button'))
    await handlers['views.close'](session, {...openCall(value, ['primitives']), args: [hotId]})
    const hot = sample('page', 'hot', 'workspace views.open reuses live StandardPage + StandardView render', [localOperationTimeline(hotTimeline.id)[0]], {reusedPage: true})

    const loadViews = [
      {id: 'first', title: '第一页', renderer: 'standard', components: ['Stack', 'Text', 'Button']},
      {id: 'second', title: '第二页', renderer: 'standard', components: ['Stack', 'Text', 'Button']}
    ]
    const loadValue = manifest(loadViews)
    const loadSession = new PluginSession('instance-2', loadValue, loadValue.permissions)
    const loadHandlers = createApplicationHandlers(ports({forPlugin: () => ({})}))
    fixture.labels.set('first', '第一页内容')
    fixture.labels.set('second', '第二页内容')
    const firstId = await loadHandlers['views.open'](loadSession, openCall(loadValue, ['first', {title: '第一页内容'}]))
    const firstTimeline = localOperationTimeline()[0]
    const firstPage = useStandardPages.getState().pages.find(item => item.id === firstId)
    assert.ok(firstPage)
    const firstRender = render(createElement(StandardView, {page: firstPage}))
    await waitFor(() => {
      const events = localOperationTimeline(firstTimeline.id)[0].events
      assert.ok(events.some(event => event.event === 'content' && event.outcome === 'succeeded'))
      assert.ok(events.some(event => event.event === 'interactive' && event.outcome === 'succeeded'))
    })
    const firstEventCount = localOperationTimeline(firstTimeline.id)[0].events.length
    const secondGate = deferred()
    fixture.gates.set('second', secondGate)
    const secondId = await loadHandlers['views.open'](loadSession, openCall(loadValue, ['second', {title: '第二页内容'}]))
    const secondTimeline = localOperationTimeline()[0]
    const secondPage = useStandardPages.getState().pages.find(item => item.id === secondId)
    assert.ok(secondPage)
    const secondRender = render(createElement(StandardView, {page: secondPage}))
    assert.equal(
      localOperationTimeline(secondTimeline.id)[0].events.some(event => event.event === 'content'),
      false
    )
    secondGate.resolve()
    await waitFor(() => {
      const events = localOperationTimeline(secondTimeline.id)[0].events
      assert.ok(events.some(event => event.event === 'content' && event.outcome === 'succeeded'))
      assert.ok(events.some(event => event.event === 'interactive' && event.outcome === 'succeeded'))
    })
    assert.equal(localOperationTimeline(firstTimeline.id)[0].events.length, firstEventCount)
    assert.ok(firstRender.container.textContent.includes('第一页内容'))
    assert.ok(secondRender.container.textContent.includes('第二页内容'))
    await loadHandlers['views.close'](loadSession, {...openCall(loadValue, ['first']), args: [firstId]})
    await loadHandlers['views.close'](loadSession, {...openCall(loadValue, ['second']), args: [secondId]})
    const load = sample('page', 'load', 'second page loads while the first page remains mounted with its own timeline', [localOperationTimeline(secondTimeline.id)[0], localOperationTimeline(firstTimeline.id)[0]], {concurrentMountedPages: 2})

    return {cold, hot, load}
  } finally {
    delete globalThis.timelineSamples
  }
}

async function runQueueSamples() {
  timelineEnabled()
  const contracts = ['bilimusic.content.browse', 'bilimusic.content.resolve']
  const rowsFor = directory => [1, 2, 3].map(index => ({sourceEntryId: `${directory}-${index}`, title: `${directory} 条目 ${index}`, artists: ['歌手'], playback: {kind: 'resolve', resolver: 'find'}}))
  let loadGate
  let loadEntered
  let sent = 0
  const registry = createContentRegistry(
    async (plugin, kind, payload) => {
      if (loadGate) {
        sent++
        if (sent === 2) loadEntered.resolve()
        await loadGate.promise
      }
      const directory = payload.input?.directory ?? 'music'
      const rows = rowsFor(directory)
      if (payload.method === 'browse') return {directory, listRevision: `v-${directory}`, reread: true, total: rows.length, items: rows}
      return {kind: 'unavailable'}
    },
    () => 1
  )
  registry.reconcile([
    {
      manifest: {id: 'demo.music', hostApiVersion: 2, contributes: {providers: contracts.map((contract, index) => ({id: ['songs', 'find'][index], contract, title: 'Music', version: 1}))}},
      digest: 'a'.repeat(64),
      grants: [{name: 'extensions.provide', scope: {contracts}}]
    }
  ])
  const source = registry.forPlugin('demo.music')
  const directory = source.open({directory: 'music'})
  const authVersion = 'a'.repeat(64)

  const coldHandle = beginOperationTimeline('queue', {pluginId: 'demo.music'})
  await directory.ensure({context: createCallContext({traceId: coldHandle.id, authVersion})})
  coldHandle.finish('succeeded')
  const coldSnapshot = snapshot(coldHandle)
  assert.ok(coldSnapshot.events.some(event => event.event === 'content' && event.hit === 'network' && event.outcome === 'succeeded'))
  assert.ok(coldSnapshot.events.some(event => event.event === 'queue'))
  assert.equal(coldSnapshot.summary.roundTrips.value, 1)
  const cold = sample('queue', 'cold', 'content registry directory.ensure cold network read', [coldSnapshot], {sent: 1})

  const hotHandle = beginOperationTimeline('queue', {pluginId: 'demo.music'})
  await directory.ensure({context: createCallContext({traceId: hotHandle.id, authVersion})})
  hotHandle.finish('succeeded')
  const hotSnapshot = snapshot(hotHandle)
  assert.ok(hotSnapshot.events.some(event => event.event === 'content' && event.hit === 'memory' && event.roundTrips === 0))
  assert.equal(hotSnapshot.summary.hit.value, 'memory')
  assert.equal(hotSnapshot.summary.roundTrips.value, 0)
  const hot = sample('queue', 'hot', 'content registry directory.ensure memory hit', [hotSnapshot], {sent: 1})

  const firstDirectory = source.open({directory: 'load-a'})
  const secondDirectory = source.open({directory: 'load-b'})
  loadGate = deferred()
  loadEntered = deferred()
  const firstHandle = beginOperationTimeline('queue', {pluginId: 'demo.music'})
  const secondHandle = beginOperationTimeline('queue', {pluginId: 'demo.music'})
  const firstRead = firstDirectory.ensure({context: createCallContext({traceId: firstHandle.id, authVersion})})
  const secondRead = secondDirectory.ensure({context: createCallContext({traceId: secondHandle.id, authVersion})})
  await loadEntered.promise
  loadGate.resolve()
  await Promise.all([firstRead, secondRead])
  firstHandle.finish('succeeded')
  secondHandle.finish('succeeded')
  const firstSnapshot = snapshot(firstHandle)
  const secondSnapshot = snapshot(secondHandle)
  assert.ok([firstSnapshot, secondSnapshot].some(item => item.events.some(event => event.event === 'queue' && event.depth === 2 && event.peak === 2)))
  const load = sample('queue', 'load', 'two concurrent directory reads sharing the production inflight pool', [firstSnapshot, secondSnapshot], {sent: 2})
  registry.reconcile([])
  return {cold, hot, load}
}

async function runStorageSamples() {
  timelineEnabled()
  const value = {
    id: 'sample.storage',
    version: '1.0.0',
    hostApiVersion: 2,
    entry: null,
    platforms: [],
    permissions: [{name: 'storage.kv'}, {name: 'storage.blob'}]
  }
  const session = new PluginSession('instance-1', value, value.permissions)
  let mode = 'cold'
  let loadGate
  let loadEntered
  let loadCalls = 0
  globalThis.timelineSamples = {
    async invoke(command) {
      assert.equal(command, 'plugin_storage')
      if (mode === 'cold') return {entries: {}, missing: ['key']}
      if (mode === 'hot') return {entries: {key: {value: 'present'}}, missing: []}
      loadCalls++
      if (loadCalls === 2) loadEntered.resolve()
      await loadGate.promise
      return {entries: {key: {value: 'present'}}, missing: []}
    }
  }
  try {
    const callFor = (handle, method, args) => {
      const context = createCallContext({traceId: handle.id})
      return {
        request: context.requestId,
        plugin: value.id,
        version: value.version,
        instance: 'instance-1',
        method,
        args,
        context,
        manifest: value,
        grants: value.permissions,
        signal: new AbortController().signal
      }
    }

    mode = 'cold'
    const coldHandle = beginOperationTimeline('storage', {pluginId: value.id})
    const coldResult = await ioHandlers['storage.get'](session, callFor(coldHandle, 'storage.get', [['key'], {partition: 'device'}]))
    coldHandle.finish('succeeded')
    const coldSnapshot = snapshot(coldHandle)
    assert.ok(coldSnapshot.events.some(event => event.event === 'storage' && event.hit === 'local' && event.outcome === 'succeeded'))
    assert.equal(coldSnapshot.summary.storage.value.hit, 'local')
    const cold = sample('storage', 'cold', 'ioHandlers storage.get cold miss', [coldSnapshot], {entries: Object.keys(coldResult.entries).length, missing: coldResult.missing.length})

    mode = 'hot'
    const hotHandle = beginOperationTimeline('storage', {pluginId: value.id})
    const hotResult = await ioHandlers['storage.get'](session, callFor(hotHandle, 'storage.get', [['key'], {partition: 'device'}]))
    hotHandle.finish('succeeded')
    const hotSnapshot = snapshot(hotHandle)
    assert.ok(hotSnapshot.events.some(event => event.event === 'storage' && event.hit === 'local' && event.outcome === 'succeeded'))
    assert.equal(hotSnapshot.summary.storage.value.hit, 'local')
    const hot = sample('storage', 'hot', 'ioHandlers storage.get hot hit', [hotSnapshot], {entries: Object.keys(hotResult.entries).length, missing: hotResult.missing.length})

    mode = 'load'
    loadGate = deferred()
    loadEntered = deferred()
    const loadHandle = beginOperationTimeline('storage', {pluginId: value.id})
    const first = ioHandlers['storage.get'](session, callFor(loadHandle, 'storage.get', [['key'], {partition: 'device'}]))
    const second = ioHandlers['storage.get'](session, callFor(loadHandle, 'storage.get', [['key'], {partition: 'device'}]))
    await loadEntered.promise
    await new Promise(resolve => setTimeout(resolve, 10))
    loadGate.resolve()
    await Promise.all([first, second])
    loadHandle.finish('succeeded')
    const loadSnapshot = snapshot(loadHandle)
    const storageEvents = loadSnapshot.events.filter(event => event.event === 'storage')
    assert.equal(storageEvents.length, 2)
    assert.equal(loadSnapshot.summary.roundTrips.value, 2)
    const union = loadSnapshot.summary.durationUnion.web?.value
    const sum = storageEvents.reduce((total, event) => total + (event.durationMs ?? 0), 0)
    assert.ok(typeof union === 'number' && union < sum)
    const load = sample('storage', 'load', 'two concurrent ioHandlers storage.get calls sharing one operation timeline', [loadSnapshot], {concurrentCalls: 2, unionMs: union, summedMs: sum})

    return {cold, hot, load}
  } finally {
    delete globalThis.timelineSamples
  }
}

test('nine production-entry timeline samples are written as rerunnable JSON with fixed-response and device sections separated', async () => {
  const page = await runPageSamples()
  const queue = await runQueueSamples()
  const storage = await runStorageSamples()
  const report = {
    schema: 1,
    generatedBy: 'node --test tests/operation-timeline-samples.test.mjs',
    generatedAt: new Date().toISOString(),
    fixedResponse: {page, queue, storage},
    device: {
      status: 'not-run',
      reason: 'Device results require a signed Tauri desktop/mobile runtime; Node fixed-response samples are recorded separately.'
    }
  }
  for (const [group, modes] of Object.entries(report.fixedResponse)) {
    for (const [mode, item] of Object.entries(modes)) {
      assert.equal(item.name, group)
      assert.equal(item.mode, mode)
      assert.ok(item.timelines.every(timeline => timeline.events.length > 0))
    }
  }
  await mkdir('artifacts', {recursive: true})
  await writeFile('artifacts/operation-timeline-samples.json', JSON.stringify(report, null, 2) + '\n')
})
