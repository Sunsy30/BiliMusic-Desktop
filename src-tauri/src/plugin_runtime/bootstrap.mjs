import { createSdk } from '@bilimusic/plugin-sdk'

const send = globalThis.__bilimusicRuntimeSend
delete globalThis.__bilimusicRuntimeSend
const nextCallId = globalThis.__bilimusicNextCallId
delete globalThis.__bilimusicNextCallId
const parse = JSON.parse
const stringify = JSON.stringify
const create = Object.create
const getPrototypeOf = Object.getPrototypeOf
const objectKeys = Object.keys
const arrayIsArray = Array.isArray
const numberIsFinite = Number.isFinite
const toStringValue = String
const objectPrototype = Object.prototype
const objectHasOwn = Object.prototype.hasOwnProperty
const arrayPush = Array.prototype.push
const arrayIncludes = Array.prototype.includes
const stringCharCodeAt = String.prototype.charCodeAt
const stringReplace = String.prototype.replace
const pending = new Map()
const buckets = new Map()
const timers = new Map()
const TimerAbortController = globalThis.AbortController
let nextTimer = 0
let currentInvocation = null
let evaluating = 0
let activationContext = null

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
      transmit('call', id, method, args, programmatic || evaluating > 0)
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
  const activation = parse(context)
  activationContext = activation
  return Promise.resolve().then(() => activate(sdk, activation))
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

const EVAL_RESULT_OVERHEAD = 24
const EVAL_TOO_LARGE = error('eval_result_too_large', '求值结果超过长度上限')

function stringJsonBytes(value, state) {
  let bytes = 2
  for (let index = 0; index < value.length; index++) {
    const code = stringCharCodeAt.call(value, index)
    if (
      code === 34 ||
      code === 92 ||
      code === 8 ||
      code === 9 ||
      code === 10 ||
      code === 12 ||
      code === 13
    ) {
      bytes += 2
    } else if (code < 0x20) {
      bytes += 6
    } else if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? stringCharCodeAt.call(value, index + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index++
      } else {
        bytes += 6
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6
    } else {
      bytes += 3
    }
    if (state.bytes + bytes > state.maxLength) throw EVAL_TOO_LARGE
  }
  return bytes
}

function addBytes(state, count) {
  state.bytes += count
  if (state.bytes > state.maxLength) throw EVAL_TOO_LARGE
}

function addJsonString(state, value) {
  addBytes(state, stringJsonBytes(value, state))
}

function pointerSegment(key) {
  return stringReplace.call(stringReplace.call(key, /~/g, '~0'), /\//g, '~1')
}

function serializableString(value) {
  try {
    return toStringValue(value)
  } catch {
    return '[unserializable]'
  }
}

function normalizeEvalValue(value, level, path, ancestors, state) {
  if (value === null) {
    addBytes(state, 4)
    return null
  }
  const kind = typeof value
  if (kind === 'string') {
    addJsonString(state, value)
    return value
  }
  if (kind === 'boolean') {
    addBytes(state, value ? 4 : 5)
    return value
  }
  if (kind === 'number') {
    if (!numberIsFinite(value)) {
      const text = toStringValue(value)
      addJsonString(state, text)
      return text
    }
    const text = toStringValue(value)
    addBytes(state, text.length)
    return value
  }
  if (kind !== 'object') {
    const text = serializableString(value)
    addJsonString(state, text)
    return text
  }
  const isArray = arrayIsArray(value)
  if (!isArray) {
    const prototype = getPrototypeOf(value)
    if (prototype !== objectPrototype && prototype !== null) {
      const text = serializableString(value)
      addJsonString(state, text)
      return text
    }
  }
  if (level > state.maxDepth) {
    addBytes(state, state.hideDeep.length > 0 ? 1 : 0)
    addJsonString(state, path)
    arrayPush.call(state.hideDeep, path)
    addBytes(state, 4)
    return null
  }
  if (arrayIncludes.call(ancestors, value)) {
    const text = serializableString(value)
    addJsonString(state, text)
    return text
  }
  arrayPush.call(ancestors, value)
  try {
    if (isArray) {
      addBytes(state, 1)
      const length = value.length
      if (state.bytes + 2 * length > state.maxLength) throw EVAL_TOO_LARGE
      const output = []
      for (let index = 0; index < length; index++) {
        if (index > 0) addBytes(state, 1)
        if (!objectHasOwn.call(value, index)) {
          addBytes(state, 4)
          arrayPush.call(output, null)
        } else {
          arrayPush.call(
            output,
            normalizeEvalValue(value[index], level + 1, path + '/' + index, ancestors, state)
          )
        }
      }
      addBytes(state, 1)
      return output
    }
    addBytes(state, 1)
    const keys = objectKeys(value)
    if (state.bytes + 5 * keys.length > state.maxLength) throw EVAL_TOO_LARGE
    const output = create(null)
    for (let index = 0; index < keys.length; index++) {
      if (index > 0) addBytes(state, 1)
      const key = keys[index]
      addJsonString(state, key)
      addBytes(state, 1)
      output[key] = normalizeEvalValue(
        value[key],
        level + 1,
        path + '/' + pointerSegment(key),
        ancestors,
        state
      )
    }
    addBytes(state, 1)
    return output
  } finally {
    ancestors.pop()
  }
}

export async function evaluate(expression, plugin, maxDepth, maxLength) {
  let run
  try {
    run = new Function(
      'sdk',
      'plugin',
      'activation',
      '"use strict"; return (async () => (\n' + expression + '\n))()'
    )
  } catch {
    throw error('invalid_expression', '插件求值表达式无法编译')
  }
  evaluating++
  try {
    let value
    try {
      value = await run(sdk, plugin, activationContext)
    } catch {
      throw error('eval_error', '插件求值表达式执行失败')
    }
    try {
      const state = {bytes: EVAL_RESULT_OVERHEAD, maxDepth, maxLength, hideDeep: []}
      if (state.bytes > maxLength) throw EVAL_TOO_LARGE
      const normalized = normalizeEvalValue(value, 1, '', [], state)
      const result = create(null)
      result.value = normalized
      result.hideDeep = state.hideDeep
      return result
    } catch (failure) {
      if (failure === EVAL_TOO_LARGE) throw failure
      throw error('eval_error', '插件求值表达式执行失败')
    }
  } finally {
    evaluating--
  }
}

export function serialize(value) {
  return stringify(value ?? null)
}
