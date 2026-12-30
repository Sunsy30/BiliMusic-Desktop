import '../../scripts/test-guard.mjs'
// Component tests run in jsdom so React Testing Library can drive the real
// disclosure rows: clicking a summary, typing in the percentage field and
// reading the accessibility tree all need a DOM.
import {JSDOM} from 'jsdom'

const GLOBALS = ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'HTMLInputElement', 'HTMLDetailsElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'PointerEvent']

export function installDom() {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'https://tauri.localhost/',
    pretendToBeVisual: true
  })
  const {window} = dom
  for (const name of GLOBALS) {
    const value = name === 'getComputedStyle' ? window.getComputedStyle.bind(window) : window[name]
    Object.defineProperty(globalThis, name, {value, configurable: true, writable: true})
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  return dom
}

export function removeDom(dom) {
  const current = globalThis.window === dom.window
  dom.window.close()
  if (!current) return
  for (const name of GLOBALS) delete globalThis[name]
  delete globalThis.IS_REACT_ACT_ENVIRONMENT
}
