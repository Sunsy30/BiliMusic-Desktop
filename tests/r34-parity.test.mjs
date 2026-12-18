import assert from 'node:assert/strict'
import {readFile, readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {buildPluginArchive, readPluginArchive} from '../packages/plugin-tools/dist/archive.js'
import {manifestResources, validateManifest, validateVisualDocument} from '../packages/plugin-sdk/contract.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const packagesDirectory = join(root, 'plugins/visual-r34/packages')
const visualCategories = ['layouts', 'widgets', 'effects', 'presets']

async function findArchives(directory, found = []) {
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await findArchives(path, found)
    else if (entry.name.endsWith('.bmplugin')) found.push(path)
  }
  return found
}

async function loadPackages() {
  const paths = (await findArchives(packagesDirectory)).sort()
  assert.ok(paths.length > 0, `expected at least one R34 .bmplugin archive in ${packagesDirectory}`)
  return Promise.all(
    paths.map(async path => {
      const bytes = await readFile(path)
      return {path, bytes, archive: readPluginArchive(bytes)}
    })
  )
}

const crcTable = Uint32Array.from({length: 256}, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  return value >>> 0
})

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}

function storedZip(entries) {
  const localParts = []
  const centralParts = []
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

function cloneFiles(archive) {
  return new Map([...archive.files].map(([name, data]) => [name, Buffer.from(data)]))
}

function archiveFromFiles(files) {
  return storedZip([...files])
}

test('all R34 author packages pass CLI archive and SDK contract validation', async () => {
  const packages = await loadPackages()
  let visualDocuments = 0
  for (const {path, archive} of packages) {
    const manifest = validateManifest(archive.manifest)
    assert.deepEqual(manifest, archive.manifest, path)
    for (const resource of manifestResources(manifest)) assert.ok(archive.files.has(resource), `${path} missing ${resource}`)
    for (const category of visualCategories) {
      for (const item of manifest.contributes?.[category] ?? []) {
        assert.ok(archive.files.has(item.entry), `${path} missing ${item.entry}`)
        const document = JSON.parse(Buffer.from(archive.files.get(item.entry)).toString('utf8'))
        assert.deepEqual(validateVisualDocument(manifest, category, document), document, `${path} ${item.entry}`)
        visualDocuments++
      }
    }
    const rebuilt = readPluginArchive(buildPluginArchive([...archive.files].map(([name, data]) => [name, Buffer.from(data)])))
    assert.deepEqual(rebuilt.manifest, archive.manifest, path)
    assert.deepEqual([...rebuilt.files.keys()].sort(), [...archive.files.keys()].sort(), path)
  }
  assert.ok(visualDocuments > 0, 'R34 packages must contain visual contribution documents')
})

test('CLI archive and SDK contract validators reject negative archives derived from every package', async () => {
  const packages = await loadPackages()
  let visualNegatives = 0
  for (const {path, bytes, archive} of packages) {
    const tampered = Buffer.from(bytes)
    tampered[tampered.length - 1] ^= 0xff
    assert.throws(() => readPluginArchive(tampered), undefined, `${path} tampered byte`)

    const missingManifest = cloneFiles(archive)
    missingManifest.delete('manifest.json')
    assert.throws(() => readPluginArchive(archiveFromFiles(missingManifest)), undefined, `${path} missing manifest`)

    const unsupported = cloneFiles(archive)
    unsupported.set('assets/payload.bmplugin', Buffer.from('not allowed'))
    assert.throws(() => readPluginArchive(archiveFromFiles(unsupported)), undefined, `${path} unsupported path`)

    const folded = cloneFiles(archive)
    folded.set('assets/parity.json', Buffer.from('{}'))
    folded.set('assets/PARITY.json', Buffer.from('{}'))
    assert.throws(() => readPluginArchive(archiveFromFiles(folded)), undefined, `${path} case-insensitive duplicate`)

    const extraManifest = structuredClone(archive.manifest)
    extraManifest.unexpectedManifestField = true
    assert.throws(() => validateManifest(extraManifest), undefined, `${path} unknown manifest field`)
    const extraFiles = cloneFiles(archive)
    extraFiles.set('manifest.json', Buffer.from(JSON.stringify(extraManifest)))
    assert.throws(() => readPluginArchive(archiveFromFiles(extraFiles)), undefined, `${path} manifest extra field archive`)

    for (const category of visualCategories) {
      for (const item of archive.manifest.contributes?.[category] ?? []) {
        const originalBytes = archive.files.get(item.entry)
        assert.ok(originalBytes, `${path} missing ${item.entry}`)
        const original = JSON.parse(Buffer.from(originalBytes).toString('utf8'))

        const invalidSchema = structuredClone(original)
        invalidSchema.schema = 2
        assert.throws(() => validateVisualDocument(archive.manifest, category, invalidSchema), undefined, `${path} ${item.entry} schema`)
        const schemaFiles = cloneFiles(archive)
        schemaFiles.set(item.entry, Buffer.from(JSON.stringify(invalidSchema)))
        assert.throws(() => readPluginArchive(archiveFromFiles(schemaFiles)), undefined, `${path} ${item.entry} schema archive`)

        const unsupportedCapability = structuredClone(original)
        unsupportedCapability.capabilities = [...(original.capabilities ?? []), 'parity.unsupported']
        assert.throws(() => validateVisualDocument(archive.manifest, category, unsupportedCapability), undefined, `${path} ${item.entry} capability`)
        const capabilityFiles = cloneFiles(archive)
        capabilityFiles.set(item.entry, Buffer.from(JSON.stringify(unsupportedCapability)))
        assert.throws(() => readPluginArchive(archiveFromFiles(capabilityFiles)), undefined, `${path} ${item.entry} capability archive`)

        const unexpectedField = structuredClone(original)
        unexpectedField.unexpectedVisualField = true
        assert.throws(() => validateVisualDocument(archive.manifest, category, unexpectedField), undefined, `${path} ${item.entry} field`)
        const fieldFiles = cloneFiles(archive)
        fieldFiles.set(item.entry, Buffer.from(JSON.stringify(unexpectedField)))
        assert.throws(() => readPluginArchive(archiveFromFiles(fieldFiles)), undefined, `${path} ${item.entry} field archive`)

        const missingResource = cloneFiles(archive)
        missingResource.delete(item.entry)
        assert.throws(() => readPluginArchive(archiveFromFiles(missingResource)), undefined, `${path} ${item.entry} missing resource`)
        visualNegatives++
      }
    }
  }
  assert.ok(visualNegatives > 0, 'R34 packages must produce visual negative archive cases')
})

test('Rust archive parity tests do not hardcode R34 plugin identifiers', async () => {
  const packages = await loadPackages()
  const identifiers = [...new Set(packages.map(({archive}) => archive.manifest.id))]
  const rustFiles = ['src-tauri/src/infrastructure/plugins/executable_package.rs', 'src-tauri/src/infrastructure/plugins/executable_package/r34_parity.rs']
  for (const file of rustFiles) {
    const source = await readFile(join(root, file), 'utf8')
    for (const identifier of identifiers) assert.equal(source.includes(identifier), false, `${file} hardcodes ${identifier}`)
  }
})
