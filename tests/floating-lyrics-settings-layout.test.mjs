import '../scripts/test-guard.mjs'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {JSDOM} from 'jsdom'
import {loadComponent} from './helpers/component-fixture.mjs'

const dom = new JSDOM('<!doctype html>', {url: 'http://localhost', pretendToBeVisual: true})
for (const name of ['window', 'document', 'localStorage', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, name, {value: name === 'window' ? dom.window : dom.window[name], configurable: true})
}
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
}
localStorage.setItem('bilimusic-floating-lyrics-style-v1', JSON.stringify({fontSize: 48, language: 'bilingual'}))

const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {cleanup, render, within} = require('@testing-library/react')
let capability
const {FloatingLyricsSettings} = await loadComponent('src/features/settings/FloatingLyricsSettings.tsx', {
  react: require('react'),
  '../../services/floatingLyrics': {
    floatingCapability: async () => capability,
    setFloatingLyrics: async () => {},
    useFloatingLyrics: () => ({enabled: false, busy: false, error: ''})
  },
  '../../services/platform': {isMobile: true, isAndroid: true, isOHOS: false},
  '../../services/desktopApi': {commandErrorMessage: String}
})

const {FloatingCenteredLines} = await loadComponent('src/features/lyrics/FloatingCenteredLines.tsx', {react: require('react')})

test.afterEach(cleanup)
test.after(() => dom.window.close())

async function open(support) {
  capability = {supported: true, enabled: false, ...support}
  const view = render(createElement(FloatingLyricsSettings))
  view.container.querySelector('details').open = true
  await view.findByLabelText('悬浮歌词样式预览')
  return view
}

test('preview and palette precede language, alignment and size, with lock controls below', async () => {
  const view = await open()
  const [top, bottom] = view.container.querySelectorAll('.floating-settings-row')
  const preview = within(top).getByLabelText('悬浮歌词样式预览')
  assert.ok(top.firstElementChild === preview)
  assert.equal(preview.style.getPropertyValue('--preview-font-size'), '48px')
  assert.equal(preview.querySelectorAll('.floating-lyric-viewport').length, 2)
  assert(within(top).getByRole('group', {name: '歌词配色'}))
  assert(within(bottom.firstElementChild).getByRole('group', {name: '悬浮歌词语言'}))
  assert(view.getByRole('button', {name: '音译'}))
  assert(within(bottom.firstElementChild).getByRole('group', {name: '歌词对齐'}))
  assert.equal(within(bottom.lastElementChild).getByRole('slider', {name: '悬浮歌词字号'}).value, '48')
  const lock = view.getByRole('checkbox', {name: '锁定悬浮歌词位置'})
  assert(bottom.compareDocumentPosition(lock) & window.Node.DOCUMENT_POSITION_FOLLOWING)
})

test('system-disabled colors leave one preview in the first row', async () => {
  const view = await open({colorSupported: false, lockSupported: false})
  const [top, bottom] = view.container.querySelectorAll('.floating-settings-row')
  assert.equal(top.children.length, 1)
  assert.ok(top.firstElementChild === view.getByLabelText('悬浮歌词样式预览'))
  assert.ok(view.queryByRole('group', {name: '歌词配色'}) === null)
  assert(within(bottom).getByRole('slider', {name: '悬浮歌词字号'}))
  assert.ok(view.queryByRole('checkbox', {name: '锁定悬浮歌词位置'}) === null)
})

test('a finished long scrolling sentence stays highlighted beside the final active short row', () => {
  const widths = new Map([
    ['一句远超窗口宽度的长歌词', 300],
    ['收尾短句', 50]
  ])
  const element = dom.window.Element.prototype
  const clientWidth = Object.getOwnPropertyDescriptor(dom.window.HTMLElement.prototype, 'clientWidth')
  const bounds = Object.getOwnPropertyDescriptor(element, 'getBoundingClientRect')
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', {configurable: true, get: () => 200})
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value() {
      return {width: widths.get(this.textContent) ?? 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {}}
    }
  })
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window)
  try {
    const lines = [
      {timeMs: 0, text: '一句远超窗口宽度的长歌词'},
      {timeMs: 1000, text: '收尾短句'}
    ]
    const view = render(createElement(FloatingCenteredLines, {lines, timeMs: 2500, fontSize: 28, identityPrefix: 'flow', className: 'floating-lyric-lines'}))
    const scrolling = view.container.querySelector('[data-slot="0"]')
    assert.ok(scrolling?.querySelector('.floating-lyric-viewport'), 'the finished long sentence remains in the scrolling context row')
    assert.match(scrolling.className, /\bcurrent\b/, 'the finished scrolling sentence keeps its sung highlight')
    assert.match(view.container.querySelector('[data-slot="1"]').className, /\bcurrent\b/, 'the final short sentence is active')
  } finally {
    if (clientWidth) Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', clientWidth)
    else delete dom.window.HTMLElement.prototype.clientWidth
    if (bounds) Object.defineProperty(element, 'getBoundingClientRect', bounds)
    else delete element.getBoundingClientRect
    delete globalThis.getComputedStyle
  }
})

