import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {transform} from 'esbuild'

async function loadDispatch() {
  const source = await readFile(new URL('../src/features/mcp/dispatch.ts', import.meta.url), 'utf8')
  const {code} = await transform(source, {loader: 'ts', format: 'cjs'})
  const context = {
    failure(code, message) {
      throw Object.assign(new Error(message), {code})
    },
    record(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('缺少有效的请求数据'), {code: 'invalid_argument'})
      return input
    },
    string(input, max = 512) {
      if (typeof input !== 'string' || !input.length || input.length > max) throw Object.assign(new Error('请求文字无效'), {code: 'invalid_argument'})
      return input
    }
  }
  const sourceTitle = {withTrackTitle: track => track}
  const module = {exports: {}}
  new Function('module', 'require', code)(module, id => {
    if (id.endsWith('plugins/context')) return context
    if (id.endsWith('domain/sourceTitle')) return sourceTitle
    throw new Error(`unexpected import: ${id}`)
  })
  return module.exports
}

const {dispatchMcpRequest} = await loadDispatch()
const signal = new AbortController().signal

function ports(overrides = {}) {
  const calls = []
  return {
    calls,
    value: {
      playerState() {
        calls.push(['player'])
        return {status: 'playing'}
      },
      queue(cursor) {
        calls.push(['queue', cursor])
        return {items: [], cursor}
      },
      async catalog(input) {
        calls.push(['catalog', input])
        return {items: []}
      },
      async library(input) {
        calls.push(['library', input])
        return {items: []}
      },
      ...overrides
    }
  }
}

test('player state rejects arguments', async () => {
  const {value, calls} = ports()
  await assert.rejects(dispatchMcpRequest(value, {request: 'r', tool: 'bm.player_state', arguments: {cursor: '1'}}, signal), {code: 'invalid_argument'})
  assert.deepEqual(calls, [])
  assert.deepEqual(await dispatchMcpRequest(value, {request: 'r', tool: 'bm.player_state'}, signal), {status: 'playing'})
})

test('queue read forwards the cursor', async () => {
  const {value, calls} = ports()
  assert.deepEqual(await dispatchMcpRequest(value, {request: 'r', tool: 'bm.queue_read', arguments: {cursor: '50'}}, signal), {items: [], cursor: '50'})
  assert.deepEqual(calls, [['queue', '50']])
})

test('catalog search routes by kind and validates its own fields', async () => {
  const {value, calls} = ports()
  await dispatchMcpRequest(value, {request: 'r', tool: 'bm.catalog_search', arguments: {query: '周杰伦'}}, signal)
  assert.deepEqual(calls.at(-1), ['catalog', {kind: 'video', query: '周杰伦', cursor: undefined}])
  await dispatchMcpRequest(value, {request: 'r', tool: 'bm.catalog_search', arguments: {kind: 'recording', title: '晴天', artists: ['周杰伦']}}, signal)
  assert.deepEqual(calls.at(-1), ['catalog', {kind: 'recording', title: '晴天', artists: ['周杰伦'], cursor: undefined}])
  await assert.rejects(dispatchMcpRequest(value, {request: 'r', tool: 'bm.catalog_search', arguments: {kind: 'recording', query: 'x'}}, signal), {code: 'invalid_argument'})
  await assert.rejects(dispatchMcpRequest(value, {request: 'r', tool: 'bm.catalog_search', arguments: {kind: 'video'}}, signal), {code: 'invalid_argument'})
  await assert.rejects(dispatchMcpRequest(value, {request: 'r', tool: 'bm.catalog_search', arguments: {kind: 'video', query: 'x', title: 'y'}}, signal), {code: 'invalid_argument'})
})

test('library read defaults to the whole library', async () => {
  const {value, calls} = ports()
  await dispatchMcpRequest(value, {request: 'r', tool: 'bm.library_read'}, signal)
  assert.deepEqual(calls.at(-1), ['library', {kind: 'all', cursor: undefined}])
  await dispatchMcpRequest(value, {request: 'r', tool: 'bm.library_read', arguments: {kind: 'favorites', cursor: '100'}}, signal)
  assert.deepEqual(calls.at(-1), ['library', {kind: 'favorites', cursor: '100'}])
  await assert.rejects(dispatchMcpRequest(value, {request: 'r', tool: 'bm.library_read', arguments: {kind: 'playlist'}}, signal), {code: 'invalid_argument'})
})

test('unknown tools and fields are rejected before touching the app', async () => {
  const {value, calls} = ports()
  await assert.rejects(dispatchMcpRequest(value, {request: 'r', tool: 'bm.player_pause'}, signal), {code: 'not_found'})
  await assert.rejects(dispatchMcpRequest(value, {request: 'r', tool: 'bm.queue_read', arguments: {cursor: '1', limit: 5}}, signal), {code: 'invalid_argument'})
  assert.deepEqual(calls, [])
})
