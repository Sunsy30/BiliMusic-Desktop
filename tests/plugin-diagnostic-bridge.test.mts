import assert from 'node:assert/strict'
import test from 'node:test'
import {installTestHost} from './fixtures/plugin-request-host.mjs'

test('capability replies preserve retry and safe causes without copying native exception details', async t => {
  const listeners = new Map()
  let pending: PromiseWithResolvers<unknown>
  let cause: string
  const grant = {name: 'storage.blob'}
  const manifest = {id: 'test.detail', version: '1.0.0', permissions: [grant]}
  await installTestHost(t, {
    listeners,
    invoke: async (command: string, args: {error?: unknown}) => {
      if (command === 'extension_active') return []
      if (command === 'extension_complete') pending.resolve(args.error)
      if (command === 'plugin_blob') throw Object.assign(new Error('secret-token'), {code: 'rate_limited', retryAtMs: 123, diagnosticCause: cause, privateDetail: 'private-path'})
    }
  })
  for (cause of ['http:429', 'private/path', 'http:700']) {
    pending = Promise.withResolvers()
    listeners.get('bilimusic-extension-request')({payload: {request: crypto.randomUUID(), instance: 'one', method: 'blob.delete', args: [{key: 'test'}], manifest, grants: [grant], context: {}}})
    const result = await pending.promise
    assert.deepEqual(result, {code: 'rate_limited', message: '服务暂时限制了请求', retryAtMs: 123, ...(cause === 'http:429' && {diagnosticCause: cause})})
  }
})
