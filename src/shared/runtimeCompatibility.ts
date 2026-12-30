// Vite lowers syntax, not built-in APIs. Supported WebViews (car Chrome 66,
// Safari 13 / iOS 15.0–15.3) lack these newer ES and DOM methods. Install
// before app imports; modern WebViews keep their native implementations.
if (typeof Array.prototype.at !== 'function') {
  Object.defineProperty(Array.prototype, 'at', {
    configurable: true,
    writable: true,
    value: function at(this: unknown, index = 0) {
      if (this == null) throw new TypeError('Array.at requires an object')
      const object = Object(this) as ArrayLike<unknown>
      const length = Math.min(Math.max(Math.trunc(+object.length) || 0, 0), Number.MAX_SAFE_INTEGER)
      const relative = Math.trunc(+index) || 0
      const offset = relative < 0 ? length + relative : relative
      return offset < 0 || offset >= length ? undefined : object[offset]
    }
  })
}
if (typeof Object.hasOwn !== 'function') {
  Object.defineProperty(Object, 'hasOwn', {
    configurable: true,
    writable: true,
    value: (object: object, property: PropertyKey) => Object.prototype.hasOwnProperty.call(object, property)
  })
}

function resolveGlobalObject(): Record<string, unknown> | undefined {
  if (typeof globalThis === 'object' && globalThis) return globalThis
  if (typeof self === 'object' && self) return self as unknown as Record<string, unknown>
  if (typeof window === 'object' && window) return window as unknown as Record<string, unknown>
  return undefined
}

const globalRoot = resolveGlobalObject()
if (globalRoot && typeof globalRoot.queueMicrotask !== 'function') {
  const NativePromise = Promise
  const resolved = NativePromise.resolve(undefined)
  // Pin the native constructor and `.then` before downstream polyfills (such as
  // core-js on Chrome 66 / V8 6.6) replace `Promise` and patch
  // `NativePromise.prototype.then` to schedule back through `queueMicrotask`.
  resolved.constructor = NativePromise
  const scheduleNativeThen = NativePromise.prototype.then.bind(resolved)
  Object.defineProperty(globalRoot, 'queueMicrotask', {
    configurable: true,
    writable: true,
    value: (task: VoidFunction) => {
      if (typeof task !== 'function') throw new TypeError('queueMicrotask requires a callback function')
      void scheduleNativeThen(() => {
        try {
          task()
        } catch (error) {
          if (typeof setTimeout === 'function') {
            setTimeout(() => {
              throw error
            }, 0)
          } else {
            throw error
          }
        }
      })
    }
  })
}

function clearNodeChildren(parent: Node) {
  while (parent.firstChild) parent.removeChild(parent.firstChild)
}

function toDomNode(owner: Document, item: Node | string): Node {
  return typeof item === 'string' ? owner.createTextNode(item) : item
}

function replaceChildrenFallback(this: Node, ...nodes: (Node | string)[]) {
  if (!nodes.length) {
    clearNodeChildren(this)
    return
  }
  const owner = this.ownerDocument ?? (this as unknown as Document)
  const fragment = typeof owner?.createDocumentFragment === 'function' ? owner.createDocumentFragment() : undefined
  if (fragment) {
    for (const item of nodes) fragment.appendChild(toDomNode(owner, item))
    clearNodeChildren(this)
    if (fragment.firstChild) this.appendChild(fragment)
    return
  }
  clearNodeChildren(this)
  for (const item of nodes) this.appendChild(toDomNode(owner, item))
}

for (const ctor of [typeof Element === 'function' ? Element : undefined, typeof DocumentFragment === 'function' ? DocumentFragment : undefined, typeof Document === 'function' ? Document : undefined]) {
  if (ctor?.prototype && typeof ctor.prototype.replaceChildren !== 'function') {
    Object.defineProperty(ctor.prototype, 'replaceChildren', {
      configurable: true,
      writable: true,
      value: replaceChildrenFallback
    })
  }
}
export {}
