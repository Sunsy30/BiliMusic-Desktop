import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import postcss from 'postcss'

const [rowsSource, storageSource] = await Promise.all([readFile('src/shared/rows.css', 'utf8'), readFile('src/features/settings/storage-overview-settings.css', 'utf8')])

function declarations(node) {
  return Object.fromEntries(node.nodes.filter(child => child.type === 'decl').map(({prop, value}) => [prop, value]))
}

function rule(container, selector) {
  const matches = []
  container.walkRules(node => {
    if (node.selector === selector) matches.push(node)
  })
  assert.ok(matches.length > 0, `missing rule ${selector}`)
  return matches[0]
}

test('flex layout primitives avoid flex gap while keeping exact gutters and wrapping', () => {
  const rows = postcss.parse(rowsSource)
  const storage = postcss.parse(storageSource)
  for (const [file, root] of [
    ['src/shared/rows.css', rows],
    ['src/features/settings/storage-overview-settings.css', storage]
  ]) {
    root.walkRules(node => {
      const values = declarations(node)
      if (!/\b(?:inline-)?flex\b/.test(values.display ?? '')) return
      for (const prop of ['gap', 'row-gap', 'column-gap']) {
        assert.equal(values[prop], undefined, `${file} ${node.selector} uses ${prop}`)
      }
    })
  }

  const header = declarations(rule(rows, '.ui-page-header'))
  assert.equal(header.display, 'inline-flex')
  assert.equal(header.width, '100%')
  assert.equal(header['vertical-align'], 'top')
  assert.equal(header['flex-wrap'], 'wrap')
  assert.equal(header['justify-content'], 'flex-end')
  assert.equal(header['--ui-page-header-row-gap'], 'var(--space-sm)')
  assert.equal(header['--ui-page-header-column-gap'], 'var(--layout-row-inline, var(--space-md))')
  assert.equal(header.margin, 'calc(var(--ui-page-header-row-gap) * -0.5) 0')
  assert.equal(header['min-height'], 'calc(var(--layout-tail-size, var(--control-touch)) + var(--ui-page-header-row-gap))')
  assert.equal(declarations(rule(rows, '.ui-page-header > *')).margin, 'calc(var(--ui-page-header-row-gap) * 0.5) 0')
  assert.equal(declarations(rule(rows, '.ui-page-header-actions'))['margin-left'], 'var(--ui-page-header-column-gap)')
  assert.equal(declarations(rule(rows, '.ui-page-header-lead > * + *'))['margin-left'], 'var(--space-sm)')
  assert.equal(declarations(rule(rows, '.ui-tail-actions > * + *'))['margin-left'], 'var(--space-xs)')
  assert.equal(declarations(rule(rows, '.ui-card-item > * + *'))['margin-left'], 'var(--space-md)')
  assert.equal(declarations(rule(rows, '.ui-card-item-main > * + *'))['margin-left'], 'var(--space-md)')
  assert.equal(declarations(rule(storage, '.storage-overview-state > svg'))['margin-right'], 'var(--space-sm)')
})

test('grid tracks and dividers keep old-WebView fallbacks without losing row alignment', () => {
  const rows = postcss.parse(rowsSource)
  const storage = postcss.parse(storageSource)

  const cardColumns = rule(rows, '.ui-card-list')
    .nodes.filter(node => node.type === 'decl' && node.prop === 'grid-template-columns')
    .map(node => node.value)
  assert.deepEqual(cardColumns, ['repeat(auto-fill, minmax(220px, 1fr))', 'repeat(auto-fill, minmax(min(100%, 220px), 1fr))'])
  assert.equal(declarations(rule(rows, '.ui-compact-row'))['grid-template-columns'], '1fr fit-content(50%)')
  assert.equal(declarations(rule(rows, '.ui-media-row'))['grid-template-columns'], '1fr auto')
  assert.equal(declarations(rule(rows, '.ui-media-row-main'))['grid-template-columns'], 'auto 1fr auto')

  assert.equal(declarations(rule(storage, '.storage-volume-head'))['grid-template-columns'], '1fr auto')
  assert.equal(declarations(rule(storage, '.storage-volume-head strong'))['min-width'], '0')
  assert.equal(declarations(rule(storage, '.storage-overview-actions'))['grid-template-columns'], 'auto 1fr')
  const phone = storage.nodes.find(node => node.type === 'atrule' && node.name === 'media' && node.params === '(max-width: 560px)')
  assert.ok(phone, 'storage actions keep their narrow-screen media query')
  assert.equal(declarations(rule(phone, '.storage-overview-actions'))['grid-template-columns'], '1fr')

  const modernMath = []
  rows.walkDecls(node => {
    if (/\bmin(?:max)?\(/.test(node.value)) modernMath.push(`${node.parent.selector}|${node.prop}|${node.value}`)
  })
  assert.deepEqual(modernMath.sort(), ['.ui-card-list|grid-template-columns|repeat(auto-fill, minmax(220px, 1fr))', '.ui-card-list|grid-template-columns|repeat(auto-fill, minmax(min(100%, 220px), 1fr))'])
  storage.walkDecls(node => assert.doesNotMatch(node.value, /\bmin(?:max)?\(/))

  assert.equal(declarations(rule(rows, '.ui-row-group > * + *'))['border-top'], '1px solid var(--line)')
  assert.equal(declarations(rule(rows, ".ui-row-group[data-divided='false'] > * + *"))['border-top'], '0')
  rows.walkRules(node => assert.doesNotMatch(node.selector, /:not\(\[/))
})
