import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {createContext, runInContext} from 'node:vm'
import {RUST_OUTPUT, generate, loadSource, renderRust, validateLogging} from '../scripts/plugins/generate-logging.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = path => readFileSync(join(root, path), 'utf8')
const contract = await loadSource(root)
const platformSource = read('packages/plugin-platform/platform.js')
const rust = read(RUST_OUTPUT)

function evaluate(context, expression) {
  return JSON.parse(runInContext(`JSON.stringify(${expression})`, context))
}

function rustConstants(text) {
  return Object.fromEntries([...text.matchAll(/pub\(super\) const ([A-Z0-9_]+): (?:usize|u32|&str) = ("[^"]*"|\d+);/g)].map(match => [match[1], match[2].startsWith('"') ? JSON.parse(match[2]) : Number(match[2])]))
}

function platformWithNatives() {
  const calls = []
  const mocks = {}
  const sandbox = {}
  for (const level of contract.levels) {
    const name = contract.natives[level]
    const mock = (...args) => {
      calls.push({level, args})
    }
    mocks[level] = mock
    sandbox[name] = mock
  }
  const context = createContext(sandbox)
  runInContext(platformSource, context)
  return {context, calls, mocks}
}

test('logging.json is valid and generated Rust matches the shared contract', async () => {
  assert.deepEqual(validateLogging(contract), [])
  assert.equal(contract.version, 1)
  assert.equal(rust, renderRust(contract))
  const result = await generate({check: true, root})
  assert.deepEqual(result.stale, [])
  const constants = rustConstants(rust)
  assert.equal(constants.CONTRACT_VERSION, contract.version)
  for (const level of contract.levels) {
    assert.equal(constants[`NATIVE_${level.toUpperCase()}`], contract.natives[level])
  }
  for (const [field, value] of Object.entries(contract.limits)) {
    const name = field.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase()
    assert.equal(constants[name], value, `${name} must match limits.${field}`)
  }
})

test('logging generator writes the checked-in artifact and reports stale files', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'bilimusic-logging-generator-'))
  try {
    mkdirSync(join(workspace, 'packages/plugin-platform'), {recursive: true})
    mkdirSync(join(workspace, 'src-tauri/src/plugin_runtime'), {recursive: true})
    writeFileSync(join(workspace, 'packages/plugin-platform/logging.json'), JSON.stringify(contract))
    await generate({root: workspace})
    assert.equal(readFileSync(join(workspace, RUST_OUTPUT), 'utf8'), rust)
    assert.deepEqual((await generate({check: true, root: workspace})).stale, [])
    writeFileSync(join(workspace, RUST_OUTPUT), 'stale')
    assert.deepEqual((await generate({check: true, root: workspace})).stale, [RUST_OUTPUT])
  } finally {
    rmSync(workspace, {recursive: true, force: true})
  }
})

test('logging contract validation rejects unsafe limits and mappings', () => {
  const invalid = (mutate, pattern) => {
    const fixture = structuredClone(contract)
    mutate(fixture)
    assert.ok(
      validateLogging(fixture).some(problem => pattern.test(problem)),
      `expected ${pattern}`
    )
  }
  invalid(value => {
    value.version = 2
  }, /version must be 1/)
  invalid(value => {
    value.natives.debug = value.natives.info
  }, /must be unique/)
  invalid(value => {
    value.natives.info = 'publicLog'
  }, /private __bilimusic global name/)
  invalid(value => {
    delete value.console.log
  }, /console keys must be exactly/)
  invalid(value => {
    value.console.log = 'trace'
  }, /console\.log must reference a level/)
  invalid(value => {
    value.limits.maxEntryBytes = value.limits.maxBatchBytes + 1
  }, /maxEntryBytes must not exceed limits\.maxBatchBytes/)
  invalid(value => {
    value.limits.maxWorkerEntriesPerWindow = value.limits.maxHostEntriesPerWindow + 1
  }, /maxWorkerEntriesPerWindow must not exceed limits\.maxHostEntriesPerWindow/)
  invalid(value => {
    value.limits.maxDepth = 0
  }, /limits\.maxDepth must be a positive safe integer/)
  invalid(value => {
    value.limits.extra = 1
  }, /unknown fields in limits: extra/)
})

test('platform console maps each method to the shared native level and removes private bridges', () => {
  const {context, calls, mocks} = platformWithNatives()
  assert.deepEqual(evaluate(context, 'Object.getOwnPropertyNames(globalThis).filter(name => name.startsWith("__bilimusicLog"))'), [])
  const methods = ['debug', 'log', 'info', 'warn', 'error']
  for (const method of methods) {
    assert.equal(typeof context.console[method], 'function')
    assert.equal(context.console[method], mocks[contract.console[method]], `${method} must directly reference its native`)
  }
  assert.equal(context.console.log, context.console.info)
  assert.equal(context.console.debug, mocks.debug)
  assert.equal(context.console.warn, mocks.warn)
  assert.equal(context.console.error, mocks.error)
  for (const method of methods) runInContext(`console.${method}('${method}', 1)`, context)
  assert.deepEqual(
    calls,
    methods.map(method => ({level: contract.console[method], args: [method, 1]}))
  )
})

test('platform console falls back to no-ops when native logging is unavailable', () => {
  const context = createContext({__bilimusicLogInfo: 42})
  runInContext(platformSource, context)
  assert.deepEqual(evaluate(context, 'Object.getOwnPropertyNames(globalThis).filter(name => name.startsWith("__bilimusicLog"))'), [])
  assert.equal(typeof context.console.debug, 'function')
  assert.equal(typeof context.console.log, 'function')
  assert.equal(typeof context.console.info, 'function')
  assert.equal(typeof context.console.warn, 'function')
  assert.equal(typeof context.console.error, 'function')
  assert.equal(runInContext('console.debug("d"); console.log({get value() { throw new Error("read") }}); console.warn("w"); console.error("e"); console.info("i"); "ok"', context), 'ok')
})
