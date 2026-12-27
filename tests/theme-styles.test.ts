import assert from 'node:assert/strict'
import {test} from 'vitest'
import {build} from 'esbuild'
import {readFile} from 'node:fs/promises'
import {fileURLToPath, pathToFileURL} from 'node:url'
import type {PluginManifest} from '../packages/plugin-sdk/sdk.mjs'
import {checkThemePartsVersion, THEME_PARTS, THEME_STYLE_LIMITS, renderThemeStyles, validateThemeStyles} from '../packages/plugin-sdk/theme.mjs'

type ThemeStyleRule = {part: string; variant?: string; states?: string[]; declarations: Record<string, string>}
type ProjectTools = {
  buildProject(path: string, options: {write: boolean}): Promise<{manifest: PluginManifest; bytes: Uint8Array}>
}
type ArchiveTools = {
  buildPluginArchive(files: Map<string, Uint8Array>): Uint8Array
  readPluginArchive(input: Uint8Array): {manifest: PluginManifest; files: Map<string, Uint8Array>}
}
type ThemeSourceTools = {
  compileThemeStyles(css: string): ThemeStyleRule[]
  parseThemeSource(text: string): {styles?: ThemeStyleRule[]}
}
const toolsModule = (name: string) => import(/* @vite-ignore */ pathToFileURL(fileURLToPath(new URL(`../packages/plugin-tools/dist/${name}`, import.meta.url))).href) as Promise<unknown>
const {buildProject} = (await toolsModule('project.mjs')) as ProjectTools
const {buildPluginArchive, readPluginArchive} = (await toolsModule('archive.js')) as ArchiveTools
const {compileThemeStyles, parseThemeSource} = (await toolsModule('theme-source.js')) as ThemeSourceTools

const source = await build({entryPoints: ['src/features/plugins/theme.ts'], bundle: true, platform: 'node', format: 'esm', write: false})
const {createExtensionTheme, themePalette} = await import('data:text/javascript;base64,' + Buffer.from(source.outputFiles[0].contents).toString('base64'))

const primary = {
  part: 'button',
  variant: 'primary',
  declarations: {
    'background-color': 'var(--theme-brand)',
    'color': 'var(--theme-on-accent)',
    'border': '2px solid var(--theme-border)',
    'border-radius': '0px',
    'box-shadow': '4px 4px 0 0 var(--theme-shadow)',
    'text-transform': 'uppercase',
    'letter-spacing': '0.08em',
    'transform': 'translateY(2px) scale(1.02)',
    'transition': 'transform 140ms ease, box-shadow 140ms ease'
  }
}

test('theme styles validate the public parts and render scoped selectors', () => {
  const rules = validateThemeStyles([
    primary,
    {part: 'button', variant: 'primary', states: ['hover', 'active'], declarations: {'transform': 'translateY(4px)', 'box-shadow': '0 0 0 0 transparent'}},
    {part: 'select', declarations: {'border': '2px solid var(--theme-border)', 'border-radius': '0px'}},
    {part: 'option', states: ['selected'], declarations: {'background-color': 'var(--theme-accent)', 'color': 'var(--theme-on-accent)'}},
    {part: 'menu', variant: 'select', declarations: {'background-color': 'var(--theme-surface)', 'border-radius': '0px'}},
    {part: 'card', variant: 'featured', declarations: {'border': '2px solid var(--theme-border)', 'box-shadow': '6px 6px 0 0 var(--theme-shadow)'}},
    {part: 'cover', variant: 'artwork', declarations: {'border-radius': '0px', 'border': '2px solid var(--theme-border)'}}
  ])
  assert.equal(rules.length, 7)
  assert.deepEqual(rules[0].declarations['box-shadow'], '4px 4px 0 0 var(--theme-shadow)')
  assert.deepEqual(rules[1].states, ['hover', 'active'])
  const css = renderThemeStyles(rules)
  const scope = ':root[data-extension-theme]'
  const guard = ':not([data-host-trusted]):not([data-host-trusted] *)'
  assert.ok(css.includes(`${scope} [data-theme-part="button"][data-theme-variant="primary"]${guard}{`))
  assert.ok(css.includes(`@media (hover: hover) and (pointer: fine){${scope} [data-theme-part="button"][data-theme-variant="primary"]:hover:active${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="option"]:is([aria-selected="true"], [data-selected="true"])${guard}{`))
  assert.ok(css.includes('background-color:var(--theme-brand)'))
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'))
  assert.ok(css.includes('transition-duration:0.01ms !important'))
  assert.deepEqual(renderThemeStyles([]), '')
})

