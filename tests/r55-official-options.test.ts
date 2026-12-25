import {readFile} from 'node:fs/promises'
import {describe, expect, test} from 'vitest'
import {VISUAL_OPTIONS_MIN_APP, parseVisualPresetOptions, validateManifest, visualDocumentMinimumApp} from '../packages/plugin-sdk/contract.mjs'
import {normalizeVisualComposition, resolveVisualEffectiveAppearance, resolveVisualSelection, visualResolvedInstanceParams, visualStyleOverridesForLayout, withVisualOptionParam, type VisualDocumentInput, type VisualExtension, type VisualLayoutNode, type VisualSelectionSnapshot} from '../src/features/visual/index'
import {normalizeVisualIntents} from '../src/features/visual/rules'

type PluginId = 'bilimusic-examples.dream' | 'bilimusic-examples.pocket'

type LoadedPlugin = {
  id: PluginId
  manifest: Record<string, unknown>
  preset: Record<string, unknown>
  layout: Record<string, unknown>
  documents: Map<string, VisualDocumentInput>
  extension: VisualExtension
}

const DREAM_DIR = '../plugins/desktop/bilimusic-examples.dream'
const POCKET_DIR = '../plugins/desktop/bilimusic-examples.pocket'
const ALL_PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony'] as const
const POCKET_PLATFORMS = ['ios', 'android', 'harmony'] as const
const POCKET_BLOCKED_PLATFORMS = ['macos', 'windows', 'linux', 'car'] as const

async function readJson(relativePath: string): Promise<Record<string, unknown>> {
  const raw = await readFile(new URL(relativePath, import.meta.url), 'utf8')
  return JSON.parse(raw) as Record<string, unknown>
}

async function loadPlugin(baseDir: string, id: PluginId): Promise<LoadedPlugin> {
  const manifest = await readJson(`${baseDir}/manifest.json`)
  const contributes = manifest.contributes as Record<string, Array<{id: string; entry: string}>>
  const documents = new Map<string, VisualDocumentInput>()
  for (const category of ['layouts', 'widgets', 'effects', 'presets'] as const) {
    for (const entry of contributes[category] ?? []) {
      const document = await readJson(`${baseDir}/${entry.entry}`)
      documents.set(`${id}/${category}/${entry.id}`, {
        digest: `${id}-digest`,
        document
      })
    }
  }
  const preset = documents.get(`${id}/presets/player`)!.document as Record<string, unknown>
  const layout = documents.get(`${id}/layouts/player`)!.document as Record<string, unknown>
  return {
    id,
    manifest,
    preset,
    layout,
    documents,
    extension: {
      manifest: manifest as never,
      grants: manifest.permissions as VisualExtension['grants'],
      digest: `${id}-digest`
    }
  }
}

function collectNodeIdPaths(node: VisualLayoutNode, prefix = '', result = new Set<string>()): Set<string> {
  const next = [prefix, node.id].filter(Boolean).join('/')
  if (node.id) result.add(next)
  const children = (node as {children?: readonly VisualLayoutNode[]}).children
  if (Array.isArray(children)) {
    for (const child of children) {
      collectNodeIdPaths(child, next, result)
    }
  }
  return result
}

function mergeWorld(plugins: readonly LoadedPlugin[]): {
  extensions: VisualExtension[]
  documents: Map<string, VisualDocumentInput>
} {
  const documents = new Map<string, VisualDocumentInput>()
  const extensions: VisualExtension[] = []
  for (const plugin of plugins) {
    extensions.push(plugin.extension)
    for (const [ref, input] of plugin.documents.entries()) {
      documents.set(ref, input)
    }
  }
  return {extensions, documents}
}

function selectPreset(plugins: readonly LoadedPlugin[], presetRef: string, platform: string): VisualSelectionSnapshot {
  const source = mergeWorld(plugins)
  const intents = normalizeVisualIntents({
    version: 1,
    regions: {},
    global: {preset: {kind: 'plugin', ref: presetRef}},
    devices: {}
  })
  return resolveVisualSelection({
    intents,
    extensions: source.extensions,
    documents: source.documents,
    context: {
      platform,
      device: POCKET_PLATFORMS.includes(platform as (typeof POCKET_PLATFORMS)[number]) ? 'phone' : 'desktop',
      reducedMotion: false
    }
  })
}

