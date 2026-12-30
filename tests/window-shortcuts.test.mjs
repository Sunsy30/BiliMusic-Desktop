import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const shortcuts = await build({entryPoints: ['src/domain/shortcuts.ts'], bundle: true, write: false, format: 'cjs', platform: 'node'})
const instantiate = output => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
}
const {defaultShortcuts} = instantiate(shortcuts)

const app = await build({
  entryPoints: ['src/app/windowShortcuts.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'window-shortcut-boundaries',
      setup(builder) {
        const mocks = {
          floatingLyrics: 'export const useFloatingLyrics={getState:()=>({enabled:globalThis.windowShortcutPlayer.lyrics})};export const setFloatingLyrics=enabled=>{globalThis.windowShortcutPlayer.lyrics=enabled}',
          playerStore: 'export const usePlayerStore={getState:()=>globalThis.windowShortcutPlayer}',
          globalShortcuts: 'export const listenGlobalShortcuts=()=>()=>{};export const syncGlobalShortcuts=()=>{};export const showMainWindow=()=>{}',
          platform: 'export const isMobile=globalThis.windowShortcutMobile',
          shortcuts: 'export const useShortcutStore={getState:()=>({bindings:globalThis.windowShortcutBindings,globalEnabled:false,spaceIntercept:globalThis.windowShortcutSpaceIntercept}),subscribe:()=>()=>{}}',
          installMouseShortcuts: 'export const installMouseShortcuts=()=>()=>{}',
          nativeTextEditing: 'export const suppressBrowserContextMenu=()=>{}',
          overlayStack: 'export const dispatchBack=()=>globalThis.windowShortcutBack?.()??false'
        }
        // eslint-disable-next-line security/detect-non-literal-regexp -- the mock module name comes from the local mocks map
        for (const [name, contents] of Object.entries(mocks)) builder.onLoad({filter: new RegExp(name + '$'), namespace: 'mock'}, () => ({contents}))
        builder.onResolve({filter: /services\/floatingLyrics$/}, () => ({path: 'floatingLyrics', namespace: 'mock'}))
        builder.onResolve({filter: /player\/playerStore$/}, () => ({path: 'playerStore', namespace: 'mock'}))
        builder.onResolve({filter: /services\/globalShortcuts$/}, () => ({path: 'globalShortcuts', namespace: 'mock'}))
        builder.onResolve({filter: /services\/platform$/}, () => ({path: 'platform', namespace: 'mock'}))
        builder.onResolve({filter: /services\/shortcuts$/}, () => ({path: 'shortcuts', namespace: 'mock'}))
        builder.onResolve({filter: /shared\/installMouseShortcuts$/}, () => ({path: 'installMouseShortcuts', namespace: 'mock'}))
        builder.onResolve({filter: /shared\/nativeTextEditing$/}, () => ({path: 'nativeTextEditing', namespace: 'mock'}))
        builder.onResolve({filter: /shared\/overlayStack$/}, () => ({path: 'overlayStack', namespace: 'mock'}))
      }
    }
  ]
})

const pointerMarker = '[data-playback-space-pointer]'
const rangeMarker = 'input[type="range"][data-playback-space-range]'
const playbackControl = 'audio, video, [data-playback-toggle]'

function fakeTarget({role = '', native = '', pointer = false, range = false, insideMenu = false, editor = false, playback = false, editable = false, type} = {}) {
  const target = {
    tagName: native ? native.toUpperCase() : 'DIV',
    type: type ?? (range ? 'range' : native === 'input' ? 'text' : ''),
    isContentEditable: editable,
    blurred: false,
    blur() {
      this.blurred = true
    },
    matches(selector) {
      return selector.split(', ').some(part => part === native || part === `[role="${role}"]` || (part === pointerMarker && pointer) || (part === rangeMarker && range))
    },
    closest(selector) {
      if (selector === '[data-shortcut-editor]') return editor ? this : null
      if (selector === '[aria-modal="true"]') return null
      if (selector.includes('[role="menu"]')) return insideMenu ? this : null
      if (selector === '.dock-controls,.mini-player-controls') return null
      if (selector === playbackControl) return playback || native === 'audio' || native === 'video' ? this : null
      return target.matches(selector) ? target : null
    }
  }
  return target
}