test('theme styles accept button playback and scope hover rules to hover-capable inputs', () => {
  const rules = validateThemeStyles([
    {part: 'button', variant: 'playback', declarations: {'border-radius': '0px', 'box-shadow': '3px 3px 0 0 var(--theme-shadow)', 'background-color': 'var(--theme-brand)', 'color': 'var(--theme-on-brand)'}},
    {part: 'button', variant: 'playback', states: ['hover'], declarations: {'transform': 'translateY(2px)'}},
    {part: 'button', variant: 'playback', states: ['active'], declarations: {'transform': 'translateY(4px)'}},
    {part: 'button', variant: 'playback', states: ['focus-visible'], declarations: {'border-radius': '4px'}}
  ])
  const css = renderThemeStyles(rules)
  const scope = ':root[data-extension-theme]'
  const guard = ':not([data-host-trusted]):not([data-host-trusted] *)'
  const base = `${scope} [data-theme-part="button"][data-theme-variant="playback"]${guard}{`
  const hover = `${scope} [data-theme-part="button"][data-theme-variant="playback"]:hover${guard}{`
  assert.ok(css.includes(base))
  assert.equal(css.split(hover).length - 1, 1)
  assert.ok(css.includes(`@media (hover: hover) and (pointer: fine){${hover}`))
  const at = css.indexOf('@media (hover: hover) and (pointer: fine){')
  const end = css.indexOf('}}', at)
  const hoverBlock = css.slice(at, end + 2)
  assert.ok(!hoverBlock.includes(':active'))
  assert.ok(!hoverBlock.includes(':focus-visible'))
  assert.ok(css.includes(`${scope} [data-theme-part="button"][data-theme-variant="playback"]:active${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="button"][data-theme-variant="playback"]:focus-visible${guard}{`))
  assert.deepEqual(THEME_PARTS['button'], ['primary', 'secondary', 'ghost', 'danger', 'plain', 'playback', 'icon', 'tab', 'toolbar'])
})

test('theme styles reject arbitrary CSS, private selectors and unbounded values', () => {
  const invalid = [
    null,
    [{}],
    [{part: 'button', variant: 'primary', declarations: {'font-size': '32px'}}],
    [{part: 'button', declarations: {'opacity': '0'}}],
    [{part: 'button', declarations: {'display': 'none'}}],
    [{part: 'button', declarations: {'position': 'fixed'}}],
    [{part: 'button', declarations: {'outline': '3px solid var(--theme-focus)'}}],
    [{part: 'button', declarations: {'background-image': 'url(https://example.invalid/a.png)'}}],
    [{part: 'button', declarations: {'background-image': 'linear-gradient(red, blue)'}}],
    [{part: 'button', declarations: {'content': 'label'}}],
    [{part: 'button', declarations: {'animation': 'spin 1s linear'}}],
    [{part: 'button', declarations: {'color': '#ff0000'}}],
    [{part: 'button', declarations: {'color': 'var(--unknown)'}}],
    [{part: 'button', declarations: {'border-radius': '40px'}}],
    [{part: 'button', declarations: {'padding': '80px'}}],
    [{part: 'button', declarations: {'box-shadow': '4px 4px 40px 0 var(--theme-shadow)'}}],
    [{part: 'button', declarations: {'transition': 'transform 500ms ease'}}],
    [{part: 'button', declarations: {'transform': 'translateY(30px)'}}],
    [{part: 'button', variant: 'ghost', states: ['hover', 'hover'], declarations: {'color': 'var(--theme-text)'}}],
    [{part: 'button', variant: 'ghost', states: ['checked'], declarations: {'color': 'var(--theme-text)'}}],
    [{part: 'button', variant: 'primary', states: ['focus-visible'], declarations: {'outline': 'none'}}],
    [{part: 'button', variant: 'primary', declarations: {'color': 'var(--theme-text)'}, selector: 'button:hover'}],
    [{part: 'button', variant: 'primary', declarations: {'color': 'var(--theme-text)'}, extra: 'x'}],
    [{part: 'button', variant: 'large', declarations: {'color': 'var(--theme-text)'}}],
    [{part: 'unknown', declarations: {'color': 'var(--theme-text)'}}],
    [{part: 'button', declarations: {}}],
    [{part: 'button', declarations: {'color': 'var(--theme-text) !important'}}],
    [{part: 'button', declarations: {'color': 'var(--theme-text)'}, states: []}],
    Array.from({length: THEME_STYLE_LIMITS.rules + 1}, () => ({part: 'button', declarations: {'color': 'var(--theme-text)'}}))
  ]
  for (const value of invalid) assert.throws(() => validateThemeStyles(value), /Invalid plugin theme styles/)
  assert.deepEqual(Object.keys(THEME_PARTS), ['button', 'card', 'cover', 'cover-frame', 'select', 'menu', 'option', 'track-row', 'tabs', 'sidebar', 'titlebar'])
  assert.deepEqual(THEME_PARTS['cover-frame'], ['dock'])
})

