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
const timers = new Map()
const pageStates = new Map()
const PAGE_TIMER_LIMIT = 16
const PLUGIN_TIMER_LIMIT = 32
const MAX_TIMER_DELAY = 15_000
let currentInvocation = null
let currentPage = null
let nextTimer = 0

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

function transmit(id, method, args, invocation) {
  send(stringify({ type: 'call', id, method, args, invocation, programmatic: false }))
}

export function setInvocation(invocation, page) {
  currentInvocation = invocation ?? null
  currentPage = page ?? null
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
  currentPage = null // cancelled continuations cannot schedule replacement timers
  revokeTimers(timer => timer.owner === invocation || timer.runner === invocation)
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

export function count(requestsOnly = false) {
  const requests = bucket(currentInvocation, false)?.size ?? 0
  if (requestsOnly) return requests
  let running
  let children = 0
  for (const timer of timers.values()) {
    if (timer.runner === currentInvocation) running = timer
    if (timer.owner === currentInvocation) children++
  }
  // Called while the job's Promise is pending. Yield its ordinary slot
  // once if its own child timers need that same queue to make progress.
  if (running && children && !running.waiting) {
    transmit(nextCallId(), '$timerWait', [running.id])
    running.waiting = true
  }
  return requests + children + (running ? 1 : 0)
}

export function resolved(value) {
  return Promise.resolve(value)
}

function timerCount(page) {
  let total = 0
  for (const timer of timers.values()) {
    if (timer.page === page) total++
  }
  return total
}

function dropTimer(timer) {
  if (timers.delete(timer.id) && timer.phase === 'running') {
    // Keep host accounting in sync even when a continuation registers
    // another timer before the worker's Return frame is processed.
    transmit(nextCallId(), '$timerFinish', [timer.id], timer.runner)
  }
}

function revokeTimers(matches) {
  for (const timer of [...timers.values()]) {
    if (!matches(timer)) continue
    try {
      transmit(nextCallId(), '$timerClear', [timer.id])
    } catch {}
    timers.delete(timer.id)
  }
}

function setTimeout(callback, millis, ...args) {
  if (typeof callback !== 'function') {
    throw new TypeError('Timer callback must be a function')
  }
  // valueOf may register another timer. Perform coercion before quota checks.
  const duration = Math.min(MAX_TIMER_DELAY, Math.max(0, Math.trunc(Number(millis) || 0)))
  const page = currentPage
  if (currentInvocation == null || !page || pageStates.get(page) !== 'active') {
    throw error('stale_context', '标准页面已失效')
  }
  if (timerCount(page) >= PAGE_TIMER_LIMIT || timers.size >= PLUGIN_TIMER_LIMIT) {
    throw error('limit_exceeded', '标准页计时器数量过多')
  }
  const id = ++nextTimer
  timers.set(id, {id, page, callback, args, owner: currentInvocation, phase: 'pending'})
  try {
    transmit(nextCallId(), '$timerSet', [id, duration])
  } catch (failure) {
    timers.delete(id)
    throw failure
  }
  return id
}

function clearTimeout(id) {
  const timer = timers.get(id)
  if (!timer || timer.phase !== 'pending' || timer.page !== currentPage) return
  try {
    transmit(nextCallId(), '$timerClear', [timer.id])
  } catch {
    return
  }
  dropTimer(timer)
}

export function activatePage(page) {
  pageStates.set(page, 'active')
}

export function suspendPage(page) {
  if (!pageStates.has(page)) return
  revokeTimers(timer => timer.page === page)
  pageStates.set(page, 'suspended')
}

export function closePage(page) {
  revokeTimers(timer => timer.page === page)
  pageStates.delete(page)
}

export function runTimer(id) {
  const timer = timers.get(id)
  if (!timer || timer.phase !== 'pending') return Promise.resolve(null)
  if (currentPage !== timer.page || pageStates.get(timer.page) !== 'active') {
    dropTimer(timer)
    return Promise.resolve(null)
  }
  timer.phase = 'running'
  timer.runner = currentInvocation
  const {callback, args} = timer
  try {
    const result = callback(...args)
    if (result && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
      return Promise.resolve(result).then(
        () => {
          dropTimer(timer)
          return null
        },
        failure => {
          dropTimer(timer)
          throw failure
        }
      )
    }
  } catch (failure) {
    dropTimer(timer)
    return Promise.reject(failure)
  }
  dropTimer(timer)
  return Promise.resolve(null)
}

// Page bundles only see the request entry plus the two one-shot timer
// functions. Invocation, completion and cancellation controls remain private
// module exports used by the host.
Object.defineProperty(globalThis, '__bilimusicStandardRuntime', {
  value: Object.freeze({ request }),
  enumerable: false,
  writable: false,
  configurable: false,
})
Object.defineProperties(globalThis, {
  setTimeout: { value: setTimeout, enumerable: false, writable: false, configurable: true },
  clearTimeout: { value: clearTimeout, enumerable: false, writable: false, configurable: true },
})
