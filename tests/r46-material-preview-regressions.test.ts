import {readFileSync, readdirSync} from 'node:fs'
import {join, relative} from 'node:path'
import postcss, {type Rule} from 'postcss'
import {expect, test} from 'vitest'

// These styles are shared with the car edition, whose chrome66 target only
// understands the prefixed property, so their reduced-transparency overrides
// declare only that property. Standard-only stylesheets still declare both.
const carSharedCss = new Set(['src/styles/collections.css', 'src/styles/components/floating.css', 'src/styles/global.css', 'src/styles/theme.css'])

function cssFiles(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const file = join(dir, entry.name)
    if (entry.isDirectory()) return cssFiles(file)
    return entry.isFile() && entry.name.endsWith('.css') ? [file] : []
  })
}

function declarations(rule: Rule) {
  const values: Record<string, string> = {}
  rule.walkDecls(decl => {
    values[decl.prop] = decl.value.replace(/\s+/g, ' ').trim()
  })
  return values
}

function normalizedSelector(selector: string) {
  return selector
    .replace(/[ \n\r\t]+/g, ' ')
    .trim()
    .split(',')
    .map(part => part.trim())
    .join(',')
    .split('>')
    .map(part => part.trim())
    .join('>')
}

function selectorCovers(candidate: string, selector: string) {
  const list = normalizedSelector(candidate)
  const target = normalizedSelector(selector)
  return list === target || list.startsWith(`${target},`) || list.endsWith(`,${target}`) || list.includes(`,${target},`)
}

test('reduced transparency disables every hardcoded host backdrop blur', () => {
  const failures: string[] = []
  let checked = 0
  for (const file of cssFiles(join(process.cwd(), 'src'))) {
    const relativeFile = relative(process.cwd(), file).replace(/\\/g, '/')
    const root = postcss.parse(readFileSync(file, 'utf8'))
    const reduced: {selector: string; values: Record<string, string>}[] = []
    root.walkAtRules('media', at => {
      if (!/prefers-reduced-transparency\s*:\s*reduce/.test(at.params)) return
      at.walkRules(rule => {
        const values = declarations(rule)
        const prefixed = values['-webkit-backdrop-filter'] === 'none'
        const unprefixed = values['backdrop-filter'] === 'none'
        if (prefixed && (unprefixed || carSharedCss.has(relativeFile))) reduced.push({selector: rule.selector, values})
      })
    })
    const direct = new Map<string, string>()
    root.walkRules(rule => {
      const values = declarations(rule)
      for (const property of ['-webkit-backdrop-filter', 'backdrop-filter'] as const) {
        const value = values[property]
        if (value && value.includes('blur(') && !value.includes('var(')) direct.set(normalizedSelector(rule.selector), value)
      }
    })
    for (const [selector, value] of direct) {
      checked++
      if (!reduced.some(entry => selectorCovers(entry.selector, selector))) failures.push(`${relative(process.cwd(), file)}: ${selector} (${value})`)
    }
  }
  expect(failures).toEqual([])
  expect(checked).toBeGreaterThanOrEqual(16)
})

test('reduced transparency gives static dock controls an opaque fallback background', () => {
  const root = postcss.parse(readFileSync(join(process.cwd(), 'src/styles/immersive.css'), 'utf8'))
  const matched: {selector: string; values: Record<string, string>}[] = []
  root.walkAtRules('media', at => {
    if (!/prefers-reduced-transparency\s*:\s*reduce/.test(at.params)) return
    at.walkRules(rule => {
      matched.push({selector: normalizedSelector(rule.selector), values: declarations(rule)})
    })
  })
  const dock = matched.find(entry => entry.selector.includes('.player-dock [data-dock-track="lyrics"] .dock-track') && entry.selector.includes('.dock-heart'))
  expect(dock?.values).toMatchObject({
    background: 'var(--panel)',
    '-webkit-backdrop-filter': 'none',
    'backdrop-filter': 'none'
  })
})

test('tablet portrait wide player preview overrides compact dock hiding', () => {
  const root = postcss.parse(readFileSync(join(process.cwd(), 'src/features/settings/composition-preview.css'), 'utf8'))
  const rules: {selector: string; values: Record<string, string>}[] = []
  root.walkAtRules('media', at => {
    if (!/max-width\s*:\s*960px/.test(at.params)) return
    at.walkRules(rule => {
      rules.push({selector: normalizedSelector(rule.selector), values: declarations(rule)})
    })
  })
  const prefix = normalizedSelector(".composition-preview-frame[data-preview-view='true'] .composition-preview-surface.builtin-wide-player-layout .player-dock")
  const previewRules = rules.filter(entry => entry.selector.startsWith(prefix))
  expect(previewRules.length).toBeGreaterThanOrEqual(9)
  const find = (suffix: string) => {
    const expectedSuffix = normalizedSelector(suffix)
    const found = previewRules.filter(entry => entry.selector.endsWith(expectedSuffix))
    expect(found, suffix).toHaveLength(1)
    return found[0]
  }
  expect(find('.player-dock').values).toMatchObject({
    'grid-template-columns': '1fr auto auto',
    'grid-template-rows': '1fr 20px',
    width: '100%',
    'max-width': 'none',
    padding: '8px 16px'
  })
  expect(find('.dock-track-group').values).toMatchObject({
    display: 'flex',
    'grid-area': '1 / 1',
    width: 'auto',
    'justify-self': 'stretch'
  })
  expect(find('.dock-track').values).toEqual({display: 'flex'})
  expect(find('.dock-center').values).toEqual({display: 'contents'})
  expect(find('.dock-controls').values).toMatchObject({
    display: 'grid',
    'grid-area': '1 / 2',
    'grid-template-columns': 'none',
    'grid-auto-flow': 'column',
    'grid-gap': '8px'
  })
  expect(find('.dock-controls > [data-region] > button').values).toMatchObject({'grid-area': 'auto', width: '32px', height: '36px'})
  expect(find('.visual-host-control.visual-host-play').values).toMatchObject({width: '38px', height: '38px'})
  expect(find('.progress').values).toMatchObject({'grid-area': '2 / 1 / 3 / -1', width: '100%', padding: '0'})
  expect(find('.dock-tools').values).toMatchObject({display: 'flex', 'grid-area': '1 / 3', width: 'auto'})
})
