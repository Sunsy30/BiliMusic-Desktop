import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createRequire} from 'node:module'
import {build} from 'esbuild'

async function buildPlayer(platform) {
  const boundary = {
    name: `${platform}-boundary`,
    setup(builder) {
      builder.onResolve({filter: /services\/contentVisibility$/}, () => ({path: 'visibility', namespace: 'timeline-player'}))
      builder.onLoad({filter: /.*/, namespace: 'timeline-player'}, ({path}) => {
        if (path === 'visibility') return {contents: `import {create} from 'zustand'; export const useContentVisibility=create(()=>({session:'test-session',rules:[]})); export const ensureVisibility=async()=>{};`}
        if (path === 'platform') {
          return {
            contents: platform === 'ios' ? 'export const isAndroid = false; export const isMobile = true; export const isIOS = true; export const isOHOS = false' : 'export const isAndroid = false; export const isMobile = false; export const isIOS = false; export const isOHOS = false'
          }
        }
        if (path === 'api') {
          return {
            contents: `
      export const inDesktopShell = true;
      export const preparePlayedTrack = async t => t; export const recordPlayedTrack = async t => t;
      export const getVideoParts = async () => ({ parts: [] });
      export const getTrackPlaybackUrl = t => globalThis.timelinePlayer.resolve(t);
      export const configureLoudnessMode = async () => ({gainDb: 0});
      export const getTrackPlaybackPlan = (t,r) => globalThis.timelinePlayer.plan ? globalThis.timelinePlayer.plan(t,r) : getTrackPlaybackUrl(t).then(url => ({url}));
    `
          }
        }
        if (path === './iosAudio' || path === 'iosAudio') {
          return {
            contents: `
      export const syncIOSQueue = async () => {};
      export const playIOSAudio = async (...args) => globalThis.timelinePlayer.plays.push(args);
      export const iosListenerAge = () => 0;
      export const restartIOSAudioObservation = async () => {};
    `
          }
        }
        if (path === 'mobileAudio' || path === './mobileAudio') {
          return {
            contents: `
      export const setMobileCollection = async () => {};
      export const observeMobileAudio = cb => { globalThis.timelinePlayer.event = state => { globalThis.timelinePlayer.state = state; cb(state) }; return Promise.resolve() };
      export const snapshotMobileAudio = async () => globalThis.timelinePlayer.state || ({});
      export const mobilePlaybackClock = () => 0;
      export const controlMobileAudio = async (...args) => { globalThis.timelinePlayer.controls.push(args); };
      export const prepareMobileAudio = async t => { globalThis.timelinePlayer.controls.push(['prepare', t.id]); };
      export const playMobileAudio = async (...args) => { globalThis.timelinePlayer.plays.push(args); };
    `
          }
        }
        return undefined
      })
      builder.onResolve({filter: /services\/desktopApi$/}, () => ({path: 'api', namespace: 'timeline-player'}))
      if (platform === 'ios') {
        builder.onResolve({filter: /services\/platform$/}, () => ({path: 'platform', namespace: 'timeline-player'}))
        builder.onResolve({filter: /^\.\/(mobileAudio|iosAudio)$/}, args => ({path: args.path.replace('./', ''), namespace: 'timeline-player'}))
      }
      builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri', namespace: 'timeline-player'}))
      builder.onLoad({filter: /^tauri$/, namespace: 'timeline-player'}, () => ({contents: `export const isTauri = () => false; export const invoke = async () => undefined; export const addPluginListener = async () => ({unregister: async () => {}}); export class Channel { onmessage = null }`}))
    }
  }
  const output = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export {usePlayerStore, resetPlayerForAccount, entryPlayer} from './src/features/player/playerStore'
        export {setOperationTimelineEnabled, localOperationTimeline, clearOperationTimelines, operationTimelineEnabled} from './src/services/operationTimeline'
        export {accountEpoch} from './src/services/accountScope'
      `
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    external: ['zustand', 'zustand/middleware'],
    define: {'import.meta.env.DEV': 'true'},
    plugins: [boundary]
  })
  return output.outputFiles[0].text
}

const desktopCode = await buildPlayer('desktop')
const iosCode = await buildPlayer('ios')

function deferred() {
  let resolve
  const promise = new Promise(_resolve => {
    resolve = _resolve
  })
  return {promise, resolve}
}

function setupDesktop() {
  const audio = []
  globalThis.window = {addEventListener() {}, dispatchEvent() {}}
  globalThis.localStorage = {getItem: () => null, setItem() {}, removeItem() {}}
  globalThis.Audio = class {
    src = ''
    currentTime = 0
    volume = 1
    callbacks = {}
    handlers = new Map()
    readyState = 3
    seeking = false
    paused = true
    plays = 0
    get duration() {
      return 120
    }
    constructor() {
      audio.push(this)
    }
    addEventListener(name, callback) {
      if (!this.handlers.has(name)) this.handlers.set(name, new Set())
      this.handlers.get(name).add(callback)
      this.callbacks[name] = () => {
        for (const fn of [...this.handlers.get(name)]) fn()
      }
    }
    removeEventListener(name, callback) {
      this.handlers.get(name)?.delete(callback)
    }
    pause() {
      this.paused = true
      this.callbacks.pause?.()
    }
    load() {}
    removeAttribute() {
      this.src = ''
    }
    async play() {
      this.paused = false
      this.plays++
      this.callbacks.playing?.()
    }
  }
  globalThis.timelinePlayer = {resolve: async t => `local://${t.id}`, plan: undefined}
  const module = {exports: {}}
  new Function('require', 'module', 'exports', desktopCode)(createRequire(import.meta.url), module, module.exports)
  return {module: module.exports, store: module.exports.usePlayerStore, audio}
}

