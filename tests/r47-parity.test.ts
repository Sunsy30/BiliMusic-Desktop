import {readFile} from 'node:fs/promises'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {test, expect} from 'vitest'
import {VISUAL, VISUAL_LAYOUT_DERIVATION_MIN_APP, VISUAL_MIN_APP, expandVisualLayoutDocument, validateManifest, validateVisualDocument, visualDocumentMinimumApp} from '../packages/plugin-sdk/contract.mjs'
import type {PluginManifest} from '../packages/plugin-sdk/sdk.mjs'
import {pluginReleases, type PluginEntry as RegistryPluginEntry, type PluginSnapshot} from '../src/services/pluginRegistry'

type ArchiveMutation = {drop?: string[]; tamperByte?: boolean}
type ParityCase = {
  id: string
  description: string
  manifest: Record<string, unknown>
  files: Record<string, unknown>
  archive?: ArchiveMutation
  expected: {accepted: boolean}
}
type Release = {
  format?: string
  hostApiVersion?: number
  version: string
  minAppVersion: string
  platforms: string[]
  permissions: unknown[]
  changelog: string[]
  dependencies?: unknown[]
  minWebView?: Record<string, string>
}
type PluginEntry = {
  id: string
  name: string
  description: string
  author: string
  category: string
  keywords: string[]
  screenshots: string[]
  releases: Release[]
}
type RemovedVersion = {id: string; version: string}
type Snapshot = {
  catalog: {revoked: RemovedVersion[]}
  status: string
  installed: unknown[]
  platform: string
  appVersion: string
  executableHost: boolean
  executablePermissions: string[]
  webViewVersion?: string
}
type ReleaseCase = {
  id: string
  plugin: string
  snapshot: Snapshot
  expected: {latest: string | null; installable: string | null; incompatible: string | null}
  compatibleVersions: string[]
}
type Fixture = {
  schemaVersion: number
  description: string
  plugins: Record<string, PluginEntry>
  releaseCases: ReleaseCase[]
  cases: ParityCase[]
}
type PluginToolsArchive = {
  readPluginArchive(input: Uint8Array): {manifest: PluginManifest; files: Map<string, Uint8Array>}
}

const fixture = JSON.parse(await readFile(new URL('./fixtures/m12-parity.json', import.meta.url), 'utf8')) as Fixture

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
  const drop = new Set(candidate.archive?.drop ?? [])
  const entries: [string, Uint8Array][] = []
  if (!drop.has('manifest.json')) {
    entries.push(['manifest.json', Buffer.from(JSON.stringify(candidate.manifest), 'utf8')])
  }
  for (const [path, content] of Object.entries(candidate.files)) {
    if (drop.has(path)) continue
    entries.push([path, Buffer.from(typeof content === 'string' ? content : JSON.stringify(content), 'utf8')])
  }
  const bytes = storedZip(entries)
  if (candidate.archive?.tamperByte) bytes[bytes.length - 1] ^= 0xff
  return bytes
}

const tools = (await import(/* @vite-ignore */ pathToFileURL(fileURLToPath(new URL('../packages/plugin-tools/dist/archive.js', import.meta.url))).href)) as PluginToolsArchive

test('shared R47 parity fixture has unique, resolvable samples', () => {
  expect(fixture.schemaVersion).toBe(1)
  expect(fixture.cases.length).toBeGreaterThan(40)
  expect(fixture.releaseCases.length).toBeGreaterThan(5)
  const ids = new Set<string>()
  for (const item of fixture.cases) {
    expect(ids.has(item.id)).toBe(false)
    ids.add(item.id)
    expect(typeof item.expected.accepted).toBe('boolean')
    expect(Array.isArray(fixture.releaseCases)).toBe(true)
  }
  const releaseIds = new Set<string>()
  for (const item of fixture.releaseCases) {
    expect(releaseIds.has(item.id)).toBe(false)
    releaseIds.add(item.id)
    expect(fixture.plugins[item.plugin]).toBeTruthy()
    const entry = fixture.plugins[item.plugin]
    for (const version of item.compatibleVersions) {
      expect(entry.releases.some(release => release.version === version)).toBe(true)
    }
    if (item.expected.installable) {
      expect(item.compatibleVersions).toContain(item.expected.installable)
    }
  }
})