test('theme styles support collection cards, icon, tab and toolbar buttons, sidebar and desktop titlebar', () => {
  const rules = validateThemeStyles([
    {part: 'card', variant: 'collection', declarations: {'background-color': 'var(--theme-surface)'}},
    {part: 'button', variant: 'icon', declarations: {'border-radius': '4px'}},
    {part: 'button', variant: 'tab', declarations: {'border-radius': '0px'}},
    {part: 'button', variant: 'toolbar', declarations: {'border-radius': '4px'}},
    {part: 'tabs', variant: 'line', declarations: {'border-color': 'var(--theme-border)'}},
    {part: 'tabs', variant: 'segmented', declarations: {'border-radius': '10px'}},
    {part: 'tabs', variant: 'line', states: ['selected'], declarations: {'border-color': 'var(--theme-accent)'}},
    {part: 'sidebar', variant: 'rail', declarations: {'background-color': 'var(--theme-background)'}},
    {part: 'sidebar', variant: 'library', declarations: {'background-color': 'var(--theme-surface)'}},
    {part: 'sidebar', variant: 'queue', declarations: {'background-color': 'var(--theme-background)'}},
    {part: 'titlebar', variant: 'desktop', declarations: {'background-color': 'var(--theme-background)'}}
  ])
  const css = renderThemeStyles(rules)
  const scope = ':root[data-extension-theme]'
  const guard = ':not([data-host-trusted]):not([data-host-trusted] *)'
  assert.ok(css.includes(`${scope} [data-theme-part="card"][data-theme-variant="collection"]${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="button"][data-theme-variant="icon"]${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="button"][data-theme-variant="tab"]${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="button"][data-theme-variant="toolbar"]${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="tabs"][data-theme-variant="line"]${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="tabs"][data-theme-variant="segmented"]${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="tabs"][data-theme-variant="line"]:is([aria-selected="true"], [data-selected="true"])${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="sidebar"][data-theme-variant="queue"]${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="titlebar"][data-theme-variant="desktop"]${guard}{`))
  const compiled = compileThemeStyles(
    'tabs[line] { border-color: var(--theme-border); } sidebar[rail] { background-color: var(--theme-background); } titlebar[desktop] { background-color: var(--theme-background); } card[collection] { background-color: var(--theme-surface); } button[icon] { border-radius: 4px; } button[tab] { border-radius: 0px; } button[toolbar] { border-radius: 4px; }'
  )
  assert.deepEqual(
    compiled.map(rule => [rule.part, rule.variant]),
    [
      ['tabs', 'line'],
      ['sidebar', 'rail'],
      ['titlebar', 'desktop'],
      ['card', 'collection'],
      ['button', 'icon'],
      ['button', 'tab'],
      ['button', 'toolbar']
    ]
  )
})

