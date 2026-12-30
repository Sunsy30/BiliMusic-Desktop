import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const require = createRequire(import.meta.url)

const stubExports = {
  retryOnceUnlessBiliPaused: '() => undefined',
  installAuxiliaryIconTheme: '() => () => {}',
  installTextScale: '() => () => {}',
  installListDivider: '() => {}',
  installStartupDiagnostics: '() => () => {}',
  isAndroid: 'false',
  isIOS: 'false',
  isOHOS: 'false',
  isMobile: 'false',
  installOHOSWindowInsets: '() => Promise.resolve()',
  installOverlayBack: '() => {}',
  installMobileKeyboard: '() => {}',
  installMobileGestures: '() => {}',
  installNavigationVisualRuntime: '() => ({stop() {}})',
  TrayPlayer: '() => null',
  ViewportProvider: '({children}) => children',
  FloatingLyricsUnlockWindow: '() => null',
  FloatingLyricsWindow: '() => null',
  controlMobileAudio: 'async () => {}',
  dismissLargeKeyboard: '() => {}',
  RecoveryShell: 'props => ({type: "RecoveryShell", props})',
  StrictMode: '"StrictMode"',
  useEffect: '() => {}',
  useState: 'value => [typeof value === "function" ? value() : value, () => {}]',
  jsx: '(type, props) => ({type, props})',
  jsxs: '(type, props) => ({type, props})',
  jsxDEV: '(type, props) => ({type, props})',
  Fragment: '"Fragment"',
  createRoot: 'container => ({render: element => { globalThis.__entryTest.rendered = {container, element} }, unmount() {}})',
  QueryClient: 'class QueryClient { constructor() {} }',
  QueryClientProvider: '({children}) => children',
  invoke: '(...args) => globalThis.__entryTest.invoke(...args)',
  isTauri: '() => globalThis.__entryTest.isTauri()',
  PageBackdrop: '() => null',
  PageThemeBackdrop: '() => null',
  SubtitleController: '() => null',
  App: '() => null',
  installMainWindowRuntime: '() => () => {}',
  installBackgroundRuntime: '() => () => {}',
  LargeScreenApp: '() => null',
  installLargeScreenRuntime: '() => () => {}',
  installOperationTimelineConsole: '() => () => {}'
}
const stubSource = Object.entries(stubExports)
  .map(([name, value]) => `exports.${name} = ${value};`)
  .join('\n')

function entryPlugin() {
  return {
    name: 'entry-stubs',
    setup(build) {
      const packages = [/^@tauri-apps\/api\/core$/, /^react$/, /^react\/jsx-(?:dev-)?runtime$/, /^react-dom\/client$/, /^@tanstack\/react-query$/]
      for (const filter of packages) build.onResolve({filter}, args => ({path: args.path, namespace: 'entry-stub'}))
      build.onResolve({filter: /^\.[./]/}, args => {
        if (args.kind === 'entry-point' || args.importer.includes('node_modules')) return undefined
        if (/(?:^|\/)runtime\/recovery$/.test(args.path)) return undefined
        return {path: args.path, namespace: 'entry-stub'}
      })
      build.onLoad({filter: /.*/, namespace: 'entry-stub'}, () => ({loader: 'js', contents: stubSource}))
    }
  }
}

async function bundleEntry(path) {
  const result = await build({
    entryPoints: [path],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    define: {'import.meta.env.DEV': 'false', 'import.meta.hot': 'undefined'},
    plugins: [entryPlugin()]
  })
  return result.outputFiles[0].text
}

async function bundleRecovery() {
  const result = await build({
    entryPoints: ['src/runtime/recovery.ts'],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    plugins: [entryPlugin()]
  })
  return result.outputFiles[0].text
}

function loadCjs(code) {
  const mod = {exports: {}}
  new Function('require', 'module', 'exports', code)(require, mod, mod.exports)
  return mod.exports
}

const entries = {
  main: await bundleEntry('src/main.tsx'),
  'large-screen': await bundleEntry('src/large-screen/main.tsx')
}
const recoveryModule = loadCjs(await bundleRecovery())