function keyboard(key, target, extra) {
  const code = key === ' ' ? 'Space' : /^[a-z]$/.test(key) ? `Key${key.toUpperCase()}` : key
  return {
    key,
    code,
    target,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    stopped: false,
    preventDefault() {
      this.defaultPrevented = true
    },
    stopPropagation() {
      this.stopped = true
    },
    getModifierState: () => false,
    ...extra
  }
}

function install(t, {modal = false, bindings = defaultShortcuts(false), spaceIntercept = true, mobile = false, listSearchAvailable = () => false} = {}) {
  const listeners = new Map()
  const actions = []
  const keyFor = (type, capture = false) => `${type}:${capture}`
  globalThis.window = {
    addEventListener: (type, fn, capture) => listeners.set(keyFor(type, capture), fn),
    removeEventListener: (type, fn, capture) => listeners.delete(keyFor(type, capture)),
    dispatchEvent(event) {
      if (event.type === 'bilimusic-list-search') {
        actions.push('listSearch')
        if (listSearchAvailable()) event.preventDefault()
      }
      return !event.defaultPrevented
    }
  }
  globalThis.document = {activeElement: null, addEventListener() {}, removeEventListener() {}, querySelector: () => (modal ? {} : null)}
  globalThis.windowShortcutBindings = bindings
  globalThis.windowShortcutSpaceIntercept = spaceIntercept
  globalThis.windowShortcutMobile = mobile
  globalThis.windowShortcutBack = () => {
    actions.push('back')
    return true
  }
  globalThis.windowShortcutPlayer = {progressSeconds: 0, volume: 0.5, toggle: () => actions.push('toggle'), previous: () => actions.push('previous'), next: () => actions.push('next'), seek: () => actions.push('seek'), setVolume: () => actions.push('volume')}
  const stop = instantiate(app).installWindowShortcuts()
  t.after(() => {
    stop()
    assert.equal(listeners.size, 0)
  })
  const focus = target => {
    document.activeElement = target
  }
  return {
    actions,
    focus,
    press(key, {extra, onTarget} = {}) {
      const event = keyboard(key, document.activeElement, extra)
      listeners.get(keyFor('keydown', true))(event)
      if (!event.stopped) onTarget?.(event)
      if (!event.stopped) listeners.get(keyFor('keydown'))(event)
      return event
    }
  }
}

const activateAction = (actions, label) => event => {
  event.preventDefault()
  actions.push(label)
}

test('desktop floating lyrics toggle skips repeats and text editing', t => {
  const {press, focus} = install(t)
  const extra = {ctrlKey: true, altKey: true}
  focus(fakeTarget())
  press('l', {extra})
  assert.equal(globalThis.windowShortcutPlayer.lyrics, true)
  press('l', {extra: {...extra, repeat: true}})
  focus(fakeTarget({native: 'input'}))
  press('l', {extra})
  assert.equal(globalThis.windowShortcutPlayer.lyrics, true)
  focus(fakeTarget())
  press('l', {extra})
  assert.equal(globalThis.windowShortcutPlayer.lyrics, false)
})

test('Space remains a shortcut on the page without taking the key from input or shortcut capture', t => {
  const {actions, focus, press} = install(t)
  focus(fakeTarget())
  assert.equal(press(' ').defaultPrevented, true)
  assert.equal(press(' ', {extra: {isComposing: true}}).defaultPrevented, false)
  for (const target of [fakeTarget({native: 'input'}), fakeTarget({native: 'textarea'}), fakeTarget({editor: true})]) {
    focus(target)
    assert.equal(press(' ').defaultPrevented, false)
  }
  assert.deepEqual(actions, ['toggle'])
})