test('theme styles support cover-frame, track-row, current and the selected data attribute', () => {
  const rules = validateThemeStyles([
    {part: 'cover-frame', declarations: {'border': '2px solid var(--theme-border)', 'border-radius': '12px', 'box-shadow': '4px 4px 0 0 var(--theme-shadow)'}},
    {part: 'track-row', declarations: {'background-color': 'var(--theme-surface)', 'border-radius': '8px', 'padding': '4px 8px'}},
    {
      part: 'track-row',
      states: ['current'],
      declarations: {
        'background-color': 'var(--theme-surface-raised)',
        'border-color': 'var(--theme-border)',
        'border-radius': '8px',
        'box-shadow': '0 2px 6px 0 var(--theme-shadow)'
      }
    },
    {
      part: 'card',
      variant: 'item',
      states: ['selected'],
      declarations: {'background-color': 'var(--theme-surface-raised)', 'border-color': 'var(--theme-border)', 'border-radius': '8px', 'box-shadow': '0 2px 6px 0 var(--theme-shadow)'}
    },
    {part: 'cover-frame', variant: 'dock', declarations: {'box-shadow': '2px 2px 0 0 var(--theme-shadow)'}}
  ])
  assert.equal(rules.length, 5)
  assert.deepEqual(rules[2].states, ['current'])
  const css = renderThemeStyles(rules)
  const scope = ':root[data-extension-theme]'
  const guard = ':not([data-host-trusted]):not([data-host-trusted] *)'
  assert.ok(css.includes(`${scope} [data-theme-part="cover-frame"]${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="cover-frame"][data-theme-variant="dock"]${guard}{`))
  assert.ok(!css.includes('[data-theme-variant="frame"]'))
  assert.ok(css.includes(`${scope} [data-theme-part="track-row"]${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="track-row"][data-current-row]${guard}{`))
  assert.ok(css.includes(`${scope} [data-theme-part="card"][data-theme-variant="item"]:is([aria-selected="true"], [data-selected="true"])${guard}{`))
  assert.ok(css.includes('background-color:var(--theme-surface-raised)'))

  const compiled = compileThemeStyles(
    'cover-frame { border: 2px solid var(--theme-border); border-radius: 12px; box-shadow: 4px 4px 0 0 var(--theme-shadow); } cover-frame[dock] { box-shadow: 2px 2px 0 0 var(--theme-shadow); } track-row:current { background-color: var(--theme-surface-raised); } card[item]:selected { border-color: var(--theme-border); }'
  )
  assert.deepEqual(compiled, [
    {part: 'cover-frame', declarations: {'border': '2px solid var(--theme-border)', 'border-radius': '12px', 'box-shadow': '4px 4px 0 0 var(--theme-shadow)'}},
    {part: 'cover-frame', variant: 'dock', declarations: {'box-shadow': '2px 2px 0 0 var(--theme-shadow)'}},
    {part: 'track-row', states: ['current'], declarations: {'background-color': 'var(--theme-surface-raised)'}},
    {part: 'card', variant: 'item', states: ['selected'], declarations: {'border-color': 'var(--theme-border)'}}
  ])
})

test('theme styles reject unknown states, forbidden state properties and the retired cover[frame] selector', () => {
  for (const value of [
    [{part: 'track-row', states: ['current-row'], declarations: {'background-color': 'var(--theme-accent)'}}],
    [{part: 'track-row', variant: 'current', declarations: {'background-color': 'var(--theme-accent)'}}],
    [{part: 'track-row', states: ['current'], declarations: {'padding': '8px'}}],
    [{part: 'track-row', states: ['current'], declarations: {'border': '2px solid var(--theme-border)'}}],
    [{part: 'cover-frame', states: ['checked'], declarations: {'border-radius': '8px'}}],
    [{part: 'cover', variant: 'frame', declarations: {'border-radius': '8px'}}],
    [{part: 'cover-frame', variant: 'frame', declarations: {'border-radius': '8px'}}],
    [{part: 'cover-frame', variant: 'dock-extra', declarations: {'border-radius': '8px'}}]
  ])
    assert.throws(() => validateThemeStyles(value), /Invalid plugin theme styles/)
  for (const bad of [
    'track-row:current { padding: 8px; }',
    'track-row:current { border: 2px solid var(--theme-border); }',
    'track-row:unknown { color: var(--theme-text); }',
    'cover[frame] { border-radius: 8px; }',
    'cover-frame[frame] { border-radius: 8px; }',
    'cover-frame[dock-extra] { border-radius: 8px; }',
    'cover-frame[dock]:current { padding: 8px; }'
  ])
    assert.throws(() => compileThemeStyles(bad), /Invalid plugin theme styles|Unexpected/, bad)
})

