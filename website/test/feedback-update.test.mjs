import test from 'node:test'
import assert from 'node:assert/strict'
import {feedbackDiagnostic} from '../validation.mjs'
import {diagnosticAreas} from '../public/feedback-markdown.js'

const operation = '12345678-1234-4123-8222-123456789abc'
function attachment(fields) {
  const event = {operation, area: 'update', step: 'update-check', outcome: 'failed', code: 'update_check_failed', ...fields}
  return {schemaVersion: 1, operation, records: [{at: 1000, build: '0.6.2.1', event}]}
}

test('accepts device update failures and offline reports in every stage', () => {
  assert.equal(diagnosticAreas.update, '更新')
  for (const stage of ['check', 'download', 'verify', 'install']) {
    for (const code of ['update_' + stage + '_failed', 'update_offline']) {
      const input = attachment({step: 'update-' + stage, code, elapsedMs: 0, bytes: 32})
      assert.equal(feedbackDiagnostic(input), input)
    }
  }
})

test('rejects invalid update diagnostics without expanding other areas', () => {
  for (const fields of [
    {step: 'play'}, {code: 'update_verify_failed'}, {outcome: 'success'}, {area: 'playback', step: 'play'},
    {bvid: 'BV1234567890'}, {url: 'https://example.com'}, {bytes: -1}, {elapsedMs: 'raw'}, {code: 'raw'}
  ]) assert.throws(() => feedbackDiagnostic(attachment(fields)), /诊断附件无效/)
})
