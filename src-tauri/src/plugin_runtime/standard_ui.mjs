// Narrow host-capability transport and shared Preact page runtime for standard views.
//
// The page bundle never receives the logic entry bridge. This module owns the
// page-scoped request/complete loop, the shared Preact hooks coordinator,
// dirty/frame notifications and page-generation cleanup.
const send = globalThis.__bilimusicStandardSend
delete globalThis.__bilimusicStandardSend
const nextCallId = globalThis.__bilimusicNextCallId
delete globalThis.__bilimusicNextCallId
const preactOptions = globalThis.__bilimusicPreactOptions ?? null
delete globalThis.__bilimusicPreactOptions
const parse = JSON.parse
const stringify = JSON.stringify
const hasOwn = Object.prototype.hasOwnProperty
const queue = typeof queueMicrotask === 'function' ? queueMicrotask : (callback => Promise.resolve().then(callback))
const pending = new Map()
const buckets = new Map()
const timers = new Map()
const pageStates = new Map()
const pages = new Map()
const diagnostics = []
const ISSUE_LIMIT = 64
const PAGE_TIMER_LIMIT = 16
const PLUGIN_TIMER_LIMIT = 32
const MAX_TIMER_DELAY = 15_000
const PAGE_REQUEST_LIMIT = 16
const MAX_FRAME_ROUNDS = 8
const ENTRY_MARKER = 'standard-ui.async-state/1'
let currentInvocation = null
let currentPage = null
let currentGeneration = null
let baseContext = null
const contexts = []
let nextTimer = 0
let coordinator = null
let frameContext = null
let contaminated = false
let entryLoad = null
let markedEntryLoaded = false
let pendingTaskFailure = null
let tamperLogged = false
const wrapperKinds = new WeakMap()
const wrapperMarked = new WeakSet()

function error(code, message) {
  return Object.assign(new Error(message || '操作已取消'), {code: code || 'cancelled'})
}

function logIssue(code, detail) {
  const text = '[standard-ui] ' + code + (detail ? ': ' + detail : '')
  if (diagnostics.length >= ISSUE_LIMIT) diagnostics.shift()
  diagnostics.push(text)
  const logger = globalThis.__bilimusicLogWarn
  if (typeof logger === 'function') {
    try {
      logger(text)
    } catch {}
  }
}

function failTask(code, detail) {
  if (!pendingTaskFailure) pendingTaskFailure = {code, message: detail || code}
  logIssue(code, detail)
}

export function takeTaskFailure() {
  const failure = pendingTaskFailure
  pendingTaskFailure = null
  return failure ? stringify(failure) : null
}

function pageRecord(page, create) {
  let record = pages.get(page)
  if (!record && create) {
    record = {
      page,
      generation: null,
      active: false,
      asyncPage: false,
      failed: false,
      closing: false,
      committedVersion: 0,
      coveredVersion: 0,
      dirtyReported: false,
      root: null,
      lifecycle: null,
      registered: false,
      pendingCleanups: [],
      suspendedCleanup: false,
      remountRequired: false,
    }
    pages.set(page, record)
  }
  return record
}

function context() {
  if (contexts.length) return contexts[contexts.length - 1]
  return baseContext
}

function pageMatches(record, generation) {
  if (!record || !record.active || record.failed) return false
  if (generation == null || record.generation == null) return true
  return record.generation === generation
}

function pageAlive(page, generation) {
  const record = pages.get(page)
  return Boolean(record && pageMatches(record, generation))
}

function pushContext(next) {
  contexts.push(next)
}

function withPageContext(contextValue, fn) {
  const normalized = {
    page: contextValue?.page ?? null,
    generation: contextValue?.generation ?? null,
    mode: contextValue?.mode || 'effect',
    invocation: contextValue?.invocation ?? currentInvocation,
    message: contextValue?.message ?? false,
  }
  pushContext(normalized)
  try {
    return fn()
  } finally {
    contexts.pop()
  }
}

function bucketFor(key, create) {
  let ids = buckets.get(key)
  if (!ids && create) {
    ids = new Set()
    buckets.set(key, ids)
  }
  return ids
}

function releaseBucket(key, id) {
  const ids = buckets.get(key)
  if (!ids) return
  ids.delete(id)
  if (ids.size === 0) buckets.delete(key)
}

function callFields(contextValue) {
  const fields = {}
  if (contextValue && contextValue.page) {
    fields.page = contextValue.page
    if (contextValue.generation != null) fields.pageGeneration = contextValue.generation
  }
  return fields
}

function transmit(id, method, args, invocation, contextValue) {
  const payload = {type: 'call', id, method, args, invocation, programmatic: false, ...callFields(contextValue ?? context())}
  send(stringify(payload))
}

export function setInvocation(invocation, page, generation, message) {
  const messageContext = message === undefined ? true : Boolean(message)
  currentInvocation = invocation ?? null
  currentPage = page ?? null
  if (generation != null) {
    currentGeneration = generation
    const record = pageRecord(page, true)
    if (record.generation != null && record.generation !== generation) resetPageGeneration(record, generation)
    else record.generation = generation
  } else if (page) {
    const record = pages.get(page)
    currentGeneration = record ? record.generation : null
  } else {
    currentGeneration = null
  }
  baseContext = page ? {page, generation: currentGeneration, mode: 'normal', invocation: currentInvocation, message: messageContext} : null
  contexts.length = 0
  if (baseContext) contexts.push(baseContext)
}