test('theme styles keep foregrounds readable and reject hidden or identical colors', () => {
  const invalid = [
    [{part: 'button', declarations: {color: 'transparent'}}],
    [{part: 'button', variant: 'primary', states: ['focus-visible'], declarations: {color: 'transparent'}}],
    [
      {part: 'button', declarations: {color: 'transparent'}},
      {part: 'button', states: ['focus-visible'], declarations: {color: 'transparent'}}
    ],
    [{part: 'button', declarations: {'background-color': 'currentColor'}}],
    [{part: 'button', declarations: {background: 'currentColor'}}],
    [{part: 'button', declarations: {color: 'var(--theme-text)', 'background-color': 'var(--theme-text)'}}],
    [{part: 'button', declarations: {color: 'var(--theme-accent)', background: 'var(--theme-accent)'}}],
    [
      {part: 'button', declarations: {color: 'var(--theme-text)'}},
      {part: 'button', declarations: {'background-color': 'var(--theme-text)'}}
    ],
    [
      {part: 'button', variant: 'primary', declarations: {color: 'var(--theme-accent)'}},
      {part: 'button', declarations: {'background-color': 'var(--theme-accent)'}}
    ],
    [
      {part: 'button', declarations: {'background-color': 'var(--theme-accent)'}},
      {part: 'button', states: ['hover'], declarations: {color: 'var(--theme-accent)'}}
    ],
    [
      {part: 'button', variant: 'primary', declarations: {'background-color': 'var(--theme-brand)'}},
      {part: 'button', states: ['focus-visible'], declarations: {color: 'var(--theme-brand)'}}
    ],
    [{part: 'button', variant: 'primary', states: ['focus-visible'], declarations: {color: 'var(--theme-focus)', 'background-color': 'var(--theme-focus)'}}],
    [
      {part: 'button', states: ['hover'], declarations: {color: 'var(--theme-accent)'}},
      {part: 'button', states: ['hover'], declarations: {'background-color': 'var(--theme-accent)'}}
    ]
  ]
  for (const value of invalid) assert.throws(() => validateThemeStyles(value), /Invalid plugin theme styles/)
  const valid = validateThemeStyles([
    {part: 'button', variant: 'ghost', declarations: {'background-color': 'transparent', color: 'var(--theme-text)', border: '2px solid currentColor'}},
    {part: 'button', variant: 'primary', declarations: {'background-color': 'var(--theme-brand)', color: 'var(--theme-on-accent)'}},
    {part: 'button', variant: 'primary', states: ['hover'], declarations: {'background-color': 'var(--theme-accent)', color: 'var(--theme-on-accent)'}},
    {part: 'button', variant: 'ghost', states: ['hover'], declarations: {'background-color': 'var(--theme-surface)', color: 'var(--theme-text)', 'box-shadow': '0 0 0 0 transparent'}},
    {part: 'option', states: ['selected'], declarations: {'background-color': 'var(--theme-accent)', color: 'var(--theme-on-accent)'}}
  ])
  assert.equal(valid.length, 5)
  assert.equal(valid[0].declarations['background-color'], 'transparent')
  assert.equal(valid[0].declarations.border, '2px solid currentColor')
})

test('stateful theme rules cannot move layout or hide adjacent controls', () => {
  const blocked = [
    {padding: '8px'},
    {'padding-top': '4px'},
    {'padding-right': '4px'},
    {'padding-bottom': '4px'},
    {'padding-left': '4px'},
    {margin: '8px'},
    {'margin-top': '4px'},
    {'margin-right': '4px'},
    {'margin-bottom': '4px'},
    {'margin-left': '4px'},
    {gap: '4px'},
    {'row-gap': '4px'},
    {'column-gap': '4px'},
    {'min-height': '48px'},
    {'min-width': '48px'},
    {border: '2px solid var(--theme-border)'},
    {'border-top': '2px solid var(--theme-border)'},
    {'border-width': '2px'},
    {'border-style': 'solid'},
    {'font-weight': 'bold'},
    {'letter-spacing': '0.1em'},
    {'line-height': '2'},
    {'text-transform': 'uppercase'}
  ]
  for (const declarations of blocked) {
    assert.throws(() => validateThemeStyles([{part: 'button', variant: 'primary', states: ['hover'], declarations}]), /Invalid plugin theme styles/, JSON.stringify(declarations))
  }
  const valid = validateThemeStyles([
    {
      part: 'button',
      variant: 'primary',
      states: ['hover', 'active'],
      declarations: {
        transform: 'translate(8px, -8px) scale(0.98) rotate(2deg)',
        'box-shadow': '0 0 0 0 transparent',
        'border-color': 'var(--theme-focus)',
        'border-radius': '2px',
        color: 'var(--theme-on-accent)',
        'background-color': 'var(--theme-brand)',
        transition: 'transform 120ms ease'
      }
    }
  ])
  assert.equal(valid.length, 1)
  assert.ok(valid[0].declarations.transform.includes('translate(8px, -8px)'))
  for (const transform of ['translateX(9px)', 'translateY(-9px)', 'translate(9px, 0)', 'scale(1.03)', 'scale(0.97)', 'rotate(3deg)', 'rotate(-3deg)']) {
    assert.throws(() => validateThemeStyles([{part: 'button', states: ['hover'], declarations: {transform}}]), /Invalid plugin theme styles/, transform)
  }
  assert.doesNotThrow(() => validateThemeStyles([{part: 'button', states: ['active'], declarations: {transform: 'translateY(8px) scale(1.02) rotate(-2deg)'}}]))
  assert.doesNotThrow(() => validateThemeStyles([{part: 'button', states: ['focus-visible'], declarations: {transform: 'none', 'box-shadow': '0 0 0 4px var(--theme-focus)'}}]))
})

