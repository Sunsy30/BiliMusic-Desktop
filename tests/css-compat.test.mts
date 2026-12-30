import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {analyzeCssCompat, diffBaseline, scanDynamicTsCss, scanPluginPresentationJson, targetsForPluginPlatforms} from '../scripts/css-compat.mjs'

test('targetsForPluginPlatforms maps declared plugin platforms to browser targets', () => {
  assert.deepEqual(targetsForPluginPlatforms(['car', 'ios', 'android', 'windows']), ['chrome66', 'chrome91', 'chrome105', 'safari13'])
  assert.deepEqual(targetsForPluginPlatforms(['ios', 'android', 'harmony']), ['chrome91', 'safari13'])
  assert.deepEqual(targetsForPluginPlatforms([]), ['chrome66', 'chrome91', 'chrome105', 'safari13'])
})

test('scanPluginPresentationJson catches inset: 0 in presentation.rules on chrome66 and safari13', async () => {
  const broken = JSON.stringify({
    schema: 1,
    platforms: ['car', 'ios'],
    presentation: {
      rules: [
        {
          node: 'stage',
          part: 'decoration',
          set: {position: 'absolute', inset: '0', 'pointer-events': 'none'}
        }
      ]
    }
  })
  const chromeHits = await scanPluginPresentationJson(broken, 'plugins/fixture/player.json', 'chrome66')
  const safariHits = await scanPluginPresentationJson(broken, 'plugins/fixture/player.json', 'safari13')
  assert.ok(chromeHits.some(hit => hit.feature === 'css-logical-props' && hit.text.includes('inset: 0')))
  assert.ok(safariHits.some(hit => hit.feature === 'css-logical-props' && hit.text.includes('inset: 0')))

  const fixed = JSON.stringify({
    schema: 1,
    platforms: ['car', 'ios'],
    presentation: {
      rules: [
        {
          node: 'stage',
          part: 'decoration',
          set: {position: 'absolute', top: '0', right: '0', bottom: '0', left: '0', 'pointer-events': 'none'}
        }
      ]
    }
  })
  assert.deepEqual(await scanPluginPresentationJson(fixed, 'plugins/fixture/player.json', 'chrome66'), [])
  assert.deepEqual(await scanPluginPresentationJson(fixed, 'plugins/fixture/player.json', 'safari13'), [])
})

test('scanDynamicTsCss catches non-progressive :not(:focus-visible), synthesized inset, and unguarded style.gap', () => {
  const brokenSelectors = `
    const parts = {
      'lyrics.context': '.lyrics-scroll[data-following] p:not(.active):not(:focus-visible)',
      'focus.reset': 'button:focus:not(:focus-visible)'
    }
  `
  const chromeSelHits = scanDynamicTsCss(brokenSelectors, 'src/features/visual/layoutPartRules.ts', 'chrome66')
  const safariSelHits = scanDynamicTsCss(brokenSelectors, 'src/features/visual/layoutPartRules.ts', 'safari13')
  assert.equal(chromeSelHits.length, 1)
  assert.equal(chromeSelHits[0].feature, 'css-not-focus-visible')
  assert.equal(safariSelHits.length, 1)
  assert.deepEqual(scanDynamicTsCss(brokenSelectors, 'src/features/visual/layoutPartRules.ts', 'chrome105'), [])

  const fixedSelectors = `const parts = { 'lyrics.context': '.lyrics-scroll[data-following] p:not(.active):not(:focus)' }`
  assert.deepEqual(scanDynamicTsCss(fixedSelectors, 'src/features/visual/layoutPartRules.ts', 'chrome66'), [])

  const unguardedGap = `
    export function nodeStyle(gap: string | undefined) {
      const style: Record<string, string> = {}
      if (gap !== undefined) style.gap = gap
      return style
    }
  `
  assert.equal(scanDynamicTsCss(unguardedGap, 'src/features/visual/layoutViewHelpers.ts', 'chrome66')[0]?.feature, 'flexbox-gap')
  assert.equal(scanDynamicTsCss(unguardedGap, 'src/features/visual/layoutViewHelpers.ts', 'safari13')[0]?.feature, 'flexbox-gap')

  const guardedGap = `
    export function supportsFlexGap() { return true }
    export function nodeStyle(type: string, gap: string | undefined) {
      const style: Record<string, string> = {}
      if (gap !== undefined) {
        if (type === 'grid') style.gridGap = gap
        style.gap = gap
      }
      return style
    }
  `
  assert.deepEqual(scanDynamicTsCss(guardedGap, 'src/features/visual/layoutViewHelpers.ts', 'chrome66'), [])
  assert.deepEqual(scanDynamicTsCss(guardedGap, 'src/features/visual/layoutViewHelpers.ts', 'safari13'), [])

  const synthesizedInset = 'export const rule = `.stage::before { position: absolute; inset: 0; }`'
  assert.equal(scanDynamicTsCss(synthesizedInset, 'src/features/visual/inline.ts', 'chrome66')[0]?.feature, 'css-logical-props')
})

test('analyzeCssCompat walks CSS, reachable TS templates and plugin JSON rules end-to-end', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bilimusic-css-compat-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  await mkdir(join(root, 'src/large-screen'), {recursive: true})
  await mkdir(join(root, 'plugins/demo/layouts'), {recursive: true})
  await writeFile(join(root, 'src/main.tsx'), "import './shared.ts'\n")
  await writeFile(join(root, 'src/large-screen/main.tsx'), "import '../shared.ts'\n")
  await writeFile(join(root, 'src/shared.ts'), "export const sel = 'p:not(.active):not(:focus-visible)'\n")
  await writeFile(
    join(root, 'plugins/demo/layouts/player.json'),
    JSON.stringify({
      platforms: ['car', 'ios'],
      presentation: {rules: [{part: 'background', set: {position: 'absolute', inset: '0'}}]}
    })
  )

  const {files, scanned} = await analyzeCssCompat(root)
  assert.equal(scanned, 2)
  const {added} = diffBaseline(files, {version: 1, files: {}})
  assert.ok(added.some(item => item.file === 'src/shared.ts' && item.target === 'chrome66' && item.feature === 'css-not-focus-visible'))
  assert.ok(added.some(item => item.file === 'plugins/demo/layouts/player.json' && item.target === 'chrome66' && item.feature === 'css-logical-props'))
  assert.ok(added.some(item => item.file === 'plugins/demo/layouts/player.json' && item.target === 'safari13' && item.feature === 'css-logical-props'))
})
