import {readFile} from 'node:fs/promises'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {describe, expect, test} from 'vitest'
import {VISUAL, VISUAL_OPTIONS_MIN_APP, parseLayoutPresentation, parseVisualPresetOptions, validateManifest, validateVisualDocument, visualDocumentMinimumApp} from '../packages/plugin-sdk/contract.mjs'
import type {PluginManifest} from '../packages/plugin-sdk/sdk.mjs'
import {normalizeVisualStyleOverride} from '../src/features/visual/layoutPartRules'
import {buildVisualCatalog} from '../src/features/visual/rules'
import {pluginReleases, type PluginEntry, type PluginSnapshot} from '../src/services/pluginRegistry'

type ArchiveMutation = {drop?: string[]; tamperByte?: boolean}
type ParityCase = {
  id: string
  description: string
  manifest: Record<string, unknown>
  files: Record<string, unknown>
  archive?: ArchiveMutation
  expected: {accepted: boolean}
}
type ReleaseCase = {
  id: string
  plugin: string
  snapshot: Record<string, unknown>
  expected: {latest: string | null; installable: string | null; incompatible: string | null}
  compatibleVersions: string[]
}
type Fixture = {
  schemaVersion: number
  plugins: Record<string, PluginEntry>
  releaseCases: ReleaseCase[]
  cases: ParityCase[]
  archivePathCases?: ParityCase[]
}
type PluginToolsArchive = {readPluginArchive(input: Uint8Array): {manifest: PluginManifest; files: Map<string, Uint8Array>}}