test('centered lyrics reuse geometry across clock frames but refresh timings, text and font size', t => {
  const element = dom.window.Element.prototype
  const clientWidth = Object.getOwnPropertyDescriptor(element, 'clientWidth')
  let reads = 0
  let width = 200
  let resize
  const previousObserver = globalThis.ResizeObserver
  globalThis.ResizeObserver = class {
    constructor(callback) {
      resize = callback
    }
    observe() {}
    disconnect() {}
  }
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window)
  Object.defineProperty(element, 'clientWidth', {configurable: true, get: () => width})
  t.after(() => {
    Object.defineProperty(element, 'clientWidth', clientWidth)
    globalThis.ResizeObserver = previousObserver
    delete globalThis.getComputedStyle
  })
  t.mock.method(element, 'getBoundingClientRect', function () {
    if (this.closest('.floating-flow-measure')) reads++
    return {width: 60}
  })
  const frame = (start, fontSize = 28, single = false) =>
    createElement(FloatingCenteredLines, {
      lines: single
        ? [{text: '新歌', timeMs: 0}]
        : [
            {text: '早晨', timeMs: 0},
            {text: '日落', timeMs: start}
          ],
      fontSize,
      timeMs: 500,
      identityPrefix: 'player',
      className: 'floating-lyric-lines'
    })
  const view = render(frame(1000))
  const active = () => view.container.querySelector('.floating-flow-segment.current')?.textContent
  assert.equal(active(), '早晨')
  for (let n = 0; n < 10; n++) view.rerender(frame(300))
  assert.equal(active(), '日落')
  assert.equal(reads, 2)
  width = 100
  require('@testing-library/react').act(() => resize())
  assert.equal(view.container.querySelectorAll('[data-flow-row]').length, 2)
  assert.equal(reads, 2)
  view.rerender(frame(300, 32))
  assert.equal(reads, 4)
  view.rerender(frame(300, 32, true))
  assert.equal(active(), '新歌')
  assert.equal(reads, 5)
})

async function withMeasuredWidths(widths, run) {
  const element = dom.window.Element.prototype
  const html = dom.window.HTMLElement.prototype
  const clientWidth = Object.getOwnPropertyDescriptor(html, 'clientWidth')
  const bounds = Object.getOwnPropertyDescriptor(element, 'getBoundingClientRect')
  Object.defineProperty(html, 'clientWidth', {configurable: true, get: () => 200})
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value() {
      return {width: widths.get(this.textContent) ?? 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {}}
    }
  })
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window)
  try {
    await run()
  } finally {
    if (clientWidth) Object.defineProperty(html, 'clientWidth', clientWidth)
    else delete html.clientWidth
    if (bounds) Object.defineProperty(element, 'getBoundingClientRect', bounds)
    else delete element.getBoundingClientRect
    delete globalThis.getComputedStyle
  }
}

test('centered translation rows pack translated sentences and keep long ones scrolling', async () => {
  const lines = [
    {timeMs: 0, text: '原文一', translation: '短译'},
    {timeMs: 1000, text: '原文二', translation: '第二句译文'},
    {timeMs: 2000, text: '原文三', translation: '超长译文需要滚动展示'}
  ]
  const widths = new Map([
    ['短译', 60],
    ['第二句译文', 80],
    ['超长译文需要滚动展示', 300]
  ])
  await withMeasuredWidths(widths, () => {
    const view = render(createElement(FloatingCenteredLines, {lines, timeMs: 1500, fontSize: 28, identityPrefix: 'translation', language: 'translation', className: 'floating-lyric-lines'}))
    const rows = view.container.querySelectorAll('[data-flow-row]')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].textContent, '短译第二句译文')
    assert.equal(rows[0].querySelectorAll('.floating-flow-segment').length, 2)
    assert.equal(view.container.querySelector('.floating-flow-segment.current')?.textContent, '第二句译文')
    assert.equal(view.container.querySelectorAll('.floating-lyric-viewport').length, 1, 'the long translation keeps its own scrolling row')
    assert.match(view.container.querySelector('[data-slot="1"]').className, /\bupcoming\b/)
    cleanup()
    const longView = render(createElement(FloatingCenteredLines, {lines, timeMs: 2500, fontSize: 28, identityPrefix: 'translation-long', language: 'translation', className: 'floating-lyric-lines'}))
    const longRow = longView.container.querySelector('[data-slot="1"]')
    assert.match(longRow.className, /\bcurrent\b/)
    assert.equal(longRow.querySelectorAll('.floating-lyric-viewport').length, 1)
    assert.equal(longRow.textContent, '超长译文需要滚动展示')
  })
})

