// Browser-safe mock of the Rust drawing_budget_lease host contract used by the
// R34 Chrome freeze replay. Both functions are serialized into the page init
// script with Function.prototype.toString(), so they must stay self-contained.
export const DRAWING_BUDGET_LIMITS = Object.freeze({phone: 32 * 1024 * 1024, desktop: 64 * 1024 * 1024})

export function createDrawingBudgetHost(options = {}) {
  const limitBytes = typeof options.limitBytes === 'number' && Number.isFinite(options.limitBytes) && options.limitBytes >= 0 ? Math.floor(options.limitBytes) : 64 * 1024 * 1024
  const maxSessionBytes = 128
  const maxRetiredSessions = 1024
  const windows = new Map()
  const retiredSessions = new Set()
  const retiredOrder = []
  const calls = []
  let totalBytes = 0
  let peakBytes = 0

  function reply(fields) {
    return {
      sequence: fields.sequence,
      grantedBytes: fields.grantedBytes,
      limitBytes,
      totalBytes,
      peakBytes,
      applied: fields.applied,
      stale: fields.stale,
      revoked: fields.revoked
    }
  }

  function invalidSession(session) {
    if (typeof session !== 'string') return true
    if (session.trim().length === 0) return true
    if (new TextEncoder().encode(session).length > maxSessionBytes) return true
    return /\p{Cc}/u.test(session)
  }

  function validateRequest(session, sequence, bytes) {
    if (invalidSession(session)) throw new Error('绘制预算会话无效')
    if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new Error('绘制预算序列无效')
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('绘制预算字节无效')
  }

  function retireSession(session) {
    if (typeof session !== 'string' || session.length === 0 || retiredSessions.has(session)) return
    retiredSessions.add(session)
    retiredOrder.push(session)
    while (retiredOrder.length > maxRetiredSessions) {
      const oldest = retiredOrder.shift()
      retiredSessions.delete(oldest)
    }
  }

  function retireWindow(label) {
    const entry = windows.get(label)
    if (!entry) return 0
    windows.delete(label)
    totalBytes = Math.max(0, totalBytes - entry.bytes)
    retireSession(entry.session)
    return entry.bytes
  }

  function existingReply(existing, sequence, bytes) {
    if (sequence < existing.sequence) return reply({sequence: existing.sequence, grantedBytes: existing.bytes, applied: false, stale: true, revoked: false})
    if (sequence !== existing.sequence) return null
    if (bytes !== existing.requestedBytes) return reply({sequence: existing.sequence, grantedBytes: existing.bytes, applied: false, stale: true, revoked: false})
    return reply({sequence: existing.sequence, grantedBytes: existing.bytes, applied: existing.bytes === bytes, stale: false, revoked: false})
  }

  function nextLease(existing, bytes) {
    const previous = existing ? existing.bytes : 0
    const otherTotal = Math.max(0, totalBytes - previous)
    if (bytes === 0) return {next: 0, applied: true}
    if (bytes <= limitBytes && bytes <= limitBytes - otherTotal) return {next: bytes, applied: true}
    return {next: previous, applied: false}
  }

  function lease(label, request) {
    const args = request && typeof request === 'object' ? request : {}
    const {session, sequence, bytes} = args
    const call = {label, session, sequence, bytes, reply: null, error: null}
    calls.push(call)
    try {
      validateRequest(session, sequence, bytes)
    } catch (error) {
      call.error = error instanceof Error ? error.message : String(error)
      throw error
    }
    if (typeof label !== 'string' || label.length === 0 || retiredSessions.has(session)) {
      call.reply = reply({sequence: 0, grantedBytes: 0, applied: false, stale: false, revoked: true})
      return call.reply
    }
    const current = windows.get(label)
    if (current && current.session !== session) retireWindow(label)
    const existing = windows.get(label)
    const unchanged = existing ? existingReply(existing, sequence, bytes) : null
    if (unchanged) {
      call.reply = unchanged
      return unchanged
    }
    const {next, applied} = nextLease(existing, bytes)
    const previous = existing ? existing.bytes : 0
    totalBytes = Math.max(0, totalBytes - previous) + next
    if (totalBytes > peakBytes) peakBytes = totalBytes
    windows.set(label, {session, sequence, bytes: next, requestedBytes: bytes})
    call.reply = reply({sequence, grantedBytes: next, applied, stale: false, revoked: false})
    return call.reply
  }

  function releaseWindow(label) {
    if (typeof label !== 'string' || label.length === 0) return 0
    return retireWindow(label)
  }

  function releaseAllWindows() {
    const labels = [...windows.keys()]
    for (const label of labels) retireWindow(label)
  }

  function inspect() {
    return {
      limitBytes,
      totalBytes,
      peakBytes,
      windows: Object.fromEntries([...windows.entries()].map(([label, entry]) => [label, {...entry}])),
      retiredSessions: [...retiredSessions],
      calls: calls.map(entry => ({...entry, reply: entry.reply ? {...entry.reply} : null}))
    }
  }

  return {limitBytes, lease, releaseWindow, releaseAllWindows, inspect}
}

