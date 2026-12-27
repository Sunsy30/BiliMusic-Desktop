import '../scripts/test-guard.mjs'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {JSDOM} from 'jsdom'
import postcss from 'postcss'

import {createRequire} from 'node:module'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {build} from 'esbuild'

const require = createRequire(import.meta.url)
const {
  outputFiles: [output]
} = await build({
  entryPoints: ['src/features/library/HubToolbar.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['react', 'react/jsx-runtime', 'react-dom'],
  jsx: 'automatic'
})
const mod = {exports: {}}
new Function('exports', 'require', 'module', output.text)(mod.exports, require, mod)
const {HubToolbar} = mod.exports

function render(actionsHost) {
  return renderToStaticMarkup(
    createElement(HubToolbar, {
      className: 'listening-tools',
      summary: '2 个歌单',
      actions: createElement('button', {type: 'button'}, '新建歌单'),
      actionsHost
    })
  )
}

test('wide hub panes reserve the summary row without rendering actions below the tabs', () => {
  const html = render(null)
  assert.match(html, /data-actions-in-header=""/)
  assert.match(html, /2 个歌单/)
  assert.doesNotMatch(html, /新建歌单/)
})

test('compact hub panes keep their actions next to the summary', () => {
  const html = render(undefined)
  assert.doesNotMatch(html, /data-actions-in-header/)
  assert.match(html, /新建歌单/)
})

test('all listening toolbars share icon dimensions, optical insets and mobile ink', async () => {
  const rail = await readFile('src/styles/list-toolbar.css', 'utf8')
  const tablet = await readFile('src/styles/tablet.css', 'utf8')
  const creators = await readFile('src/styles/components/creators.css', 'utf8')
  assert.match(rail, /--rail-icon:36px;--rail-gap:4px;--rail-import-inset:9px/)
  assert.match(rail, /\.listening-library \.library-action-rail>\.library-import-action \{[^}]*width:auto;min-width:var\(--rail-icon\)[^}]*padding:0 var\(--rail-import-inset\)/)
  assert.match(tablet, /--rail-icon: 44px;\s*--rail-import-inset: 13px/)
  assert.match(rail, /\[data-layout="mobile"\] \.listening-library \.library-action-rail \{ --rail-color:var\(--ink\)/)
  assert.doesNotMatch(creators, /\.creators-tools\s*>\s*div/)
})

test('the import grid spans only the first tile for odd source counts', async () => {
  const component = await readFile('src/features/library/ImportFavorites.tsx', 'utf8')
  assert.match(component, /className="import-sources" data-parity=\{available.length % 2 === 0 \? 'even' : 'odd'\}/)
  assert.match(component, /inDesktopShell && !isMobile \? \[\{id: 'local'/)
  const css = postcss.parse(await readFile('src/styles/playlist-import.css', 'utf8'))
  const spans = []
  css.walkDecls('grid-column', declaration => {
    if (declaration.parent.selector.startsWith('.import-sources')) spans.push(declaration.parent.selector)
  })
  assert.deepEqual(spans, ['.import-sources[data-parity="odd"] > button[data-source="bili"]'])
  const {window} = new JSDOM('<!doctype html>')
  try {
    const sources = window.document.createElement('div')
    sources.className = 'import-sources'
    const ids = ['bili', 'online', 'seasons', 'text', 'file', 'local']
    for (const count of [4, 5, 6]) {
      sources.dataset.parity = count % 2 === 0 ? 'even' : 'odd'
      sources.replaceChildren(
        ...ids.slice(0, count).map(id => {
          const button = window.document.createElement('button')
          button.dataset.source = id
          return button
        })
      )
      assert.deepEqual(
        [...sources.querySelectorAll(spans[0])].map(button => button.dataset.source),
        count % 2 === 0 ? [] : ['bili']
      )
    }
  } finally {
    window.close()
  }
  const phone = css.nodes.find(node => node.type === 'atrule' && node.params === '(max-width: 480px)')
  assert.ok(phone.nodes.some(rule => rule.selector === '.import-sources' && rule.nodes.some(declaration => declaration.prop === 'grid-template-columns' && declaration.value === 'minmax(0, 1fr)')))
})