test('centered bilingual rows show the original above its translation, one sentence per row, and scroll long rows', async () => {
  const lines = [
    {timeMs: 0, text: '短原文', translation: '短译文'},
    {timeMs: 1000, text: '这是一句很长的原文句子', translation: 'This is a very long translated sentence'}
  ]
  const widths = new Map([
    ['短原文', 60],
    ['短译文', 50],
    ['这是一句很长的原文句子', 300],
    ['This is a very long translated sentence', 320]
  ])
  await withMeasuredWidths(widths, () => {
    const short = render(createElement(FloatingCenteredLines, {lines, timeMs: 100, fontSize: 28, identityPrefix: 'bilingual-short', language: 'bilingual', className: 'floating-lyric-lines'}))
    const shortRows = short.container.querySelectorAll('.floating-lyric-line')
    assert.equal(shortRows.length, 2)
    assert.equal(shortRows[0].textContent, '短原文')
    assert.equal(shortRows[1].textContent, '短译文')
    assert.ok(shortRows[0].hasAttribute('data-flow-row'))
    assert.ok(shortRows[1].hasAttribute('data-flow-row'))
    assert.match(shortRows[0].className, /\bcurrent\b/)
    assert.match(shortRows[1].className, /\bupcoming\b/)
    cleanup()
    const long = render(createElement(FloatingCenteredLines, {lines, timeMs: 1500, fontSize: 28, identityPrefix: 'bilingual-long', language: 'bilingual', className: 'floating-lyric-lines'}))
    const longRows = long.container.querySelectorAll('.floating-lyric-line')
    assert.equal(longRows.length, 2)
    assert.equal(longRows[0].textContent, '这是一句很长的原文句子')
    assert.equal(longRows[1].textContent, 'This is a very long translated sentence')
    assert.equal(longRows[0].querySelectorAll('.floating-lyric-viewport').length, 1)
    assert.equal(longRows[1].querySelectorAll('.floating-lyric-viewport').length, 1)
    assert.equal(longRows[0].querySelectorAll('.floating-flow-segment').length, 0, 'each bilingual row holds one sentence')
    assert.equal(longRows[1].querySelectorAll('.floating-flow-segment').length, 0, 'each bilingual row holds one sentence')
  })
})

test('centered bilingual settings preview keeps the original above the translation', async () => {
  const view = await open()
  const center = within(view.container).getByRole('button', {name: '居中'})
  require('@testing-library/react').act(() => center.click())
  const preview = view.getByLabelText('悬浮歌词样式预览')
  assert.ok(preview.querySelector('[data-floating-layout="flow"]'))
  const rows = preview.querySelectorAll('.floating-lyric-line')
  assert.equal(rows.length, 2)
  assert.equal(rows[0].textContent, '听')
  assert.equal(rows[1].textContent, 'Listen')
})

test('floating lyric backdrop toggle updates the preview and enables tone and opacity controls', async () => {
  const view = await open()
  const toggle = view.getByRole('checkbox', {name: '开启歌词背景'})
  const slider = view.getByRole('slider', {name: '歌词背景不透明度'})
  const stage = view.container.querySelector('.floating-preview-stage')
  assert.equal(toggle.checked, false)
  assert.equal(slider.disabled, true)
  assert.equal(stage.getAttribute('data-background'), null)
  require('@testing-library/react').act(() => toggle.click())
  assert.equal(toggle.checked, true)
  assert.equal(slider.disabled, false)
  assert.equal(slider.value, '60')
  assert.equal(stage.getAttribute('data-background'), 'true')
  assert.equal(stage.getAttribute('data-background-tone'), 'dark')
  require('@testing-library/react').act(() => within(view.container).getByRole('button', {name: '浅色'}).click())
  assert.equal(stage.getAttribute('data-background-tone'), 'light')
  assert.equal(within(view.container).getByRole('button', {name: '浅色'}).getAttribute('aria-pressed'), 'true')
})

test('preview stage omits data-background when backdrop is unsupported on the platform', async () => {
  localStorage.setItem('bilimusic-floating-lyrics-style-v1', JSON.stringify({fontSize: 32, background: true, backgroundTone: 'dark'}))
  const {FloatingLyricsSettings: UnsupportedBackdropSettings} = await loadComponent('src/features/settings/FloatingLyricsSettings.tsx', {
    react: require('react'),
    '../../services/floatingLyrics': {
      floatingCapability: async () => ({supported: true, enabled: false}),
      setFloatingLyrics: async () => {},
      useFloatingLyrics: () => ({enabled: false, busy: false, error: ''})
    },
    '../../services/platform': {isMobile: true, isAndroid: false, isOHOS: false},
    '../../services/desktopApi': {commandErrorMessage: String}
  })
  const view = render(createElement(UnsupportedBackdropSettings))
  view.container.querySelector('details').open = true
  await view.findByLabelText('悬浮歌词样式预览')
  const stage = view.container.querySelector('.floating-preview-stage')
  assert.equal(stage.getAttribute('data-background'), null)
  assert.equal(stage.getAttribute('data-background-tone'), null)
  assert.ok(view.queryByRole('checkbox', {name: '开启歌词背景'}) === null)
})
