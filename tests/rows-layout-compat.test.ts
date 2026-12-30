import {readFile} from 'node:fs/promises'
import postcss, {type AtRule, type Container, type Declaration, type Root, type Rule} from 'postcss'
import {expect, test} from 'vitest'

const [rowsSource, storageSource, settingsSource] = await Promise.all([readFile('src/shared/rows.css', 'utf8'), readFile('src/features/settings/storage-overview-settings.css', 'utf8'), readFile('src/styles/components/settings.css', 'utf8')])

function declarations(node: Container): Record<string, string> {
  return Object.fromEntries(node.nodes?.filter((child): child is Declaration => child.type === 'decl').map(declaration => [declaration.prop, declaration.value] as const) ?? [])
}

function rule(container: Container, selector: string): Rule {
  const matches: Rule[] = []
  container.walkRules(node => {
    if (node.selector === selector) matches.push(node)
  })
  expect(matches.length, `missing rule ${selector}`).toBeGreaterThan(0)
  return matches[0]
}

test('flex layout primitives avoid flex gap while keeping exact gutters and wrapping', () => {
  const rows = postcss.parse(rowsSource)
  const storage = postcss.parse(storageSource)
  const files: [string, Root][] = [
    ['src/shared/rows.css', rows],
    ['src/features/settings/storage-overview-settings.css', storage]
  ]
  for (const [file, root] of files) {
    root.walkRules(node => {
      const values = declarations(node)
      if (!/\b(?:inline-)?flex\b/.test(values.display ?? '')) return
      for (const prop of ['gap', 'row-gap', 'column-gap']) {
        expect(values[prop], `${file} ${node.selector} uses ${prop}`).toBeUndefined()
      }
    })
  }

  const header = declarations(rule(rows, '.ui-page-header'))
  expect(header.display).toBe('inline-flex')
  expect(header.width).toBe('100%')
  expect(header['vertical-align']).toBe('top')
  expect(header['flex-wrap']).toBe('wrap')
  expect(header['justify-content']).toBe('flex-end')
  expect(header['--ui-page-header-row-gap']).toBe('var(--space-sm)')
  expect(header['--ui-page-header-column-gap']).toBe('var(--layout-row-inline, var(--space-md))')
  expect(header.margin).toBe('calc(var(--ui-page-header-row-gap) * -0.5) 0')
  expect(header['min-height']).toBe('calc(var(--layout-tail-size, var(--control-touch)) + var(--ui-page-header-row-gap))')
  expect(declarations(rule(rows, '.ui-page-header > *')).margin).toBe('calc(var(--ui-page-header-row-gap) * 0.5) 0')
  expect(declarations(rule(rows, '.ui-page-header-actions'))['margin-left']).toBe('var(--ui-page-header-column-gap)')
  expect(declarations(rule(rows, '.ui-page-header-lead > * + *'))['margin-left']).toBe('var(--space-sm)')
  expect(declarations(rule(rows, '.ui-tail-actions > * + *'))['margin-left']).toBe('var(--space-xs)')
  expect(declarations(rule(rows, '.ui-card-item > * + *'))['margin-left']).toBe('var(--space-md)')
  expect(declarations(rule(rows, '.ui-card-item-main > * + *'))['margin-left']).toBe('var(--space-md)')
  expect(declarations(rule(storage, '.storage-overview-state > svg'))['margin-right']).toBe('var(--space-sm)')
})

