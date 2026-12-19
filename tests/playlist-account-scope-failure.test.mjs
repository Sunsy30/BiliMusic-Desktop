import assert from 'node:assert/strict'
import test from 'node:test'
import {createRequire} from 'node:module'
import {build} from 'esbuild'

const storage = new Map()
const mockLocalStorage = {
  getItem: key => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key),
  clear: () => storage.clear()
}
Object.defineProperty(globalThis, 'localStorage', {value: mockLocalStorage, configurable: true})

const PROGRESS_KEY = 'bilimusic-playlist-progress-v1'
const TRIM_KEY = 'bilimusic-track-trim-v1'

function deferred() {
  const call = {}
  call.promise = new Promise((resolve, reject) => {
    call.resolve = resolve
    call.reject = reject
  })
  return call
}

const settle = async () => {
  await Promise.resolve()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}

function seedLocalScope() {
  storage.set(PROGRESS_KEY, JSON.stringify({local: {'playlist:local': {trackId: 'local-track', updatedAt: 1}}}))
  storage.set(TRIM_KEY, JSON.stringify({local: {localTrack: {introSeconds: 9, outroSeconds: 1, updatedAt: 1}}}))
}

async function loadServices() {
  const output = await build({
    stdin: {
      contents: `
        export {usePlaylistProgress, setPlaylistProgressScope, refreshPlaylistProgressScope, recordPlaylistProgress, clearPlaylistProgress, resetPlaylistProgressForAccount} from './src/services/playlistProgress'
        export {useTrackTrim, setTrackTrimScope, refreshTrackTrimScope, saveTrackTrim, clearTrackTrim, getTrackTrim, resetTrackTrimForAccount} from './src/services/trackTrim'
        export {advanceAccountEpoch, accountEpoch} from './src/services/accountScope'
      `,
      resolveDir: process.cwd(),
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    plugins: [
      {
        name: 'mock-tauri-core',
        setup(builder) {
          builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri-core', namespace: 'mock'}))
          builder.onLoad({filter: /.*/, namespace: 'mock'}, () => ({
            contents: 'export const isTauri = () => true; export const invoke = (command, args) => globalThis.__playlistScopeTestMock.invoke(command, args);'
          }))
        }
      }
    ]
  })
  const module = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
}

async function mountWithDeferredInvoke() {
  const calls = []
  globalThis.__playlistScopeTestMock = {
    invoke(command) {
      assert.equal(command, 'listening_scope')
      const call = deferred()
      calls.push(call)
      return call.promise
    }
  }
  const window = new EventTarget()
  globalThis.window = window
  const services = await loadServices()
  assert.equal(calls.length, 2, 'both services resolve the listening scope on desktop startup')
  return {calls, window, services}
}

async function withServices(run) {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  const previousWindow = globalThis.window
  try {
    await run()
  } finally {
    if (hadWindow) globalThis.window = previousWindow
    else delete globalThis.window
    delete globalThis.__playlistScopeTestMock
  }
}

test('same-account out-of-order scope refresh keeps the successful partition when an older failure arrives late', async () => {
  await withServices(async () => {
    storage.clear()
    seedLocalScope()
    const before = new Map(storage)
    const {calls, window, services} = await mountWithDeferredInvoke()

    services.recordPlaylistProgress('playlist:a', 't1', 'BV1t1')
    services.saveTrackTrim('t1', 12, 4)
    window.dispatchEvent(new Event('bilimusic-account-changed'))
    assert.equal(calls.length, 4)

    // The newer refresh succeeds first.
    calls[2].resolve('user:100')
    calls[3].resolve('user:100')
    await settle()
    assert.equal(services.usePlaylistProgress.getState().scope, 'user:100')
    assert.equal(services.usePlaylistProgress.getState().entries['playlist:a']?.trackId, 't1')
    assert.equal(services.useTrackTrim.getState().scope, 'user:100')
    assert.deepEqual(
      services.getTrackTrim('t1') && {
        introSeconds: services.getTrackTrim('t1').introSeconds,
        outroSeconds: services.getTrackTrim('t1').outroSeconds
      },
      {introSeconds: 12, outroSeconds: 4}
    )

    // The older refresh fails after the newer success and must be discarded.
    calls[0].reject(new Error('database temporarily unavailable'))
    calls[1].reject(new Error('database temporarily unavailable'))
    await settle()
    assert.equal(services.usePlaylistProgress.getState().scope, 'user:100')
    assert.equal(services.usePlaylistProgress.getState().entries['playlist:a']?.trackId, 't1')
    assert.equal(services.useTrackTrim.getState().scope, 'user:100')
    assert.equal(services.getTrackTrim('t1')?.introSeconds, 12)
    assert.equal(services.getTrackTrim('t1')?.outroSeconds, 4)
    assert.deepEqual(JSON.parse(storage.get(PROGRESS_KEY)).local, JSON.parse(before.get(PROGRESS_KEY)).local)
    assert.deepEqual(JSON.parse(storage.get(TRIM_KEY)).local, JSON.parse(before.get(TRIM_KEY)).local)
  })
})

test('two accounts with failed listening scope stay isolated from shared local and from each other', async () => {
  await withServices(async () => {
    storage.clear()
    seedLocalScope()
    const before = new Map(storage)
    const {calls, window, services} = await mountWithDeferredInvoke()

    // Account A: identity lookup fails.
    calls[0].reject(new Error('database locked'))
    calls[1].reject(new Error('database locked'))
    await settle()
    const scopeA = services.usePlaylistProgress.getState().scope
    assert.notEqual(scopeA, 'local')
    assert.notEqual(services.useTrackTrim.getState().scope, 'local')
    assert.deepEqual(services.usePlaylistProgress.getState().entries, {})
    assert.deepEqual(services.useTrackTrim.getState().entries, {})

    services.recordPlaylistProgress('playlist:account-a', 'a1', 'BV1a1')
    services.saveTrackTrim('a1', 11, 6)
    assert.equal(services.usePlaylistProgress.getState().entries['playlist:account-a']?.trackId, 'a1')
    assert.equal(services.getTrackTrim('a1')?.introSeconds, 11)
    // Unknown identity is fail-closed: it never reads or writes the shared local partition or persisted storage.
    assert.equal(storage.get(PROGRESS_KEY), before.get(PROGRESS_KEY))
    assert.equal(storage.get(TRIM_KEY), before.get(TRIM_KEY))

    // Switch to account B: reset for the new epoch, then fail its identity lookup too.
    services.advanceAccountEpoch()
    assert.equal(services.usePlaylistProgress.getState().ready, false)
    assert.equal(services.useTrackTrim.getState().ready, false)
    assert.deepEqual(services.usePlaylistProgress.getState().entries, {})
    assert.deepEqual(services.useTrackTrim.getState().entries, {})
    window.dispatchEvent(new Event('bilimusic-account-changed'))
    assert.equal(calls.length, 4)
    calls[2].reject(new Error('database locked'))
    calls[3].reject(new Error('database locked'))
    await settle()

    const scopeB = services.usePlaylistProgress.getState().scope
    assert.notEqual(services.useTrackTrim.getState().scope, 'local')
    assert.notEqual(scopeB, scopeA)
    assert.deepEqual(services.usePlaylistProgress.getState().entries, {})
    assert.deepEqual(services.useTrackTrim.getState().entries, {})
    assert.equal(services.usePlaylistProgress.getState().entries['playlist:account-a'], undefined)
    assert.equal(services.getTrackTrim('a1'), undefined)
    assert.equal(storage.get(PROGRESS_KEY), before.get(PROGRESS_KEY))
    assert.equal(storage.get(TRIM_KEY), before.get(TRIM_KEY))

    // Account B's own unknown-identity writes remain isolated as well.
    services.recordPlaylistProgress('playlist:account-b', 'b1', 'BV1b1')
    services.saveTrackTrim('b1', 5, 9)
    assert.equal(services.usePlaylistProgress.getState().entries['playlist:account-b']?.trackId, 'b1')
    assert.equal(services.usePlaylistProgress.getState().entries['playlist:account-a'], undefined)
    assert.equal(services.getTrackTrim('b1')?.introSeconds, 5)
    assert.equal(services.getTrackTrim('a1'), undefined)
  })
})
