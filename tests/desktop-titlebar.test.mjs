import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {webcrypto} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {build} from 'esbuild'
import {mockIPC, clearMocks} from '@tauri-apps/api/mocks'

const service = await build({
  entryPoints: ['src/services/desktopWindow.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'platform',
      setup(b) {
        b.onResolve({filter: /^\.\/platform$/}, () => ({path: 'platform', namespace: 'test'}))
        b.onLoad({filter: /.*/, namespace: 'test'}, () => ({contents: 'export const isMobile = globalThis.testMobile === true'}))
      }
    }
  ]
})
const domain = await build({entryPoints: ['src/domain/windowChrome.ts'], bundle: true, write: false, format: 'cjs', platform: 'node'})
const titleBar = await build({entryPoints: ['src/shared/DesktopTitleBar.tsx'], bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', external: ['react'], define: {'import.meta.env': '{}'}})
const resizeHandles = await build({entryPoints: ['src/shared/WindowResizeHandles.tsx'], bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', external: ['react'], define: {'import.meta.env': '{}'}})

function load(built) {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', built.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
}

/** Fresh module per test: `nativeDesktop` is decided once at import time. */
function setup({mobile = false, userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', native = true} = {}) {
  const original = {
    isTauri: globalThis.isTauri,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    window: globalThis.window
  }
  globalThis.isTauri = native
  globalThis.testMobile = mobile
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {userAgent}})
  globalThis.window = {crypto: webcrypto}
  const calls = []
  mockIPC((command, args) => {
    calls.push({command, args})
    if (command === 'plugin:window|is_maximized') return globalThis.testMaximized === true
    if (command === 'plugin:event|listen') return 1
  })
  window.__TAURI_INTERNALS__.metadata = {currentWindow: {label: 'main'}}
  const module = load(service)
  return {
    module,
    calls,
    restore() {
      clearMocks()
      globalThis.isTauri = original.isTauri
      globalThis.testMobile = undefined
      globalThis.testMaximized = undefined
      if (original.navigator) Object.defineProperty(globalThis, 'navigator', original.navigator)
      else delete globalThis.navigator
      globalThis.window = original.window
    }
  }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test('desktop platform detection separates macOS from Windows and Linux', () => {
  const chrome = load(domain)
  assert.equal(chrome.desktopPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'), 'macos')
  assert.equal(chrome.desktopPlatform('Mozilla/5.0 (X11; Linux x86_64)'), 'linux')
  assert.equal(chrome.desktopPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'windows')
  assert.equal(chrome.desktopPlatform('Mozilla/5.0 (Linux; Android 14)'), 'windows')
  assert.deepEqual(chrome.windowControlOrder, ['minimize', 'toggle-maximize', 'close'])
  assert.equal(chrome.windowControlLabel('toggle-maximize', false), '最大化窗口')
  assert.equal(chrome.windowControlLabel('toggle-maximize', true), '还原窗口')
})

test('desktop controls call the authorized main-window commands in order', async () => {
  const {module, calls, restore} = setup()
  try {
    assert.equal(module.desktopChrome, true)
    await module.minimizeMainWindow()
    await module.toggleMaximizeMainWindow()
    await module.closeMainWindow()
    assert.deepEqual(
      calls.map(call => call.command),
      ['plugin:window|minimize', 'plugin:window|toggle_maximize', 'plugin:window|close']
    )
    for (const call of calls) assert.deepEqual(call.args, {label: 'main'})
  } finally {
    restore()
  }
})

test('resize drag sends the native command with each direction', async () => {
  const {module, calls, restore} = setup()
  try {
    const directions = ['North', 'South', 'East', 'West', 'NorthEast', 'NorthWest', 'SouthEast', 'SouthWest']
    for (const direction of directions) await module.startResizeMainWindow(direction)
    assert.deepEqual(
      calls.map(call => call.command),
      directions.map(() => 'plugin:window|start_resize_dragging')
    )
    for (const [index, call] of calls.entries()) {
      assert.deepEqual(call.args, {label: 'main', value: directions[index]})
    }
  } finally {
    restore()
  }
})

test('the maximize state follows resizes and the listener stops on cleanup', async () => {
  const {module, calls, restore} = setup()
  try {
    globalThis.testMaximized = true
    const states = []
    const stop = module.watchWindowExpanded(value => states.push(value))
    await settle()
    assert.deepEqual(states, [true])
    assert.ok(calls.some(call => call.command === 'plugin:window|is_maximized'))
    assert.ok(calls.some(call => call.command === 'plugin:event|listen'))
    stop()
    await settle()
    assert.ok(calls.some(call => call.command === 'plugin:event|unlisten'))
  } finally {
    restore()
  }
})

test('the macOS title bar renders a drag strip and delegates every control to AppKit', async () => {
  const {createElement} = await import('react')
  const {renderToStaticMarkup} = await import('react-dom/server')
  for (const [userAgent, controls] of [
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', 0],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 3],
    ['Mozilla/5.0 (X11; Linux x86_64)', 3]
  ]) {
    const {restore} = setup({userAgent})
    try {
      const {DesktopTitleBar} = load(titleBar)
      const markup = renderToStaticMarkup(createElement(DesktopTitleBar))
      assert.match(markup, /class="desktop-titlebar-drag" data-tauri-drag-region="true"/)
      assert.equal([...markup.matchAll(/data-window-control=/g)].length, controls, userAgent)
    } finally {
      restore()
    }
  }
})

test('the resize overlay renders all eight edge and corner handles on Windows only', async () => {
  const {createElement} = await import('react')
  const {renderToStaticMarkup} = await import('react-dom/server')
  for (const [userAgent, expected] of [
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', true],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', false],
    ['Mozilla/5.0 (X11; Linux x86_64)', false]
  ]) {
    const {restore} = setup({userAgent})
    try {
      const {WindowResizeHandles} = load(resizeHandles)
      const markup = renderToStaticMarkup(createElement(WindowResizeHandles, {isMaximized: false}))
      if (!expected) {
        assert.equal(markup, '', userAgent)
        continue
      }
      assert.equal(renderToStaticMarkup(createElement(WindowResizeHandles, {isMaximized: true})), '')
      for (const direction of ['north', 'south', 'west', 'east', 'north-west', 'north-east', 'south-west', 'south-east']) {
        assert.ok(markup.includes(`window-resize-handle-${direction}`), direction)
      }
      assert.equal([...markup.matchAll(/class="window-resize-handle /g)].length, 8)
    } finally {
      restore()
    }
  }
})

test('mobile omits desktop chrome and non-Tauri browsers issue no window commands', async () => {
  const mobile = setup({mobile: true})
  try {
    assert.equal(mobile.module.desktopChrome, false)
    await mobile.module.minimizeMainWindow()
    await mobile.module.toggleMaximizeMainWindow()
    await mobile.module.closeMainWindow()
    mobile.module.watchWindowExpanded(() => {})()
    assert.deepEqual(mobile.calls, [])
  } finally {
    mobile.restore()
  }

  const browser = setup({native: false})
  try {
    assert.equal(browser.module.desktopChrome, true)
    await browser.module.minimizeMainWindow()
    await browser.module.toggleMaximizeMainWindow()
    await browser.module.closeMainWindow()
    assert.deepEqual(browser.calls, [])
  } finally {
    browser.restore()
  }
})

test('macOS uses native overlay decorations and Windows/Linux keep frameless controls', async () => {
  const config = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'))
  const main = config.app.windows.find(entry => entry.label === 'main')
  assert.equal(main?.decorations, false)
  const mac = JSON.parse(await readFile('src-tauri/tauri.macos.conf.json', 'utf8'))
  assert.deepEqual(mac.app.windows, [{...main, decorations: true, titleBarStyle: 'Overlay', hiddenTitle: true}])
  const capability = JSON.parse(await readFile('src-tauri/capabilities/desktop-window-controls.json', 'utf8'))
  assert.deepEqual(capability.windows, ['main'])
  assert.deepEqual(capability.platforms, ['windows', 'linux'])
  for (const permission of [
    'core:window:allow-minimize',
    'core:window:allow-toggle-maximize',
    // The drag region's own double-click handler.
    'core:window:allow-internal-toggle-maximize',
    'core:window:allow-close',
    'core:window:allow-start-dragging',
    // The transparent resize handles call startResizeDragging on Windows.
    'core:window:allow-start-resize-dragging',
    'core:window:allow-is-maximized'
  ]) {
    assert.ok(capability.permissions.includes(permission), `${permission} is missing`)
  }
  const miniPlayer = JSON.parse(await readFile('src-tauri/capabilities/immersive-window.json', 'utf8'))
  assert.ok(miniPlayer.platforms.includes('macOS'))
  assert.ok(miniPlayer.permissions.includes('core:window:allow-close'))
  assert.ok(!miniPlayer.permissions.includes('core:window:allow-hide'))
  assert.ok(miniPlayer.permissions.includes('core:window:allow-start-dragging'))
  assert.ok(miniPlayer.permissions.includes('core:window:allow-internal-toggle-maximize'))
})

test('the compact window controls leave the browsing toolbar in the content stage', async () => {
  const titlebar = await readFile('src/shared/DesktopTitleBar.tsx', 'utf8')
  assert.match(titlebar, /className="desktop-titlebar-drag" data-tauri-drag-region/)
  assert.match(titlebar, /className="desktop-window-controls"/)
  assert.doesNotMatch(titlebar, /SearchField|TopSearchField|AccountControl|brand|<img/)
  const shell = await readFile('src/app/App.tsx', 'utf8')
  assert.match(shell, /<DesktopTitleBar \/>/)
  assert.match(shell, /className="stage-route-frame"[\s\S]*?<form className=\{`topbar[\s\S]*?<TopSearchField[\s\S]*?<AccountControl/)
})

test('the resize handles stay transparent and cover all eight directions', async () => {
  const css = await readFile('src/styles/desktop-titlebar.css', 'utf8')
  assert.match(css, /\.window-resize-handles \{[^}]*pointer-events:\s*none/)
  assert.match(css, /\.window-resize-handle \{[^}]*pointer-events:\s*auto/)
  assert.match(css, /\.window-resize-handle-north \{[^}]*height:\s*4px/)
  for (const side of ['east', 'west']) {
    const corner = css.split(`.window-resize-handle-north-${side} {`)[1]?.split('}')[0]
    assert.match(corner, /width:\s*8px/)
    assert.match(corner, /height:\s*8px/)
  }
  for (const direction of ['north', 'south', 'west', 'east', 'north-west', 'north-east', 'south-west', 'south-east']) {
    assert.ok(css.includes(`.window-resize-handle-${direction} {`), direction)
  }
})

test('the lyric backdrop reaches the top while lyrics and queue controls clear the titlebar', async () => {
  const css = await readFile('src/styles/desktop-titlebar.css', 'utf8')
  assert.match(css, /--desktop-titlebar-height:\s*30px/)
  assert.match(css, /^\.desktop-titlebar \{[^}]*background:\s*transparent/m)
  assert.match(css, /\.desktop-titlebar \+ \.app-shell\s*\{\s*padding-top:\s*var\(--desktop-titlebar-height\)/)
  assert.match(css, /\.app-shell > :is\(\.queue-drawer, \.sidebar-resize-handle\),[^{}]*\{\s*top:\s*var\(--desktop-titlebar-height\)/)
  assert.match(css, /\.desktop-lyrics-surface > \.lyrics-view\s*\{\s*top:\s*var\(--desktop-titlebar-height\)/)
  assert.doesNotMatch(css, /\.desktop-lyrics-surface\s*\{[^}]*top:/)
  const motion = await readFile('src/styles/interaction-motion.css', 'utf8')
  assert.match(motion, /\.desktop-lyrics-surface\s*\{[^}]*inset:\s*0/)
})

test('mini player restore keeps the configured decorations during upgrade', async () => {
  const miniPlayer = await readFile('src-tauri/src/mini_player.rs', 'utf8')
  assert.match(miniPlayer, /\.find\(\|config\| config\.label == window\.label\(\)\)[\s\S]+?set_decorations\(config\.decorations\)/)
  assert.match(miniPlayer, /set_decorations\(config\.decorations\)[\s\S]+?set_title_bar_style\(config\.title_bar_style/)
  assert.doesNotMatch(miniPlayer, /set_decorations\(normal\.decorated\)/)
  const lib = await readFile('src-tauri/src/lib.rs', 'utf8')
  assert.match(lib, /mini_player::restore_persisted_on_startup\(&main\)/)
})