const fixture = JSON.parse(await readFile(new URL('./fixtures/m13-parity.json', import.meta.url), 'utf8')) as Fixture
const tools = (await import(/* @vite-ignore */ pathToFileURL(fileURLToPath(new URL('../packages/plugin-tools/dist/archive.js', import.meta.url))).href)) as PluginToolsArchive
const crcTable = Uint32Array.from({length: 256}, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  return value >>> 0
})
function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of buffer) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}
function storedZip(entries: [string, Uint8Array][]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const [name, source] of entries) {
    const filename = Buffer.from(name, 'utf8')
    const data = Buffer.from(source)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0x0021, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(filename.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x0314, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0x0021, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(filename.length, 28)
    central.writeUInt32LE((0x81a4 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    localParts.push(local, filename, data)
    centralParts.push(central, filename)
    offset += local.length + filename.length + data.length
  }
  const central = Buffer.concat(centralParts)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(central.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, central, end])
}
function fixtureArchive(candidate: ParityCase): Buffer {
  const entries: [string, Uint8Array][] = [['manifest.json', Buffer.from(JSON.stringify(candidate.manifest), 'utf8')]]
  for (const [path, content] of Object.entries(candidate.files)) entries.push([path, Buffer.from(typeof content === 'string' ? content : JSON.stringify(content), 'utf8')])
  return storedZip(entries)
}
function parseFixtureDocument(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}
function documentsFor(candidate: ParityCase): Map<string, unknown> {
  const documents = new Map<string, unknown>()
  for (const category of ['layouts', 'widgets', 'effects', 'presets'] as const) {
    const entries = (candidate.manifest.contributes as Record<string, {id: string}[]> | undefined)?.[category] ?? []
    for (const entry of entries) documents.set(`${String(candidate.manifest.id)}/${category}/${entry.id}`, parseFixtureDocument(candidate.files[`${category}/${entry.id}.json`]))
  }
  return documents
}
function assertSharedAcceptance(id: string): void {
  const candidate = fixture.cases.find(item => item.id === id)
  expect(candidate, id).toBeDefined()
  if (!candidate) return
  const expected = candidate.expected.accepted
  let sdkAccepted = true
  try {
    validateVisualDocument(candidate.manifest as unknown as PluginManifest, 'presets', parseFixtureDocument(candidate.files['presets/player.json']), {documents: documentsFor(candidate)})
  } catch {
    sdkAccepted = false
  }
  expect(sdkAccepted, `${id}: SDK`).toBe(expected)
  let archiveAccepted = true
  try {
    tools.readPluginArchive(fixtureArchive(candidate))
  } catch {
    archiveAccepted = false
  }
  expect(archiveAccepted, `${id}: archive`).toBe(expected)
  const documents = new Map<string, {document: unknown}>()
  for (const [reference, document] of documentsFor(candidate)) documents.set(reference, {document})
  const manifest = candidate.manifest as unknown as PluginManifest
  const catalog = buildVisualCatalog({
    extensions: [{manifest, grants: [], digest: `digest-${candidate.id}`}],
    documents: documents as never,
    context: {platform: 'macos', device: 'desktop', reducedMotion: false}
  })
  const assessed = catalog.assess(`${String(manifest.id)}/presets/player`)
  expect(assessed.ok, `${id}: host`).toBe(expected)
  if (!expected && assessed.ok === false) expect(assessed.reason, `${id}: host reason`).toBe('invalid_document')
}
const positive = fixture.cases.find(item => item.id === 'options-valid-and-basic-all-types')!
const legacy = fixture.cases.find(item => item.id === 'legacy-preset-without-options-valid-min-0-6-3')!
function styleOptionPreset(property: string, value: string): {preset: Record<string, unknown>; documents: Map<string, unknown>} {
  const documents = documentsFor(positive)
  const preset = structuredClone(positive.files['presets/player.json']) as Record<string, unknown>
  const option = (preset.options as Record<string, unknown>[]).find(item => item.id === 'layout_mode')!
  option.values = [value]
  option.default = value
  ;(option.bindings as Record<string, unknown>[])[0].property = property
  documents.set('parity.options/presets/player', preset)
  return {preset, documents}
}

describe('R49 preset option contract', () => {
  test('publishes a 0.6.4 option gate while legacy presets remain 0.6.0/0.6.3 compatible', () => {
    expect(VISUAL_OPTIONS_MIN_APP).toBe('0.6.4')
    expect(VISUAL.options.minimumApp).toBe('0.6.4')
    expect(VISUAL.minimumApp).toBe('0.6.0')
    expect(visualDocumentMinimumApp('presets', positive.files['presets/player.json'])).toBe('0.6.4')
    expect(visualDocumentMinimumApp('presets', legacy.files['presets/player.json'])).toBe('0.6.0')
    expect(() => validateVisualDocument(positive.manifest as unknown as PluginManifest, 'presets', positive.files['presets/player.json'])).toThrow(/package documents/)
    expect(validateManifest(positive.manifest)).toEqual(positive.manifest)
    expect(validateVisualDocument(positive.manifest as unknown as PluginManifest, 'presets', positive.files['presets/player.json'], {documents: documentsFor(positive)})).toEqual(positive.files['presets/player.json'])
    const oldManifest = {...positive.manifest, minAppVersion: '0.6.3'} as unknown as PluginManifest
    expect(() => validateVisualDocument(oldManifest, 'presets', positive.files['presets/player.json'], {documents: documentsFor(positive)})).toThrow()
  })

  test('normalizes option declarations for later UI and binding consumers', () => {
    const options = parseVisualPresetOptions(positive.files['presets/player.json'])
    expect(options).toHaveLength(9)
    expect(options.filter(option => option.group === '外观').map(option => option.id)).toEqual(['accent', 'ticks', 'glow'])
    expect(options.find(option => option.id === 'mode')).toMatchObject({type: 'enum', advanced: true, valueLabels: {a: '甲', b: '乙'}})
    expect(options.find(option => option.id === 'caption')).toMatchObject({when: {option: 'mode', equals: 'a'}})
    expect(options.find(option => option.id === 'ticks')).toMatchObject({min: 1, max: 48, step: 2, default: 3})
    expect(options.find(option => option.id === 'accent')?.bindings).toHaveLength(4)
    expect(options.find(option => option.id === 'accent')?.bindings).toContainEqual(expect.objectContaining({type: 'style', instancePath: 'root', part: 'surface', property: 'color'}))
    expect(options.find(option => option.id === 'show_extra')).toMatchObject({platforms: ['macos', 'windows'], when: {option: 'ticks', equals: 3}})
    expect(options.find(option => option.id === 'layout_mode')).toMatchObject({values: ['center', 'flex-start'], default: 'center'})
    expect(parseVisualPresetOptions(legacy.files['presets/player.json'])).toEqual([])
  })

  test.each([
    'options-valid-narrow-float-grid',
    'options-rejected-number-default-off-step',
    'options-rejected-condition-off-step',
    'options-rejected-number-missing-min-bound',
    'options-rejected-number-missing-max-bound',
    'options-rejected-target-grid-step-misaligned',
    'options-rejected-target-grid-origin-misaligned',
    'options-rejected-target-step-missing-on-option'
  ])('numeric option regression sample matches SDK, archive and host acceptance: %s', id => {
    assertSharedAcceptance(id)
  })

  test.each(['options-valid-and-basic-all-types', 'options-rejected-style-surface-nested', 'options-rejected-style-surface-anonymous-root-named-child', 'options-rejected-style-surface-anonymous-root-breakpoint-root'])('surface style binding regression sample matches SDK, archive and host acceptance: %s', id => {
    assertSharedAcceptance(id)
  })

  test.each(['options-valid-integral-float-json-numbers', 'options-rejected-integral-float-minwidth-exceeds-maxwidth', 'options-valid-multisegment-node-id-over-64-chars'])('cross-language R-BUG-8 parity sample matches SDK, archive and host acceptance: %s', id => {
    assertSharedAcceptance(id)
  })

  test('shared archive path parity cases match TS archive verifier (com0/lpt0, >120-char segments, nested .zip)', () => {
    const cases = fixture.archivePathCases ?? []
    expect(cases.length).toBeGreaterThanOrEqual(8)
    for (const candidate of cases) {
      let accepted = true
      try {
        tools.readPluginArchive(fixtureArchive(candidate))
      } catch {
        accepted = false
      }
      expect(accepted, candidate.id).toBe(candidate.expected.accepted)
    }
  })

  test('runtime style override normalizer accepts 65-128 char multi-segment node IDs and rejects overlong single segments', () => {
    const valid81 = 'section_alpha_12345678901234567890123456.panel_beta_12345678901234567890123456789'
    const valid128 = `${'a'.repeat(64)}.${'b'.repeat(63)}`
    const validThreeSeg128 = `${'a'.repeat(42)}.${'b'.repeat(42)}.${'c'.repeat(42)}`
    const invalidSingle65 = 'a'.repeat(65)
    const invalidMulti129 = `${'a'.repeat(64)}.${'b'.repeat(64)}`
    expect(valid81).toHaveLength(81)
    expect(valid128).toHaveLength(128)
    expect(validThreeSeg128).toHaveLength(128)
    for (const node of [valid81, valid128, validThreeSeg128]) {
      expect(normalizeVisualStyleOverride({node, part: 'lyrics.currentText', property: 'color', value: '#4fa3a5'})).toEqual({
        node,
        part: 'lyrics.currentText',
        property: 'color',
        value: '#4fa3a5'
      })
    }
    for (const node of [invalidSingle65, invalidMulti129]) {
      expect(normalizeVisualStyleOverride({node, part: 'lyrics.currentText', property: 'color', value: '#4fa3a5'})).toBeUndefined()
    }
  })

  test.each([
    'options-rejected-style-enum-invalid-align-items',
    'options-rejected-style-enum-invalid-place-items-modifier',
    'options-rejected-style-enum-invalid-place-items-combo',
    'options-rejected-style-enum-invalid-transform-args',
    'options-rejected-style-enum-invalid-mask-image-args',
    'options-rejected-style-enum-invalid-grid-template-columns-mixed'
  ])('style enum property regression sample matches SDK, archive and host acceptance: %s', id => {
    assertSharedAcceptance(id)
  })

  test('legacy layout presentation keeps bounded static style values without option-only enum rules', () => {
    const candidate = fixture.cases.find(item => item.id === 'legacy-layout-presentation-static-style-valid')
    expect(candidate, 'legacy-layout-presentation-static-style-valid').toBeDefined()
    if (!candidate) return
    const layout = candidate.files['layouts/player.json'] as Record<string, unknown>
    expect(() => validateVisualDocument(candidate.manifest as unknown as PluginManifest, 'layouts', layout)).not.toThrow()
    expect(() => parseLayoutPresentation(layout.presentation)).not.toThrow()
  })

  test('option style enum bindings use finite values whitelists for valid and invalid values', () => {
    for (const [property, value] of [
      ['align-items', 'center'],
      ['align-items', 'safe center'],
      ['place-items', 'safe center'],
      ['transform', 'none'],
      ['filter', 'none'],
      ['mask-image', 'none'],
      ['grid-template-columns', 'none'],
      ['grid-column', 'auto'],
      ['grid-row', 'auto'],
      ['overflow', 'hidden']
    ] as const) {
      const {preset, documents} = styleOptionPreset(property, value)
      expect(() => validateVisualDocument(positive.manifest as unknown as PluginManifest, 'presets', preset, {documents}), `${property}: ${value}`).not.toThrow()
    }
    for (const [property, value] of [
      ['align-items', 'row'],
      ['place-items', 'safe'],
      ['place-items', 'safe safe'],
      ['place-items', 'center row'],
      ['transform', 'scale(row)'],
      ['transform', 'scale(.87)'],
      ['filter', 'blur(2px)'],
      ['mask-image', 'linear-gradient(row)'],
      ['grid-template-columns', '1fr none'],
      ['grid-template-columns', '2fr 1fr'],
      ['grid-column', '1 / -1'],
      ['grid-column', '1'],
      ['grid-row', '1'],
      ['overflow', 'hidden auto']
    ] as const) {
      const {preset, documents} = styleOptionPreset(property, value)
      expect(() => validateVisualDocument(positive.manifest as unknown as PluginManifest, 'presets', preset, {documents}), `${property}: ${value}`).toThrow()
    }
  })

  test('every enum style property is a finite values whitelist without extra parsers', () => {
    const rules = (VISUAL.options as unknown as {styleEnumRules?: Record<string, {readonly kind?: unknown; readonly values?: unknown}>}).styleEnumRules ?? {}
    const properties = Object.entries(VISUAL.options.styleKinds)
      .filter(([, kind]) => kind === 'enum')
      .map(([property]) => property)
    expect(properties.length).toBeGreaterThan(0)
    expect(Object.keys(rules).sort()).toEqual([...properties].sort())
    for (const property of properties) {
      const rule = rules[property]
      expect(rule?.kind, property).toBe('values')
      expect(Object.keys(rule ?? {}).sort(), property).toEqual(['kind', 'values'])
      expect(Array.isArray(rule?.values), property).toBe(true)
      const values = rule?.values as string[]
      expect(values.length, property).toBeGreaterThan(0)
      expect(new Set(values).size, property).toBe(values.length)
    }
    expect(rules.transform).toEqual({kind: 'values', values: ['none']})
    expect(rules.filter).toEqual({kind: 'values', values: ['none']})
    expect(rules['mask-image']).toEqual({kind: 'values', values: ['none']})
    expect(rules['grid-column']).toEqual({kind: 'values', values: ['auto']})
    expect(rules['grid-row']).toEqual({kind: 'values', values: ['auto']})
    expect(rules['grid-template-columns']).toEqual({kind: 'values', values: ['none']})
    expect(rules.overflow).toEqual({kind: 'values', values: ['visible', 'hidden', 'clip', 'scroll', 'auto']})
  })

  test('shared actual archives match SDK/CLI archive validation and host catalog assessment', () => {
    const ids = new Set<string>()
    for (const candidate of fixture.cases) {
      expect(ids.has(candidate.id)).toBe(false)
      ids.add(candidate.id)
      const bytes = fixtureArchive(candidate)
      let accepted = true
      try {
        tools.readPluginArchive(bytes)
      } catch {
        accepted = false
      }
      expect(accepted, candidate.id).toBe(candidate.expected.accepted)
      const documents = new Map<string, {document: unknown}>()
      for (const [reference, document] of documentsFor(candidate)) documents.set(reference, {document})
      const manifest = candidate.manifest as unknown as PluginManifest
      const catalog = buildVisualCatalog({
        extensions: [{manifest, grants: [], digest: `digest-${candidate.id}`}],
        documents: documents as never,
        context: {platform: 'macos', device: 'desktop', reducedMotion: false}
      })
      const assessed = catalog.assess(`${String(manifest.id)}/presets/player`)
      const reason = assessed.ok ? null : assessed.reason
      expect(assessed.ok, candidate.id).toBe(candidate.expected.accepted)
      if (!candidate.expected.accepted) expect(reason, candidate.id).toBe('invalid_document')
    }
  })

  test('shared release selection keeps 0.6.3 on legacy releases and enables options releases on 0.6.4', () => {
    for (const item of fixture.releaseCases) {
      const entry = fixture.plugins[item.plugin]
      const snapshot = {selectedIconTheme: null, ...item.snapshot} as unknown as PluginSnapshot
      const selected = pluginReleases(snapshot, entry)
      expect({id: item.id, latest: selected.latest?.version ?? null, installable: selected.installable?.version ?? null, incompatible: selected.incompatible ?? null}).toEqual({
        id: item.id,
        ...item.expected
      })
      const compatible = entry.releases
        .filter(release => snapshot.appVersion >= release.minAppVersion)
        .map(release => release.version)
        .sort()
      expect(compatible, item.id).toEqual([...item.compatibleVersions].sort())
    }
  })
})