test('strong authored themes remain valid with readable state colors', () => {
  const styles = [
    {
      part: 'button',
      variant: 'primary',
      declarations: {
        'background-color': 'var(--theme-brand)',
        color: 'var(--theme-on-brand)',
        border: '2px solid currentColor',
        'border-radius': '0px',
        'box-shadow': '4px 4px 0 0 var(--theme-shadow)',
        'text-transform': 'uppercase',
        'letter-spacing': '0.08em',
        'transition': 'transform 140ms ease, box-shadow 140ms ease'
      }
    },
    {
      part: 'button',
      variant: 'primary',
      states: ['hover'],
      declarations: {transform: 'translateY(-2px)', 'box-shadow': '6px 6px 0 0 var(--theme-shadow)'}
    },
    {part: 'button', variant: 'primary', states: ['active'], declarations: {transform: 'translateY(3px)', 'box-shadow': '0 0 0 0 transparent'}},
    {part: 'button', variant: 'ghost', declarations: {background: 'transparent', color: 'var(--theme-text)', border: '2px solid transparent'}},
    {part: 'button', variant: 'ghost', states: ['hover'], declarations: {background: 'var(--theme-surface)', color: 'var(--theme-text)'}},
    {part: 'button', variant: 'ghost', states: ['focus-visible'], declarations: {'box-shadow': '0 0 0 4px var(--theme-focus)', color: 'var(--theme-text)'}},
    {part: 'card', variant: 'featured', declarations: {'background-color': 'var(--theme-surface)', color: 'var(--theme-text)', border: '3px solid var(--theme-border)'}},
    {part: 'select', declarations: {'background-color': 'var(--theme-surface)', color: 'var(--theme-text)', border: '2px solid var(--theme-border)', 'border-radius': '0px'}},
    {part: 'option', states: ['selected'], declarations: {'background-color': 'var(--theme-accent)', color: 'var(--theme-on-accent)'}}
  ]
  const rules = validateThemeStyles(styles)
  assert.equal(rules.length, styles.length)
  const css = renderThemeStyles(rules)
  assert.ok(css.includes('translateY(3px)'))
  assert.ok(css.includes('background:transparent'))
})

test('restricted CSS authoring compiles to validated structured rules', () => {
  const css = `
    button[primary] {
      background-color: var(--theme-brand);
      color: var(--theme-on-accent);
      border: 2px solid var(--theme-border);
      border-radius: 0px;
      box-shadow: 4px 4px 0 0 var(--theme-shadow);
      text-transform: uppercase;
      transition: transform 140ms ease, box-shadow 140ms ease;
    }
    button[primary]:hover { transform: translateY(2px); }
    select { border: 2px solid var(--theme-border); border-radius: 0px; }
  `
  const rules = compileThemeStyles(css)
  assert.equal(rules.length, 3)
  assert.deepEqual(rules[0], {
    part: 'button',
    variant: 'primary',
    declarations: {
      'background-color': 'var(--theme-brand)',
      'color': 'var(--theme-on-accent)',
      'border': '2px solid var(--theme-border)',
      'border-radius': '0px',
      'box-shadow': '4px 4px 0 0 var(--theme-shadow)',
      'text-transform': 'uppercase',
      'transition': 'transform 140ms ease, box-shadow 140ms ease'
    }
  })
  assert.deepEqual(rules[1], {part: 'button', variant: 'primary', states: ['hover'], declarations: {'transform': 'translateY(2px)'}})
  assert.deepEqual(rules[2], {part: 'select', declarations: {'border': '2px solid var(--theme-border)', 'border-radius': '0px'}})
  for (const bad of [
    '.button { color: var(--theme-text); }',
    'button, select { color: var(--theme-text); }',
    'button primary { color: var(--theme-text); }',
    'button[primary] .icon { color: var(--theme-text); }',
    'button[primary]::after { content: "x"; }',
    'button[primary]:hover::before { content: "x"; }',
    'button[primary] { font-size: 20px; }',
    'button[primary] { color: #ff0000; }',
    'button[primary] { color: var(--theme-text) !important; }',
    'button[primary] { color: var(--theme-text); color: var(--theme-accent); }',
    'button[primary] { transform: translateY(2px) } @media (min-width: 1px) { button { color: var(--theme-text); } }',
    'button[large] { color: var(--theme-text); }',
    'button[primary]:checked { color: var(--theme-text); }',
    '@keyframes spin { from { transform: rotate(0deg); } }'
  ])
    assert.throws(() => compileThemeStyles(bad), /Invalid plugin theme styles|Unexpected|Syntax/i, bad)
  for (const bad of ['button[primary] { color: transparent; }', 'button[primary] { color: var(--theme-text); background-color: var(--theme-text); }', 'button[primary]:hover { padding: 8px; }', 'button[primary]:hover { transform: translateY(9px); }'])
    assert.throws(() => compileThemeStyles(bad), /Invalid plugin theme styles/, bad)
})

