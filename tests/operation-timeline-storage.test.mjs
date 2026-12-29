import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const stubs = {
  '@tauri-apps/api/core': `export const isTauri = () => globalThis.timelineStorage?.native === true; export const invoke = (command, args) => globalThis.timelineStorage.invoke(command, args)`,
  '@tauri-apps/plugin-dialog': `export const open = async () => null; export const save = async () => null; export const ask = async () => false`,
  '../../services/desktopApi': `export const getAccountProfile = async () => ({loggedIn: false}); export const getTrackPlaybackPlan = async () => ({url: ''})`,
  '../../services/pluginPrivateStorage': `export const legacyPluginRows = () => undefined`,
  '../../services/recommendations': `export const listRecommendationSources = async () => []`,
  '../player/playerStore': `export const logicalPlaybackIdentity = () => 'test'; export const usePlayerStore = {getState: () => ({})}`,
  '../../services/platform': `export const isLargeScreen = false; export const isMobile = false`,
  '../../shared/artworkThumbnail': `export const artworkThumbnail = () => undefined`,
  './externalEvidence': `export const rememberExternalSongs = () => undefined`,
  './serviceRoutes': `export const applicationRoutes = {}; export const dataAt = () => undefined; export const localReadArguments = () => ({}); export const projectReadOnlyData = () => null; export const validateRemoteRead = () => undefined`,
  './workspace': `export const requestNeteaseLogin = async () => undefined; export const requestPluginFiles = async () => []; export const requestServiceSecret = async () => undefined; export const showAudioSampling = () => () => {}`,
  './fileTypes': `export const fileExtensions = () => []; export const matchesExtension = () => true`
}