const dream = await loadPlugin(DREAM_DIR, 'bilimusic-examples.dream')
const pocket = await loadPlugin(POCKET_DIR, 'bilimusic-examples.pocket')

describe('R55 official visual preset options', () => {
  test('dream 1.0.5 and pocket 1.0.5 declare valid 0.6.4 manifests and option schemas', () => {
    expect(validateManifest(dream.manifest)).toMatchObject({
      id: 'bilimusic-examples.dream',
      version: '1.0.5',
      minAppVersion: VISUAL_OPTIONS_MIN_APP
    })
    expect(validateManifest(pocket.manifest)).toMatchObject({
      id: 'bilimusic-examples.pocket',
      version: '1.0.5',
      minAppVersion: VISUAL_OPTIONS_MIN_APP
    })

    expect(VISUAL_OPTIONS_MIN_APP).toBe('0.6.4')
    expect(visualDocumentMinimumApp('presets', dream.preset)).toBe('0.6.4')
    expect(visualDocumentMinimumApp('presets', pocket.preset)).toBe('0.6.4')

    const dreamOptions = parseVisualPresetOptions(dream.preset)
    const pocketOptions = parseVisualPresetOptions(pocket.preset)
    expect(dreamOptions.map(option => option.id)).toEqual(['lyric_color', 'background_opacity', 'motion_strength'])
    expect(pocketOptions.map(option => option.id)).toEqual(['body_color', 'dial_ticks', 'progress_color'])
  })

  test('every option binding resolves to a real node path inside its own layout', () => {
    const dreamPaths = collectNodeIdPaths(dream.layout.root as VisualLayoutNode)
    const pocketPaths = collectNodeIdPaths(pocket.layout.root as VisualLayoutNode)

    expect(dreamPaths.has('stage')).toBe(true)
    expect(pocketPaths.has('frame')).toBe(true)
    expect(pocketPaths.has('frame/input/player.accessory')).toBe(true)

    for (const option of parseVisualPresetOptions(dream.preset)) {
      for (const binding of option.bindings) {
        expect(binding.target).toBe('layout:player')
        expect(dreamPaths.has(binding.instancePath)).toBe(true)
        expect(binding.contributionRef.startsWith('bilimusic-examples.dream/')).toBe(true)
      }
    }

    for (const option of parseVisualPresetOptions(pocket.preset)) {
      expect(option.platforms).toEqual([...POCKET_PLATFORMS])
      for (const binding of option.bindings) {
        expect(binding.target).toBe('layout:player')
        expect(pocketPaths.has(binding.instancePath)).toBe(true)
        expect(binding.contributionRef.startsWith('bilimusic-examples.pocket/')).toBe(true)
      }
    }
  })

  test('option overrides apply on real paths and stay isolated across packages', () => {
    const baseComposition = normalizeVisualComposition({version: 1, params: {}, layouts: {}})
    const dreamScoped = withVisualOptionParam(baseComposition, 'lyric_color', '#ff3366', {
      scope: 'global',
      compositionRef: 'bilimusic-examples.dream/presets/player'
    })
    const combined = withVisualOptionParam(
      withVisualOptionParam(dreamScoped, 'body_color', '#102030', {
        scope: 'global',
        compositionRef: 'bilimusic-examples.pocket/presets/player'
      }),
      'dial_ticks',
      24,
      {scope: 'global', compositionRef: 'bilimusic-examples.pocket/presets/player'}
    )

    const dreamSnapshot = selectPreset([dream, pocket], 'bilimusic-examples.dream/presets/player', 'ios')
    const pocketSnapshot = selectPreset([dream, pocket], 'bilimusic-examples.pocket/presets/player', 'ios')

    const dreamAppearance = resolveVisualEffectiveAppearance(dreamSnapshot, combined)
    const pocketAppearance = resolveVisualEffectiveAppearance(pocketSnapshot, combined)

    expect(visualStyleOverridesForLayout(dreamAppearance, 'layout:player', 'bilimusic-examples.dream/layouts/player')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({node: 'stage', part: 'lyrics.current', property: 'color', value: '#ff3366'}),
        expect.objectContaining({node: 'stage', part: 'background', property: 'color', value: '#ff3366'}),
        expect.objectContaining({node: 'stage', part: 'background', property: 'opacity', value: '1'}),
        expect.objectContaining({node: 'stage', part: 'decoration', property: 'opacity', value: '1'})
      ])
    )
    expect(visualStyleOverridesForLayout(dreamAppearance, 'layout:player', 'bilimusic-examples.pocket/layouts/player')).toEqual([])
    expect(
      visualResolvedInstanceParams(dreamAppearance, {
        target: 'layout:player',
        instancePath: 'frame/input/player.accessory',
        contributionRef: 'bilimusic-examples.pocket/widgets/turntable'
      })
    ).toBeUndefined()

    expect(visualStyleOverridesForLayout(pocketAppearance, 'layout:player', 'bilimusic-examples.pocket/layouts/player')).toEqual(
      expect.arrayContaining([expect.objectContaining({node: 'frame', part: 'surface', property: 'color', value: '#102030'}), expect.objectContaining({node: 'frame', part: 'progress.time', property: 'color', value: '#095AA7'})])
    )
    expect(visualStyleOverridesForLayout(pocketAppearance, 'layout:player', 'bilimusic-examples.dream/layouts/player')).toEqual([])
    expect(
      visualResolvedInstanceParams(pocketAppearance, {
        target: 'layout:player',
        instancePath: 'frame/input/player.accessory',
        contributionRef: 'bilimusic-examples.pocket/widgets/turntable'
      })
    ).toMatchObject({
      face: '#102030',
      ticks: 24,
      accent: '#095AA7'
    })
  })

  test('pocket preset stays restricted to mobile/harmony platforms while dream works everywhere', () => {
    for (const platform of ALL_PLATFORMS) {
      const snapshot = selectPreset([dream, pocket], 'bilimusic-examples.dream/presets/player', platform)
      expect(snapshot.preset?.reference).toBe('bilimusic-examples.dream/presets/player')
    }

    for (const platform of POCKET_PLATFORMS) {
      const snapshot = selectPreset([dream, pocket], 'bilimusic-examples.pocket/presets/player', platform)
      expect(snapshot.preset?.reference).toBe('bilimusic-examples.pocket/presets/player')
      expect(snapshot.preset?.options?.map(option => option.id)).toEqual(['body_color', 'dial_ticks', 'progress_color'])
    }

    for (const platform of POCKET_BLOCKED_PLATFORMS) {
      const snapshot = selectPreset([dream, pocket], 'bilimusic-examples.pocket/presets/player', platform)
      expect(snapshot.preset?.reference).not.toBe('bilimusic-examples.pocket/presets/player')
    }
  })

  test('dream keeps one line in follow mode and choreographs both ends of each line', async () => {
    const verse = await readJson('../plugins/desktop/bilimusic-examples.dream/effects/verse.json')
    expect(verse.driver).toBe('lyrics.line')
    const tracks = verse.tracks as Array<{target: string; property: string; keys: number[][]}>
    const opacity = tracks.find(t => t.target === 'text.line' && t.property === 'opacity')!.keys
    // Pausing or waiting for the next line can hold any keyframe indefinitely.
    for (const target of ['text.line', 'text.word']) {
      const keys = (property: string) => tracks.find(t => t.target === target && t.property === property)!.keys
      expect(Math.min(...keys('opacity').map(([, value]) => value))).toBeGreaterThanOrEqual(0.85)
      expect(Math.min(...keys('scale').map(([, value]) => value))).toBeGreaterThanOrEqual(0.8)
      expect(new Set(keys('translateY').map(([, value]) => value)).size).toBeGreaterThan(2)
    }
    expect(opacity.some(([, value]) => value === 1)).toBe(true)
    for (const surface of ['lyrics', 'player']) {
      const layout = await readJson(`../plugins/desktop/bilimusic-examples.dream/layouts/${surface}.json`)
      expect(layout.presentation).toMatchObject({rules: expect.arrayContaining([expect.objectContaining({part: 'lyrics.context', set: {opacity: '0'}})])})
    }
  })

  test('dream verse effect uses opacity track instead of fixed text.word color track', async () => {
    const verse = await readJson('../plugins/desktop/bilimusic-examples.dream/effects/verse.json')
    const tracks = verse.tracks as Array<{target: string; property: string}>
    expect(tracks.some(track => track.target === 'text.word' && track.property === 'color')).toBe(false)
    expect(tracks.some(track => track.target === 'text.word' && track.property === 'opacity')).toBe(true)
  })
})