export function verifyDrawingBudgetHostContract(createHost, limitBytes = 64 * 1024 * 1024) {
  const checks = []
  const check = (name, passed) => {
    checks.push({name, passed: Boolean(passed)})
  }
  const rejects = (task, message) => {
    try {
      task()
      return false
    } catch (error) {
      return String(error && error.message ? error.message : error) === message
    }
  }
  const halfLimit = Math.floor(limitBytes / 2)

  const invalid = createHost({limitBytes})
  check(
    'reject-empty-session',
    rejects(() => invalid.lease('main', {session: '', sequence: 1, bytes: 0}), '绘制预算会话无效')
  )
  check(
    'reject-whitespace-session',
    rejects(() => invalid.lease('main', {session: '   ', sequence: 1, bytes: 0}), '绘制预算会话无效')
  )
  check(
    'reject-long-session',
    rejects(() => invalid.lease('main', {session: 'x'.repeat(129), sequence: 1, bytes: 0}), '绘制预算会话无效')
  )
  check(
    'reject-control-session',
    rejects(() => invalid.lease('main', {session: 'bad\nsession', sequence: 1, bytes: 0}), '绘制预算会话无效')
  )
  check(
    'reject-zero-sequence',
    rejects(() => invalid.lease('main', {session: 'valid', sequence: 0, bytes: 0}), '绘制预算序列无效')
  )
  check(
    'reject-invalid-bytes',
    rejects(() => invalid.lease('main', {session: 'valid', sequence: 1, bytes: -1}), '绘制预算字节无效')
  )
  const invalidState = invalid.inspect()
  check('invalid-requests-do-not-reserve', invalidState.totalBytes === 0 && invalidState.peakBytes === 0 && Object.keys(invalidState.windows).length === 0)

  const host = createHost({limitBytes})
  const oversized = host.lease('main', {session: 'probe', sequence: 2, bytes: limitBytes + 1})
  check('over-budget-denied', !oversized.applied && !oversized.stale && !oversized.revoked && oversized.sequence === 2 && oversized.grantedBytes === 0 && oversized.limitBytes === limitBytes && oversized.totalBytes === 0 && oversized.peakBytes === 0)
  const repeatedOversized = host.lease('main', {session: 'probe', sequence: 2, bytes: limitBytes + 1})
  check('over-budget-idempotent', !repeatedOversized.applied && !repeatedOversized.stale && repeatedOversized.grantedBytes === 0 && repeatedOversized.totalBytes === 0)
  const conflictingOversized = host.lease('main', {session: 'probe', sequence: 2, bytes: 0})
  check('over-budget-conflict-stale', !conflictingOversized.applied && conflictingOversized.stale && conflictingOversized.sequence === 2 && conflictingOversized.grantedBytes === 0)
  const olderAfterOversized = host.lease('main', {session: 'probe', sequence: 1, bytes: 1024})
  check('over-budget-watermark', !olderAfterOversized.applied && olderAfterOversized.stale && olderAfterOversized.sequence === 2 && olderAfterOversized.grantedBytes === 0 && host.inspect().totalBytes === 0)

  const accepted = host.lease('main', {session: 'probe', sequence: 3, bytes: limitBytes})
  check('limit-request-applied', accepted.applied && !accepted.stale && !accepted.revoked && accepted.sequence === 3 && accepted.grantedBytes === limitBytes && accepted.totalBytes === limitBytes && accepted.peakBytes === limitBytes)
  const otherWindow = host.lease('window-b', {session: 'other', sequence: 1, bytes: 1})
  check('shared-limit-over-budget-denied', !otherWindow.applied && otherWindow.grantedBytes === 0 && otherWindow.totalBytes === limitBytes && otherWindow.limitBytes === limitBytes)
  const shrunk = host.lease('main', {session: 'probe', sequence: 4, bytes: halfLimit})
  check('resize-reclaims-and-keeps-peak', shrunk.applied && shrunk.grantedBytes === halfLimit && shrunk.totalBytes === halfLimit && shrunk.peakBytes === limitBytes)
  const otherApplied = host.lease('window-b', {session: 'other', sequence: 2, bytes: limitBytes - halfLimit})
  check('reclaimed-budget-applied', otherApplied.applied && otherApplied.grantedBytes === limitBytes - halfLimit && otherApplied.totalBytes === limitBytes && otherApplied.peakBytes === limitBytes)
  const released = host.releaseWindow('window-b')
  check('window-release-reclaims', released === limitBytes - halfLimit && host.inspect().totalBytes === halfLimit)
  const lateAfterRelease = host.lease('window-b', {session: 'other', sequence: 3, bytes: 1024})
  check('released-session-revoked', lateAfterRelease.revoked && !lateAfterRelease.applied && lateAfterRelease.sequence === 0 && lateAfterRelease.grantedBytes === 0 && host.inspect().totalBytes === halfLimit)

  const replacement = host.lease('main', {session: 'replacement', sequence: 1, bytes: 1024})
  check('replacement-applies', replacement.applied && replacement.grantedBytes === 1024 && replacement.totalBytes === 1024)
  const lateAfterReplacement = host.lease('main', {session: 'probe', sequence: 5, bytes: 1024})
  check('replaced-session-revoked', lateAfterReplacement.revoked && !lateAfterReplacement.applied && lateAfterReplacement.grantedBytes === 0 && host.inspect().totalBytes === 1024)
  const zero = host.lease('main', {session: 'replacement', sequence: 2, bytes: 0})
  check('zero-bytes-releases', zero.applied && zero.grantedBytes === 0 && zero.totalBytes === 0)
  host.releaseAllWindows()
  check('release-all-clears-total', host.inspect().totalBytes === 0 && host.inspect().peakBytes === limitBytes)

  return {ok: checks.every(item => item.passed), limitBytes, checks}
}
