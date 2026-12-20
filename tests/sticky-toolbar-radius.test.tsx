// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {act, cleanup, fireEvent, render} from '@testing-library/react'
import postcss, {type Declaration} from 'postcss'
import {afterEach, expect, test, vi} from 'vitest'
import {StickyListToolbar} from '../src/shared/StickyListToolbar'
import {renderTheme} from '../packages/plugin-sdk/material-render.mjs'
import {validateThemeDocument} from '../packages/plugin-sdk/theme.mjs'

const [toolbarCss, standardCss, materialCss, rolesCss] = await Promise.all([readFileSync('src/styles/list-toolbar.css', 'utf8'), readFileSync('src/features/plugins/standard.module.css', 'utf8'), readFileSync('src/styles/theme-material.css', 'utf8'), readFileSync('src/styles/material-roles.css', 'utf8')])

function declarations(rule: {nodes?: readonly unknown[]}): Record<string, string> {
  return Object.fromEntries((rule.nodes ?? []).filter((node): node is Declaration => typeof node === 'object' && node !== null && 'type' in node && node.type === 'decl').map(node => [node.prop, node.value] as const))
}

function rules(source: string, selector: string) {
  const found: Record<string, string>[] = []
  postcss.parse(source).walkRules(rule => {
    if (
      rule.selector
        .split(',')
        .map(part => part.trim())
        .includes(selector)
    )
      found.push(declarations(rule))
  })
  return found
}

function rule(source: string, selector: string) {
  const found = rules(source, selector)
  expect(found.length, `missing rule ${selector}`).toBeGreaterThan(0)
  return found[0]
}