test('theme source parsing compiles styles and rejects duplicate keys and oversized documents', () => {
  const parsed = parseThemeSource(JSON.stringify({light: {accent: '#D8202A'}, styles: 'button[primary] { background-color: var(--theme-brand); border-radius: 0px; }'}))
  assert.deepEqual(parsed.styles, [{part: 'button', variant: 'primary', declarations: {'background-color': 'var(--theme-brand)', 'border-radius': '0px'}}])
  assert.throws(() => parseThemeSource('{"light":{"accent":"#D8202A"},"light":{"accent":"#D8202A"}}'), /duplicate key/)
  assert.throws(() => parseThemeSource('{not json'), /Invalid plugin theme/)
  assert.throws(() => parseThemeSource(JSON.stringify({styles: 'button[primary] { color: #fff; }'})), /Invalid plugin theme styles/)
  assert.throws(() => parseThemeSource(JSON.stringify({light: {accent: '#D8202A'}, styles: 'button[primary] { color: var(--theme-text); }', padding: 'x'.repeat(17000)})), /Invalid plugin theme/)
})

test('archive packaging writes compiled styles and existing themes stay byte-identical', async () => {
  const {manifest, bytes} = await buildProject('plugins/desktop/bilimusic-examples.lantern', {write: false})
  const {files} = readPluginArchive(bytes)
  const declaration = manifest.contributes?.themes?.[0]
  if (!declaration) throw new Error('example theme missing')
  const decode = (value: string | Uint8Array | undefined) => {
    if (value === undefined) throw new Error('theme entry missing')
    return typeof value === 'string' ? value : new TextDecoder().decode(value)
  }
  const original = JSON.parse(decode(files.get(declaration.entry)))
  const authored = {...original, styles: 'button[primary] { background-color: var(--theme-brand); border-radius: 0px; } button[primary]:active { transform: translateY(3px); }'}
  for (const document of [authored, {dark: {brand: '#112233'}}, {light: {brandForeground: '#112233'}}, {dark: {shadow: '#123456'}}]) {
    assert.throws(() => buildPluginArchive(new Map([...files, [declaration.entry, Buffer.from(JSON.stringify(document))]])), /minAppVersion 0.6.4/)
  }
  const upgraded = new Map(files)
  upgraded.set('manifest.json', Buffer.from(JSON.stringify({...manifest, minAppVersion: '0.6.4'})))
  const archive = readPluginArchive(buildPluginArchive(new Map([...upgraded, [declaration.entry, Buffer.from(JSON.stringify(authored))]])))
  const compiled = JSON.parse(decode(archive.files.get(declaration.entry)))
  assert.deepEqual(compiled.styles, [
    {part: 'button', variant: 'primary', declarations: {'background-color': 'var(--theme-brand)', 'border-radius': '0px'}},
    {part: 'button', variant: 'primary', states: ['active'], declarations: {'transform': 'translateY(3px)'}}
  ])
  assert.ok(Buffer.byteLength(JSON.stringify(compiled)) <= 16 * 1024)
  const rejected = new Map([...files, [declaration.entry, Buffer.from(JSON.stringify({...original, styles: '.button { color: var(--theme-text); }'}))]])
  assert.throws(() => buildPluginArchive(rejected), /Invalid plugin theme styles/)
  const longRule = 'button{box-shadow:-32px -32px 32px 32px var(--theme-shadow),-32px -32px 32px 32px var(--theme-shadow);transition:transform 300ms ease, box-shadow 300ms ease, color 300ms ease;border:2px solid var(--theme-border)}'
  const longStyles = Array.from({length: 72}, () => longRule).join('')
  assert.ok(Buffer.byteLength(JSON.stringify({...original, styles: longStyles})) < 16 * 1024)
  const overlyLarge = new Map([...upgraded, [declaration.entry, Buffer.from(JSON.stringify({...original, styles: longStyles}))]])
  assert.throws(() => buildPluginArchive(overlyLarge), /exceeds its size limit/)
  const official = await buildProject('plugins/desktop/bilimusic-examples.cover-glass', {write: false})
  assert.deepEqual(Buffer.from(official.bytes), await readFile('plugins/packages/bilimusic-examples.cover-glass/1.1.0.bmplugin'))
})

