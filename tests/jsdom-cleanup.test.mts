import assert from 'node:assert/strict'
import test from 'node:test'
import {installDom, removeDom} from './helpers/jsdom.mjs'

test('stale removeDom call never clears a newer active jsdom document', () => {
  const first = installDom()
  const second = installDom()
  try {
    assert.equal(globalThis.window, second.window)
    assert.equal(globalThis.document, second.window.document)
    // Simulates a timed-out test's late finally block running after the next test installed its DOM.
    removeDom(first)
    assert.equal(globalThis.window, second.window)
    assert.equal(globalThis.document, second.window.document)
    assert.equal(globalThis.IS_REACT_ACT_ENVIRONMENT, true)
  } finally {
    removeDom(second)
  }
  assert.equal(globalThis.document, undefined)
})
