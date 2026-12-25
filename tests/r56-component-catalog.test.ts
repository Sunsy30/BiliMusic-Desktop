import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {test} from 'vitest'
import {HOST_CONTROL_SPECS, HOST_SLOT_SPECS, hostControlReference} from '../src/features/visual/controlRegistry'
import {VISUAL, VISUAL_BUILTIN_LAYOUTS} from '../packages/plugin-sdk/contract.mjs'
import {THEME_PARTS, THEME_STYLE_STATES} from '../packages/plugin-sdk/theme-styles.mjs'
import {COMPONENT_CATALOG, COMPONENT_CATALOG_CONTROLS, COMPONENT_CATALOG_REGIONS, COMPONENT_CATALOG_THEME_PARTS, COMPONENT_CATALOG_THEME_STATES, queryComponentCatalog} from '../packages/plugin-tools/src/component-catalog.mjs'
import {OUTPUT_PATH, generateComponentCatalogSource} from '../scripts/plugins/generate-component-catalog.mjs'

const repoRoot = resolve('.')

test('generated component catalog matches generator output without drift', async () => {
  const actual = await readFile(resolve(repoRoot, OUTPUT_PATH), 'utf8')
  const expected = await generateComponentCatalogSource()
  assert.equal(actual, expected)
})

test('catalog covers every host control and region slot with unique ids and accurate references', () => {
  const ids = new Set(COMPONENT_CATALOG.map(entry => entry.id))
  assert.equal(ids.size, COMPONENT_CATALOG.length)
  assert.equal(COMPONENT_CATALOG_CONTROLS.length, HOST_CONTROL_SPECS.length)
  assert.equal(COMPONENT_CATALOG_REGIONS.length, HOST_SLOT_SPECS.length)
  assert.equal(COMPONENT_CATALOG.length, HOST_CONTROL_SPECS.length + HOST_SLOT_SPECS.length)

  for (const spec of HOST_CONTROL_SPECS) {
    const entry = COMPONENT_CATALOG_CONTROLS.find(item => item.id === spec.id)
    assert.ok(entry, `Missing control entry: ${spec.id}`)
    assert.equal(entry.kind, 'control')
    assert.equal(entry.selectable, true)
    assert.equal(entry.reference, hostControlReference(spec.id))
    assert.equal(entry.interactive, spec.interactive)
    assert.equal(entry.focus, spec.focus)
    assert.deepEqual(entry.actions, spec.actions)
    assert.deepEqual(entry.aliases, spec.aliases)
    assert.deepEqual(entry.capabilities, spec.capabilities)
    assert.deepEqual(entry.params, spec.params)
  }

  for (const slot of HOST_SLOT_SPECS) {
    const entry = COMPONENT_CATALOG_REGIONS.find(item => item.id === `slot:${slot.id}`)
    assert.ok(entry, `Missing region entry: slot:${slot.id}`)
    assert.equal(entry.kind, 'region')
    assert.equal(entry.selectable, false)
    assert.equal(entry.reference, null)
    assert.equal(entry.interactive, false)
    assert.equal(entry.focus, null)
    assert.deepEqual(entry.params, {})
    assert.deepEqual(entry.actions, [])
    assert.deepEqual(entry.regions, slot.regions)
    assert.deepEqual(entry.controls, slot.controls)
  }

  assert.ok(COMPONENT_CATALOG_REGIONS.some(entry => entry.regions.includes('lyrics.content')))
  assert.ok(COMPONENT_CATALOG_REGIONS.some(entry => entry.regions.includes('player.progress')))
})

