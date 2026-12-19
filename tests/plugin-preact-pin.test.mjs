import assert from 'node:assert/strict'
import {readFileSync, realpathSync, statSync} from 'node:fs'
import {isAbsolute, join, relative} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {resolveStandardPreactRuntime, STANDARD_PREACT_VERSION} from '../packages/plugin-tools/dist/standard-preact.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const readJson = path => JSON.parse(readFileSync(join(root, path), 'utf8'))

test('standard Preact stays pinned across the host, plugin toolchain and plugin-ui', () => {
  const host = readJson('package.json')
  const tools = readJson('packages/plugin-tools/package.json')
  const ui = readJson('packages/plugin-ui/package.json')
  assert.equal(STANDARD_PREACT_VERSION, '11.3.0')
  assert.equal(host.dependencies.preact, STANDARD_PREACT_VERSION)
  assert.equal(tools.dependencies.preact, STANDARD_PREACT_VERSION)
  assert.doesNotMatch(tools.dependencies.preact, /^[\^~*]|^file:/u)
  assert.equal(ui.peerDependencies.preact, STANDARD_PREACT_VERSION)
  assert.equal(ui.peerDependenciesMeta.preact.optional, true)
  assert.equal(ui.devDependencies.preact, STANDARD_PREACT_VERSION)
})

test('the toolchain anchor resolves installed files of the pinned Preact package', () => {
  const runtime = resolveStandardPreactRuntime(join(root, 'packages/plugin-tools/package.json'))
  assert.equal(runtime.version, STANDARD_PREACT_VERSION)
  assert.equal(runtime.jsxDevRuntime, runtime.jsxRuntime)
  assert.equal(realpathSync(runtime.packageRoot), runtime.packageRoot)
  for (const file of [runtime.core, runtime.hooks, runtime.jsxRuntime, runtime.jsxDevRuntime]) {
    assert.equal(realpathSync(file), file)
    assert.ok(statSync(file).isFile())
    const local = relative(runtime.packageRoot, file)
    assert.ok(local && !isAbsolute(local) && !local.startsWith('..'))
  }
})

test('the host build still copies the root Preact runtime from node_modules', () => {
  const build = readFileSync(join(root, 'src-tauri/build.rs'), 'utf8')
  assert.match(build, /root\.join\("node_modules\/preact\/dist\/preact\.mjs"\)/u)
})
