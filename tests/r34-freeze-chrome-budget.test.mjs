import assert from 'node:assert/strict'
import test from 'node:test'
import {DRAWING_BUDGET_LIMITS, createDrawingBudgetHost, verifyDrawingBudgetHostContract} from '../scripts/plugins/freeze34-drawing-budget.mjs'

const MIB = 1024 * 1024

test('freeze Chrome drawing budget mock passes the full host contract probe at desktop and phone limits', () => {
  const desktop = verifyDrawingBudgetHostContract(createDrawingBudgetHost, DRAWING_BUDGET_LIMITS.desktop)
  assert.equal(desktop.ok, true, JSON.stringify(desktop.checks.filter(item => !item.passed)))
  assert.equal(desktop.limitBytes, 64 * MIB)
  const phone = verifyDrawingBudgetHostContract(createDrawingBudgetHost, DRAWING_BUDGET_LIMITS.phone)
  assert.equal(phone.ok, true, JSON.stringify(phone.checks.filter(item => !item.passed)))
  assert.equal(phone.limitBytes, 32 * MIB)
})

test('browser-embedded drawing budget host source keeps the real lease contract and rejects negative cases', () => {
  const embedded = new Function(
    'limitBytes',
    `
      const createDrawingBudgetHost = ${createDrawingBudgetHost.toString()};
      const verifyDrawingBudgetHostContract = ${verifyDrawingBudgetHostContract.toString()};
      return {host: createDrawingBudgetHost({limitBytes}), verify: verifyDrawingBudgetHostContract(createDrawingBudgetHost, limitBytes)};
    `
  )
  const {host, verify} = embedded(DRAWING_BUDGET_LIMITS.desktop)
  assert.equal(verify.ok, true, JSON.stringify(verify.checks.filter(item => !item.passed)))

  const oversized = host.lease('main', {session: 'browser', sequence: 1, bytes: DRAWING_BUDGET_LIMITS.desktop + 1})
  assert.deepEqual(oversized, {
    sequence: 1,
    grantedBytes: 0,
    limitBytes: 64 * MIB,
    totalBytes: 0,
    peakBytes: 0,
    applied: false,
    stale: false,
    revoked: false
  })
  assert.equal(host.inspect().totalBytes, 0)
  assert.equal(host.inspect().peakBytes, 0)
  assert.throws(() => host.lease('main', {session: '', sequence: 2, bytes: 0}), /绘制预算会话无效/u)
  assert.throws(() => host.lease('main', {session: 'browser', sequence: 0, bytes: 0}), /绘制预算序列无效/u)
})

test('drawing budget mock enforces phone quota, idempotence, stale watermarks, replacement and release', () => {
  const host = createDrawingBudgetHost({limitBytes: DRAWING_BUDGET_LIMITS.phone})
  const phoneLimit = DRAWING_BUDGET_LIMITS.phone
  assert.equal(phoneLimit, 32 * MIB)

  const denied = host.lease('main', {session: 'phone', sequence: 1, bytes: phoneLimit + 1})
  assert.equal(denied.applied, false)
  assert.equal(denied.grantedBytes, 0)
  assert.equal(denied.totalBytes, 0)
  assert.equal(host.lease('main', {session: 'phone', sequence: 1, bytes: phoneLimit + 1}).applied, false)
  assert.equal(host.lease('main', {session: 'phone', sequence: 1, bytes: 0}).stale, true)
  assert.equal(host.lease('main', {session: 'phone', sequence: 2, bytes: phoneLimit}).applied, true)

  const repeated = host.lease('main', {session: 'phone', sequence: 2, bytes: phoneLimit})
  assert.equal(repeated.applied, true)
  assert.equal(repeated.stale, false)
  assert.equal(repeated.grantedBytes, phoneLimit)

  const conflict = host.lease('main', {session: 'phone', sequence: 2, bytes: 1})
  assert.equal(conflict.applied, false)
  assert.equal(conflict.stale, true)
  assert.equal(conflict.grantedBytes, phoneLimit)

  const other = host.lease('plugin-page-phone', {session: 'child', sequence: 1, bytes: 1})
  assert.equal(other.applied, false)
  assert.equal(other.grantedBytes, 0)
  assert.equal(other.totalBytes, phoneLimit)

  const shrunk = host.lease('main', {session: 'phone', sequence: 3, bytes: 16 * MIB})
  assert.equal(shrunk.applied, true)
  assert.equal(shrunk.totalBytes, 16 * MIB)
  assert.equal(shrunk.peakBytes, phoneLimit)
  const child = host.lease('plugin-page-phone', {session: 'child', sequence: 2, bytes: 16 * MIB})
  assert.equal(child.applied, true)
  assert.equal(child.totalBytes, phoneLimit)
  assert.equal(host.inspect().peakBytes, phoneLimit)

  const replacement = host.lease('main', {session: 'phone-next', sequence: 1, bytes: 4 * MIB})
  assert.equal(replacement.applied, true)
  assert.equal(replacement.totalBytes, 20 * MIB)
  const lateOld = host.lease('main', {session: 'phone', sequence: 4, bytes: 1})
  assert.equal(lateOld.revoked, true)
  assert.equal(lateOld.grantedBytes, 0)
  assert.equal(lateOld.totalBytes, 20 * MIB)

  assert.equal(host.releaseWindow('plugin-page-phone'), 16 * MIB)
  assert.equal(host.inspect().totalBytes, 4 * MIB)
  const lateReleased = host.lease('plugin-page-phone', {session: 'child', sequence: 3, bytes: 1})
  assert.equal(lateReleased.revoked, true)
  host.releaseAllWindows()
  assert.equal(host.inspect().totalBytes, 0)
  assert.equal(host.inspect().peakBytes, phoneLimit)
})
