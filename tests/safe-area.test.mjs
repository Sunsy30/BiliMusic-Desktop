import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {build} from 'esbuild'

const output = await build({entryPoints: ['src/services/safeArea.ts'], bundle: true, write: false, format: 'cjs', platform: 'node'})
const module = {exports: {}}
new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
const {SAFE_AREA_LIMIT, SAFE_AREA_MIN_OFFSET, SAFE_AREA_STORAGE_KEY, applySafeAreaTweak, clampSafeArea, clampSafeAreaDistance, normalizeSafeAreaTweak, readSafeAreaTweak, safeAreaDistance, safeAreaKeyDelta, safeAreaTweakForDistance, writeSafeAreaTweak, zeroSafeAreaTweak} = module.exports

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => {
      values.set(key, value)
    },
    dump: () => Object.fromEntries(values)
  }
}

test('clampSafeArea rounds and keeps the offset inside the supported range', () => {
  assert.equal(clampSafeArea(12.4), 12)
  assert.equal(clampSafeArea(12.6), 13)
  assert.equal(clampSafeArea(-8), -8)
  assert.equal(clampSafeArea(SAFE_AREA_LIMIT + 100), SAFE_AREA_LIMIT)
  assert.equal(clampSafeArea(SAFE_AREA_MIN_OFFSET - 100), SAFE_AREA_MIN_OFFSET)
  assert.equal(clampSafeArea('18'), 18)
  assert.equal(clampSafeArea(Number.NaN), 0)
  assert.equal(clampSafeArea(Number.POSITIVE_INFINITY), 0)
  assert.equal(clampSafeArea(null), 0)
  assert.equal(clampSafeArea(undefined), 0)
})

test('the editor distance is measured from the screen edge', () => {
  // A 48.76px status bar counts as 49 from the edge; zero means the edge.
  assert.equal(safeAreaDistance(48.76, 0), 49)
  assert.equal(safeAreaDistance(48.76, 12), 61)
  assert.equal(safeAreaDistance(48.76, -60), 0)
  assert.equal(safeAreaDistance(0, 24), 24)
  assert.equal(clampSafeAreaDistance(-5, 48.76), 0)
  assert.equal(clampSafeAreaDistance(30.4, 48.76), 30)
  assert.equal(clampSafeAreaDistance(999, 48.76), 49 + SAFE_AREA_LIMIT)
  assert.equal(clampSafeAreaDistance(Number.NaN, 48.76), 49)
  assert.equal(safeAreaTweakForDistance(0, 48.76), -49)
  assert.equal(safeAreaTweakForDistance(30, 48.76), -19)
  assert.equal(safeAreaTweakForDistance(49, 48.76), 0)
  assert.equal(safeAreaTweakForDistance(49 + SAFE_AREA_LIMIT + 50, 48.76), SAFE_AREA_LIMIT)
})

test('negative offsets are persisted so the edge distance survives a reload', () => {
  assert.deepEqual(normalizeSafeAreaTweak({top: -49, right: 8}), {top: -49, right: 8, bottom: 0, left: 0})
  const storage = memoryStorage()
  const saved = writeSafeAreaTweak({top: -49, right: 8}, storage)
  assert.deepEqual(saved, {top: -49, right: 8, bottom: 0, left: 0})
  assert.deepEqual(readSafeAreaTweak(storage), saved)
})

test('normalizeSafeAreaTweak fills missing sides and drops unknown keys', () => {
  assert.deepEqual(normalizeSafeAreaTweak({top: 24, left: -4}), {top: 24, right: 0, bottom: 0, left: -4})
  assert.deepEqual(normalizeSafeAreaTweak(null), zeroSafeAreaTweak())
  assert.deepEqual(normalizeSafeAreaTweak('nonsense'), zeroSafeAreaTweak())
  assert.deepEqual(normalizeSafeAreaTweak({top: 999}), {top: SAFE_AREA_LIMIT, right: 0, bottom: 0, left: 0})
})