function resetPageGeneration(record, generation) {
  record.generation = generation
  record.committedVersion = 0
  record.coveredVersion = 0
  record.dirtyReported = false
  record.pendingCleanups = []
  if (coordinator) {
    for (const [page, set] of coordinator.processPages) {
      if (page === record.page) set.clear()
    }
    for (const key of [...coordinator.pendingPages]) if (key === record.page) coordinator.pendingPages.delete(key)
  }
}

export function request(method, args) {
  if (typeof method !== 'string' || !method) {
    return Promise.reject(error('invalid_argument', '主机能力名称无效'))
  }
  if (method.startsWith('$')) {
    return Promise.reject(error('permission_denied', '标准页不能调用内部宿主方法'))
  }
  const ctx = context()
  if (ctx?.mode === 'cleanup') {
    logIssue('cleanup_context', method)
    return Promise.reject(error('cleanup_context', '清理阶段不能发起新的主机请求'))
  }
  let key
  let taskContext = null
  if (ctx && ctx.page) {
    const record = pages.get(ctx.page)
    if (!pageAlive(ctx.page, ctx.generation)) {
      return Promise.reject(error('stale_context', '标准页上下文已失效'))
    }
    key = 'page:' + ctx.page
    taskContext = {page: ctx.page, generation: record.generation, invocation: ctx.invocation ?? currentInvocation}
  } else {
    if (markedEntryLoaded) {
      logIssue('missing_page_context', method)
      return Promise.reject(error('stale_context', '标准页缺少页面上下文'))
    }
    key = currentInvocation
  }
  const ids = bucketFor(key, true)
  if (ids.size >= PAGE_REQUEST_LIMIT) {
    return Promise.reject(error('busy', '插件执行中的操作过多'))
  }
  const id = nextCallId()
  const list = Array.isArray(args) ? args : args === undefined ? [] : [args]
  return new Promise((resolve, reject) => {
    pending.set(id, {resolve, reject, invocation: currentInvocation, key, page: taskContext?.page ?? null, generation: taskContext?.generation ?? null})
    ids.add(id)
    try {
      transmit(id, method, list, currentInvocation, taskContext ? ctx : null)
    } catch (failure) {
      pending.delete(id)
      releaseBucket(key, id)
      reject(failure)
    }
  })
}

export function complete(id, succeeded, payload) {
  const task = pending.get(id)
  if (!task) return false
  pending.delete(id)
  releaseBucket(task.key, id)
  const value = parse(payload)
  if (succeeded) task.resolve(value)
  else task.reject(Object.assign(error(value?.code, value?.message), value ?? {}))
  return true
}

function cancelTask(id, task, code, message) {
  pending.delete(id)
  releaseBucket(task.key, id)
  try {
    send(stringify({type: 'cancel', id}))
  } catch {}
  task.reject(error(code, message))
}

export function cancelPagePending(page, code, message) {
  if (!page) return 0
  let count = 0
  for (const [id, task] of [...pending]) {
    if (task.page !== page) continue
    cancelTask(id, task, code || 'cancelled', message || '标准页已失效')
    count++
  }
  return count
}

export function cancelPending(code, message) {
  const invocation = currentInvocation
  currentPage = null // cancelled continuations cannot schedule replacement timers
  baseContext = null
  contexts.length = 0
  revokeTimers(timer => timer.owner === invocation || timer.runner === invocation)
  let count = 0
  for (const [id, task] of [...pending]) {
    if (task.invocation !== invocation) continue
    cancelTask(id, task, code, message)
    count++
  }
  return count
}

function pendingCountForInvocation(invocation) {
  let count = 0
  for (const task of pending.values()) if (task.invocation === invocation) count++
  return count
}

export function count(requestsOnly = false) {
  const requests = pendingCountForInvocation(currentInvocation)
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
    const timerContext = {page: running.page, generation: running.generation}
    transmit(nextCallId(), '$timerWait', [running.id], running.runner, timerContext)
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
    transmit(nextCallId(), '$timerFinish', [timer.id], timer.runner, {page: timer.page, generation: timer.generation})
  }
}

function revokeTimers(matches) {
  for (const timer of [...timers.values()]) {
    if (!matches(timer)) continue
    try {
      transmit(nextCallId(), '$timerClear', [timer.id], timer.owner ?? timer.runner, {page: timer.page, generation: timer.generation})
    } catch {}
    timers.delete(timer.id)
  }
}

function timerContextFor() {
  const ctx = context()
  if (ctx) return ctx
  if (currentPage) return {page: currentPage, generation: currentGeneration, mode: 'normal', invocation: currentInvocation}
  return null
}

function scheduleTimer(callback, millis, args, contextOverride) {
  if (typeof callback !== 'function') {
    throw new TypeError('Timer callback must be a function')
  }
  // valueOf may register another timer. Perform coercion before quota checks.
  const duration = Math.min(MAX_TIMER_DELAY, Math.max(0, Math.trunc(Number(millis) || 0)))
  const ctx = contextOverride || timerContextFor()
  const page = ctx?.page ?? currentPage
  const generation = ctx?.generation ?? currentGeneration
  if (ctx?.mode === 'cleanup') {
    logIssue('cleanup_context', 'setTimeout')
    throw error('cleanup_context', '清理阶段不能创建计时器')
  }
  if (markedEntryLoaded && !ctx && !currentPage) logIssue('missing_page_context', 'setTimeout')
  if (currentInvocation == null || !page || pageStates.get(page) !== 'active' || !pageMatches(pages.get(page), generation)) {
    throw error('stale_context', '标准页面已失效')
  }
  if (timerCount(page) >= PAGE_TIMER_LIMIT || timers.size >= PLUGIN_TIMER_LIMIT) {
    throw error('limit_exceeded', '标准页计时器数量过多')
  }
  const id = ++nextTimer
  const owner = ctx?.invocation ?? currentInvocation
  timers.set(id, {id, page, generation, callback, args, owner, phase: 'pending'})
  try {
    transmit(nextCallId(), '$timerSet', [id, duration], owner, {page, generation})
  } catch (failure) {
    timers.delete(id)
    throw failure
  }
  return id
}