test('playback sliders give Space to playback and keep arrow keys and unrelated sliders', t => {
  const {actions, focus, press} = install(t)
  focus(fakeTarget({native: 'input', range: true}))
  assert.equal(press(' ').defaultPrevented, true)
  assert.equal(press('ArrowRight').defaultPrevented, false)
  focus(fakeTarget({native: 'input'}))
  assert.equal(press(' ').defaultPrevented, false)
  assert.deepEqual(actions, ['toggle'])
})

test('focused buttons and lyric controls yield Space while Enter still activates them', t => {
  const {actions, focus, press} = install(t)
  const targets = [fakeTarget({pointer: true}), fakeTarget({role: 'button'})]
  const record = () => actions.push('activate')
  for (const target of targets) {
    focus(target)
    const space = press(' ', {onTarget: record})
    assert.equal(space.defaultPrevented, true)
    assert.equal(space.stopped, true)
    const enter = press('Enter', {onTarget: record})
    assert.equal(enter.defaultPrevented, false)
    assert.equal(enter.stopped, false)
  }
  assert.deepEqual(actions, ['toggle', 'activate', 'toggle', 'activate'])
})

test('a button keeps its Space action once the interception switch is off', t => {
  const {actions, focus, press} = install(t, {spaceIntercept: false})
  const record = () => actions.push('activate')
  focus(fakeTarget({native: 'button'}))
  assert.equal(press(' ', {onTarget: record}).defaultPrevented, false)
  assert.equal(press('Enter', {onTarget: record}).defaultPrevented, false)
  assert.deepEqual(actions, ['activate', 'activate'])
})

test('form controls and switches yield Space while menus keep theirs', t => {
  const {actions, focus, press} = install(t)
  const native = () => actions.push('activate')
  const controlled = [fakeTarget({native: 'select'}), fakeTarget({role: 'listbox'}), fakeTarget({native: 'button', role: 'switch'}), fakeTarget({role: 'checkbox'}), fakeTarget({native: 'button', role: 'radio'}), fakeTarget({native: 'button', role: 'option'}), fakeTarget({native: 'button', role: 'tab'})]
  for (const target of controlled) {
    focus(target)
    const event = press(' ', {onTarget: native})
    assert.equal(event.defaultPrevented, true)
    assert.equal(event.stopped, true)
  }
  for (const target of [fakeTarget({role: 'menu', insideMenu: true}), fakeTarget({native: 'button', insideMenu: true}), fakeTarget({role: 'menuitem', insideMenu: true})]) {
    focus(target)
    const event = press(' ', {onTarget: native})
    assert.equal(event.defaultPrevented, false)
    assert.equal(event.stopped, false)
  }
  assert.deepEqual(actions, [...Array(controlled.length).fill('toggle'), 'activate', 'activate', 'activate'])
})

test('dialogs no longer keep Space from focused controls while the switch is on', t => {
  const {actions, focus, press} = install(t, {modal: true})
  const native = () => actions.push('activate')
  focus(fakeTarget({role: 'button'}))
  const button = press(' ', {onTarget: native})
  assert.equal(button.defaultPrevented, true)
  assert.equal(button.stopped, true)
  focus(fakeTarget({role: 'option'}))
  assert.equal(press(' ', {onTarget: native}).defaultPrevented, true)
  focus(fakeTarget({native: 'input'}))
  assert.equal(press(' ', {onTarget: native}).defaultPrevented, false)
  focus(fakeTarget({native: 'button', playback: true}))
  assert.equal(press(' ', {onTarget: native}).defaultPrevented, false)
  assert.deepEqual(actions, ['toggle', 'toggle', 'activate', 'activate'])
})

test('dialogs keep typed and native Space once the switch is off', t => {
  const {actions, focus, press} = install(t, {modal: true, spaceIntercept: false})
  const native = () => actions.push('activate')
  focus(fakeTarget({native: 'input'}))
  assert.equal(press(' ', {onTarget: native}).defaultPrevented, false)
  focus(fakeTarget({native: 'input', range: true}))
  assert.equal(press(' ', {onTarget: native}).defaultPrevented, false)
  assert.deepEqual(actions, ['activate', 'activate'])
})