test('readSafeAreaTweak survives missing, corrupt or partial storage', () => {
  assert.deepEqual(readSafeAreaTweak(memoryStorage()), zeroSafeAreaTweak())
  assert.deepEqual(readSafeAreaTweak(memoryStorage({[SAFE_AREA_STORAGE_KEY]: '{not json'})), zeroSafeAreaTweak())
  assert.deepEqual(readSafeAreaTweak(memoryStorage({[SAFE_AREA_STORAGE_KEY]: JSON.stringify({top: 30, bottom: 8})})), {top: 30, right: 0, bottom: 8, left: 0})
})

test('writeSafeAreaTweak persists a normalized value', () => {
  const storage = memoryStorage()
  const saved = writeSafeAreaTweak({top: 30, right: -5, bottom: 200, left: 4}, storage)
  assert.deepEqual(saved, {top: 30, right: -5, bottom: SAFE_AREA_LIMIT, left: 4})
  assert.deepEqual(JSON.parse(storage.dump()[SAFE_AREA_STORAGE_KEY]), saved)
})

test('storage failures do not throw', () => {
  const broken = {
    getItem: () => {
      throw new Error('denied')
    },
    setItem: () => {
      throw new Error('denied')
    }
  }
  assert.deepEqual(readSafeAreaTweak(broken), zeroSafeAreaTweak())
  assert.deepEqual(writeSafeAreaTweak({top: 12}, broken), {top: 12, right: 0, bottom: 0, left: 0})
})

test('applySafeAreaTweak writes only the additive CSS variables', () => {
  const properties = new Map()
  const root = {style: {setProperty: (name, value) => properties.set(name, value)}}
  applySafeAreaTweak({top: 18, right: 0, bottom: 6, left: 0}, root)
  assert.deepEqual(Object.fromEntries(properties), {
    '--safe-tweak-top': '18px',
    '--safe-tweak-right': '0px',
    '--safe-tweak-bottom': '6px',
    '--safe-tweak-left': '0px'
  })
  // The native variables stay untouched so platform writers remain the source
  // of truth and a later inset update is not overwritten by this setting.
  assert.ok(![...properties.keys()].some(name => name.includes('native')))
})

test('arrow keys grow the offset when they point inward', () => {
  // top grows downwards, right grows leftwards, bottom upwards, left rightwards.
  assert.equal(safeAreaKeyDelta('top', 'ArrowDown'), 1)
  assert.equal(safeAreaKeyDelta('top', 'ArrowUp'), -1)
  assert.equal(safeAreaKeyDelta('right', 'ArrowLeft'), 1)
  assert.equal(safeAreaKeyDelta('right', 'ArrowRight'), -1)
  assert.equal(safeAreaKeyDelta('bottom', 'ArrowUp'), 1)
  assert.equal(safeAreaKeyDelta('bottom', 'ArrowDown'), -1)
  assert.equal(safeAreaKeyDelta('left', 'ArrowRight'), 1)
  assert.equal(safeAreaKeyDelta('left', 'ArrowLeft'), -1)
  assert.equal(safeAreaKeyDelta('top', 'ArrowDown', true), 10)
  assert.equal(safeAreaKeyDelta('left', 'ArrowLeft', true), -10)
  // Cross-axis keys and unrelated keys leave the value alone.
  assert.equal(safeAreaKeyDelta('top', 'ArrowLeft'), 0)
  assert.equal(safeAreaKeyDelta('right', 'ArrowDown'), 0)
  assert.equal(safeAreaKeyDelta('bottom', 'Enter'), 0)
})

