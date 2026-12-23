import {readFileSync} from 'node:fs'
import {expect, test} from 'vitest'
import {parseLayoutPresentation, validateVisualDocument} from '../packages/plugin-sdk/contract.mjs'
import {compilePartRules} from '../src/features/visual/layoutPartRules'
import {compileVisualLayout, visualLayoutTokens} from '../src/features/visual/layout'
import {requiredVisualActionPermissions} from '../src/features/visual/rules'

const load = (name: string, file: string) => JSON.parse(readFileSync('plugins/desktop/bilimusic-examples.' + name + '/' + file + '.json', 'utf8'))
test('layout style, path names and navigation belong to the package', () => {
  for (const name of ['dream', 'pocket']) {
    const manifest = load(name, 'manifest')
    const layout = JSON.parse(JSON.stringify(load(name, 'layouts/player')).replaceAll('"stage"', '"custom"').replaceAll(':"input"', ':"custom"').replaceAll('tide', 'renamed'))
    validateVisualDocument({...manifest, id: 'other.author'}, 'layouts', layout)
    const compiled = compileVisualLayout(layout)
    if (!compiled.ok) throw Error(compiled.reason)
    expect(compiled.layout.presentation).toEqual(layout.presentation)
    const css = compilePartRules(layout.presentation, 'sample')
    expect(css).toContain('[data-layout-id="custom"]')
    expect(css).not.toContain('visual-layout-safety')
    if (name === 'dream') expect(css).toContain('[data-stage-path="renamed"]')
    else {
      expect(requiredVisualActionPermissions(layout)).toEqual(['player.control'])
      expect(() => validateVisualDocument({...manifest, permissions: []}, 'layouts', layout)).toThrow()
    }
    expect(() => validateVisualDocument({...manifest, minAppVersion: '0.6.2'}, 'layouts', layout)).toThrow()
    delete layout.presentation
    const plain = compileVisualLayout(layout)
    expect(plain.ok && plain.layout.presentation === undefined).toBe(true)
  }
})

test('presentation rules reject external resources, leaked selectors and unbounded input', () => {
  const rule = {part: 'node', node: 'card', set: {color: 'red'}}
  for (const background of ['url(x)', 'image-set(x)', 'var(--private)', 'red;}', 'fixed', 'attr(src)', '/*x*/', 'a'.repeat(385)]) {
    expect(() => parseLayoutPresentation({rules: [{...rule, set: {background}}]})).toThrow()
  }
  for (const bad of [{node: 'body"] *'}, {part: 'unknown'}, {part: 'surface', node: undefined, set: {position: 'absolute'}}, {set: {content: 'x'}}]) {
    expect(() => parseLayoutPresentation({rules: [{...rule, ...bad}]})).toThrow()
  }
  expect(() => parseLayoutPresentation({rules: Array(97).fill(rule)})).toThrow()
})
test('layout transitions cannot play on pointer movement or reference missing pages', () => {
  const nav = {input: 'actions', display: 'body', initial: 'lyrics', axis: 'vertical'}
  for (const lyrics of [{seek: 'confirm'}, {menu: 'queue'}, {select: 'player.next'}]) {
    expect(() => parseLayoutPresentation({rules: [], navigation: {...nav, pages: {lyrics}}})).toThrow()
  }
  expect(parseLayoutPresentation({rules: [], navigation: {...nav, pages: {lyrics: {select: 'track'}, track: {select: 'back'}}}}).navigation?.initial).toBe('lyrics')
})

test('host recovery actions only inherit opaque contrasting colors', () => {
  expect(visualLayoutTokens({face: '#07111B', ink: '#C9F6F2'})['--layout-toolbar-ink']).toBe('#C9F6F2')
  expect(visualLayoutTokens({face: '#202737', ink: '#F6FAFF'}, load('pocket', 'layouts/player').presentation)['--layout-toolbar-face']).toBe('#F6FAFF')
  for (const face of ['#eeeeee', '#00000000', 'transparent', 'var(--panel)']) {
    expect(visualLayoutTokens({face, ink: '#ffffff'})).toMatchObject({'--layout-toolbar-ink': 'var(--ink)', '--layout-toolbar-face': 'var(--panel)'})
  }
})

test('only an authored lyric shadow propagates to the scoped word spans', () => {
  const css = compilePartRules({rules: [{node: 'line', part: 'lyrics.text', set: {'text-shadow': '0 1px 0 #123456'}}]}, 'any')
  expect(css).toContain('[data-presentation="any"] [data-layout-id="line"] .lyric-original [data-stage-word]{text-shadow:inherit}')
  expect(compilePartRules({rules: [{node: 'line', part: 'lyrics.text', set: {color: '#123456'}}]}, 'any')).not.toContain('text-shadow')
})