function setTimeout(callback, millis, ...args) {
  return scheduleTimer(callback, millis, args)
}

function clearTimeout(id) {
  const timer = timers.get(id)
  const ctx = timerContextFor()
  const current = ctx?.page ?? currentPage
  if (!timer || timer.phase !== 'pending' || timer.page !== current) return
  try {
    transmit(nextCallId(), '$timerClear', [timer.id], ctx?.invocation ?? currentInvocation, {page: timer.page, generation: timer.generation})
  } catch {
    return
  }
  dropTimer(timer)
}

export function activatePage(page, generation) {
  if (!page) return false
  const record = pageRecord(page, true)
  if (record.failed) return false
  const normalized = typeof generation === 'number' ? generation : record.generation
  if (normalized != null && record.generation != null && record.generation !== normalized) resetPageGeneration(record, normalized)
  else if (normalized != null) record.generation = normalized
  record.active = true
  record.closing = false
  if (page === currentPage || currentPage == null) currentGeneration = record.generation
  if (currentPage === page) baseContext = {page, generation: record.generation, mode: 'normal', invocation: currentInvocation, message: baseContext?.page === page ? baseContext.message !== false : true}
  pageStates.set(page, 'active')
  return Boolean(record.remountRequired)
}

function cleanupRecordedPassives(record) {
  const list = record.pendingCleanups
  record.pendingCleanups = []
  for (const entry of list) {
    const state = entry.state
    const cleanup = state.__c
    state.__c = undefined
    if (typeof cleanup === 'function') {
      withPageContext({page: record.page, generation: entry.generation, mode: 'cleanup', invocation: entry.invocation}, () => {
        try {
          const result = cleanup()
          if (result && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
            try {
              Promise.resolve(result).catch(failure => logIssue('cleanup_rejected', String(failure)))
            } catch {}
          }
        } catch (failure) {
          logIssue('cleanup_error', String(failure))
        }
      })
    }
  }
}

export function suspendPage(page) {
  if (!page) return
  const record = pages.get(page)
  if (record?.closing) return
  if (!pageStates.has(page) && !record) return
  revokeTimers(timer => timer.page === page)
  if (record && (record.registered || record.asyncPage)) {
    cancelPagePending(page, 'cancelled', '标准页已挂起')
  }
  if (record) {
    record.active = false
    record.pendingCleanups = []
    record.dirtyReported = false
  }
  pageStates.set(page, 'suspended')
  if (record && record.asyncPage && !contaminated) {
    const lifecycle = record.lifecycle
    if (typeof lifecycle?.suspend === 'function') record.remountRequired = true
    const previousContext = context()
    baseContext = {page, generation: record.generation, mode: 'normal', invocation: currentInvocation}
    contexts.length = 0
    contexts.push(baseContext)
    try {
      lifecycle?.clear?.()
    } catch (failure) {
      logIssue('suspend_clear_error', String(failure))
    }
    try {
      lifecycle?.suspend?.()
    } catch (failure) {
      logIssue('suspend_error', String(failure))
    }
    cleanupRecordedPassives(record)
    record.pendingCleanups = []
    if (previousContext && !previousContext.page) {
      // External invocation contexts keep their own stack after cleanup.
    }
    contexts.length = 0
    baseContext = null
  }
}

export function closePage(page) {
  if (!page) return
  revokeTimers(timer => timer.page === page)
  const record = pages.get(page)
  if (record && (record.registered || record.asyncPage)) {
    cancelPagePending(page, 'cancelled', '标准页已关闭')
  }
  if (record) {
    record.active = false
    record.closing = true
    record.dirtyReported = false
    if (contaminated) {
      clearRecordRegistrations(record)
    }
  }
  pageStates.delete(page)
}

function clearRecordRegistrations(record) {
  if (record.root && rootPages.get(record.root) === record.page) rootPages.delete(record.root)
  record.root = null
  record.lifecycle = null
  record.registered = false
  record.pendingCleanups = []
  record.remountRequired = false
}

export function runTimer(id) {
  const timer = timers.get(id)
  if (!timer || timer.phase !== 'pending') return Promise.resolve(null)
  if (currentPage !== timer.page || pageStates.get(timer.page) !== 'active' || !pageMatches(pages.get(timer.page), timer.generation ?? null)) {
    dropTimer(timer)
    return Promise.resolve(null)
  }
  timer.phase = 'running'
  timer.runner = currentInvocation
  const {callback, args} = timer
  const ctx = {page: timer.page, generation: timer.generation, mode: 'normal', invocation: timer.runner}
  return withPageContext(ctx, () => {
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
  })
}

// ---------------------------------------------------------------------------
// Preact shared runtime: base hooks, copy ownership, coordinator, frame ticks.
// ---------------------------------------------------------------------------