test('the window shortcut follows the current Space binding and leaves other shortcuts intact', t => {
  const bindings = defaultShortcuts(false)
  bindings.toggle = {code: 'KeyJ', ctrl: false, meta: false, alt: false, shift: false}
  const {actions, focus, press} = install(t, {bindings})
  focus(fakeTarget({role: 'button'}))
  press(' ', {onTarget: activateAction(actions, 'activate')})
  assert.equal(press('j').defaultPrevented, true)
  focus(fakeTarget({native: 'button'}))
  press('ArrowLeft', {extra: {ctrlKey: true}})
  assert.deepEqual(actions, ['activate', 'toggle', 'previous'])
})

test('opt-out restores song, lyric and button actions while preserving Space on the page', t => {
  const {actions, focus, press} = install(t, {spaceIntercept: false})
  const targets = [fakeTarget({role: 'button', pointer: true}), fakeTarget({pointer: true}), fakeTarget({native: 'button'})]
  const record = () => actions.push('activate')
  for (const target of targets) {
    focus(target)
    assert.equal(press(' ', {onTarget: record}).defaultPrevented, false)
  }
  focus(fakeTarget())
  assert.equal(press(' ').defaultPrevented, true)
  assert.deepEqual(actions, ['activate', 'activate', 'activate', 'toggle'])
})

test('interception leaves text fields and play/pause controls their native Space', t => {
  const {actions, focus, press} = install(t)
  const native = () => actions.push('activate')
  const targets = [fakeTarget({native: 'input'}), fakeTarget({native: 'textarea'}), fakeTarget({editable: true}), fakeTarget({native: 'button', playback: true}), fakeTarget({native: 'audio'}), fakeTarget({native: 'video'})]
  for (const target of targets) {
    focus(target)
    const event = press(' ', {onTarget: native})
    assert.equal(event.defaultPrevented, false)
    assert.equal(event.stopped, false)
  }
  assert.deepEqual(actions, Array(targets.length).fill('activate'))
})

test('held Space intercepts repeats without toggling twice', t => {
  const {actions, focus, press} = install(t)
  focus(fakeTarget({native: 'button'}))
  assert.equal(press(' ').defaultPrevented, true)
  assert.equal(press(' ', {extra: {repeat: true}, onTarget: activateAction(actions, 'activate')}).defaultPrevented, true)
  assert.deepEqual(actions, ['toggle'])
})

test('interception leaves repeatable volume and seek bindings repeating', t => {
  const bindings = defaultShortcuts(false)
  bindings.toggle = null
  bindings.volumeUp = {code: 'Space', ctrl: false, meta: false, alt: false, shift: false}
  const {actions, focus, press} = install(t, {bindings})
  focus(fakeTarget({native: 'button'}))
  press(' ', {extra: {repeat: true}, onTarget: activateAction(actions, 'activate')})
  press(' ')
  assert.deepEqual(actions, ['volume', 'volume'])
})

test('controls keep native Space once the Space binding is removed', t => {
  const bindings = defaultShortcuts(false)
  bindings.toggle = {code: 'KeyJ', ctrl: false, meta: false, alt: false, shift: false}
  const {actions, focus, press} = install(t, {bindings})
  focus(fakeTarget({native: 'button'}))
  const event = press(' ', {onTarget: () => actions.push('activate')})
  assert.equal(event.defaultPrevented, false)
  assert.deepEqual(actions, ['activate'])
  press('j')
  assert.deepEqual(actions, ['activate', 'toggle'])
})

test('interception follows whichever action owns Space', t => {
  const bindings = defaultShortcuts(false)
  bindings.toggle = null
  bindings.next = {code: 'Space', ctrl: false, meta: false, alt: false, shift: false}
  const {actions, focus, press} = install(t, {bindings})
  focus(fakeTarget({native: 'button'}))
  press(' ', {onTarget: activateAction(actions, 'activate')})
  assert.deepEqual(actions, ['next'])
})

