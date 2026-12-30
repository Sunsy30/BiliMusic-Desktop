import assert from 'node:assert/strict'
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
  '@tauri-apps/api/core': `export const isTauri = () => false; export const invoke = (command, args) => globalThis.timelinePages.invoke(command, args); export const addPluginListener = async () => ({unregister: async () => {}}); export class Channel { onmessage = null }`,
  '@tauri-apps/api/event': `export const listen = async () => () => {}; export const emitTo = async () => undefined`,
  '../../services/desktopApi': `export const listPlaylists = null; export const inDesktopShell = false; export const configureLoudnessMode = async () => ({gainDb: 0}); export const getTrackPlaybackPlan = async () => ({url: ''}); export const preparePlayedTrack = async t => t; export const recordPlayedTrack = async track => track; export const getVideoParts = async () => ({parts: []}); export const commandErrorMessage = error => String(error); export const FAVORITES_PLAYLIST_ID = 'favorites'; export const replacePlaylistVideo = async () => undefined`,
  './music': `export const musicHandlers = {}; export const queueNextFromWorkspace = null`,
  './library': `export const libraryHandlers = {}; export const playlistInfo = null; export const pluginPlaylistTracks = null`,
  '../../shared/ActionMenu': `export const ActionMenu = () => null`,
  '../../shared/ListBackToTop': `export const ListBackToTop = () => null`,
  '../../shared/ListSkeleton': `import {createElement} from 'react'; export const ListSkeleton = ({label}) => createElement('div', {'aria-label': label || '加载中', role: 'status'}, label || '加载中')`,
  '../../shared/Artwork': `export const Artwork = () => null`,
  '../../shared/useStickyState': `export const useStickyState = () => false`,
  '../../shared/WindowedRows': `import {createElement, useEffect} from 'react'; export const WindowedRows = ({rows, children, onRange}) => { useEffect(() => { onRange?.(0, rows.length) }, [onRange, rows]); return createElement('div', null, rows.map((entry, index) => children(entry, index, {}))) }`,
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
  './ContentDetails': `export const ContentDetails = () => null`
}

