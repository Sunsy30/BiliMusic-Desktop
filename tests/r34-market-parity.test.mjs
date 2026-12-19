import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'

// Load the same production client module that tests/plugin-market.test.mjs bundles,
// so parity samples exercise the real desktop compatibility implementation.
const {
  outputFiles: [bundle]
} = await build({
  entryPoints: ['src/services/pluginRegistry.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external'
})
const registry = {exports: {}}
new Function('module', 'require', bundle.text)(registry, createRequire(import.meta.url))
const {pluginCapability, pluginReleases} = registry.exports

const fixture = JSON.parse(await readFile(new URL('./fixtures/market/compat-review.json', import.meta.url), 'utf8'))

test('the shared market compatibility fixture defines unique, resolvable samples', () => {
  assert.equal(fixture.schemaVersion, 1)
  assert.ok(fixture.cases.length > 0)
  assert.ok(fixture.capabilityCases.length > 0)
  const samples = [...fixture.cases, ...fixture.capabilityCases]
  assert.equal(new Set(samples.map(sample => sample.id)).size, samples.length)
  for (const sample of samples) assert.ok(Object.hasOwn(fixture.plugins, sample.plugin), `${sample.id}: unknown plugin ${sample.plugin}`)
})

test('shared market release samples match desktop client release selection', () => {
  for (const sample of fixture.cases) {
    const result = pluginReleases(sample.snapshot, fixture.plugins[sample.plugin])
    const actual = {
      latest: result.latest?.version ?? null,
      installable: result.installable?.version ?? null,
      incompatible: result.incompatible ?? null
    }
    assert.deepEqual(actual, sample.expected, sample.id)
  }
})

test('shared market capability samples match desktop client capability availability', () => {
  for (const sample of fixture.capabilityCases) {
    const entry = fixture.plugins[sample.plugin]
    const release = entry.releases.find(candidate => candidate.version === sample.release)
    assert.ok(release, `${sample.id}: unknown release ${sample.release}`)
    const actual = pluginCapability(sample.snapshot, sample.permission, sample.requirements ?? release, sample.authorized)
    assert.deepEqual(actual, sample.expected, sample.id)
  }
})
