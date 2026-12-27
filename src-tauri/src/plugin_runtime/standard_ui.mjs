// Narrow host-capability transport for the shared standard UI context.
//
// The page bundle never receives the logic entry bridge. This module owns the
// page-scoped request/complete loop: public non-`$` SDK methods go through the
// host's normal argument validation and manifest permission checks, while
// pending capabilities stay scoped to the active page job so cancelling one
// page never rejects another page's requests.
const send = globalThis.__bilimusicStandardSend
delete globalThis.__bilimusicStandardSend
const nextCallId = globalThis.__bilimusicNextCallId
delete globalThis.__bilimusicNextCallId
const parse = JSON.parse
const stringify = JSON.stringify
const pending = new Map()
const buckets = new Map()
let currentInvocation = null

function error(code, message) {
  return Object.assign(new Error(message || '操作已取消'), { code: code || 'cancelled' })
}

function bucket(invocation, create) {
  let ids = buckets.get(invocation)
  if (!ids && create) {
    ids = new Set()
    buckets.set(invocation, ids)
  }
  return ids
}

function release(invocation, ids, id) {
  ids.delete(id)
  if (ids.size === 0) buckets.delete(invocation)
}

function transmit(id, method, args) {
  send(stringify({ type: 'call', id, method, args, programmatic: false }))
}

export function setInvocation(invocation) {
  currentInvocation = invocation ?? null
}

export function request(method, args) {
  if (typeof method !== 'string' || !method) {
    return Promise.reject(error('invalid_argument', '主机能力名称无效'))
  }
  if (method.startsWith('$')) {
    return Promise.reject(error('permission_denied', '标准页不能调用内部宿主方法'))
  }
  const invocation = currentInvocation
  const ids = bucket(invocation, true)
  if (ids.size >= 16) {
    return Promise.reject(error('busy', '插件执行中的操作过多'))
  }
  const id = nextCallId()
  const list = Array.isArray(args) ? args : args === undefined ? [] : [args]
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, invocation })
    ids.add(id)
    try {
      transmit(id, method, list)
    } catch (failure) {
      pending.delete(id)
      release(invocation, ids, id)
      reject(failure)
    }
  })
}

export function complete(id, succeeded, payload) {
  const task = pending.get(id)
  if (!task) return false
  pending.delete(id)
  const ids = bucket(task.invocation, false)
  if (ids) release(task.invocation, ids, id)
  const value = parse(payload)
  if (succeeded) task.resolve(value)
  else task.reject(Object.assign(error(value?.code, value?.message), value ?? {}))
  return true
}

export function cancelPending(code, message) {
  const invocation = currentInvocation
  const ids = bucket(invocation, false)
  if (!ids || ids.size === 0) return 0
  let count = 0
  for (const id of [...ids]) {
    const task = pending.get(id)
    if (!task) {
      ids.delete(id)
      continue
    }
    pending.delete(id)
    ids.delete(id)
    try {
      send(stringify({ type: 'cancel', id }))
    } catch {}
    task.reject(error(code, message))
    count++
  }
  if (ids.size === 0) buckets.delete(invocation)
  return count
}

export function count() {
  return bucket(currentInvocation, false)?.size ?? 0
}

export function resolved(value) {
  return Promise.resolve(value)
}

// Page bundles only see the request entry. Invocation, completion and
// cancellation controls remain private module exports used by the host.
Object.defineProperty(globalThis, '__bilimusicStandardRuntime', {
  value: Object.freeze({ request }),
  enumerable: false,
  writable: false,
  configurable: false,
})