const {outputFiles} = await build({
  stdin: {
    contents: `
      export {StandardView} from './src/features/plugins/StandardView'
      export {EmbeddedExtensionPage} from './src/features/plugins/EmbeddedExtensionPage'
      export {createApplicationHandlers} from './src/features/plugins/workspace'
      export {PluginSession} from './src/features/plugins/context'
      export {useStandardPages} from './src/features/plugins/standardPages'
      export {beginEmbeddedView, markEmbeddedViewShown, useEmbeddedExtensionView} from './src/features/plugins/embeddedView'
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
      name: 'timeline-pages',
      setup(builder) {
        builder.onLoad({filter: /\.css$/}, () => ({contents: '', loader: 'js'}))
        builder.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'timeline-pages'} : null))
        builder.onLoad({filter: /.*/, namespace: 'timeline-pages'}, args => ({contents: stubs[args.path], loader: 'js'}))
      }
    }
  ]
})
const api = {exports: {}}
new Function('require', 'module', 'exports', outputFiles[0].text)(require, api, api.exports)
const {StandardView, EmbeddedExtensionPage, createApplicationHandlers, PluginSession, useStandardPages, beginEmbeddedView, markEmbeddedViewShown, useEmbeddedExtensionView, beginOperationTimeline, setOperationTimelineEnabled, localOperationTimeline, clearOperationTimelines} = api.exports

test.afterEach(cleanup)
test.after(() => removeDom(dom))

function timelineEnabled() {
  assert.equal(setOperationTimelineEnabled(true), true)
  clearOperationTimelines()
}

function manifest(views, providers = [], grants = [{name: 'views.open', scope: {renderers: ['standard']}}]) {
  return {
    id: 'test.ui',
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

function openCall(manifestValue, args) {
  return {
    request: 'request-1',
    plugin: manifestValue.id,
    version: manifestValue.version,
    instance: 'instance-1',
    method: 'views.open',
    args,
    context: {userInitiated: true, actionAt: Date.now()},
    manifest: manifestValue,
    grants: manifestValue.permissions,
    signal: new AbortController().signal
  }
}

function standardTree(page, state) {
  return preactView(({state: current}) => h(components.Stack, null, h(components.Text, {value: current?.title ?? '歌曲列表'}), h(components.Button, {label: '播放', onPress: () => 'played'})))(page, state)
}

test('standard page content and interactive are observed from real rendering, not page open', async t => {
  timelineEnabled()
  const gate = Promise.withResolvers()
  let ui
  const operations = []
  globalThis.timelinePages = {
    async invoke(command, payload) {
      operations.push(command)
      if (command === 'extension_standard_view') {
        if (payload.message.kind === 'suspend' || payload.message.kind === 'resume') return undefined
        if (payload.message.kind === 'open') {
          await gate.promise
          ui ??= await standardTree(payload.page, payload.message.value)
        }
        return await ui(payload.message)
      }
      if (command === 'extension_close_view') return undefined
      throw new Error(`unexpected command ${command}`)
    }
  }
  t.after(() => delete globalThis.timelinePages)

  const value = manifest([{id: 'primitives', title: '基础页面', renderer: 'standard', components: ['Stack', 'Text', 'Button']}])
  const session = new PluginSession('instance-1', value, value.permissions)
  const handlers = createApplicationHandlers(ports({forPlugin: () => ({})}))
  const call = openCall(value, ['primitives', {title: '真实内容'}])
  const view = await handlers['views.open'](session, call)
  const page = useStandardPages.getState().pages.find(item => item.id === view)
  assert.ok(page)
  const timeline = localOperationTimeline()[0]
  assert.ok(timeline)
  assert.equal(
    timeline.events.some(event => event.event === 'content'),
    false
  )
  assert.equal(
    timeline.events.some(event => event.event === 'interactive'),
    false
  )

  const rendered = render(createElement(StandardView, {page}))
  await waitFor(() => assert.ok(rendered.container.querySelector('[role="status"]') || rendered.container.querySelector('[aria-label="加载中"]')))
  assert.equal(
    localOperationTimeline(timeline.id)[0].events.some(event => event.event === 'content'),
    false
  )

  gate.resolve()
  await waitFor(() => assert.equal(page.status.getState().loading, false))
  await waitFor(() => {
    const events = localOperationTimeline(timeline.id)[0].events
    assert.ok(events.some(event => event.event === 'content' && event.outcome === 'succeeded'))
    assert.ok(events.some(event => event.event === 'interactive' && event.outcome === 'succeeded'))
  })
  assert.ok(rendered.container.querySelector('button'))
  assert.ok(operations.includes('extension_standard_view'))

  await handlers['views.close'](session, {...call, args: [view]})
  const closed = localOperationTimeline(timeline.id)[0]
  assert.equal(closed.finished, true)
  assert.ok(closed.events.some(event => event.event === 'page-destroy'))
})

test('directory page waits for a real content snapshot before recording content and interactive', async t => {
  timelineEnabled()
  const gate = Promise.withResolvers()
  const listeners = new Set()
  let current
  const snapshot = {
    owner: 'test.ui',
    query: '{"directory":"music"}',
    auth: {accountSession: '1', authScope: 'foreground', authVersion: 'a'.repeat(64)},
    pageSeries: Symbol('pageSeries'),
    revision: 'v1',
    ids: ['song-1'],
    items: new Map([['song-1', {sourceEntryId: 'song-1', title: '真实歌曲', artists: ['歌手'], playback: {kind: 'resolve', resolver: 'find'}}]]),
    total: 1,
    continuous: false,
    reread: true
  }
  const directory = {
    get current() {
      return current
    },
    subscribe(callback) {
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
    async ensure() {
      await gate.promise
      current = snapshot
      for (const listener of listeners) listener()
      return current
    },
    async more() {
      return current
    }
  }
  const registry = {
    forPlugin: () => ({signal: new AbortController().signal, bindings: {get: () => undefined}, open: () => directory})
  }
  globalThis.timelinePages = {
    async invoke(command) {
      if (command === 'extension_standard_view') return undefined
      if (command === 'extension_close_view') return undefined
      throw new Error(`unexpected command ${command}`)
    }
  }
  t.after(() => delete globalThis.timelinePages)

  const value = manifest([], [{id: 'songs', contract: 'bilimusic.content.browse', title: '歌曲', version: 1}])
  const session = new PluginSession('instance-1', value, value.permissions)
  const handlers = createApplicationHandlers(ports(registry))
  const call = openCall(value, ['songs', {directory: 'music'}])
  const view = await handlers['views.open'](session, call)
  const page = useStandardPages.getState().pages.find(item => item.id === view)
  assert.ok(page)
  const timeline = localOperationTimeline()[0]
  assert.ok(timeline)

  const rendered = render(createElement(StandardView, {page}))
  await waitFor(() => assert.ok(rendered.container.querySelector('[role="status"]') || rendered.container.querySelector('[aria-label="加载中"]')))
  assert.equal(
    localOperationTimeline(timeline.id)[0].events.some(event => event.event === 'content'),
    false
  )

  gate.resolve()
  await waitFor(() => {
    const events = localOperationTimeline(timeline.id)[0].events
    assert.ok(events.some(event => event.event === 'content' && event.outcome === 'succeeded'))
    assert.ok(events.some(event => event.event === 'interactive' && event.outcome === 'succeeded'))
  })
  assert.ok(rendered.container.textContent.includes('真实歌曲'))
})

test('embedded page records content only after the native surface is revealed with a real viewport', async t => {
  timelineEnabled()
  const handle = beginOperationTimeline('page', {pluginId: 'test.ui'})
  assert.ok(handle)
  handle.link('view:view-a')
  const finish = beginEmbeddedView({instance: 'instance-a', title: '嵌入页面'})
  assert.ok(finish({instance: 'instance-a', view: 'view-a', title: '嵌入页面'}))
  const originalRects = HTMLElement.prototype.getClientRects
  const originalRect = HTMLElement.prototype.getBoundingClientRect
  HTMLElement.prototype.getClientRects = function () {
    return [{width: 320, height: 480}]
  }
  HTMLElement.prototype.getBoundingClientRect = function () {
    return {x: 0, y: 0, top: 0, left: 0, right: 320, bottom: 480, width: 320, height: 480, toJSON() {}}
  }
  t.after(() => {
    HTMLElement.prototype.getClientRects = originalRects
    HTMLElement.prototype.getBoundingClientRect = originalRect
    delete globalThis.timelinePages
  })
  globalThis.timelinePages = {invoke: async () => undefined}

  const pendingView = useEmbeddedExtensionView.getState().current
  assert.ok(pendingView)
  const rendered = render(createElement(EmbeddedExtensionPage, {view: pendingView, blocked: false}))
  assert.equal(
    localOperationTimeline(handle.id)[0].events.some(event => event.event === 'content'),
    false
  )
  await waitFor(() => assert.ok(useEmbeddedExtensionView.getState().current?.display))
  const display = useEmbeddedExtensionView.getState().current.display
  markEmbeddedViewShown('view-a', display)
  const revealed = useEmbeddedExtensionView.getState().current
  assert.ok(revealed)
  assert.equal(revealed.revealed, true)
  rendered.rerender(createElement(EmbeddedExtensionPage, {view: revealed, blocked: false}))
  await waitFor(() => assert.ok(localOperationTimeline(handle.id)[0].events.some(event => event.event === 'content' && event.outcome === 'succeeded')))
  const events = localOperationTimeline(handle.id)[0].events
  assert.equal(
    events.some(event => event.event === 'interactive'),
    false
  )
  assert.equal(events.filter(event => event.event === 'content').length, 1)
})

test('click timeline is reused by views.open and standard local open does not fabricate an IPC round trip', async t => {
  timelineEnabled()
  const gate = Promise.withResolvers()
  let ui
  globalThis.timelinePages = {
    async invoke(command, payload) {
      if (command === 'extension_standard_view') {
        if (payload.message.kind === 'suspend' || payload.message.kind === 'resume') return undefined
        if (payload.message.kind === 'open') {
          await gate.promise
          ui ??= await standardTree(payload.page, payload.message.value)
        }
        return await ui(payload.message)
      }
      if (command === 'extension_close_view') return undefined
      throw new Error(`unexpected command ${command}`)
    }
  }
  t.after(() => delete globalThis.timelinePages)

  const value = manifest([{id: 'primitives', title: '基础页面', renderer: 'standard', components: ['Stack', 'Text', 'Button']}])
  const session = new PluginSession('instance-1', value, value.permissions)
  const handlers = createApplicationHandlers(ports({forPlugin: () => ({})}))
  const actionAt = Date.now()
  const click = beginOperationTimeline('plugin', {pluginId: value.id, actionAt})
  assert.ok(click)
  const call = openCall(value, ['primitives', {title: '真实内容'}])
  call.context = {userInitiated: true, actionAt}
  const view = await handlers['views.open'](session, call)
  assert.equal(localOperationTimeline().length, 1)
  assert.equal(localOperationTimeline()[0].id, click.id)
  const page = useStandardPages.getState().pages.find(item => item.id === view)
  assert.ok(page)

  const rendered = render(createElement(StandardView, {page}))
  gate.resolve()
  await waitFor(() => {
    const events = localOperationTimeline(click.id)[0].events
    assert.ok(events.some(event => event.event === 'content' && event.outcome === 'succeeded'))
    assert.ok(events.some(event => event.event === 'interactive' && event.outcome === 'succeeded'))
  })
  const snapshot = localOperationTimeline(click.id)[0]
  assert.equal(
    snapshot.events.some(event => event.event === 'click'),
    true
  )
  assert.equal(
    snapshot.events.some(event => event.event === 'dispatch' && event.subject === 'page'),
    true
  )
  assert.equal(
    snapshot.events.some(event => event.roundTrips !== undefined),
    false
  )
  assert.deepEqual(snapshot.missingEdges, ['ipc-open-view'])
  assert.equal(snapshot.finished, false)

  await handlers['views.close'](session, {...call, args: [view]})
  const closed = localOperationTimeline(click.id)[0]
  assert.equal(closed.finished, true)
  assert.ok(closed.events.some(event => event.event === 'page-destroy'))
  assert.ok(rendered.container.querySelector('button'))
})

test('directory ensure and more inherit the page view trace without changing authorization or budget', async t => {
  timelineEnabled()
  const listeners = new Set()
  let current
  let ensureOptions
  let moreOptions
  const first = {
    owner: 'test.ui',
    query: '{"directory":"music"}',
    auth: {accountSession: '1', authScope: 'foreground', authVersion: 'a'.repeat(64)},
    pageSeries: Symbol('pageSeries'),
    revision: 'v1',
    ids: ['song-1'],
    items: new Map([['song-1', {sourceEntryId: 'song-1', title: '第一首', artists: ['歌手'], playback: {kind: 'resolve', resolver: 'find'}}]]),
    next: 'cursor-2',
    total: 2,
    continuous: false,
    reread: true
  }
  const second = {
    ...first,
    ids: ['song-1', 'song-2'],
    items: new Map([...first.items, ['song-2', {sourceEntryId: 'song-2', title: '第二首', artists: ['歌手'], playback: {kind: 'resolve', resolver: 'find'}}]]),
    next: undefined
  }
  const directory = {
    get current() {
      return current
    },
    subscribe(callback) {
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
    async ensure(options) {
      ensureOptions = options
      current = first
      setTimeout(() => {
        for (const listener of listeners) listener()
      }, 0)
      return current
    },
    async more(_expected, options) {
      moreOptions = options
      current = second
      for (const listener of listeners) listener()
      return current
    }
  }
  const source = {
    key: 'test-source',
    plugin: 'test.ui',
    digest: 'a'.repeat(64),
    accountSession: '1',
    grants: [],
    signal: new AbortController().signal,
    directories: new Map(),
    bindings: {get: () => undefined},
    open: () => directory,
    close() {}
  }
  const registry = {forPlugin: () => source}
  globalThis.timelinePages = {
    async invoke(command) {
      if (command === 'extension_standard_view') return undefined
      if (command === 'extension_close_view') return undefined
      throw new Error(`unexpected command ${command}`)
    }
  }
  t.after(() => delete globalThis.timelinePages)

  const value = manifest([], [{id: 'songs', contract: 'bilimusic.content.browse', title: '歌曲', version: 1}])
  const session = new PluginSession('instance-1', value, value.permissions)
  const handlers = createApplicationHandlers(ports(registry))
  const actionAt = Date.now()
  const click = beginOperationTimeline('plugin', {pluginId: value.id, actionAt})
  assert.ok(click)
  const call = openCall(value, ['songs', {directory: 'music'}])
  call.context = {userInitiated: true, actionAt}
  const view = await handlers['views.open'](session, call)
  const page = useStandardPages.getState().pages.find(item => item.id === view)
  assert.ok(page)

  render(createElement(StandardView, {page}))
  await waitFor(() => assert.ok(moreOptions))
  for (const options of [ensureOptions, moreOptions]) {
    assert.equal(options.context?.traceId, click.id)
    assert.equal(options.context?.accountSession, '1')
    assert.equal(options.context?.authScope, 'foreground')
    assert.equal(options.context?.authVersion, 'a'.repeat(64))
    assert.equal(options.context?.owner, 'host')
    assert.equal(options.context?.signal, options.signal)
    assert.ok(options.context.deadlineMs > Date.now())
    assert.ok(options.context.deadlineMs <= Date.now() + 8_000)
  }
  const events = localOperationTimeline(click.id)[0].events
  assert.ok(events.some(event => event.event === 'content' && event.outcome === 'succeeded'))
  assert.ok(events.some(event => event.event === 'interactive' && event.outcome === 'succeeded'))
  await handlers['views.close'](session, {...call, args: [view]})
})

test('disabled timeline skips page interaction DOM queries', async t => {
  setOperationTimelineEnabled(false)
  const gate = Promise.withResolvers()
  let ui
  globalThis.timelinePages = {
    async invoke(command, payload) {
      if (command === 'extension_standard_view') {
        if (payload.message.kind === 'suspend' || payload.message.kind === 'resume') return undefined
        if (payload.message.kind === 'open') {
          await gate.promise
          ui ??= await standardTree(payload.page, payload.message.value)
        }
        return await ui(payload.message)
      }
      if (command === 'extension_close_view') return undefined
      throw new Error(`unexpected command ${command}`)
    }
  }
  const selector = 'button:not([disabled]), input:not([disabled]), [role="button"]:not([aria-disabled="true"]), [data-material-role="control"]:not([aria-disabled="true"])'
  const originalQuerySelector = Element.prototype.querySelector
  let interactionQueries = 0
  Element.prototype.querySelector = function (value) {
    if (value === selector) interactionQueries++
    return originalQuerySelector.call(this, value)
  }
  t.after(() => {
    Element.prototype.querySelector = originalQuerySelector
    delete globalThis.timelinePages
  })

  const value = manifest([{id: 'primitives', title: '基础页面', renderer: 'standard', components: ['Stack', 'Text', 'Button']}])
  const session = new PluginSession('instance-1', value, value.permissions)
  const handlers = createApplicationHandlers(ports({forPlugin: () => ({})}))
  const view = await handlers['views.open'](session, openCall(value, ['primitives', {title: '禁用采样'}]))
  const page = useStandardPages.getState().pages.find(item => item.id === view)
  assert.ok(page)
  render(createElement(StandardView, {page}))
  gate.resolve()
  await waitFor(() => assert.equal(page.status.getState().loading, false))
  assert.equal(interactionQueries, 0)
  await handlers['views.close'](session, {...openCall(value, ['primitives']), args: [view]})
})