function setupIos() {
  globalThis.window = {
    addEventListener() {},
    dispatchEvent() {},
    setInterval() {
      return 0
    }
  }
  globalThis.document = {addEventListener() {}}
  globalThis.localStorage = {getItem: () => null, setItem() {}, removeItem() {}}
  globalThis.Audio = class {
    constructor() {
      throw new Error('iOS must not create WebView audio')
    }
  }
  globalThis.timelinePlayer = {plays: [], controls: [], resolve: async t => `http://127.0.0.1:1234/token/${t.id}`}
  const module = {exports: {}}
  new Function('require', 'module', 'exports', iosCode)(createRequire(import.meta.url), module, module.exports)
  return {module: module.exports, store: module.exports.usePlayerStore}
}

const track = id => ({id, title: `song ${id}`, artist: '歌手', durationSeconds: 120, source: {provider: 'bilibili', bvid: 'BV123', cid: Number(id), page: 1}})

test('desktop progress only records against the verified current play request and track session', async () => {
  const {module, store, audio} = setupDesktop()
  assert.equal(module.setOperationTimelineEnabled(true), true)
  module.clearOperationTimelines()
  const gates = new Map()
  globalThis.timelinePlayer.plan = async item => {
    const gate = gates.get(item.id)
    return gate ? gate.promise : {url: `local://${item.id}`}
  }
  const gateA = deferred()
  gates.set('a', gateA)
  const playA = store.getState().play(track('a'))
  const playB = store.getState().play(track('b'))
  await playB
  assert.equal(store.getState().current.id, 'b')
  assert.equal(audio[0].plays, 1)
  gateA.resolve({url: 'local://a'})
  await playA
  assert.equal(store.getState().current.id, 'b')
  const snapshots = module.localOperationTimeline()
  assert.equal(snapshots.length, 2)
  const [current, cancelled] = snapshots
  assert.ok(current.events.some(event => event.event === 'state' && event.outcome === 'succeeded'))
  assert.ok(current.events.some(event => event.event === 'playback-progress' && event.unit === 'ms'))
  assert.equal(
    cancelled.events.some(event => event.event === 'state' && event.outcome === 'succeeded'),
    false
  )
  assert.equal(
    cancelled.events.some(event => event.event === 'playback-progress'),
    false
  )
  assert.ok(cancelled.events.some(event => event.event === 'cancel' && event.outcome === 'cancelled'))
  assert.equal(cancelled.finished, true)
  assert.equal(
    module.localOperationTimeline(cancelled.id)[0].events.some(event => event.event === 'progress'),
    false
  )
})