const rootPages = new WeakMap()
const componentPages = new WeakMap()
const componentGenerations = new WeakMap()
const componentOwners = new WeakMap()
const componentPageValid = new WeakMap()
const registeredComponents = new Set()
const renderPages = new Set()
const legacyPending = new WeakMap()
const sentinels = {render: 0, diffed: 0, commit: 0, unmount: 0, catch: 0, hook: 0}
const handledWrappers = new WeakSet()
let legacyTimerFallback = null

function newCoordinator() {
  return {
    pendingCallbacks: new Set(),
    pendingProcess: new Set(),
    processPages: new Map(),
    pendingPages: new Set(),
    advertised: null,
    hooks: new Set(),
  }
}

if (preactOptions) {
  coordinator = newCoordinator()
  installPreact(preactOptions)
}

export function getInternalRuntime() {
  return internalRuntime
}

function installPreact(options) {
  const oldRender = typeof options.__r === 'function' ? options.__r : null
  const oldDiffed = typeof options.diffed === 'function' ? options.diffed : null
  const oldCommit = typeof options.__c === 'function' ? options.__c : null
  const oldUnmount = typeof options.unmount === 'function' ? options.unmount : null
  const oldCatch = typeof options.__e === 'function' ? options.__e : null

  function baseRender(vnode) {
    sentinels.render++
    if (oldRender) oldRender(vnode)
    const component = vnode?.__c
    if (!component) return
    const page = resolveComponentPage(component, vnode)
    if (page) {
      const record = pages.get(page)
      if (record) {
        componentPages.set(component, page)
        componentGenerations.set(component, record.generation)
        componentPageValid.set(component, true)
        registeredComponents.add(component)
        const owner = componentOwners.get(component)
        if (owner) owner.promote(page, record.generation)
        if (frameContext) {
          frameContext.touch(record)
          frameContext.worked = true
        } else if (record.registered) {
          renderPages.add(page)
        }
      }
    } else {
      componentPages.delete(component)
      componentPageValid.set(component, false)
    }
  }

  function resolveComponentPage(component, vnode) {
    const known = componentPages.get(component)
    if (known && pages.has(known)) return known
    if (vnode) {
      let node = vnode
      const seen = new Set()
      while (node && !seen.has(node)) {
        seen.add(node)
        const container = node.__c?.__P ?? node.__e
        const page = resolveDomPage(container)
        if (page) return page
        node = node.__
      }
    }
    const container = component.__P
    const page = resolveDomPage(container)
    if (page) return page
    // Walk up the component graph via the currently rendered vnode parent.
    let parent = vnode?.__
    while (parent) {
      const pComponent = parent.__c
      if (pComponent) {
        const pPage = componentPages.get(pComponent)
        if (pPage && pages.has(pPage)) return pPage
      }
      parent = parent.__
    }
    return null
  }

  function resolveDomPage(node) {
    let current = node
    let steps = 0
    while (current && steps++ < 64) {
      if (rootPages.has(current)) return rootPages.get(current)
      current = current.parentNode || current.parentElement || null
    }
    return null
  }

  function baseDiffed(vnode) {
    sentinels.diffed++
    if (oldDiffed) oldDiffed(vnode)
    const component = vnode?.__c
    if (!component) return
    const page = componentPages.get(component)
    const record = page ? pages.get(page) : null
    const hooks = component.__H
    if (record && hooks && Array.isArray(hooks.__) && hooks.__.length) {
      const owner = componentOwners.get(component)
      if (!owner) {
        failTask('standard_runtime_hooks_owner', 'registered component has no instrumented hooks handle')
      } else {
        owner.promote(page, record.generation)
        for (const state of hooks.__) {
          if (!state || typeof state !== 'object') continue
          if (typeof state.__P === 'boolean' && typeof state.__ === 'function') {
            if (state.__P === true) record.asyncPage = true
            if (!handledWrappers.has(state.__)) {
              state.__ = wrapEffect(state.__, page, record.generation, state.__P === true, component)
              handledWrappers.add(state.__)
            }
          }
        }
        if (Array.isArray(hooks.__h) && hooks.__h.length) {
          if (coordinator) {
            coordinator.pendingPages.add(page)
            if (frameContext) frameContext.touch(record)
          }
        }
      }
    } else if (!record && hooks && Array.isArray(hooks.__) && Array.isArray(hooks.__h) && hooks.__h.length) {
      const owner = componentOwners.get(component)
      if (owner) {
        let list = legacyPending.get(owner)
        if (!list) {
          list = new Set()
          legacyPending.set(owner, list)
        }
        list.add(component)
      }
    }
  }

  function isBlockedPage(frame, page, generation) {
    if (!frame.blocked.has(page)) return false
    const blockedGeneration = frame.blocked.get(page)
    return generation == null || blockedGeneration === generation
  }

  function wrapEffect(effect, page, generation, passive, component) {
    function wrapped() {
      const record = pages.get(page)
      if (!record || record.failed || !pageMatches(record, generation)) {
        logIssue('effect_inactive', page)
        return undefined
      }
      if (frameContext && isBlockedPage(frameContext, page, generation)) {
        logIssue('limit_exceeded', page)
        return undefined
      }
      if (frameContext) frameContext.touch(record)
      const result = withPageContext({page, generation, mode: 'effect'}, () => {
        try {
          return effect()
        } catch (failure) {
          logIssue('effect_error', String(failure))
          return undefined
        }
      })
      if (frameContext) frameContext.worked = true
      if (result && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
        try {
          Promise.resolve(result).catch(failure => logIssue('effect_rejected', String(failure)))
        } catch {}
        return undefined
      }
      if (typeof result === 'function') {
        let called = false
        return function cleanup() {
          if (called) return
          called = true
          if (frameContext) frameContext.touch(record)
          if (frameContext) frameContext.worked = true
          withPageContext({page, generation, mode: 'cleanup'}, () => {
            try {
              const outcome = result()
              if (frameContext) frameContext.worked = true
              if (outcome && (typeof outcome === 'object' || typeof outcome === 'function') && typeof outcome.then === 'function') {
                try {
                  Promise.resolve(outcome).catch(failure => logIssue('cleanup_rejected', String(failure)))
                } catch {}
              }
            } catch (failure) {
              logIssue('cleanup_error', String(failure))
            }
          })
        }
      }
      return undefined
    }
    wrapperMarked.add(wrapped)
    return wrapped
  }

  function baseCommit(vnode, commitQueue) {
    sentinels.commit++
    const pagesToBump = new Set(renderPages)
    if (Array.isArray(commitQueue)) {
      for (const component of commitQueue) {
        const page = componentPages.get(component)
        if (page && pages.has(page)) pagesToBump.add(page)
      }
    }
    renderPages.clear()
    const ctx = context()
    for (const page of pagesToBump) {
      const record = pages.get(page)
      if (!record || !record.registered || record.failed || record.closing || !pageMatches(record, record.generation)) continue
      if (record.remountRequired) record.remountRequired = false
      if (frameContext) {
        frameContext.touch(record)
        frameContext.worked = true
      } else if (!ctx?.message) {
        record.asyncPage = true
      }
      record.committedVersion += 1
    }
    if (oldCommit) oldCommit(vnode, commitQueue)
  }

  function baseUnmount(vnode) {
    sentinels.unmount++
    if (oldUnmount) oldUnmount(vnode)
    const component = vnode?.__c
    if (!component) return
    registeredComponents.delete(component)
    const page = componentPages.get(component)
    const record = page ? pages.get(page) : null
    if (!record || contaminated) return
    const hooks = component.__H
    if (!hooks || !Array.isArray(hooks.__)) return
    for (const state of hooks.__) {
      if (state && typeof state === 'object' && state.__P === true) {
        record.pendingCleanups.push({state, generation: componentGenerations.get(component) ?? record.generation, invocation: currentInvocation})
      }
    }
  }

  function baseCatch(err, vnode, oldVnode, errorInfo) {
    sentinels.catch++
    if (frameContext || (context() && context().mode === 'cleanup')) {
      logIssue('render_error', String(err))
      return undefined
    }
    if (oldCatch) return oldCatch(err, vnode, oldVnode, errorInfo)
    throw err
  }

  function hostAnimationFrame(callback) {
    const info = handleCallbackInfo.get(callback)
    if (info) {
      if (info.handle.coordinator) {
        queueCoordinatorCallback(info.handle, callback)
        return 0
      }
      scheduleLegacyFallback(info.handle, callback)
      return 0
    }
    scheduleLegacyFallback(null, callback)
    return 0
  }

  function hostDebounce(callback) {
    if (frameContext) {
      coordinator.pendingProcess.add(callback)
      const pagesForProcess = frameContext.pagesWithWork()
      coordinator.processPages.set(callback, pagesForProcess)
      for (const page of pagesForProcess) coordinator.pendingPages.add(page)
      if (frameContext.pagesWithWork().size === 0) coordinator.pendingPages.add('')
      advertiseFrame()
      return
    }
    queue(callback)
  }

  function hostHook(component, index, type) {
    sentinels.hook++
  }

  function installAccessor(name, initial, kind) {
    let current = initial
    Object.defineProperty(options, name, {
      enumerable: true,
      configurable: false,
      get() {
        return current
      },
      set(next) {
        if (typeof next !== 'function') {
          failTask('standard_runtime_options', 'preact option ' + name + ' must be a function')
          return
        }
        if (!wrapperMarked.has(next)) {
          if (entryLoad && !entryLoad.marked) {
            current = next
            return
          }
          failTask('standard_runtime_options', 'preact option ' + name + ' was replaced')
          return
        }
        if (wrapperKinds.get(next) !== kind) {
          failTask('standard_runtime_options', 'preact option ' + name + ' replaced by mismatched chain hook')
          return
        }
        current = next
      },
    })
  }
  installAccessor('__r', baseRender, 'render')
  installAccessor('diffed', baseDiffed, 'diffed')
  installAccessor('__c', baseCommit, 'commit')
  installAccessor('unmount', baseUnmount, 'unmount')

  Object.defineProperty(options, '__e', {
    enumerable: true,
    configurable: false,
    writable: false,
    value: baseCatch,
  })
  Object.defineProperty(options, 'requestAnimationFrame', {
    enumerable: true,
    configurable: false,
    writable: false,
    value: hostAnimationFrame,
  })
  Object.defineProperty(options, 'debounceRendering', {
    enumerable: true,
    configurable: false,
    writable: false,
    value: hostDebounce,
  })
  Object.defineProperty(options, '__h', {
    enumerable: true,
    configurable: false,
    writable: false,
    value: hostHook,
  })
  coordinator.locked = {
    requestAnimationFrame: hostAnimationFrame,
    debounceRendering: hostDebounce,
    hook: hostHook,
  }
}