test('palette exposes brand, brand foreground and shadow without changing accent protection', () => {
  const branded = themePalette({accent: '#D8202A', brand: '#1F4ED8', brandForeground: '#FFF7E8', shadow: '#1B150D'}, 'light')
  assert.equal(branded.brand, '#1F4ED8')
  assert.equal(branded.brandForeground, '#FFF7E8')
  assert.equal(branded.shadow, '#1B150D')
  const fallback = themePalette({accent: '#D8202A'}, 'light')
  assert.equal(fallback.brand, fallback.accent)
  assert.ok(['#ffffff', '#000000'].includes(fallback.brandForeground))
  assert.equal(themePalette({}, 'dark').shadow, '#000000')
})

test('host runtime injects, replaces and clears scoped theme styles', () => {
  type StyleNode = {dataset: {extensionThemeStyles?: string}; textContent: string; remove(): void}
  const styles: StyleNode[] = []
  const root = {style: {setProperty() {}, removeProperty() {}}, dataset: {theme: 'dark'}}
  const document = {
    documentElement: root,
    fonts: new Set(),
    querySelector: () => undefined,
    addEventListener() {},
    head: {
      append(node: StyleNode) {
        styles.push(node)
      }
    },
    createElement(tag: string) {
      assert.equal(tag, 'style')
      const node: StyleNode = {
        dataset: {},
        textContent: '',
        remove() {
          const index = styles.indexOf(node)
          if (index >= 0) styles.splice(index, 1)
        }
      }
      return node
    }
  }
  const controller = createExtensionTheme(root, document)
  const candidate = {plugin: 'example.theme', version: '1.0.0', theme: {id: 'default', document: {light: {accent: '#D8202A'}, styles: [primary]}, assets: {}}}
  assert.equal(controller.apply(candidate, false), true)
  assert.equal(styles.length, 1)
  assert.equal(styles[0].dataset.extensionThemeStyles, '')
  assert.ok(styles[0].textContent.includes(':root[data-extension-theme]'))
  assert.ok(styles[0].textContent.includes(':not([data-host-trusted])'))
  const replaced = {...candidate, version: '1.0.1', theme: {...candidate.theme, document: {light: {accent: '#D8202A'}, styles: [{part: 'card', variant: 'featured', declarations: {'border-radius': '0px'}}]}}}
  controller.apply(replaced, false)
  assert.equal(styles.length, 1)
  assert.ok(styles[0].textContent.includes('[data-theme-part="card"]'))
  assert.ok(!styles[0].textContent.includes('[data-theme-part="button"]'))
  controller.clear()
  assert.equal(styles.length, 0)
  controller.apply(candidate, true)
  assert.equal(styles.length, 0)
  controller.apply(candidate, false)
  assert.equal(styles.length, 1)
  const invalid = {...candidate, version: '1.0.2', theme: {...candidate.theme, document: {...candidate.theme.document, styles: [{part: 'button', declarations: {'font-size': '99px'}}]}}}
  assert.equal(controller.apply(invalid, false), false)
  assert.equal(styles.length, 1)
  assert.ok(styles[0].textContent.includes('[data-theme-part="button"]'))
})

test('window and sidebar chrome accept paint without changing host hit targets or motion', () => {
  for (const part of ['titlebar', 'sidebar']) {
    for (const declarations of [{'min-height': '48px'}, {padding: '12px'}, {margin: '2px'}, {transform: 'translateY(2px)'}, {transition: 'transform 200ms'}, {border: '2px solid var(--theme-border)'}]) {
      assert.throws(() => validateThemeStyles([{part, declarations}]), /Invalid plugin theme styles/)
    }
    assert.throws(() => compileThemeStyles(part + ':hover { transform: translateY(2px); }'), /Invalid plugin theme styles/)
    assert.equal(compileThemeStyles(part + ' { background-color: var(--theme-surface); border-radius: 8px; }').length, 1)
  }
})

test('extended theme parts require 0.6.5 while legacy styles still target 0.6.4', () => {
  for (const selector of ['cover-frame', 'cover-frame[dock]', 'track-row', 'card[item]:current', 'button[playback]', 'button[icon]', 'button[tab]', 'button[toolbar]', 'card[collection]', 'tabs', 'tabs[line]', 'sidebar', 'sidebar[queue]', 'titlebar', 'titlebar[desktop]']) {
    const doc = {styles: validateThemeStyles(compileThemeStyles(selector + ' { border-radius: 4px; }'))}
    assert.throws(() => checkThemePartsVersion(doc, '0.6.4'), /minAppVersion 0.6.5/)
    checkThemePartsVersion(doc, '0.6.5')
  }
  checkThemePartsVersion({styles: validateThemeStyles([primary])}, '0.6.4')
})
