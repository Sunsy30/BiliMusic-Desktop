import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'

const state = {
  active: false,
  invokes: [],
  listeners: new Map(),
  pendingListen: [],
  pendingActivity: [],
  deferListen: false,
  deferActivity: false,
  playerListeners: new Set(),
  visualListeners: new Set(),
  timers: new Map(),
  nextTimer: 1,
  player: {
    session: 'session-1',
    current: {id: 'track-1', title: '测试歌曲'},
    status: 'playing',
    progressSeconds: 12,
    durationSeconds: 240,
    rate: 1,
    clock: undefined
  },
  selection: {
    revision: 4,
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
        digest: 'luna-digest',
        document: {schema: 1}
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
    conflicts: []
  }
}
const initialPlayer = {...state.player}
const initialSelection = {
  ...state.selection,
  entries: state.selection.entries.map(entry => ({...entry})),
  intents: {version: 1, regions: {}, devices: {}, global: {}}
}
globalThis.__r32Host = state
globalThis.window = {
  setInterval(callback, ms) {
    const id = state.nextTimer++
    state.timers.set(id, {callback, ms})
    return id
  },
  clearInterval(id) {
    state.timers.delete(id)
  }
}

const bundle = await build({
  stdin: {
    contents: `export {startPluginWindowHost} from './src/features/lyrics/pluginWindowHost'`,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  plugins: [
    {
      name: 'r32-host-mocks',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'core', namespace: 'r32host'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/event$/}, () => ({path: 'event', namespace: 'r32host'}))
        builder.onResolve({filter: /^\.\/lyricStageRuntime$/}, () => ({path: 'stage', namespace: 'r32host'}))
        builder.onResolve({filter: /^\.\.\/player\/playerShell$/}, () => ({path: 'shell', namespace: 'r32host'}))
        builder.onResolve({filter: /^\.\.\/player\/playerStore$/}, () => ({path: 'store', namespace: 'r32host'}))
        builder.onResolve({filter: /^\.\.\/visual\/host$/}, () => ({path: 'visual', namespace: 'r32host'}))
        builder.onLoad({filter: /.*/, namespace: 'r32host'}, args => {
          const code = {
            core: `export const isTauri=()=>true;export const invoke=(command,args)=>{const host=globalThis.__r32Host;host.invokes.push({command,args});if(command==='plugin_window_activity'){if(host.deferActivity)return new Promise((resolve,reject)=>host.pendingActivity.push({resolve,reject}));return Promise.resolve(host.active)}return Promise.resolve(null)};`,
            event: `export const listen=(name,callback)=>{const host=globalThis.__r32Host;const stop=()=>{if(host.listeners.get(name)===callback)host.listeners.delete(name)};if(host.deferListen){return new Promise(resolve=>host.pendingListen.push({name,callback,resolve:()=>{host.listeners.set(name,callback);resolve(stop)}}))}host.listeners.set(name,callback);return Promise.resolve(stop)};`,
            stage: `export const resolveLyricStage=snapshot=>({snapshot,revision:snapshot.revision,effects:[],reducedMotion:snapshot.reducedMotion,layout:'horizontal',pathAvailable:false,errors:[]});`,
            shell: `export const getPlayerReadonlyState=()=>globalThis.__r32Host.player;export const subscribePlayerReadonly=listener=>{const set=globalThis.__r32Host.playerListeners;set.add(listener);return()=>set.delete(listener)};`,
            store: `export const logicalPlaybackIdentity=()=>globalThis.__r32Host.player.session;export const playbackClock=()=>globalThis.__r32Host.player.clock ?? globalThis.__r32Host.player.progressSeconds;`,
            visual: `export const getVisualSelection=()=>globalThis.__r32Host.selection;export const subscribeVisualSelection=listener=>{const set=globalThis.__r32Host.visualListeners;set.add(listener);return()=>set.delete(listener)};`
          }[args.path]
          return {contents: code, loader: 'js'}
        })
      }
    }
  ],
  logLevel: 'silent'
})
const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
})()

