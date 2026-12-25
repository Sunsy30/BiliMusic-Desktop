// Run with Node 22.18+ and Playwright Chromium, or set CHROME_CHANNEL=chrome.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium} from 'playwright'
import {renderThemeStyles} from '../../packages/plugin-sdk/theme.mjs'
import {compilePartRules} from '../../src/features/visual/layoutPartRules.ts'

const sample = new URL('../../plugins/desktop/bilimusic-examples.pocket/layouts/player.json', import.meta.url)
const {presentation} = JSON.parse(await readFile(sample, 'utf8'))
const local = presentation.rules.find(rule => rule.node === 'input' && rule.part === 'control')
assert.ok(local)
const variants = ['ghost', 'plain']
const controls = ['previous', 'next', 'favorite', 'mode', 'queue', 'playPause']
const theme = renderThemeStyles(
  variants.map(variant => ({
    part: 'button',
    variant,
    declarations: {'background-color': 'var(--theme-accent)', color: 'var(--theme-on-accent)'}
  }))
)
const buttons = variants.flatMap(variant => controls.map(control => `<button class="ui-btn visual-host-control" data-visual-control="${control}" data-theme-part="button" data-theme-variant="${variant}">${control}</button>`)).join('')
const hostStyles = await readFile(new URL('../../src/styles/visual-composition.css', import.meta.url), 'utf8')
const scopes = ['preview', 'applied', 'custom', 'sibling', 'palette', 'face', 'ink']
const override = {node: 'input', part: 'previous', property: 'color', value: '#824818'}
const layout = scopes
  .map(scope => {
    const rules = ['preview', 'applied', 'custom'].includes(scope) ? [local] : []
    const palette = {face: 'face', ink: 'ink', sibling: ''}[scope] ?? 'face ink'
    const css = compilePartRules({rules}, scope, scope === 'custom' ? [override] : [])
    return `<section class="${scope === 'preview' ? 'composition-preview-frame' : ''}" data-preview-view="true">
    <div class="visual-layout-surface" data-visual-layout="player" data-layout-palette="${palette}"><div class="presentation-boundary" id="visual-layout-${scope}" data-presentation="${scope}">
      <div data-layout-id="input">${buttons}</div><style>${css}</style>
    </div></div>
  </section>`
  })
  .join('')
const browser = await chromium.launch({channel: process.env.CHROME_CHANNEL})
try {
  const page = await browser.newPage()
  await page.setContent(`<html data-extension-theme="sample"><style>${hostStyles}
:root {--layout-ink:#cceeff;--layout-face:#172331;--theme-accent:#172844;--theme-on-accent:white}</style>
    ${layout}<aside data-host-trusted>${buttons}</aside><style>${theme}</style></html>`)
  const results = await page.locator('button').evaluateAll(nodes =>
    nodes.map(node => ({
      scope: node.closest('[data-presentation]')?.dataset.presentation,
      control: node.dataset.visualControl,
      variant: node.dataset.themeVariant,
      color: getComputedStyle(node).color,
      background: getComputedStyle(node).backgroundColor
    }))
  )
  assert.equal(results.length, (scopes.length + 1) * variants.length * controls.length)
  for (const {scope, control, variant, color, background} of results) {
    const label = [scope, variant, control].join('/')
    if (!scope) {
      assert.notEqual(background, 'rgb(23, 40, 68)', label)
    } else if (['sibling', 'palette', 'face', 'ink'].includes(scope)) {
      assert.equal(background, ['palette', 'face'].includes(scope) ? 'rgb(23, 35, 49)' : 'rgb(23, 40, 68)', label)
      assert.equal(color, ['palette', 'ink'].includes(scope) ? 'rgb(204, 238, 255)' : 'rgb(255, 255, 255)', label)
    } else {
      assert.equal(background, 'rgba(0, 0, 0, 0)', label)
      assert.equal(color, scope === 'custom' && control === 'previous' ? 'rgb(130, 72, 24)' : 'rgb(23, 35, 49)', label)
    }
  }
  const liked = await page.evaluate(() => {
    const scope = document.getElementById('visual-layout-palette')
    const button = scope?.querySelector('button[data-visual-control="favorite"][data-theme-variant="ghost"]')
    if (!scope || !button) throw new Error('Missing palette favorite button')
    scope.style.setProperty('--trusted-danger', '#127a56')
    scope.style.setProperty('--coral', '#b22222')
    button.classList.add('visual-host-liked')
    return getComputedStyle(button).color
  })
  assert.equal(liked, 'rgb(18, 122, 86)', 'palette/ghost/favorite liked')
  console.log('Layout cascade checked', results.length, 'buttons + liked palette', browser.version())
} finally {
  await browser.close()
}