export function verifyOptions() {
  if (!preactOptions || !coordinator?.locked) return true
  const locked = coordinator.locked
  for (const [name, expected] of Object.entries({requestAnimationFrame: locked.requestAnimationFrame, debounceRendering: locked.debounceRendering, __h: locked.hook})) {
    const descriptor = Object.getOwnPropertyDescriptor(preactOptions, name)
    if (!descriptor || descriptor.value !== expected || descriptor.writable !== false || descriptor.configurable !== false) {
      if (!tamperLogged) {
        tamperLogged = true
        failTask('standard_runtime_options', name)
      }
      return false
    }
  }
  return true
}

function queueCoordinatorCallback(handle, callback) {
  if (!coordinator) return
  coordinator.pendingCallbacks.add(callback)
  handle.pendingCallback = callback
  advertiseFrame()
}

function advertiseFrame() {
  if (!coordinator) return
  const framePages = pendingFramePages()
  const signature = (coordinator.pendingCallbacks.size > 0 || coordinator.pendingProcess.size > 0 || framePages.length > 0 ? '1' : '0') + '|' + framePages.map(item => item.page + ':' + item.generation).join(',')
  if (coordinator.advertised === signature) return
  if (!coordinator.pendingCallbacks.size && !coordinator.pendingProcess.size && !framePages.length) return
  coordinator.advertised = signature
  try {
    send(stringify({type: 'standardEvent', event: {type: 'framePending', pages: framePages}}))
  } catch (failure) {
    logIssue('frame_send_error', String(failure))
  }
}