test('catalog surfaces match VISUAL_BUILTIN_LAYOUTS and theme parts/states match SDK theme-styles', () => {
  const layoutsBySurface = new Map(VISUAL_BUILTIN_LAYOUTS.map(layout => [layout.surface, layout]))
  const knownParts = new Set(Object.keys(THEME_PARTS))
  const knownLayoutParts = new Set<string>(VISUAL.presentation.parts)
  const knownStates = new Set<string>(THEME_STYLE_STATES)

  assert.deepEqual(COMPONENT_CATALOG_THEME_PARTS, THEME_PARTS)
  assert.deepEqual(COMPONENT_CATALOG_THEME_STATES, THEME_STYLE_STATES)

  for (const entry of COMPONENT_CATALOG) {
    assert.ok(entry.sizeGuidance.length > 0, `Missing sizeGuidance for ${entry.id}`)
    assert.ok(entry.fallback.length > 0, `Missing fallback for ${entry.id}`)
    assert.ok(entry.inputStates.length > 0, `Missing inputStates for ${entry.id}`)

    for (const part of entry.themeParts) {
      assert.ok(knownParts.has(part), `Unknown theme part ${part} on ${entry.id}`)
    }
    for (const part of entry.layoutParts) {
      assert.ok(knownLayoutParts.has(part), `Unknown layout part ${part} on ${entry.id}`)
    }
    for (const state of entry.themeStates) {
      assert.ok(knownStates.has(state), `Unknown theme state ${state} on ${entry.id}`)
    }

    for (const surface of entry.surfaces) {
      const layout = layoutsBySurface.get(surface)
      assert.ok(layout, `Unknown surface ${surface} on ${entry.id}`)
      const regionSet = new Set(entry.regions)
      const matched = layout.regions.some(region => regionSet.has(region.id) || (entry.kind === 'control' && region.requiredAction === entry.id))
      assert.ok(matched, `Surface ${surface} does not contain any matching region for ${entry.id}`)
    }
  }

  const playPause = COMPONENT_CATALOG_CONTROLS.find(entry => entry.id === 'playPause')
  assert.ok(playPause)
  assert.ok(playPause.surfaces.includes('player'))
  assert.ok(playPause.surfaces.includes('large-screen'))
  assert.deepEqual(playPause.themeParts, ['button'])
  assert.deepEqual(playPause.layoutParts, ['control', 'control.pressed', 'playPause'])
  assert.ok(!playPause.themeStates.includes('pressed'))

  const favorite = COMPONENT_CATALOG_CONTROLS.find(entry => entry.id === 'favorite')
  assert.ok(favorite)
  assert.ok(favorite.themeStates.includes('pressed'))
  assert.deepEqual(favorite.layoutParts, ['control'])

  const lyrics = COMPONENT_CATALOG_CONTROLS.find(entry => entry.id === 'lyrics')
  assert.ok(lyrics)
  assert.ok(lyrics.themeStates.includes('pressed'))
  assert.deepEqual(lyrics.layoutParts, ['control'])

  const queue = COMPONENT_CATALOG_CONTROLS.find(entry => entry.id === 'queue')
  assert.ok(queue)
  assert.ok(!queue.themeStates.includes('expanded'))
  assert.deepEqual(queue.layoutParts, ['control'])

  const title = COMPONENT_CATALOG_CONTROLS.find(entry => entry.id === 'title')
  assert.ok(title)
  assert.deepEqual(title.layoutParts, ['heading', 'heading.primary', 'heading.secondary'])

  const seek = COMPONENT_CATALOG_CONTROLS.find(entry => entry.id === 'seek')
  assert.ok(seek)
  assert.deepEqual(seek.layoutParts, ['progress', 'progress.time', 'progress.input'])

  const progressSlot = COMPONENT_CATALOG_REGIONS.find(entry => entry.id === 'slot:progress')
  assert.ok(progressSlot)
  assert.deepEqual(progressSlot.layoutParts, ['progress', 'progress.time', 'progress.input'])

  const lyricsProgressSlot = COMPONENT_CATALOG_REGIONS.find(entry => entry.id === 'slot:lyrics_progress')
  assert.ok(lyricsProgressSlot)
  assert.deepEqual(lyricsProgressSlot.layoutParts, ['progress', 'progress.time', 'progress.input'])

  const lyricsSlot = COMPONENT_CATALOG_REGIONS.find(entry => entry.id === 'slot:lyrics')
  assert.ok(lyricsSlot)
  assert.deepEqual(lyricsSlot.layoutParts, ['lyrics', 'lyrics.current', 'lyrics.inactive'])

  const cover = COMPONENT_CATALOG_CONTROLS.find(entry => entry.id === 'cover')
  assert.ok(cover)
  assert.deepEqual(cover.themeParts, ['cover'])
  assert.deepEqual(cover.layoutParts, [])

  const overlaySlot = COMPONENT_CATALOG_REGIONS.find(entry => entry.id === 'slot:overlay')
  assert.ok(overlaySlot)
  assert.deepEqual(overlaySlot.layoutParts, [])
})

test('queryComponentCatalog filters by kind, selectable, surface and search text', () => {
  assert.equal(queryComponentCatalog({kind: 'control'}).length, HOST_CONTROL_SPECS.length)
  assert.equal(queryComponentCatalog({kind: 'region'}).length, HOST_SLOT_SPECS.length)
  assert.equal(queryComponentCatalog({selectable: true}).length, HOST_CONTROL_SPECS.length)
  assert.equal(queryComponentCatalog({selectable: false}).length, HOST_SLOT_SPECS.length)

  const floatingLyrics = queryComponentCatalog({surface: 'floating-lyrics'})
  assert.ok(floatingLyrics.some(entry => entry.id === 'slot:lyrics'))

  const byRef = queryComponentCatalog({text: 'host/controls/seek'})
  assert.equal(byRef.length, 1)
  assert.equal(byRef[0]?.id, 'seek')
})
