import { createSdk } from '@bilimusic/plugin-sdk'

const send = globalThis.__bilimusicRuntimeSend
delete globalThis.__bilimusicRuntimeSend
const nextCallId = globalThis.__bilimusicNextCallId
delete globalThis.__bilimusicNextCallId
const parse = JSON.parse
const stringify = JSON.stringify
const create = Object.create
const pending = new Map()
const buckets = new Map()
const timers = new Map()
const TimerAbortController = globalThis.AbortController
let nextTimer = 0
let currentInvocation = null

function bucket(invocation, create) {
  let ids = buckets.get(invocation)
  if (!ids && create) {
    ids = new Set()
    buckets.set(invocation, ids)
  }
  return ids
}

export function setInvocation(invocation) {
  currentInvocation = invocation ?? null
}

function error(code, message) {
  return Object.assign(new Error(message), { code })
}

function transmit(type, id, method, args, programmatic) {
  const message = create(null)
  message.type = type
  message.id = id
  if (type === 'call') {
    message.method = method
    message.args = args
    if (programmatic) message.programmatic = true
  }
  send(stringify(message))
}

function request(method, args, { signal, programmatic = false } = {}) {
  if (signal?.aborted) return Promise.reject(error('cancelled', '操作已取消'))
  if (pending.size >= 16) return Promise.reject(error('busy', '插件执行中的操作过多'))
  const invocation = currentInvocation
  const ids = bucket(invocation, true)
  const id = nextCallId()
  return new Promise((resolve, reject) => {
    const abort = () => {
      if (!pending.delete(id)) return
      ids.delete(id)
      if (ids.size === 0) buckets.delete(invocation)
      transmit('cancel', id)
      reject(error('cancelled', '操作已取消'))
    }
    pending.set(id, { resolve, reject, invocation, cleanup: () => signal?.removeEventListener('abort', abort) })
    ids.add(id)
    signal?.addEventListener('abort', abort, { once: true })
    try {
      transmit('call', id, method, args, programmatic)
    } catch (failure) {
      pending.get(id)?.cleanup()
      pending.delete(id)
      ids.delete(id)
      if (ids.size === 0) buckets.delete(invocation)
      reject(failure)
    }
  })
}

function notify(method, args) {
  const completion = request(method, args)
  completion.catch(() => {})
  return completion
}

Object.defineProperties(globalThis, {
  setTimeout: {
    value(callback, millis = 0, ...args) {
      if (typeof callback !== 'function') throw new TypeError('Timer callback must be a function')
      if (pending.size >= 16) throw error('busy', '插件执行中的操作过多')
      const duration = Math.min(15_000, Math.max(0, Math.trunc(Number(millis) || 0)))
      const id = ++nextTimer
      const controller = new TimerAbortController()
      timers.set(id, controller)
      void request('$delay', [duration], {signal: controller.signal}).then(() => {
        if (timers.delete(id)) callback(...args)
      }, () => timers.delete(id)).catch(() => {})
      return id
    }
  },
  clearTimeout: {
    value(id) {
      const controller = timers.get(id)
      timers.delete(id)
      controller?.abort()
    }
  }
})

const { sdk, dispatch, dispose } = createSdk({
  request,
  register(kind, id, descriptor) {
    notify('$register', [kind, id, descriptor ?? null])
    const token = descriptor?.callbackToken
    return () => { notify('$unregister', token === undefined ? [kind, id] : [kind, id, token]) }
  },
  subscribe(event) {
    notify('$subscribe', [event])
    return () => { notify('$unsubscribe', [event]) }
  },
})

export function begin(activate, context) {
  return Promise.resolve().then(() => activate(sdk, parse(context)))
}

export function prepare(migrateStorage, context) {
  const migrationSdk = Object.freeze({storage: sdk.storage})
  const versions = parse(context)
  return Promise.resolve().then(() => {
    if (versions.previousVersion !== versions.version) return migrateStorage?.(migrationSdk, versions)
  })
}

export async function prepareSettings(migrate, context) {
  const input = parse(context).settingsMigration
  Object.freeze(input.values)
  const output = migrate ? await migrate(Object.freeze(input)) : input.values
  await request('settings.migration.write', [output])
}

export function invoke(method, args) {
  return Promise.resolve().then(() => dispatch(method, parse(args)))
}

export function shutdown(deactivate, context) {
  return Promise.resolve().then(() => deactivate?.(parse(context))).finally(dispose)
}

export function complete(id, succeeded, payload) {
  const task = pending.get(id)
  if (!task) return false
  pending.delete(id)
  const ids = bucket(task.invocation, false)
  ids?.delete(id)
  if (ids?.size === 0) buckets.delete(task.invocation)
  task.cleanup()
  const value = parse(payload)
  if (succeeded) task.resolve(value)
  else task.reject(Object.assign(error(value.code, value.message), value))
  return true
}

export function cancelPending(code, message) {
  const invocation = currentInvocation
  const ids = bucket(invocation, false)
  if (!ids) return 0
  let count = 0
  for (const id of [...ids]) {
    const task = pending.get(id)
    if (!task) continue
    pending.delete(id)
    ids.delete(id)
    task.cleanup()
    transmit('cancel', id)
    task.reject(error(code, message))
    count++
  }
  if (ids.size === 0) buckets.delete(invocation)
  return count
}

export function count() {
  return bucket(currentInvocation, false)?.size ?? 0
}

export function serialize(value) {
  return stringify(value ?? null)
}
