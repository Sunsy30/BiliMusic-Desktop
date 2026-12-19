import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const stubs = {
  '@tauri-apps/api/core': 'export const isTauri = () => false; export const invoke = async () => null',
  '../../services/desktopApi': 'export const listPlaylists = null; export const commandErrorMessage = e => String(e?.message || e); export const searchLyrics = async () => ({candidates: []})',
  './host': 'export const dispatchProviderExtension = async () => []; export const providerExpectedRegistration = () => undefined; export const useDesktopExtensions = {getState: () => ({extensions: []}), subscribe: () => () => {}}; export const contentProviders = {}',
  './music': 'export const queueNextFromWorkspace = () => null; export const musicHandlers = {}',
  './library': 'export const libraryHandlers = {}; export const playlistInfo = null; export const pluginPlaylistTracks = null'
}
const bundle = await build({
  stdin: {
    contents: "export {createApplicationHandlers} from './workspace'; export {PluginSession} from './context'",
    resolveDir: 'src/features/plugins'
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'r25-route-mocks',
      setup(builder) {
        builder.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'r25'} : null))
        builder.onLoad({filter: /.*/, namespace: 'r25'}, ({path}) => ({loader: 'js', contents: stubs[path]}))
      }
    }
  ]
})
const route = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
})()

function manifest(id, provider) {
  return {
    format: 'bmplugin/1',
    id,
    version: '1.0.0',
    hostApiVersion: 2,
    minAppVersion: '0.6.0',
    entry: 'main.js',
    platforms: ['macos'],
    permissions: [],
    contributes: {providers: [{id: 'echo', contract: 'r25.echo', version: 1, title: provider}]}
  }
}
function gate() {
  let finish
  const promise = new Promise(resolve => (finish = resolve))
  return {promise, resolve: finish}
}

test('two independent command starts pass real workspace permission and provider routes concurrently', async () => {
  const alpha = {manifest: manifest('author.alpha', 'Alpha'), digest: 'a'.repeat(64), grants: [{name: 'extensions.provide', scope: {contracts: ['r25.echo']}}]}
  const beta = {manifest: manifest('author.beta', 'Beta'), digest: 'b'.repeat(64), grants: [{name: 'extensions.provide', scope: {contracts: ['r25.echo']}}]}
  const installed = [alpha, beta]
  const calls = []
  const handlers = route.createApplicationHandlers({
    broadcast: () => {},
    contentProviders: {},
    installed: () => installed,
    isInstalled: id => installed.some(item => item.manifest.id === id),
    sessionInstance: id => `${id}-instance`,
    run: (target, kind, payload, request, context) => {
      const pending = gate()
      calls.push({target, kind, payload, request, context, pending})
      return pending.promise
    }
  })
  const callerAlpha = new route.PluginSession('alpha-instance', manifest('author.alpha', 'Alpha'), [{name: 'extensions.call', scope: {contracts: ['r25.echo'], providers: ['author.beta']}}])
  const callerBeta = new route.PluginSession('beta-instance', manifest('author.beta', 'Beta'), [{name: 'extensions.call', scope: {contracts: ['r25.echo'], providers: ['author.alpha']}}])
  const payload = target => ({args: [{provider: target, contract: 'r25.echo', version: 1, id: 'echo', method: 'echo', input: {}}]})
  const meta = (request, context = {}) => ({request, signal: new AbortController().signal, context})
  const first = handlers['extensions.call'](callerAlpha, {...meta('command-a'), ...payload('author.beta')})
  const second = handlers['extensions.call'](callerBeta, {...meta('command-b'), ...payload('author.alpha')})
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map(call => call.target).sort(), ['author.alpha', 'author.beta'])
  assert.equal(calls[0].context.callerInstance, 'alpha-instance')
  assert.equal(calls[1].context.callerInstance, 'beta-instance')
  calls[0].pending.resolve(42)
  calls[1].pending.resolve(42)
  assert.equal(await first, 42)
  assert.equal(await second, 42)
  // Provider callbacks stay non-reentrant and self calls still conflict.
  await assert.rejects(handlers['extensions.call'](callerAlpha, {...meta('nested', {fromExtension: 'author.beta'}), ...payload('author.beta')}), {code: 'conflict'})
  await assert.rejects(handlers['extensions.call'](new route.PluginSession('alpha-instance', manifest('author.alpha', 'Alpha'), [{name: 'extensions.call', scope: {contracts: ['r25.echo'], providers: ['author.alpha']}}]), {...meta('self'), ...payload('author.alpha')}), {code: 'conflict'})
})