test('interception respects menus, shortcut recording and modified Space', t => {
  const bindings = defaultShortcuts(false)
  bindings.next = {code: 'Space', ctrl: true, meta: false, alt: false, shift: false}
  const {actions, focus, press} = install(t, {bindings})
  const native = () => actions.push('activate')
  for (const target of [fakeTarget({native: 'button', insideMenu: true}), fakeTarget({native: 'button', editor: true})]) {
    focus(target)
    const event = press(' ', {onTarget: native})
    assert.equal(event.defaultPrevented, false)
  }
  focus(fakeTarget({native: 'button'}))
  const modified = press(' ', {extra: {shiftKey: true}, onTarget: native})
  assert.equal(modified.defaultPrevented, false)
  const combined = press(' ', {extra: {ctrlKey: true}})
  assert.equal(combined.defaultPrevented, true)
  assert.equal(combined.stopped, false)
  assert.deepEqual(actions, ['activate', 'activate', 'activate', 'next'])
})

test('a Space binding for list search leaves native activation where no list handles it', t => {
  const bindings = defaultShortcuts(false)
  bindings.toggle = null
  bindings.listSearch = {code: 'Space', ctrl: false, meta: false, alt: false, shift: false}
  let active = false
  const {actions, focus, press} = install(t, {bindings, listSearchAvailable: () => active})
  focus(fakeTarget({native: 'button'}))
  const onTarget = () => actions.push('activate')
  assert.equal(press(' ', {onTarget}).defaultPrevented, false)
  active = true
  assert.equal(press(' ', {onTarget}).defaultPrevented, true)
  assert.deepEqual(actions, ['listSearch', 'activate', 'listSearch'])
})

test('mobile hardware keyboards intercept focused controls while the switch is on', t => {
  const {actions, focus, press} = install(t, {mobile: true})
  focus(fakeTarget({native: 'button'}))
  assert.equal(press(' ').defaultPrevented, true)
  focus(fakeTarget())
  assert.equal(press(' ').defaultPrevented, true)
  focus(fakeTarget({native: 'input', range: true}))
  assert.equal(press(' ').defaultPrevented, true)
  assert.deepEqual(actions, ['toggle', 'toggle', 'toggle'])
})

test('shared comboboxes keep Space and arrow keys even when playback interception is on', t => {
  const {actions, focus, press} = install(t)
  focus(fakeTarget({native: 'button', role: 'combobox'}))
  for (const key of [' ', 'ArrowUp', 'ArrowDown', 'Enter']) {
    assert.equal(press(key).defaultPrevented, false)
  }
  assert.deepEqual(actions, [])
})

test('Escape inside non-dialog form inputs blurs the input instead of dispatching back navigation', t => {
  const {actions, focus, press} = install(t)
  for (const target of [fakeTarget({native: 'input'}), fakeTarget({native: 'textarea'}), fakeTarget({native: 'select'}), fakeTarget({editable: true}), fakeTarget({native: 'button', role: 'combobox'}), fakeTarget({role: 'searchbox'})]) {
    focus(target)
    const event = press('Escape')
    assert.equal(event.defaultPrevented, true)
    assert.equal(target.blurred, true)
  }
  assert.deepEqual(actions, [])

  const range = fakeTarget({native: 'input', range: true})
  focus(range)
  assert.equal(press('Escape').defaultPrevented, true)
  assert.equal(range.blurred, false)
  assert.deepEqual(actions, ['back'])

  const input = fakeTarget({native: 'input'})
  focus(input)
  assert.equal(press('BrowserBack').defaultPrevented, true)
  assert.deepEqual(actions, ['back', 'back'])
})

test('Escape inside a modal dialog still dispatches back even when focus is in an input', t => {
  const {actions, focus, press} = install(t, {modal: true})
  const input = fakeTarget({native: 'input'})
  focus(input)
  assert.equal(press('Escape').defaultPrevented, true)
  assert.equal(input.blurred, false)
  assert.deepEqual(actions, ['back'])
})