test('desktop same-track concurrent play keeps progress on the winning request only', async () => {
  const {module, store, audio} = setupDesktop()
  assert.equal(module.setOperationTimelineEnabled(true), true)
  module.clearOperationTimelines()
  const gate = deferred()
  const entered = deferred()
  let first = true
  globalThis.timelinePlayer.plan = async () => {
    if (first) {
      first = false
      entered.resolve()
      return gate.promise
    }
    return {url: 'local://a2'}
  }
  const playFirst = store.getState().play(track('a'))
  await entered.promise
  const playSecond = store.getState().play(track('a'))
  await playSecond
  assert.equal(audio[0].plays, 1)
  gate.resolve({url: 'local://a1'})
  await playFirst
  const [current, cancelled] = module.localOperationTimeline()
  assert.ok(current.events.some(event => event.event === 'state' && event.outcome === 'succeeded'))
  assert.ok(current.events.some(event => event.event === 'playback-progress'))
  assert.equal(
    cancelled.events.some(event => event.event === 'state' && event.outcome === 'succeeded'),
    false
  )
  assert.equal(
    cancelled.events.some(event => event.event === 'playback-progress'),
    false
  )
  assert.ok(cancelled.events.some(event => event.event === 'cancel'))
})

test('mobile progress requires matching diagnostic and native session, not just the same track id', async () => {
  const {module, store} = setupIos()
  assert.equal(module.setOperationTimelineEnabled(true), true)
  module.clearOperationTimelines()
  const song = track('1')
  await store.getState().playFromList([song], '1')
  assert.equal(globalThis.timelinePlayer.plays.length, 1)
  const firstPlay = globalThis.timelinePlayer.plays[0]
  const diagnosticId = firstPlay[11]
  assert.equal(typeof diagnosticId, 'string')
  const firstTimeline = module.localOperationTimeline()[0]
  assert.ok(firstTimeline.events.some(event => event.event === 'state' && event.outcome === 'succeeded'))
  globalThis.timelinePlayer.event({id: '1', status: 'playing', position: 5, duration: 120, stopped: false, diagnosticId, engineInstanceId: 'engine', sessionId: 's1'})
  const withProgress = module.localOperationTimeline(firstTimeline.id)[0]
  assert.ok(withProgress.events.some(event => event.event === 'playback-progress' && event.value === 5000))
  const before = withProgress.events.filter(event => event.event === 'playback-progress').length
  globalThis.timelinePlayer.event({id: '1', status: 'playing', position: 99, duration: 120, stopped: false, diagnosticId, engineInstanceId: 'engine', sessionId: 's2'})
  assert.equal(module.localOperationTimeline(firstTimeline.id)[0].events.filter(event => event.event === 'playback-progress').length, before)
  globalThis.timelinePlayer.event({id: '1', status: 'playing', position: 77, duration: 120, stopped: false, diagnosticId: 'old-diagnostic', engineInstanceId: 'engine', sessionId: 's1'})
  assert.equal(module.localOperationTimeline(firstTimeline.id)[0].events.filter(event => event.event === 'playback-progress').length, before)

  await store.getState().playFromList([track('2')], '2')
  await store.getState().playFromList([song], '1')
  const secondPlay = globalThis.timelinePlayer.plays.at(-1)
  const secondDiagnostic = secondPlay[11]
  assert.notEqual(secondDiagnostic, diagnosticId)
  const secondTimeline = module.localOperationTimeline()[0]
  assert.ok(secondTimeline.id !== firstTimeline.id)
  globalThis.timelinePlayer.event({id: '1', status: 'playing', position: 88, duration: 120, stopped: false, diagnosticId, engineInstanceId: 'engine', sessionId: 's1'})
  assert.equal(
    module.localOperationTimeline(secondTimeline.id)[0].events.some(event => event.event === 'playback-progress' && event.value === 88000),
    false
  )
  globalThis.timelinePlayer.event({id: '1', status: 'playing', position: 12, duration: 120, stopped: false, diagnosticId: secondDiagnostic, engineInstanceId: 'engine', sessionId: 's3'})
  assert.ok(module.localOperationTimeline(secondTimeline.id)[0].events.some(event => event.event === 'playback-progress' && event.value === 12000))

  await module.resetPlayerForAccount()
  assert.deepEqual(module.localOperationTimeline(), [])
  globalThis.timelinePlayer.event({id: '1', status: 'playing', position: 33, duration: 120, stopped: false, diagnosticId: secondDiagnostic, engineInstanceId: 'engine', sessionId: 's3'})
  assert.deepEqual(module.localOperationTimeline(), [])
})