const flush = async () => {
  for (let index = 0; index < 8; index++) await Promise.resolve()
}
const calls = command => state.invokes.filter(call => call.command === command)
const playerChanged = patch => {
  const previous = state.player
  state.player = {...previous, ...patch}
  for (const listener of [...state.playerListeners]) listener(state.player, previous)
}
const selectionChanged = snapshot => {
  state.selection = snapshot
  for (const listener of [...state.visualListeners]) listener(snapshot, {kind: 'commit', reason: 'preference'})
}

test.after(() => {
  delete globalThis.window
  delete globalThis.__r32Host
})

test.beforeEach(() => {
  state.active = false
  state.invokes.length = 0
  state.listeners.clear()
  state.pendingListen.length = 0
  state.pendingActivity.length = 0
  state.deferListen = false
  state.deferActivity = false
  state.playerListeners.clear()
  state.visualListeners.clear()
  state.timers.clear()
  state.nextTimer = 1
  state.player = {...initialPlayer}
  state.selection = {...initialSelection, entries: initialSelection.entries.map(entry => ({...entry})), intents: {version: 1, regions: {}, devices: {}, global: {}}}
})

test('host publisher sends sparse stage and clock anchors only while a plugin window is active', async () => {
  const stop = api.startPluginWindowHost()
  await flush()
  assert.equal(calls('plugin_window_activity').length, 1)
  assert.equal(calls('plugin_window_host_stage').length, 0)
  assert.equal(calls('plugin_window_host_clock').length, 0)
  assert.equal(state.timers.size, 0, 'no polling when no plugin window exists')

  await flush()
  const listener = state.listeners.get('plugin-window-activity')
  assert.ok(listener)
  listener({payload: true})
  await flush()
  const stages = calls('plugin_window_host_stage')
  const clocks = calls('plugin_window_host_clock')
  assert.equal(stages.length, 1)
  assert.equal(stages[0].args.stage.revision, 4)
  assert.deepEqual(
    stages[0].args.stage.entries.map(entry => entry.reference),
    ['luna.type/effects/bilingual-stagger']
  )
  assert.equal(clocks.length, 1)
  assert.equal(clocks[0].args.clock.id, 'track-1')
  assert.equal(clocks[0].args.clock.sequence, 1)
  assert.equal(clocks[0].args.clock.playing, true)
  assert.equal(state.timers.size, 1)
  assert.equal([...state.timers.values()][0].ms, 250)

  const tick = [...state.timers.values()][0].callback
  playerChanged({clock: 12.25})
  tick()
  await flush()
  assert.equal(calls('plugin_window_host_clock').length, 2)
  assert.equal(calls('plugin_window_host_clock')[1].args.clock.sequence, 2)
  assert.equal(calls('plugin_window_host_clock')[1].args.clock.position, 12.25)

  playerChanged({status: 'paused', progressSeconds: 12.5, clock: undefined})
  await flush()
  assert.equal(state.timers.size, 0, 'pausing stops periodic anchors')
  assert.equal(calls('plugin_window_host_clock').at(-1).args.clock.playing, false)

  selectionChanged({...state.selection, revision: 5})
  await flush()
  assert.equal(calls('plugin_window_host_stage').at(-1).args.stage.revision, 5)

  listener({payload: false})
  await flush()
  const beforeInactiveClock = calls('plugin_window_host_clock').length
  const beforeInactiveStage = calls('plugin_window_host_stage').length
  playerChanged({status: 'playing', progressSeconds: 30})
  selectionChanged({...state.selection, revision: 6})
  await flush()
  assert.equal(calls('plugin_window_host_clock').length, beforeInactiveClock)
  assert.equal(calls('plugin_window_host_stage').length, beforeInactiveStage)
  assert.equal(state.timers.size, 0)

  listener({payload: true})
  await flush()
  assert.equal(calls('plugin_window_host_stage').at(-1).args.stage.revision, 6)
  assert.equal(calls('plugin_window_host_clock').at(-1).args.clock.playing, true)
  assert.equal(state.timers.size, 1)

  stop()
  stop()
  assert.equal(state.playerListeners.size, 0)
  assert.equal(state.visualListeners.size, 0)
  assert.equal(state.listeners.size, 0)
  assert.equal(state.timers.size, 0)
})