test('shared version gate metadata keeps legacy visuals at 0.6.0 and derived layouts at 0.6.3', () => {
  expect(VISUAL_MIN_APP).toBe('0.6.0')
  expect(VISUAL_LAYOUT_DERIVATION_MIN_APP).toBe('0.6.3')
  expect(VISUAL.minimumApp).toBe('0.6.0')
  expect(VISUAL.layoutDerivation.minimumApp).toBe('0.6.3')
  const derived = fixture.cases.find(item => item.id === 'derived-valid-string-base')!
  const legacy = fixture.cases.find(item => item.id === 'legacy-full-layout-valid-min-0-6-0')!
  const effect = fixture.cases.find(item => item.id === 'legacy-effect-valid-min-0-6-0')!
  expect(visualDocumentMinimumApp('layouts', derived.files['layouts/player.json'])).toBe('0.6.3')
  expect(visualDocumentMinimumApp('layouts', legacy.files['layouts/full.json'])).toBe('0.6.0')
  expect(visualDocumentMinimumApp('effects', effect.files['effects/depth.json'])).toBe('0.6.0')
})

test('shared actual archives match main CLI/SDK validation', () => {
  for (const item of fixture.cases) {
    const bytes = fixtureArchive(item)
    if (item.expected.accepted) {
      const archive = tools.readPluginArchive(bytes)
      expect(archive.manifest.id).toBe(item.manifest.id)
      for (const [path, content] of Object.entries(item.files)) {
        expect(archive.files.has(path)).toBe(true)
        const archived = archive.files.get(path)
        if (!archived) throw new Error(`${item.id}: archive is missing ${path}`)
        expect(Buffer.from(archived).equals(Buffer.from(typeof content === 'string' ? content : JSON.stringify(content), 'utf8'))).toBe(true)
      }
    } else {
      expect(() => tools.readPluginArchive(bytes), item.id).toThrow()
    }
  }
})

test('shared derived layout samples enforce manifest minAppVersion through SDK document validation', () => {
  const manifestFor = (item: ParityCase) => item.manifest as unknown as PluginManifest
  const layoutCase = (id: string, expected: boolean) => {
    const item = fixture.cases.find(candidate => candidate.id === id)
    expect(item, id).toBeTruthy()
    if (!item) throw new Error(id)
    if (expected) {
      const manifest = validateManifest(item.manifest)
      expect(validateVisualDocument(manifest, 'layouts', item.files['layouts/player.json'])).toEqual(item.files['layouts/player.json'])
    } else {
      expect(() => validateVisualDocument(manifestFor(item), 'layouts', item.files['layouts/player.json'])).toThrow()
    }
  }
  layoutCase('derived-valid-string-base', true)
  layoutCase('derived-valid-object-base', true)
  layoutCase('derived-valid-sequential-replace', true)
  layoutCase('derived-valid-replace-added-regions', true)
  layoutCase('derived-rejected-min-0-6-2', false)
  layoutCase('derived-rejected-min-0-6-0', false)
  layoutCase('derived-rejected-base-version-unknown', false)
  layoutCase('derived-rejected-unknown-region', false)
  layoutCase('derived-rejected-protected-hide', false)
  layoutCase('derived-rejected-replace-foreign-region', false)
  layoutCase('derived-rejected-replace-nested-foreign-region', false)
  layoutCase('derived-rejected-replace-hidden-base-region', false)
  layoutCase('derived-rejected-unknown-host-control', false)
  layoutCase('derived-rejected-unauthorized-plugin-ref', false)
  layoutCase('derived-valid-wrapper-keeps-target-region', true)

  const added = fixture.cases.find(item => item.id === 'derived-valid-replace-added-regions')
  expect(added).toBeTruthy()
  if (!added) throw new Error('missing derived-valid-replace-added-regions')
  const expanded = expandVisualLayoutDocument(added.files['layouts/player.json'], {
    manifestPlatforms: added.manifest.platforms as string[],
    manifest: added.manifest as never
  })
  expect(expanded.ok).toBe(true)
  if (expanded.ok) {
    const serialized = JSON.stringify(expanded.document.root)
    for (const id of ['lyrics.title', 'lyrics.accessory', 'lyrics.content', 'lyrics.background', 'lyrics.translation']) expect(serialized).toContain('"' + id + '"')
  }
})

test('shared release samples match main desktop client selection', () => {
  for (const item of fixture.releaseCases) {
    const entry = fixture.plugins[item.plugin]
    const result = pluginReleases(item.snapshot as unknown as PluginSnapshot, entry as unknown as RegistryPluginEntry)
    expect(
      {
        latest: result.latest?.version ?? null,
        installable: result.installable?.version ?? null,
        incompatible: result.incompatible ?? null
      },
      item.id
    ).toEqual(item.expected)
  }
})