function pendingFramePages() {
  if (!coordinator) return []
  const result = new Map()
  for (const page of coordinator.pendingPages) {
    if (!page) continue
    const record = pages.get(page)
    if (record && pageMatches(record, record.generation)) result.set(page, {page, generation: record.generation})
  }
  for (const component of registeredComponents) {
    const page = componentPages.get(component)
    const record = page ? pages.get(page) : null
    if (!record || !pageMatches(record, record.generation)) continue
    const hooks = component.__H
    if (hooks && Array.isArray(hooks.__h) && hooks.__h.length) result.set(page, {page, generation: record.generation})
  }
  for (const [callback, set] of coordinator.processPages) {
    if (!coordinator.pendingProcess.has(callback)) continue
    for (const page of set) {
      const record = pages.get(page)
      if (record && pageMatches(record, record.generation)) result.set(page, {page, generation: record.generation})
    }
  }
  return [...result.values()]
}

export function flushPendingNotifications() {
  if (!coordinator) return
  if (!verifyOptions()) return
  for (const record of pages.values()) {
    if (!record.registered || !pageMatches(record, record.generation)) continue
    if (record.committedVersion > record.coveredVersion && !record.dirtyReported) {
      record.dirtyReported = true
      try {
        send(stringify({type: 'standardEvent', event: {type: 'dirty', page: record.page, generation: record.generation}}))
      } catch (failure) {
        record.dirtyReported = false
        logIssue('dirty_send_error', String(failure))
      }
    }
  }
  advertiseFrame()
}

function scheduleLegacyFallback(handle, callback) {
  const captured = context() || (currentPage ? {page: currentPage, generation: currentGeneration} : null)
  if (!captured?.page) {
    // No page context exists (old entry evaluated outside a page): run via the
    // normal QuickJS microtask path without consuming page timers.
    queue(callback)
    return
  }
  const schedule = (delay, next) => {
    try {
      scheduleTimer(() => next(), delay, [], {page: captured.page, generation: captured.generation, mode: 'normal', invocation: currentInvocation})
    } catch (failure) {
      logIssue('legacy_timer_error', String(failure))
    }
  }
  schedule(35, () => {
    schedule(0, () => {
      if (handle && handle.coordinator) {
        queueCoordinatorCallback(handle, callback)
        return
      }
      try {
        callback()
      } catch (failure) {
        logIssue('legacy_flush_error', String(failure))
      }
    })
  })
}

const handleCallbackInfo = new WeakMap()

function createCopyHandle() {
  const handle = {
    coordinator: false,
    pendingCallback: null,
    claims: new Set(),
    owns(component) {
      return componentOwners.get(component) === handle
    },
    claimComponent(component) {
      if (!component || (typeof component !== 'object' && typeof component !== 'function')) return false
      const existing = componentOwners.get(component)
      if (!existing) {
        componentOwners.set(component, handle)
        handle.claims.add(component)
        return true
      }
      if (existing !== handle) {
        failTask('standard_runtime_hooks_mixed', 'component hooks copy conflict')
        throw error('stale_context', '标准页 hook 副本混用')
      }
      return true
    },
    noteAfterPaint(callback) {
      if (typeof callback !== 'function') return
      handle.pendingCallback = callback
      handleCallbackInfo.set(callback, {handle})
      if (handle.coordinator) {
        queueCoordinatorCallback(handle, callback)
      }
    },
    promote(page, generation) {
      if (handle.coordinator) return
      handle.coordinator = true
      if (!coordinator) return
      coordinator.hooks.add(handle)
      for (const component of handle.claims) {
        if (registeredComponents.has(component) || componentPages.has(component)) {
          // Promotion has no page work until the next afterPaint/process turn.
        }
      }
    },
    wrap(kind, fn) {
      wrapperKinds.set(fn, kind)
      wrapperMarked.add(fn)
      return fn
    },
    beforeChain(kind) {
      return sentinels[kind] || 0
    },
    afterChain(kind, before) {
      if ((sentinels[kind] || 0) <= before) {
        failTask('standard_runtime_sentinel', 'missing host ' + kind + ' hook')
      }
    },
    checkComponent(component) {
      return componentOwners.get(component) === handle
    },
  }
  return handle
}