test('a late initial activity query cannot deactivate an open window', async () => {
  state.deferActivity = true
  const stop = api.startPluginWindowHost()
  await flush()
  assert.equal(calls('plugin_window_activity').length, 1)
  assert.equal(state.pendingActivity.length, 1)
  const listener = state.listeners.get('plugin-window-activity')
  assert.ok(listener)

  listener({payload: true})
  await flush()
  assert.equal(state.timers.size, 1, 'opening starts the active clock')
  assert.equal(calls('plugin_window_host_stage').length, 1)
  assert.equal(calls('plugin_window_host_clock').length, 1)

  state.pendingActivity.shift().resolve(false)
  await flush()
  assert.equal(state.timers.size, 1, 'stale false must not stop the active clock')
  assert.equal(calls('plugin_window_host_clock').length, 1)
  const tick = [...state.timers.values()][0].callback
  playerChanged({clock: 12.25})
  tick()
  await flush()
  assert.equal(calls('plugin_window_host_clock').length, 2)
  assert.equal(calls('plugin_window_host_clock')[1].args.clock.position, 12.25)

  listener({payload: false})
  await flush()
  assert.equal(state.timers.size, 0)
  stop()
  assert.equal(state.listeners.size, 0)
  assert.equal(state.playerListeners.size, 0)
  assert.equal(state.visualListeners.size, 0)
})

test('a late initial activity query cannot activate a closed window', async () => {
  state.deferActivity = true
  const stop = api.startPluginWindowHost()
  await flush()
  const initial = state.pendingActivity.shift()
  const listener = state.listeners.get('plugin-window-activity')
  assert.ok(initial)
  assert.ok(listener)

  listener({payload: false})
  await flush()
  initial.resolve(true)
  await flush()
  assert.equal(state.timers.size, 0, 'stale true must not start a closed window clock')
  assert.equal(calls('plugin_window_host_stage').length, 0)
  assert.equal(calls('plugin_window_host_clock').length, 0)
  playerChanged({clock: 12.25})
  selectionChanged({...state.selection, revision: 5})
  await flush()
  assert.equal(calls('plugin_window_host_stage').length, 0)
  assert.equal(calls('plugin_window_host_clock').length, 0)
  stop()
})

test('late listener and query callbacks after destroy do not leak or publish', async () => {
  state.deferListen = true
  const stop = api.startPluginWindowHost()
  await flush()
  assert.equal(state.listeners.size, 0)
  assert.equal(calls('plugin_window_activity').length, 0, 'initial query waits until the listener is ready')
  stop()
  assert.equal(state.pendingListen.length, 1)
  state.pendingListen.shift().resolve()
  await flush()
  assert.equal(state.listeners.size, 0, 'late listener registration is released immediately')
  assert.equal(calls('plugin_window_activity').length, 0)
  assert.equal(state.timers.size, 0)

  state.deferListen = false
  state.deferActivity = true
  const second = api.startPluginWindowHost()
  await flush()
  assert.equal(state.listeners.size, 1)
  assert.equal(state.pendingActivity.length, 1)
  second()
  assert.equal(state.listeners.size, 0)
  assert.equal(state.playerListeners.size, 0)
  assert.equal(state.visualListeners.size, 0)
  state.pendingActivity.shift().resolve(true)
  await flush()
  assert.equal(state.timers.size, 0)
  assert.equal(calls('plugin_window_host_stage').length, 0)
  assert.equal(calls('plugin_window_host_clock').length, 0)
})

test('restarting the host controller keeps clock anchors ahead of the old sequence', async () => {
  const first = api.startPluginWindowHost()
  await flush()
  state.listeners.get('plugin-window-activity')?.({payload: true})
  await flush()
  assert.equal(calls('plugin_window_host_clock').length, 1)
  assert.equal(calls('plugin_window_host_clock')[0].args.clock.sequence, 1)
  first()
  assert.equal(state.listeners.size, 0)

  state.invokes.length = 0
  const second = api.startPluginWindowHost()
  await flush()
  const listener = state.listeners.get('plugin-window-activity')
  assert.ok(listener)
  listener({payload: true})
  await flush()
  assert.equal(calls('plugin_window_host_clock').length, 1)
  assert.equal(calls('plugin_window_host_clock')[0].args.clock.sequence, 2, 'new controller is not blocked by the old watermark')

  listener({payload: false})
  await flush()
  second()
  assert.equal(state.listeners.size, 0)
  assert.equal(state.timers.size, 0)
})