test('the composed variables keep the platform inset, add the tweak and never go negative', () => {
  const css = readFileSync(new URL('../src/styles/safe-area.css', import.meta.url), 'utf8')
  for (const side of ['top', 'right', 'bottom', 'left']) {
    const sum = `calc\\(var\\(--native-safe-${side}, env\\(safe-area-inset-${side}, 0px\\)\\) \\+ var\\(--safe-tweak-${side}, 0px\\)\\)`
    // Old engines (the car edition's Chromium 66) get the unfloored sum; the
    // odd-screen card is absent there, so the tweak is zero and it cannot go
    // negative.
    // eslint-disable-next-line security/detect-non-literal-regexp -- the side comes from the fixed CSS property list above
    assert.match(css, new RegExp(`--safe-area-${side}:\\s*${sum}`), `styles/safe-area.css must compose ${side}`)
    // eslint-disable-next-line security/detect-non-literal-regexp -- the side comes from the fixed CSS property list above
    assert.match(css, new RegExp(`@supports \\(width: max\\(0px, 1px\\)\\) \\{[\\s\\S]*--safe-area-${side}:\\s*max\\(0px,\\s*${sum}\\)`), `styles/safe-area.css must floor ${side} where max() exists`)
  }
})

test('the car entry loads safe-area variables and keeps native inset fallbacks in shared styles', () => {
  const source = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  assert.match(source('large-screen/main.tsx'), /import '\.\.\/styles\/safe-area\.css'/)
  assert.match(source('large-screen/large-screen.css'), /var\(--safe-area-(?:top|right|bottom|left),\s*var\(--native-safe-/)
  assert.doesNotMatch(source('large-screen/large-screen.css'), /var\(--safe-area-(?:top|right|bottom|left)\)/)
  for (const path of ['styles/components/layout.css', 'styles/components/creators.css', 'styles/components/import-matching.css', 'styles/components/comments.css', 'styles/media-features.css', 'features/chapters/chapters.css', 'features/comments/chapterEditor.css', 'features/search/search-history.css']) {
    assert.doesNotMatch(source(path), /var\(--safe-area-(?:top|right|bottom|left)\)/, path)
  }
})

const runtime = await build({
  entryPoints: ['src/features/plugins/safeAreaRuntime.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['../../services/platform', '../../services/pluginRegistry', './host']
})
const manifest = JSON.parse(readFileSync(new URL('../plugins/desktop/bilimusic.safe-area/manifest.json', import.meta.url), 'utf8'))

function stateStore(initial) {
  let state = initial
  const subscriptions = new Set()
  return {
    getState: () => state,
    set(next) {
      const previous = state
      state = next
      for (const listener of subscriptions) listener(state, previous)
    },
    subscribe(listener) {
      subscriptions.add(listener)
      return () => subscriptions.delete(listener)
    }
  }
}

function bootSafeArea(supported, row, active, previousStorage) {
  const registry = stateStore({snapshot: row && {installed: [row]}})
  const host = stateStore({extensions: active ? [{manifest}] : []})
  const properties = new Map()
  const offsets = JSON.stringify({top: 20, right: -2, bottom: 8, left: 4})
  const storage = previousStorage ?? new Map([[SAFE_AREA_STORAGE_KEY, offsets]])
  const imports = {
    '../../services/platform': {supportsSafeAreaTweak: supported},
    '../../services/pluginRegistry': {usePluginStore: registry, isPluginActive: item => item?.enabled && item?.trusted && item?.compatible && !item?.revoked},
    './host': {useDesktopExtensions: host}
  }
  const compiled = {exports: {}}
  const document = {documentElement: {style: {setProperty: (key, value) => properties.set(key, value)}}}
  const browser = {localStorage: {getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key)}}
  new Function('require', 'module', 'exports', 'document', 'globalThis', 'localStorage', runtime.outputFiles[0].text)(name => imports[name], compiled, compiled.exports, document, browser, browser.localStorage)
  const {installSafeAreaPlugins, editSafeArea, restoreSafeArea, activeSafeAreaContribution} = compiled.exports
  const stop = installSafeAreaPlugins()
  return {
    registry,
    host,
    storage,
    stop,
    restoreSafeArea,
    edit: (...args) => editSafeArea(manifest.id, ...args),
    available: () => activeSafeAreaContribution(manifest.id, host.getState().extensions, registry.getState().snapshot),
    offsets: () => [...properties.values()]
  }
}

const installed = {manifest, package: {id: manifest.id, version: manifest.version}, enabled: true, trusted: true, compatible: true}

test('main settings leaves the four-edge editor to the contribution in plugin details', () => {
  const source = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  assert.doesNotMatch(source('features/settings/SettingsView.tsx'), /SafeArea|异形屏适配/)
  assert.doesNotMatch(source('main.tsx'), /readSafeAreaTweak/)
  assert.match(source('app/mainWindowRuntime.ts'), /installSafeAreaPlugins\(\)/)
  assert.match(source('features/settings/PluginDetails.tsx'), /<SafeAreaControls plugin={entry.id}/)
})

test('startup applies a saved tweak only after an enabled, supported contribution is active', () => {
  const zero = ['0px', '0px', '0px', '0px']
  const booting = bootSafeArea(true, undefined, true)
  assert.deepEqual(booting.offsets(), zero)
  booting.registry.set({snapshot: {installed: [{...installed, enabled: false}]}})
  assert.deepEqual(booting.offsets(), zero)
  assert.equal(booting.available(), undefined)
  booting.registry.set({snapshot: {installed: [installed]}})
  assert.deepEqual(booting.offsets(), ['20px', '-2px', '8px', '4px'])
  assert.equal(booting.available().title, '异形屏适配')
  booting.host.set({extensions: []})
  assert.deepEqual(booting.offsets(), zero)
  assert.deepEqual(bootSafeArea(true, installed, true).offsets(), ['20px', '-2px', '8px', '4px'])
  assert.equal(bootSafeArea(false, installed, true).available(), undefined)
  booting.stop()
})

test('the detail editor previews, cancels, saves and resets the tweak, and disable and uninstall take effect immediately', () => {
  const app = bootSafeArea(true, installed, true)
  const zero = ['0px', '0px', '0px', '0px']
  const preview = {top: 10, right: 12, bottom: 14, left: 16}
  app.edit(preview)
  assert.deepEqual(app.offsets(), ['10px', '12px', '14px', '16px'])
  app.restoreSafeArea()
  assert.deepEqual(app.offsets(), ['20px', '-2px', '8px', '4px'])
  app.edit(preview, true)
  assert.deepEqual(JSON.parse(app.storage.get(SAFE_AREA_STORAGE_KEY)), preview)
  app.edit(zeroSafeAreaTweak())
  assert.deepEqual(app.offsets(), zero)
  app.edit(zeroSafeAreaTweak(), true)
  assert.deepEqual(JSON.parse(app.storage.get(SAFE_AREA_STORAGE_KEY)), zeroSafeAreaTweak())

  app.edit(preview, true)
  app.registry.set({snapshot: {installed: [{...installed, enabled: false}]}})
  app.restoreSafeArea()
  assert.deepEqual(app.offsets(), zero)
  assert.equal(app.edit(preview, true), undefined)
  assert.deepEqual(JSON.parse(app.storage.get(SAFE_AREA_STORAGE_KEY)), preview)
  app.registry.set({snapshot: {installed: [installed]}})
  assert.deepEqual(app.offsets(), ['10px', '12px', '14px', '16px'])
  app.registry.set({snapshot: {installed: [{...installed, enabled: false}]}})
  app.registry.set({snapshot: {installed: []}})
  assert.deepEqual(app.offsets(), zero)
  assert.equal(app.storage.has(SAFE_AREA_STORAGE_KEY), true)
  app.stop()

  const restarted = bootSafeArea(true, {...installed, enabled: false, trusted: false, manifest: null}, false, app.storage)
  restarted.registry.set({snapshot: {installed: []}, lastUninstalled: {id: manifest.id}})
  assert.deepEqual(restarted.offsets(), zero)
  assert.equal(restarted.storage.has(SAFE_AREA_STORAGE_KEY), false)
  restarted.stop()
})