const {outputFiles} = await build({
  stdin: {
    contents: `
      export {ioHandlers} from './src/features/plugins/io'
      export {PluginSession} from './src/features/plugins/context'
      export {createCallContext} from './src/features/plugins/callContext'
      export {beginOperationTimeline, setOperationTimelineEnabled, localOperationTimeline, operationTimelineSnapshot, clearOperationTimelines} from './src/services/operationTimeline'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['zustand', 'zustand/middleware'],
  define: {'import.meta.env.DEV': 'true'},
  plugins: [
    {
      name: 'timeline-storage',
      setup(builder) {
        builder.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'timeline-storage'} : null))
        builder.onLoad({filter: /.*/, namespace: 'timeline-storage'}, args => ({contents: stubs[args.path], loader: 'js'}))
      }
    }
  ]
})
const api = {exports: {}}
new Function('require', 'module', 'exports', outputFiles[0].text)((await import('node:module')).createRequire(import.meta.url), api, api.exports)
const {ioHandlers, PluginSession, createCallContext, beginOperationTimeline, setOperationTimelineEnabled, localOperationTimeline, operationTimelineSnapshot, clearOperationTimelines} = api.exports

function manifest() {
  return {
    id: 'test.storage',
    version: '1.0.0',
    hostApiVersion: 2,
    entry: null,
    platforms: [],
    permissions: [{name: 'storage.kv'}, {name: 'storage.blob'}]
  }
}

function setup(t, invoke) {
  globalThis.timelineStorage = {invoke}
  t.after(() => delete globalThis.timelineStorage)
  assert.equal(setOperationTimelineEnabled(true), true)
  clearOperationTimelines()
  const value = manifest()
  const session = new PluginSession('instance-1', value, value.permissions)
  return {session, manifest: value}
}

function callFor(manifestValue, handle, method, args) {
  const context = createCallContext({traceId: handle.id})
  return {
    request: context.requestId,
    plugin: manifestValue.id,
    version: manifestValue.version,
    instance: 'instance-1',
    method,
    args,
    context,
    manifest: manifestValue,
    grants: manifestValue.permissions,
    signal: new AbortController().signal
  }
}

test('storage.get records local storage metrics through the real handler and stops after finish', async t => {
  const calls = []
  const {session, manifest: value} = setup(t, async (command, args) => {
    calls.push({command, args})
    return {entries: {song: {value: 'ok'}}, missing: []}
  })
  const handle = beginOperationTimeline('storage', {pluginId: value.id})
  const result = await ioHandlers['storage.get'](session, callFor(value, handle, 'storage.get', [['song'], {partition: 'device'}]))
  assert.deepEqual(result, {entries: {song: {value: 'ok'}}, missing: []})
  assert.equal(calls[0].command, 'plugin_storage')
  assert.equal(calls[0].args.operation.kind, 'get')
  const snapshot = localOperationTimeline(handle.id)[0]
  const event = snapshot.events.find(item => item.event === 'storage')
  assert.ok(event)
  assert.equal(event.outcome, 'succeeded')
  assert.equal(event.hit, 'local')
  assert.equal(event.roundTrips, 1)
  assert.ok(event.bytes > 0)
  assert.ok(event.durationMs >= 0)
  assert.equal(event.pluginId, undefined)
  assert.equal(JSON.stringify(snapshot).includes('song'), false)
  assert.equal(snapshot.summary.storage.value.outcome, 'succeeded')
  assert.equal(snapshot.summary.storage.value.hit, 'local')
  assert.equal(snapshot.summary.roundTrips.value, 1)
  assert.equal(snapshot.summary.cancelled.value, false)
  assert.equal(snapshot.missingEdges.length, 0)

  handle.finish('succeeded')
  const count = localOperationTimeline(handle.id)[0].events.length
  await ioHandlers['storage.get'](session, callFor(value, handle, 'storage.get', [['song'], {partition: 'device'}]))
  assert.equal(localOperationTimeline(handle.id)[0].events.length, count)
})

test('storage and blob failures record timeout, cancellation and sanitized codes without raw errors', async t => {
  const {session, manifest: value} = setup(t, async () => {
    throw Object.assign(new Error('secret-token-should-not-leak /private/path'), {code: 'timeout'})
  })
  const original = globalThis.timelineStorage.invoke
  globalThis.timelineStorage.invoke = async () => {
    throw Object.assign(new Error('private storage path'), {code: 'storage_insufficient_space'})
  }
  const full = beginOperationTimeline('storage')
  await assert.rejects(ioHandlers['storage.commit'](session, callFor(value, full, 'storage.commit', [{partition: 'device', patch: {key: 'value'}}])), {code: 'storage_insufficient_space'})
  const snapshot = localOperationTimeline(full.id)[0]
  assert.ok(snapshot.events.some(event => event.outcome === 'failed' && event.code === 'storage_insufficient_space'))
  assert.equal(JSON.stringify(snapshot).includes('private storage path'), false)
  globalThis.timelineStorage.invoke = original
  const timeout = beginOperationTimeline('storage')
  await assert.rejects(ioHandlers['storage.commit'](session, callFor(value, timeout, 'storage.commit', [{partition: 'device', patch: {key: 'value'}}])), {code: 'timeout'})
  const timeoutSnapshot = localOperationTimeline(timeout.id)[0]
  assert.ok(timeoutSnapshot.events.some(event => event.event === 'timeout' && event.outcome === 'timeout' && event.code === 'timeout'))
  assert.equal(JSON.stringify(timeoutSnapshot).includes('secret-token'), false)
  assert.equal(JSON.stringify(timeoutSnapshot).includes('/private'), false)
  assert.equal(timeoutSnapshot.summary.cancelled.value, false)

  globalThis.timelineStorage.invoke = async () => {
    throw Object.assign(new Error('cancelled by user'), {code: 'cancelled'})
  }
  const cancelled = beginOperationTimeline('storage')
  await assert.rejects(ioHandlers['blob.put'](session, callFor(value, cancelled, 'blob.put', [{key: 'cover', bytes: {$bytes: 'AQIDBA=='}}])), {code: 'cancelled'})
  const cancelledSnapshot = localOperationTimeline(cancelled.id)[0]
  const cancel = cancelledSnapshot.events.find(event => event.event === 'cancel')
  assert.ok(cancel)
  assert.equal(cancel.outcome, 'cancelled')
  assert.equal(cancel.cancelled, true)
  assert.equal(cancel.code, 'cancelled')
  assert.ok(cancel.bytes > 0)
  assert.equal(cancelledSnapshot.summary.cancelled.value, true)
})

test('blob.put records bytes through the production blob handler and merges with native snapshot events', async t => {
  const invocations = []
  const {session, manifest: value} = setup(t, async (command, args) => {
    invocations.push({command, args})
    if (command === 'plugin_blob') return {key: 'cover', size: 4}
    if (command === 'operation_timeline_snapshot') {
      return [
        {
          timeline: args.id,
          events: [{timeline: args.id, id: 'n-storage', event: 'storage', clock: 'native', atMs: 10, subject: 'storage', outcome: 'succeeded', hit: 'local', bytes: 4, roundTrips: 1, durationMs: 1}],
          summary: {bytes: {value: 999}},
          missingEdges: []
        }
      ]
    }
    return undefined
  })
  const handle = beginOperationTimeline('storage', {pluginId: value.id})
  await ioHandlers['blob.put'](session, callFor(value, handle, 'blob.put', [{key: 'cover', bytes: {$bytes: 'AQIDBA=='}}]))
  const blob = invocations.find(item => item.command === 'plugin_blob')
  assert.ok(blob)
  assert.equal(blob.args.operation.kind, 'put')
  const local = localOperationTimeline(handle.id)[0]
  const localStorageEvent = local.events.find(event => event.event === 'storage' && event.hit === 'local')
  assert.ok(localStorageEvent)
  assert.ok(localStorageEvent.bytes > 0)
  handle.finish('succeeded')
  globalThis.timelineStorage.native = true
  const [merged] = await operationTimelineSnapshot(handle.id)
  assert.equal(merged.events.filter(event => event.event === 'storage').length, 2)
  assert.equal(merged.summary.bytes.value, localStorageEvent.bytes + 4)
  assert.equal(merged.summary.roundTrips.value, 2)
  assert.deepEqual(merged.summary.clockDomains, ['native', 'web'])
})