test('grid tracks and dividers keep old-WebView fallbacks without losing row alignment', () => {
  const rows = postcss.parse(rowsSource)
  const storage = postcss.parse(storageSource)

  const cardColumns = rule(rows, '.ui-card-list')
    .nodes.filter((node): node is Declaration => node.type === 'decl' && node.prop === 'grid-template-columns')
    .map(node => node.value)
  expect(cardColumns).toEqual(['repeat(auto-fill, minmax(220px, 1fr))', 'repeat(auto-fill, minmax(min(100%, 220px), 1fr))'])
  expect(declarations(rule(rows, '.ui-compact-row'))['grid-template-columns']).toBe('1fr fit-content(50%)')
  expect(declarations(rule(rows, '.ui-media-row'))['grid-template-columns']).toBe('1fr auto')
  expect(declarations(rule(rows, '.ui-media-row-main'))['grid-template-columns']).toBe('auto 1fr auto')

  expect(declarations(rule(storage, '.storage-volume-head'))['grid-template-columns']).toBe('1fr auto')
  expect(declarations(rule(storage, '.storage-volume-head strong'))['min-width']).toBe('0')
  // The total now shares a row with a fixed refresh icon, even on phones.
  expect(declarations(rule(storage, '.storage-overview-actions'))['grid-template-columns']).toBe('1fr auto')
  expect(declarations(rule(storage, '.storage-section-head'))['grid-template-columns']).toBe('1fr auto')
  expect(declarations(rule(storage, '.storage-cleanup-dialog .storage-cleanup-item'))['grid-template-columns']).toBe('auto 1fr auto')
  const phone = storage.nodes.find((node): node is AtRule => node.type === 'atrule' && node.name === 'media' && node.params === '(max-width: 400px)')
  if (!phone) throw new Error('missing compact confirmation footer')
  expect(declarations(rule(phone, '.storage-selected'))['flex-basis']).toBe('100%')

  const modernMath: string[] = []
  rows.walkDecls(node => {
    if (/\bmin(?:max)?\(/.test(node.value)) modernMath.push(`${node.parent?.type === 'rule' ? node.parent.selector : undefined}|${node.prop}|${node.value}`)
  })
  expect(modernMath.sort()).toEqual(['.ui-card-list|grid-template-columns|repeat(auto-fill, minmax(220px, 1fr))', '.ui-card-list|grid-template-columns|repeat(auto-fill, minmax(min(100%, 220px), 1fr))'])
  storage.walkDecls(node => expect(node.value).not.toMatch(/\bmin(?:max)?\(/))

  expect(declarations(rule(rows, '.ui-row-group > * + *'))['border-top']).toBe('1px solid var(--line)')
  expect(declarations(rule(rows, ".ui-row-group[data-divided='false'] > * + *"))['border-top']).toBe('0')
  rows.walkRules(node => expect(node.selector).not.toMatch(/:not\(\[/))
})

test('output setting row avoids chrome66-incompatible min/minmax math functions', () => {
  const settings = postcss.parse(settingsSource)
  const outputRules: Rule[] = []
  settings.walkRules(node => {
    if (node.selector.includes('.output-setting')) outputRules.push(node)
  })
  expect(outputRules.length).toBeGreaterThan(0)
  for (const outputRule of outputRules) {
    outputRule.walkDecls(node => {
      expect(node.value, `${outputRule.selector} ${node.prop}`).not.toMatch(/\bmin(?:max)?\(/)
    })
  }
  expect(declarations(rule(settings, '.settings-card.output-setting > .ui-select'))['max-width']).toBe('22rem')
  const medium = settings.nodes.find((node): node is AtRule => node.type === 'atrule' && node.name === 'media' && node.params === '(max-width: 58rem)')
  if (!medium) throw new Error('missing medium viewport max-width rule for output-setting')
  expect(declarations(rule(medium, '.settings-card.output-setting > .ui-select'))['max-width']).toBe('38vw')
  const narrow = settings.nodes.find((node): node is AtRule => node.type === 'atrule' && node.name === 'media' && node.params === '(max-width: 560px)')
  if (!narrow) throw new Error('missing narrow viewport grid rule for output-setting')
  expect(declarations(rule(narrow, '.settings-group-body .settings-card.output-setting'))['grid-template-columns']).toBe('auto 1fr')
  expect(declarations(rule(narrow, '.settings-group-body .settings-card.output-setting > div:nth-child(2)'))['min-width']).toBe('0')
})