function findRecoveryShell(node) {
  if (!node || typeof node !== 'object') return undefined
  if (typeof node.type === 'function' && (node.type.name === 'RecoveryShell' || typeof node.props?.status?.recoveryRequired === 'boolean')) {
    return node
  }
  const children = node.props?.children
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findRecoveryShell(child)
      if (found) return found
    }
  }
  return findRecoveryShell(children)
}

function prepareDom(url = 'https://tauri.localhost/') {
  const dom = installDom()
  dom.window.history.replaceState({}, '', url)
  Object.defineProperty(globalThis, 'location', {value: dom.window.location, configurable: true})
  document.body.innerHTML = '<div id="app-bootstrap">boot</div><div id="root"></div>'
  return dom
}

function blockedStorage(dom) {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new dom.window.DOMException('The operation is insecure.', 'SecurityError')
    }
  })
}

function cleanupDom(dom) {
  delete globalThis.location
  delete globalThis.__entryTest
  removeDom(dom)
}

const recoveryStatus = {
  recoveryRequired: true,
  databaseOk: false,
  restartRequired: false,
  databaseDeleted: false,
  safeMode: false,
  stage: 'database',
  code: 'database_open_failed',
  detail: 'unable to open database file'
}

async function runEntry(name, {url, status, withTheme = false}) {
  const dom = prepareDom(url)
  if (withTheme) {
    localStorage.setItem('bilimusic-extension-theme', 'good.theme:main')
    localStorage.setItem('bilimusic-extension-theme-boot', '{"v":1,"plugin":"good.theme","themeId":"main"}')
    localStorage.setItem('large-ui-size', '1.15')
    localStorage.setItem('large-lyrics-size', '0.9')
    document.documentElement.dataset.extensionTheme = 'good.theme'
    document.documentElement.style.setProperty('--base', '#112233')
    document.documentElement.style.setProperty('--cyan', '#445566')
  }
  globalThis.__entryTest = {
    rendered: undefined,
    isTauri: () => true,
    invoke: async command => {
      assert.equal(command, 'startup_boot_status')
      return status
    }
  }
  try {
    new Function('require', 'module', 'exports', entries[name])(require, {}, {})
    for (let attempt = 0; attempt < 50 && !globalThis.__entryTest.rendered; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const rendered = globalThis.__entryTest.rendered
    assert.ok(rendered, `${name} entry rendered recovery`)
    const shell = findRecoveryShell(rendered.element)
    assert.ok(shell, `${name} entry rendered RecoveryShell`)
    assert.equal(shell.props.status.recoveryRequired, true)
    assert.ok(document.getElementById('app-bootstrap') === null)
    return {dom, rendered}
  } catch (error) {
    cleanupDom(dom)
    throw error
  }
}

test('resetExtensionThemeStorage clears extension theme storage and DOM tokens', t => {
  const dom = prepareDom()
  t.after(() => cleanupDom(dom))
  document.documentElement.dataset.extensionTheme = 'broken.theme'
  document.documentElement.style.setProperty('--cyan', '#ff0000')
  document.documentElement.style.setProperty('--base', '#112233')
  const calls = []
  const storage = {
    setItem: (key, value) => calls.push(['set', key, value]),
    removeItem: key => calls.push(['remove', key])
  }
  recoveryModule.resetExtensionThemeStorage(storage, document.documentElement)
  assert.deepEqual(calls, [
    ['set', 'bilimusic-extension-theme', 'default'],
    ['remove', 'bilimusic-extension-theme-boot']
  ])
  assert.equal(document.documentElement.dataset.extensionTheme, undefined)
  assert.equal(document.documentElement.style.getPropertyValue('--cyan'), '')
  assert.equal(document.documentElement.style.getPropertyValue('--base'), '')
})

test('resetExtensionThemeStorage tolerates blocked storage and still clears DOM tokens', t => {
  const dom = prepareDom()
  t.after(() => cleanupDom(dom))
  document.documentElement.dataset.extensionTheme = 'broken.theme'
  document.documentElement.style.setProperty('--base', '#112233')
  const blocked = {
    setItem() {
      throw new Error('storage blocked')
    },
    removeItem() {
      throw new Error('storage blocked')
    }
  }
  assert.doesNotThrow(() => recoveryModule.resetExtensionThemeStorage(blocked, document.documentElement))
  assert.equal(document.documentElement.dataset.extensionTheme, undefined)
  assert.equal(document.documentElement.style.getPropertyValue('--base'), '')
})

for (const entry of ['main', 'large-screen']) {
  test(`${entry} entry renders recovery when storage access throws SecurityError`, async () => {
    const dom = prepareDom('https://tauri.localhost/?recovery=1')
    blockedStorage(dom)
    globalThis.__entryTest = {
      rendered: undefined,
      isTauri: () => true,
      invoke: async () => ({...recoveryStatus, recoveryRequired: true})
    }
    try {
      assert.doesNotThrow(() => {
        new Function('require', 'module', 'exports', entries[entry])(require, {}, {})
      })
      for (let attempt = 0; attempt < 50 && !globalThis.__entryTest.rendered; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      const rendered = globalThis.__entryTest.rendered
      assert.ok(rendered, `${entry} rendered recovery shell`)
      const shell = findRecoveryShell(rendered.element)
      assert.ok(shell)
      assert.equal(shell.props.status.recoveryRequired, true)
      if (entry === 'large-screen') {
        assert.equal(document.documentElement.style.getPropertyValue('--large-scale'), '1')
        assert.equal(document.documentElement.style.getPropertyValue('--large-lyric-scale'), '1')
      }
    } finally {
      cleanupDom(dom)
    }
  })

  test(`${entry} entry clears a booted extension theme during automatic recovery`, async () => {
    const {dom} = await runEntry(entry, {url: 'https://tauri.localhost/', status: recoveryStatus, withTheme: true})
    try {
      assert.equal(localStorage.getItem('bilimusic-extension-theme'), 'default')
      assert.equal(localStorage.getItem('bilimusic-extension-theme-boot'), null)
      assert.equal(document.documentElement.dataset.extensionTheme, undefined)
      assert.equal(document.documentElement.style.getPropertyValue('--base'), '')
      assert.equal(document.documentElement.style.getPropertyValue('--cyan'), '')
      if (entry === 'large-screen') {
        assert.equal(document.documentElement.style.getPropertyValue('--large-scale'), '1.15')
        assert.equal(document.documentElement.style.getPropertyValue('--large-lyric-scale'), '1')
      }
    } finally {
      cleanupDom(dom)
    }
  })

  test(`${entry} entry purges boot theme cache and tokens when starting in plugin safe mode`, async () => {
    const dom = prepareDom('https://tauri.localhost/')
    localStorage.setItem('bilimusic-extension-theme', 'good.theme:main')
    localStorage.setItem('bilimusic-extension-theme-boot', '{"v":1,"plugin":"good.theme","themeId":"main"}')
    document.documentElement.dataset.extensionTheme = 'good.theme'
    document.documentElement.style.setProperty('--base', '#112233')
    document.documentElement.style.setProperty('--cyan', '#445566')
    globalThis.__entryTest = {
      rendered: undefined,
      isTauri: () => true,
      invoke: async command => {
        assert.equal(command, 'startup_boot_status')
        return {
          recoveryRequired: false,
          databaseOk: true,
          restartRequired: false,
          databaseDeleted: false,
          safeMode: true
        }
      }
    }
    try {
      new Function('require', 'module', 'exports', entries[entry])(require, {}, {})
      for (let attempt = 0; attempt < 50 && !globalThis.__entryTest.rendered; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.ok(globalThis.__entryTest.rendered, `${entry} rendered normal safe-mode app`)
      assert.equal(localStorage.getItem('bilimusic-extension-theme-boot'), null)
      assert.equal(localStorage.getItem('bilimusic-extension-theme'), 'good.theme:main')
      assert.equal(document.documentElement.dataset.extensionTheme, undefined)
      assert.equal(document.documentElement.style.getPropertyValue('--base'), '')
      assert.equal(document.documentElement.style.getPropertyValue('--cyan'), '')
    } finally {
      cleanupDom(dom)
    }
  })
}