function touchPage(page, generation) {
  const record = page ? pages.get(page) : null
  if (!record || !pageMatches(record, generation ?? record.generation)) return false
  if (frameContext) frameContext.touch(record)
  return true
}

function frameContextFor(blocked) {
  const blockedMap = new Map()
  if (Array.isArray(blocked)) {
    for (const item of blocked) {
      if (!item || typeof item.page !== 'string') continue
      if (typeof item.generation !== 'number') continue
      blockedMap.set(item.page, item.generation)
    }
  }
  const touched = new Map()
  const renderedPages = new Set()
  const activePages = new Set()
  return {
    blocked: blockedMap,
    touched,
    renderedPages,
    worked: false,
    pages: activePages,
    touch(record) {
      if (!record || !pageMatches(record, record.generation)) return
      touched.set(record.page + ':' + record.generation, {page: record.page, generation: record.generation})
      renderedPages.add(record.page)
      activePages.add(record.page)
    },
    pagesWithWork() {
      const set = new Set()
      for (const page of activePages) {
        const record = pages.get(page)
        if (record && pageMatches(record, record.generation)) set.add(page)
      }
      const current = context()
      if (current?.page) {
        const record = pages.get(current.page)
        if (record && pageMatches(record, current.generation ?? record.generation)) set.add(current.page)
      }
      return set
    },
    processRounds: 0,
  }
}

export function beginFrameTick(args) {
  if (!preactOptions || !coordinator) return stringify({error: 'runtime_unavailable'})
  if (!verifyOptions()) return null
  const normalized = typeof args === 'string' ? parse(args) : args
  frameContext = frameContextFor(normalized?.blockedPages ?? [])
  coordinator.advertised = null
  const callbacks = [...coordinator.pendingCallbacks]
  coordinator.pendingCallbacks.clear()
  // Synchronous afterPaint stage: each registered copy flushes its own queue.
  for (const callback of callbacks) {
    const handle = handleCallbackInfo.get(callback)?.handle ?? null
    const before = new Map()
    if (handle && frameContext) {
      const list = legacyPending.get(handle)
      if (list) {
        for (const component of list) {
          const hooks = component.__H
          if (hooks && Array.isArray(hooks.__h)) before.set(component, hooks.__h.length)
        }
      }
    }
    try {
      callback()
    } catch (failure) {
      logIssue('frame_flush_error', String(failure))
    }
    if (handle && handleLegacyFlushWorked(handle, before) && frameContext) frameContext.worked = true
  }
  flushFrameProcess(MAX_FRAME_ROUNDS)
  return null
}

function flushFrameProcess(limit) {
  let rounds = 0
  const remaining = frameContext ? Math.max(0, MAX_FRAME_ROUNDS - frameContext.processRounds) : limit
  const budget = Math.min(limit, remaining)
  while (rounds < budget && coordinator.pendingProcess.size > 0) {
    const callback = coordinator.pendingProcess.values().next().value
    coordinator.pendingProcess.delete(callback)
    rounds++
    if (frameContext) frameContext.processRounds++
    try {
      callback()
    } catch (failure) {
      logIssue('frame_process_error', String(failure))
    }
  }
}

export function endFrameTick() {
  if (!frameContext) return stringify({touched: [], pending: false, worked: false})
  const current = frameContext
  // Pending process callbacks queued by drained Promise jobs get one more
  // controlled turn budget within this tick.
  frameContext = current
  flushFrameProcess(MAX_FRAME_ROUNDS)
  const pending = coordinator.pendingCallbacks.size > 0 || coordinator.pendingProcess.size > 0 || hasPendingRegisteredEffects()
  const result = {
    touched: [...current.touched.values()],
    pending,
    worked: current.worked || current.touched.size > 0,
  }
  frameContext = null
  if (!pending) coordinator.pendingPages.clear()
  coordinator.advertised = null
  return stringify(result)
}

function hasPendingRegisteredEffects() {
  for (const component of registeredComponents) {
    const hooks = component.__H
    if (hooks && Array.isArray(hooks.__h) && hooks.__h.length) return true
  }
  return false
}

function handleLegacyFlushWorked(handle, before) {
  const list = legacyPending.get(handle)
  if (!list || !list.size) return false
  let worked = false
  for (const component of [...list]) {
    const hooks = component.__H
    const had = before.get(component)
    if (!hooks || !Array.isArray(hooks.__h)) {
      list.delete(component)
      continue
    }
    if (had > 0 && hooks.__h.length === 0) worked = true
  }
  for (const component of [...list]) {
    const hooks = component.__H
    if (!hooks || !Array.isArray(hooks.__h) || hooks.__h.length === 0) list.delete(component)
  }
  return worked
}

