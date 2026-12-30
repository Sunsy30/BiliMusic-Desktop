import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createContext, runInContext} from 'node:vm'
import {readFile} from 'node:fs/promises'
import {loadConfigFromFile} from 'vite'

const bundle = async path => (await build({entryPoints: [path], bundle: true, write: false, platform: 'browser', format: 'cjs', banner: {js: '"use strict";'}})).outputFiles[0].text
const compatibility = await bundle('src/shared/runtimeCompatibility.ts')
const queue = await bundle('src/features/player/queueGroups.ts')
const pageMotion = await bundle('src/shared/pageMotion.ts')
const slides = await bundle('src/shared/slideNavigation.ts')
const uuids = await bundle('src/shared/randomUuid.ts')
const legacy = () => {
  const context = createContext({module: {exports: {}}})
  runInContext('delete Array.prototype.at; delete String.prototype.at; delete Object.hasOwn', context)
  return context
}
const tracks = `[{id:'one',resolveParts:true,source:{provider:'bilibili',bvid:'BV1'}},{id:'two',source:{provider:'bilibili',bvid:'BV1'}}]`

test('old WebKit reproduces the playback queue exception, including a restored hidden queue', () => {
  const context = legacy()
  runInContext(queue, context)
  runInContext('globalThis.presentQueue=module.exports.presentQueue', context)
  assert.throws(() => runInContext(`presentQueue(${tracks},'season')`, context), /at is not a function/)
  runInContext(compatibility, context)
  for (let restore = 0; restore < 2; restore++) {
    assert.equal(runInContext(`presentQueue(${tracks},'season').groups[0].tracks.length`, context), 2)
  }
})
test('legacy WebViews can open a linked favorite containing a quoted song title', async () => {
  const context = legacy()
  runInContext(compatibility, context)
  runInContext(await bundle('src/domain/videoMetadata.ts'), context)
  const tracks = runInContext(`['普通标题', '【音乐分享】【测试歌手】《回归样曲》', '录音室《回归样曲》'].map((title, i) => module.exports.catalogVideoTrack({bvid:'BV' + i, cid:0, title}))`, context)
  assert.equal(tracks.length, 3)
  assert.equal(tracks[1].videoTitle, '【音乐分享】【测试歌手】《回归样曲》')
  assert.equal(tracks[2].title, '回归样曲')
})