function selectorRules(source: string, fragment: string) {
  const found: {selector: string; values: Record<string, string>}[] = []
  postcss.parse(source).walkRules(rule => {
    if (rule.selector.includes(fragment)) found.push({selector: rule.selector, values: declarations(rule)})
  })
  return found
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('list, download and standard fixed bars keep a rounded foreground over square corner backing', () => {
  const baseToolbar = rule(toolbarCss, '.playlist-sticky-toolbar')
  expect(baseToolbar['--playlist-toolbar-radius']).toBe('var(--bm-overlay-radius,20px)')
  expect(baseToolbar['border-radius']).toBe('20px')
  expect(rule(toolbarCss, '.playlist-sticky-toolbar[data-stuck="true"]')['border-radius']).toBe('0')
  for (const entry of selectorRules(toolbarCss, '.playlist-sticky-toolbar.playlist-sticky-toolbar')) {
    expect(entry.values.background).toContain('linear-gradient(var(--panel),var(--panel))')
    expect(entry.values.background.match(/var\(--playlist-toolbar-radius\)/g)).toHaveLength(8)
  }
  const toolbarForeground = rule(toolbarCss, '.playlist-sticky-toolbar::after')
  expect(toolbarForeground).toMatchObject({
    position: 'absolute',
    top: '0',
    right: '0',
    bottom: '0',
    left: '0',
    'z-index': '0',
    'pointer-events': 'none',
    'border-radius': 'var(--playlist-toolbar-radius)',
    background: 'var(--playlist-toolbar-background,var(--base))',
    'box-shadow': 'var(--playlist-toolbar-shadow,none)'
  })
  expect(rule(toolbarCss, '.playlist-sticky-toolbar>*')).toMatchObject({position: 'relative', 'z-index': '1'})

  const sticky = rule(standardCss, '.stickyHeader')
  expect(sticky['--playlist-toolbar-radius']).toBe('var(--bm-overlay-radius, 20px)')
  expect(sticky['border-radius']).toBe('20px')
  expect(rule(standardCss, ".stickyHeader[data-stuck='true']")).toEqual({'border-radius': '0'})
  const persistent = rule(standardCss, '.persistentHeader')
  expect(persistent['--playlist-toolbar-radius']).toBe('var(--bm-overlay-radius, 20px)')
  expect(persistent['border-radius']).toBeUndefined()
  for (const entry of selectorRules(standardCss, '.stickyHeader.stickyHeader')) {
    expect(entry.values.background).toContain('linear-gradient(var(--panel), var(--panel))')
    expect(entry.values.background.match(/var\(--playlist-toolbar-radius\)/g)).toHaveLength(8)
  }
  for (const selector of ['.stickyHeader::after', '.persistentHeader::after']) {
    expect(rule(standardCss, selector)).toMatchObject({
      position: 'absolute',
      top: '0',
      right: '0',
      bottom: '0',
      left: '0',
      'z-index': '0',
      'pointer-events': 'none',
      'border-radius': 'var(--playlist-toolbar-radius)',
      background: 'var(--playlist-toolbar-background, var(--base))'
    })
  }
  for (const selector of ['.stickyHeader > *', '.persistentHeader > *']) {
    expect(rule(standardCss, selector)).toMatchObject({position: 'relative', 'z-index': '1'})
  }
})

test('material paint targets the rounded foreground and keeps legacy blur and no-blur fallbacks', () => {
  const stuck = selectorRules(materialCss, '.playlist-sticky-toolbar[data-stuck="true"]::after')
  expect(stuck.length).toBeGreaterThan(0)
  expect(stuck[0].values.background).toContain('var(--bm-overlay-fill')
  expect(stuck[0].values['box-shadow']).toContain('var(--bm-overlay-shadow')
  expect(stuck[0].values['-webkit-backdrop-filter']).toContain('var(--bm-overlay-filter')
  expect(stuck[0].values['-webkit-backdrop-filter']).toContain('var(--material-overlay-filter')
  expect(selectorRules(materialCss, '.standard-sticky-header[data-sticky-mode="persistent"]::after').length).toBeGreaterThan(0)
  for (const selector of ['.playlist-sticky-toolbar[data-stuck="true"]', '.standard-sticky-header[data-sticky-mode="persistent"]']) {
    for (const entry of selectorRules(materialCss, selector)) {
      if (!entry.selector.includes('::after')) {
        expect(Object.keys(entry.values)).toEqual(['--playlist-toolbar-background'])
        continue
      }
      for (const property of ['position', 'top', 'margin', 'padding', 'border-radius', 'width', 'height']) expect(entry.values[property]).toBeUndefined()
    }
  }
  const fallbackRules = [':root[data-platform="android"]', '@media (prefers-reduced-transparency: reduce)', '@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))']
  for (const marker of fallbackRules) {
    expect(materialCss).toContain(marker)
  }
  const fallbacks = selectorRules(materialCss, '.standard-sticky-header[data-sticky-mode="persistent"]::after').filter(entry => entry.values.background === 'var(--panel)')
  expect(fallbacks.length).toBeGreaterThanOrEqual(3)
  for (const entry of fallbacks) {
    expect(entry.values['-webkit-backdrop-filter']).toBe('none')
    expect(entry.values['backdrop-filter']).toBe('none')
  }
  expect(rolesCss).toContain('border-radius: var(--playlist-toolbar-radius, inherit)')
  expect(rule(toolbarCss, '.playlist-sticky-toolbar::before')['z-index']).toBe('1')
  for (const selector of ['.stickyHeader::before', '.persistentHeader::before']) expect(rule(standardCss, selector)['z-index']).toBe('1')
})

test('theme compiler supplies overlay radius to new themes and preserves the old 20px fallback', () => {
  const legacy = validateThemeDocument(JSON.parse(readFileSync('docs/plugin-platform/examples/material.json', 'utf8')))
  const glass = validateThemeDocument(JSON.parse(readFileSync('plugins/desktop/bilimusic-examples.cover-glass/themes/material.json', 'utf8')))
  for (const mode of ['light', 'dark'] as const) {
    const oldTheme = renderTheme(legacy, mode, 'standard')
    expect(oldTheme.material.tokens['--bm-overlay-radius']).toBeUndefined()
    expect(oldTheme.material.tokens['--material-overlay-filter']).toContain('blur(14px)')
    const newTheme = renderTheme(glass, mode, 'standard')
    expect(newTheme.material.tokens['--bm-overlay-radius']).toBe('24px')
    expect(newTheme.material.tokens['--bm-overlay-filter']).toContain('blur(26px)')
    expect(newTheme.material.tokens['--bm-overlay-fill']).toBeTruthy()
    expect(newTheme.material.tokens['--bm-overlay-shadow']).toContain('inset')
  }
})

test('sticky state accounts for scroll padding when the browser sticks the toolbar below it', () => {
  const style = document.createElement('style')
  style.textContent = '.playlist-sticky-toolbar { position: sticky; top: 0px; }'
  document.head.appendChild(style)
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback)
    return frames.length
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  const {container} = render(
    <div className="stage-scroll" style={{paddingTop: '12px'}}>
      <StickyListToolbar>工具</StickyListToolbar>
      <div>列表</div>
    </div>
  )
  const scroller = container.querySelector('.stage-scroll') as HTMLElement
  const header = container.querySelector('.playlist-sticky-toolbar') as HTMLElement
  const rect = (top: number, height: number) => ({x: 0, y: top, top, bottom: top + height, left: 0, right: 320, width: 320, height, toJSON: () => ({})}) as DOMRect
  Object.defineProperty(scroller, 'getBoundingClientRect', {configurable: true, value: () => rect(40, 600)})
  Object.defineProperty(header, 'getBoundingClientRect', {configurable: true, value: () => rect(52, 44)})
  Object.defineProperty(scroller, 'clientHeight', {configurable: true, value: 600})
  Object.defineProperty(scroller, 'scrollTop', {configurable: true, writable: true, value: 120})
  fireEvent.scroll(scroller)
  act(() => {
    for (const callback of frames.splice(0)) callback(0)
  })
  expect(header.dataset.stuck).toBe('true')
  style.remove()
})