export function prepareNormalTask() {
  if (!preactOptions || !coordinator) return stringify({drained: true, remaining: false})
  verifyOptions()
  const snapshot = frameContext
  frameContext = null
  let drained = true
  let rounds = 0
  try {
    while (coordinator.pendingProcess.size > 0 && rounds < MAX_FRAME_ROUNDS) {
      const callback = coordinator.pendingProcess.values().next().value
      coordinator.pendingProcess.delete(callback)
      rounds++
      try {
        callback()
      } catch (failure) {
        logIssue('prepare_process_error', String(failure))
      }
    }
    if (coordinator.pendingProcess.size > 0) {
      drained = false
      logIssue('standard_runtime_pending', String(coordinator.pendingProcess.size))
    }
  } finally {
    frameContext = snapshot
  }
  return stringify({drained, remaining: coordinator.pendingProcess.size > 0})
}

export function beginEntryLoad() {
  entryLoad = {marked: false}
}

export function finishEntryLoad() {
  const marked = Boolean(entryLoad?.marked)
  entryLoad = null
  if (marked) markedEntryLoaded = true
  if (!marked) {
    contaminatesRuntime()
    return 'unmarked'
  }
  return 'marked'
}

function registerEntryBuild(marker) {
  if (typeof marker !== 'string' || !marker || marker.length > 128 || !/^[A-Za-z0-9._/-]+$/.test(marker)) {
    failTask('entry_marker_invalid', 'invalid entry build marker')
    return false
  }
  if (!entryLoad) {
    failTask('entry_marker_outside', 'entry build marker outside load')
    return false
  }
  entryLoad.marked = true
  return true
}

function contaminatesRuntime() {
  if (contaminated) return
  contaminated = true
  logIssue('standard_runtime_contaminated', 'unmarked standard entry evaluated')
  // Fail every registered page and cancel all its scheduling/pending work.
  for (const record of [...pages.values()]) {
    if (!record.registered && !record.root) continue
    record.failed = true
    record.active = false
    record.committedVersion = record.coveredVersion
    record.dirtyReported = false
    cancelPagePending(record.page, 'cancelled', '标准页运行时已污染')
    revokeTimers(timer => timer.page === record.page)
    // Discard roots/components/tokens directly; never invoke Preact render,
    // unmount or hooks cleanup through a contaminated options chain.
    clearRecordRegistrations(record)
    record.pendingCleanups = []
  }
  for (const component of [...registeredComponents]) {
    componentPages.delete(component)
    componentPageValid.delete(component)
    componentGenerations.delete(component)
    componentOwners.delete(component)
  }
  registeredComponents.clear()
  if (coordinator) {
    coordinator.pendingCallbacks.clear()
    coordinator.pendingProcess.clear()
    coordinator.processPages.clear()
    coordinator.pendingPages.clear()
    coordinator.advertised = null
  }
  frameContext = null
}

export function pageFailed(page) {
  const record = pages.get(page)
  return Boolean(record?.failed)
}

function registerRoot(page, root, generation) {
  if (contaminated) {
    failTask('standard_runtime_contaminated', page)
    return false
  }
  if (typeof page !== 'string' || !root) return false
  const record = pageRecord(page, true)
  if (record.generation == null && typeof generation === 'number') record.generation = generation
  record.root = root
  record.registered = true
  record.failed = false
  record.closing = false
  rootPages.set(root, page)
  return true
}

function unregisterRoot(page) {
  const record = pages.get(page)
  if (!record) return
  const root = record.root
  if (root && rootPages.get(root) === page) rootPages.delete(root)
  record.root = null
  record.registered = false
  if (!contaminated) {
    try {
      cleanupRecordedPassives(record)
    } catch (failure) {
      logIssue('cleanup_error', String(failure))
    }
  } else {
    record.pendingCleanups = []
  }
}

function registerLifecycle(page, lifecycle) {
  if (contaminated) return false
  const record = pageRecord(page, true)
  record.registered = true
  record.lifecycle = lifecycle && typeof lifecycle === 'object' ? lifecycle : null
  return true
}

function unregisterLifecycle(page) {
  const record = pages.get(page)
  if (record) record.lifecycle = null
}

function snapshotVersion(page) {
  const record = pages.get(page)
  return record ? record.committedVersion : 0
}

function coverSnapshot(page, version) {
  const record = pages.get(page)
  if (!record || typeof version !== 'number') return
  record.coveredVersion = version
  if (record.committedVersion <= version) record.dirtyReported = false
}

function pendingDirty(page) {
  const record = pages.get(page)
  return Boolean(record && pageMatches(record, record.generation) && record.committedVersion > record.coveredVersion)
}

function pendingFrame() {
  if (!coordinator) return false
  return coordinator.pendingCallbacks.size > 0 || coordinator.pendingProcess.size > 0 || hasPendingRegisteredEffects()
}

export function isActive(page, generation) {
  const record = pages.get(page)
  return Boolean(record && pageMatches(record, generation ?? record.generation))
}

// ---------------------------------------------------------------------------
// Internal bridge object exported through the host-provided module.
// ---------------------------------------------------------------------------

const internalRuntime = Object.freeze({
  registerRoot,
  unregisterRoot,
  registerLifecycle,
  unregisterLifecycle,
  snapshotVersion,
  coverSnapshot,
  pendingDirty,
  pendingFrame,
  withPageContext,
  prepareNormalTask,
  isActive,
  registerEntryBuild,
  createCopyHandle,
  // Private worker bridge helpers used only by the host module loader.
  beginEntryLoad,
  finishEntryLoad,
  beginFrameTick,
  endFrameTick,
  flushPendingNotifications,
  pageFailed,
  takeTaskFailure,
  verifyOptions,
  cancelPagePending,
  diagnostics() {
    return diagnostics.slice()
  },
})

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