test('fallbacks preserve relative indexing and safe own-property detection', () => {
  const context = legacy()
  runInContext(compatibility, context)
  for (const expression of [
    '[1,2,3].at(-1)===3',
    '[1,2,3].at(-2)===2',
    '[1,2,3].at(1.9)===2',
    '[1,2,3].at(-1.9)===3',
    '[1,2].at(-3)===undefined',
    '[].at(-1)===undefined',
    '[1].at(Infinity)===undefined',
    '[1].at(-Infinity)===undefined',
    '[1].at(NaN)===1',
    'Array.prototype.at.call({0:"x",length:1},-1)==="x"',
    'Array.prototype.at.call("abc",-1)==="c"',
    '!Object.keys([]).includes("at")',
    'Object.hasOwn({x:1},"x")',
    '!Object.hasOwn({},"toString")',
    'Object.hasOwn(Object.assign(Object.create(null),{x:1}),"x")',
    'Object.hasOwn({hasOwnProperty:null,x:1},"x")'
  ])
    assert.equal(runInContext(expression, context), true, expression)
  for (const expression of ['Array.prototype.at.call(null,0)', 'Object.hasOwn(null,"x")', '[1].at(1n)']) assert.throws(() => runInContext(expression, context), /TypeError|Cannot|requires|BigInt/)
})
test('modern engines retain their native APIs and both entries initialize compatibility first', async () => {
  const context = createContext({module: {exports: {}}})
  runInContext('globalThis.originalAt=Array.prototype.at;globalThis.originalOwn=Object.hasOwn', context)
  runInContext(compatibility, context)
  assert.equal(runInContext('originalAt===Array.prototype.at && originalOwn===Object.hasOwn', context), true)
  for (const path of ['src/main.tsx', 'src/large-screen/main.tsx']) assert.match(await readFile(path, 'utf8'), /^import ['"].*runtimeCompatibility['"]/)
})

test('the car entry installs APIs missing from WebView 66 before route and library code runs', async () => {
  const entry = await readFile('src/large-screen/main.tsx', 'utf8')
  const imports = entry.match(/^import ['"]core-js\/[^'"]+['"]$/gm) || []
  const {outputFiles} = await build({
    stdin: {contents: imports.join('\n'), resolveDir: process.cwd()},
    bundle: true,
    write: false,
    target: 'chrome66'
  })
  const context = createContext({setTimeout})
  runInContext(
    `
    delete this.globalThis
    delete this.queueMicrotask
    delete Array.prototype.flat
    delete Array.prototype.flatMap
    delete Object.fromEntries
    delete Promise.allSettled
    delete Promise.prototype.finally
    delete String.prototype.matchAll
  `,
    context
  )
  runInContext(outputFiles[0].text, context)
  assert.equal(runInContext('globalThis === this && typeof queueMicrotask === "function"', context), true)
  assert.equal(runInContext('[1,2].flatMap(n => [n,n]).join() === "1,1,2,2" && [[3]].flat()[0] === 3', context), true)
  assert.equal(runInContext('Object.fromEntries([["a",1]]).a === 1 && [..."aa".matchAll(/a/g)].length === 2', context), true)
  assert.equal(await runInContext('Promise.allSettled([Promise.resolve(1)]).then(([result]) => result.value).finally(() => {})', context), 1)
})

test('older car WebViews switch routes without the Animation.finished promise', () => {
  const listeners = new Set()
  const preference = {
    matches: false,
    addEventListener: (_, listener) => listeners.add(listener),
    removeEventListener: (_, listener) => listeners.delete(listener)
  }
  const context = createContext({module: {exports: {}}, window: {matchMedia: () => preference}})
  runInContext(pageMotion, context)
  const {animatePage, stopPageMotion} = context.module.exports
  const element = {
    animate: () => ({
      finish() {
        this.onfinish()
      },
      cancel() {
        this.oncancel()
      }
    })
  }
  const first = animatePage(element, 'forward', false)
  assert.equal(listeners.size, 1)
  const second = animatePage(element, 'back', false)
  assert.notEqual(first, second)
  assert.equal(listeners.size, 1)
  stopPageMotion(element)
  assert.equal(listeners.size, 0)
  const third = animatePage(element, 'forward', false)
  third.finish()
  assert.equal(listeners.size, 0)
})

const {
  outputFiles: [mediaQueryHooks]
} = await build({
  stdin: {
    contents: `
      export { useCompactLayout } from './src/shared/useCompactLayout'
      export { usePanelPresence } from './src/shared/usePanelPresence'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  target: 'chrome66',
  plugins: [
    {
      name: 'compatibility-hook-fixtures',
      setup(builder) {
        builder.onResolve({filter: /^(react|\.\.\/services\/platform)$/}, args => ({path: args.path, namespace: 'fixtures'}))
        builder.onLoad({filter: /.*/, namespace: 'fixtures'}, args => ({
          contents:
            args.path === 'react' ? 'export const useLayoutEffect = effect => captureEffect(effect); export const useEffect = useLayoutEffect; export const useState = initial => [retainedState ?? (typeof initial === "function" ? initial() : initial), captureState];' : 'export const isLargeScreen = largeEdition;'
        }))
      }
    }
  ]
})

test('shared responsive and presence hooks mount and clean up with both media query listener APIs', () => {
  for (const modern of [false, true]) {
    for (const largeEdition of [false, true]) {
      const effects = [],
        states = [],
        active = new Set(),
        timers = new Set(),
        queries = []
      const add = listener => active.add(listener)
      const remove = listener => assert.ok(active.delete(listener))
      const query = {
        matches: false,
        ...(modern
          ? {
              addEventListener(event, listener) {
                assert.equal(event, 'change')
                add(listener)
              },
              removeEventListener(event, listener) {
                assert.equal(event, 'change')
                remove(listener)
              }
            }
          : {addListener: add, removeListener: remove})
      }
      const context = createContext({
        module: {exports: {}},
        largeEdition,
        retainedState: undefined,
        captureEffect: effect => effects.push(effect),
        captureState: value => states.push(value),
        window: {
          matchMedia(media) {
            queries.push(media)
            return query
          },
          setTimeout(fn) {
            timers.add(fn)
            return fn
          },
          clearTimeout(fn) {
            timers.delete(fn)
          }
        }
      })
      runInContext(mediaQueryHooks.text, context)
      const {useCompactLayout, usePanelPresence} = context.module.exports
      assert.equal(useCompactLayout(), false)
      assert.equal(usePanelPresence(false, 150), false)
      // A never-opened menu owns no timer or listener. Model a retained exit separately.
      effects.pop()()
      assert.equal(timers.size, 0)
      assert.equal(active.size, 0)
      context.retainedState = true
      assert.equal(usePanelPresence(false, 150), true)
      for (let mount = 0; mount < 2; mount++) {
        query.matches = false
        const cleanup = effects.map(effect => effect())
        assert.equal(active.size, largeEdition ? 1 : 2)
        assert.equal(timers.size, 1)
        query.matches = true
        for (const listener of active) listener()
        assert.equal(states.at(-1), false)
        if (!largeEdition) assert.equal(states.at(-2), true)
        for (const stop of cleanup) stop?.()
        assert.equal(active.size, 0)
        assert.equal(timers.size, 0)
      }
      assert.equal(queries.includes('(max-width: 960px)'), !largeEdition)
    }
  }
})

test('a slide without a completion promise commits and releases both frames', () => {
  const calls = []
  const context = createContext({
    module: {exports: {}},
    window: {matchMedia: () => ({matches: false})}
  })
  runInContext(slides, context)
  const element = name => ({animate: () => ({cancel: () => calls.push(name)})})
  assert.equal(
    context.module.exports.slideNavigation(element('panel'), 0, 100, 200, () => calls.push('commit'), {element: element('indicator'), from: 0, to: 100}),
    undefined
  )
  assert.deepEqual(calls, ['commit', 'indicator', 'panel'])
})

test('secure IDs preserve native UUIDs and use UUID v4 bits with legacy Web Crypto', () => {
  const native = {
    randomUUID() {
      assert.equal(this, native)
      return 'native-id'
    },
    getRandomValues() {
      assert.fail('The native UUID path should be preferred')
    }
  }
  const context = createContext({module: {exports: {}}, crypto: native})
  runInContext(uuids, context)
  const {randomUuid, requireRandomUuid} = context.module.exports
  assert.equal(requireRandomUuid(), 'native-id')
  context.crypto = {getRandomValues: bytes => bytes.fill(255)}
  assert.equal(requireRandomUuid(), 'ffffffff-ffff-4fff-bfff-ffffffffffff')
  delete context.crypto
  assert.equal(randomUuid(), undefined)
  assert.throws(requireRandomUuid, /无法生成安全标识/)
})

test('desktop statistics use secure fallback session IDs and skip initialization if Web Crypto is unavailable', async () => {
  const {
    outputFiles: [source]
  } = await build({
    entryPoints: ['src/features/player/listeningStatistics.ts'],
    bundle: true,
    write: false,
    format: 'cjs',
    plugins: [
      {
        name: 'statistics-fixtures',
        setup(builder) {
          const fixtures = new Map([
            ['@tauri-apps/api/core', 'export const invoke = nativeCommand'],
            ['../../services/platform', 'export const isMobile = false'],
            ['../../services/desktopApi', 'export const inDesktopShell = true'],
            ['./playerStore', 'export const usePlayerStore = player; export const playbackClock = clock']
          ])
          builder.onResolve({filter: /^(?:@tauri-apps\/api\/core|\.\.\/\.\.\/services\/(?:platform|desktopApi)|\.\/playerStore)$/}, args => ({path: args.path, namespace: 'statistics-fixtures'}))
          builder.onLoad({filter: /.*/, namespace: 'statistics-fixtures'}, args => ({contents: fixtures.get(args.path)}))
        }
      }
    ]
  })
  let now = 0,
    position = 0,
    seed = 0,
    listener
  const handlers = new Map(),
    records = []
  const track = id => ({status: 'playing', current: {id}, rate: 1})
  const context = createContext({
    module: {exports: {}},
    crypto: {getRandomValues: bytes => bytes.fill(++seed)},
    performance: {now: () => now},
    window: {setInterval() {}, addEventListener: (event, callback) => handlers.set(event, callback)},
    clock: () => position,
    nativeCommand: async (command, body) => {
      if (command === 'account_session') return 'test-account'
      assert.equal(command, 'listening_record')
      records.push(body)
    },
    player: {
      getState: () => track('A'),
      subscribe: callback => {
        listener = callback
      }
    }
  })
  runInContext(source.text, context)
  const {startListeningStatistics} = context.module.exports
  startListeningStatistics()
  await new Promise(setImmediate)
  now = 2_000
  position = 2
  listener(track('B'))
  now = 4_000
  position = 4
  handlers.get('pagehide')()
  assert.deepEqual(
    records.map(record => [record.trackId, record.seconds]),
    [
      ['A', 2],
      ['B', 2]
    ]
  )
  assert.notEqual(records[0].sessionId, records[1].sessionId)
  assert.match(records[0].sessionId, /^01010101-0101-4/)
  delete context.crypto
  handlers.clear()
  startListeningStatistics()
  assert.equal(handlers.size, 0)
})

test('only a standard Android build gates its module before old WebViews can load it', async () => {
  const before = process.env.TAURI_ENV_PLATFORM
  const config = async (platform, mode) => {
    process.env.TAURI_ENV_PLATFORM = platform
    return (await loadConfigFromFile({command: 'build', mode}, undefined, undefined, 'silent', undefined, 'runner')).config
  }
  const plugin = config => config.plugins.find(plugin => plugin.name === 'bilimusic-android-webview-preflight')
  try {
    const windows = await config('windows', 'production')
    assert.equal(windows.build.target, 'chrome105')
    assert.equal(plugin(windows), undefined)
    const car = await config('android', 'large-screen')
    assert.equal(car.build.target, 'chrome66')
    assert.equal(plugin(car), undefined)
    const armv7Car = await config('androideabi', 'large-screen')
    assert.equal(armv7Car.build.target, 'chrome66')
    assert.equal(plugin(armv7Car), undefined)
    const armv7Phone = await config('androideabi', 'production')
    assert.equal(armv7Phone.build.target, 'chrome91')
    assert.ok(plugin(armv7Phone))
    const android = await config('android', 'production')
    assert.equal(android.build.target, 'chrome91')
    const gate = plugin(android).transformIndexHtml
    const html = gate.handler('<script type="module" crossorigin src="/assets/app.js"></script><link rel="modulepreload" crossorigin href="/assets/dependency.js">')
    const entry = html.match(/<meta name="bilimusic-android-entry" content="([^"]+)">/)
    assert.ok(entry)
    assert.doesNotMatch(html, /<script|modulepreload/)

    const boot = await readFile('public/boot.js', 'utf8')
    for (const [gated, engine, supported] of [
      [true, 'Chrome/90.0.4430.91', false],
      [true, 'Chrome/91.0.4472.114', true],
      [true, 'Chrome/134.0.6998.39', true],
      [true, 'Version/4.0', false],
      [false, 'Chrome/66.0.3359.158', false]
    ]) {
      const scripts = [],
        notices = [],
        warning = {hidden: true}
      let ready
      const document = {
        addEventListener(event, listener) {
          assert.equal(event, 'DOMContentLoaded')
          ready = listener
        },
        querySelector: () => (gated ? {content: entry[1]} : null),
        createElement: () => ({}),
        head: {appendChild: script => scripts.push(script)},
        getElementById(id) {
          return id === 'app-bootstrap' ? {removeAttribute() {}, setAttribute: name => notices.push(name)} : warning
        }
      }
      const navigator = {userAgent: `Mozilla/5.0 (Linux; Android 10; wv) ${engine} Mobile Safari/537.36`}
      runInContext(boot, createContext({document, navigator}))
      assert.equal(scripts.length, 0)
      ready()
      assert.deepEqual(scripts, gated && supported ? [{type: 'module', crossOrigin: 'anonymous', src: '/assets/app.js'}] : [])
      assert.deepEqual(notices, gated && !supported ? ['data-webview-upgrade'] : [])
      assert.equal(warning.hidden, !gated || supported)
    }
  } finally {
    if (before === undefined) delete process.env.TAURI_ENV_PLATFORM
    else process.env.TAURI_ENV_PLATFORM = before
  }
})

test('BUG-4 & R-BUG-1: runtimeCompatibility installs replaceChildren and queueMicrotask and stageBackPreview works without replaceChildren', async () => {
  const {JSDOM} = await import('jsdom')
  const dom = new JSDOM('<main><p>alpha</p></main><aside><span>stale</span></aside>')
  const {window} = dom
  try {
    const context = createContext({
      module: {exports: {}},
      setTimeout,
      Element: window.Element,
      Document: window.Document,
      DocumentFragment: window.DocumentFragment,
      Node: window.Node,
      document: window.document,
      window
    })
    delete window.Element.prototype.replaceChildren
    delete window.Document.prototype.replaceChildren
    delete window.DocumentFragment.prototype.replaceChildren
    runInContext('delete globalThis.queueMicrotask', context)
    assert.equal(typeof window.Element.prototype.replaceChildren, 'undefined')
    assert.equal(typeof window.DocumentFragment.prototype.replaceChildren, 'undefined')

    // BUG-4: stageBackPreview works even BEFORE runtimeCompatibility polyfills replaceChildren.
    const stagePreviewBundle = await bundle('src/app/stageBackPreview.ts')
    const stageContext = createContext({
      module: {exports: {}},
      Element: window.Element,
      HTMLImageElement: window.HTMLImageElement,
      document: window.document
    })
    runInContext(stagePreviewBundle, stageContext)
    const {captureStagePreview, mountStagePreview, bindStagePreview} = stageContext.module.exports
    const source = window.document.querySelector('main')
    const host = window.document.querySelector('aside')
    source.getBoundingClientRect = () => ({top: 0, bottom: 500})
    const picture = captureStagePreview(source)
    const stop = bindStagePreview(host, picture)
    host.dispatchEvent(new window.Event('bm-preview-start'))
    assert.equal(host.textContent, 'alpha')
    host.dispatchEvent(new window.Event('bm-preview-end'))
    assert.equal(host.childNodes.length, 0)
    mountStagePreview(host, picture)
    assert.equal(host.textContent, 'alpha')
    stop()
    assert.equal(host.childNodes.length, 0)

    // R-BUG-1: runtimeCompatibility installs replaceChildren & queueMicrotask fallbacks.
    runInContext(compatibility, context)
    assert.equal(typeof window.Element.prototype.replaceChildren, 'function')
    assert.equal(typeof window.DocumentFragment.prototype.replaceChildren, 'function')
    assert.equal(typeof window.Document.prototype.replaceChildren, 'function')
    assert.equal(runInContext('typeof queueMicrotask', context), 'function')

    const keep = window.document.createElement('em')
    keep.textContent = 'kept'
    host.appendChild(keep)
    host.appendChild(window.document.createElement('b'))
    host.replaceChildren(keep, ' + text')
    assert.equal(host.childNodes.length, 2)
    assert.ok(host.firstChild === keep)
    assert.equal(host.textContent, 'kept + text')
    host.replaceChildren()
    assert.equal(host.childNodes.length, 0)

    const frag = window.document.createDocumentFragment()
    frag.appendChild(window.document.createElement('span'))
    frag.replaceChildren('hello')
    assert.equal(frag.textContent, 'hello')

    const order = []
    context.order = order
    runInContext('queueMicrotask(() => order.push("micro")); order.push("sync")', context)
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(order, ['sync', 'micro'])

    // Regression: on Chrome 66 (V8 6.6), core-js replaces `Promise` and patches
    // `NativePromise.prototype.then` to delegate back through `queueMicrotask`.
    // The polyfill must pin the native `.then` and `constructor` so it never
    // recurses infinitely into the patched prototype.
    let patchedThenCalls = 0
    context.onPatchedThen = () => {
      patchedThenCalls += 1
    }
    runInContext(
      `
      const NativePromise = Promise
      const nativeProto = NativePromise.prototype
      Object.defineProperty(nativeProto, 'then', {
        configurable: true,
        writable: true,
        value: function patchedThen(onFulfilled) {
          onPatchedThen()
          queueMicrotask(() => onFulfilled && onFulfilled())
          return this
        }
      })
      delete nativeProto.constructor
      queueMicrotask(() => order.push('after-promise-patch'))
    `,
      context
    )
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(patchedThenCalls, 0)
    assert.deepEqual(order, ['sync', 'micro', 'after-promise-patch'])
  } finally {
    dom.window.close()
  }
})

test('R-BUG-1: @bilimusic/plugin-sdk runs in an isolated legacy WebView without Array.at, Object.hasOwn, flatMap, matchAll, Object.fromEntries, Promise.allSettled or globalThis', async () => {
  const sdkBundle = await bundle('packages/plugin-sdk/sdk.mjs')
  const themeStylesBundle = await bundle('packages/plugin-sdk/theme-styles.mjs')
  const authoringBundle = await bundle('packages/plugin-sdk/authoring.mjs')
  const themeBundle = await bundle('packages/plugin-sdk/theme.mjs')
  const context = createContext({module: {exports: {}}, TextEncoder, TextDecoder, console, window: {}})
  runInContext(
    `
    delete Array.prototype.at
    delete String.prototype.at
    delete Array.prototype.flat
    delete Array.prototype.flatMap
    delete String.prototype.matchAll
    delete Object.hasOwn
    delete Object.fromEntries
    delete Promise.allSettled
    delete this.globalThis
  `,
    context
  )
  runInContext(sdkBundle, context)
  const sdkExports = context.module.exports
  const calls = []
  const host = sdkExports.createSdk({
    request: async (method, args) => {
      calls.push({method, args})
      return null
    }
  })
  await host.sdk.player.getState(undefined)
  await host.sdk.player.run(runInContext("({kind: 'pause'})", context), undefined)
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    {method: 'player.getState', args: []},
    {method: 'player.run', args: [{kind: 'pause'}]}
  ])
  const received = []
  host.sdk.player.on('stateChanged', payload => received.push(payload))
  await host.dispatch('event', runInContext("({event: 'player.stateChanged', payload: {status: 'paused'}})", context))
  assert.deepEqual(JSON.parse(JSON.stringify(received)), [{status: 'paused'}])

  context.module = {exports: {}}
  runInContext(themeStylesBundle, context)
  const rules = context.module.exports.validateThemeStyles(runInContext("[{part: 'button', declarations: {color: 'var(--theme-text)'}}]", context))
  const css = context.module.exports.renderThemeStyles(rules)
  assert.match(css, /\[data-theme-part="button"\]/)

  context.module = {exports: {}}
  runInContext(authoringBundle, context)
  const converted = context.module.exports.convertCurve(runInContext("({type: 'easing', name: 'ease-out'})", context), runInContext("({property: 'opacity'})", context))
  assert.equal(converted.track.property, 'opacity')

  context.module = {exports: {}}
  runInContext(themeBundle, context)
  const parsed = context.module.exports.parseThemeDocument(JSON.stringify({dark: {textPrimary: '$ink'}, values: {ink: '#ffffff'}}))
  assert.equal(parsed.dark.textPrimary, '#ffffff')
  const iconTheme = context.module.exports.validateIconThemeDocument(runInContext("({format: 'vector-v1', defaults: {viewBox: '0 0 24 24'}, icons: {play: ['M0 0 L24 12 L0 24 Z']}})", context))
  assert.equal(iconTheme.format, 'vector-v1')
})

test('L-19: runtimeCompatibility installs spec-safe replaceAll, toggleAttribute, and HTMLElement.prototype.inert attribute reflection', () => {
  const context = createContext({module: {exports: {}}})
  runInContext(
    `
    delete String.prototype.replaceAll
    class FakeElement {
      constructor() {
        this._attrs = new Map()
      }
      hasAttribute(name) {
        return this._attrs.has(String(name))
      }
      getAttribute(name) {
        return this._attrs.has(String(name)) ? this._attrs.get(String(name)) : null
      }
      setAttribute(name, value) {
        this._attrs.set(String(name), String(value))
      }
      removeAttribute(name) {
        this._attrs.delete(String(name))
      }
      closest(selector) {
        if (selector === '[inert]') return this.hasAttribute('inert') ? this : null
        return null
      }
    }
    class FakeHTMLElement extends FakeElement {}
    globalThis.Element = FakeElement
    globalThis.HTMLElement = FakeHTMLElement
  `,
    context
  )
  runInContext(compatibility, context)

  // String.prototype.replaceAll
  for (const expr of [
    '"2026-12-30".replaceAll("-", " / ") === "2026 / 12 / 30"',
    '"Ctrl + Shift + K".replaceAll(" ", "") === "Ctrl+Shift+K"',
    '"ab".replaceAll("", "-") === "-a-b-"',
    '"a+b+a".replaceAll("a", "$$&$&") === "$&a+b+$&a"',
    '"foo bar foo".replaceAll("foo", (m, pos) => m + pos) === "foo0 bar foo8"',
    '"a1b2".replaceAll(/\\d/g, "#") === "a#b#"'
  ]) {
    assert.equal(runInContext(expr, context), true, expr)
  }
  assert.throws(() => runInContext('"abc".replaceAll(/a/, "x")', context), {name: 'TypeError', message: /non-global RegExp/})
  assert.throws(() => runInContext('String.prototype.replaceAll.call(null, "a", "b")', context), {name: 'TypeError', message: /null or undefined/})

  // Element.prototype.toggleAttribute
  assert.equal(
    runInContext(
      `(() => {
        const el = new HTMLElement()
        const a = el.toggleAttribute('data-cover')
        const b = el.hasAttribute('data-cover') && el.getAttribute('data-cover') === ''
        const c = el.toggleAttribute('data-cover')
        const d = !el.hasAttribute('data-cover')
        el.setAttribute('data-keep', 'existing')
        const e = el.toggleAttribute('data-keep', true)
        const f = el.getAttribute('data-keep') === 'existing'
        const g = el.toggleAttribute('data-keep', false)
        const h = !el.hasAttribute('data-keep')
        return a === true && b && c === false && d && e === true && f && g === false && h
      })()`,
      context
    ),
    true
  )

  // HTMLElement.prototype.inert DOM attribute reflection
  assert.equal(
    runInContext(
      `(() => {
        const el = new HTMLElement()
        const before = el.inert === false && !el.hasAttribute('inert') && el.closest('[inert]') === null
        el.inert = true
        const active = el.inert === true && el.hasAttribute('inert') && el.getAttribute('inert') === '' && el.closest('[inert]') === el
        el.inert = false
        const cleared = el.inert === false && !el.hasAttribute('inert') && el.closest('[inert]') === null
        el.setAttribute('inert', '')
        const reflected = el.inert === true
        return before && active && cleared && reflected
      })()`,
      context
    ),
    true
  )

  // Idempotent: preserves native implementations when already present
  const modern = createContext({module: {exports: {}}})
  runInContext(
    `
    globalThis.nativeReplaceAll = String.prototype.replaceAll
    class ModernElement { toggleAttribute() { return true } }
    class ModernHTMLElement extends ModernElement { get inert() { return false } set inert(_) {} }
    globalThis.Element = ModernElement
    globalThis.HTMLElement = ModernHTMLElement
    globalThis.nativeToggle = ModernElement.prototype.toggleAttribute
    globalThis.nativeInertDesc = Object.getOwnPropertyDescriptor(ModernHTMLElement.prototype, 'inert')
  `,
    modern
  )
  runInContext(compatibility, modern)
  assert.equal(runInContext('nativeReplaceAll === String.prototype.replaceAll && nativeToggle === Element.prototype.toggleAttribute && nativeInertDesc.get === Object.getOwnPropertyDescriptor(HTMLElement.prototype, "inert").get', modern), true)
})
