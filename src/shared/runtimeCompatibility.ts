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

function expandReplaceString(source: string, search: string, position: number, replacement: string): string {
  if (!replacement.includes('$')) return replacement
  let result = ''
  for (let index = 0; index < replacement.length; index += 1) {
    const ch = replacement[index]
    if (ch !== '$' || index + 1 >= replacement.length) {
      result += ch
      continue
    }
    const next = replacement[index + 1]
    if (next === '$') {
      result += '$'
      index += 1
    } else if (next === '&') {
      result += search
      index += 1
    } else if (next === '`') {
      result += source.slice(0, position)
      index += 1
    } else if (next === "'") {
      result += source.slice(position + search.length)
      index += 1
    } else {
      result += ch
    }
  }
  return result
}

type ReplaceValue = string | ((substring: string, ...args: unknown[]) => string)

function applyReplaceValue(source: string, search: string, position: number, replaceValue: ReplaceValue): string {
  return typeof replaceValue === 'function' ? String(replaceValue(search, position, source)) : expandReplaceString(source, search, position, String(replaceValue))
}

function replaceAllEmpty(source: string, replaceValue: ReplaceValue): string {
  let out = ''
  for (let index = 0; index <= source.length; index += 1) {
    out += applyReplaceValue(source, '', index, replaceValue)
    if (index < source.length) out += source[index]
  }
  return out
}

function replaceAllSubstring(source: string, search: string, replaceValue: ReplaceValue): string {
  let out = ''
  let cursor = 0
  let match = source.indexOf(search, cursor)
  while (match !== -1) {
    out += source.slice(cursor, match)
    out += applyReplaceValue(source, search, match, replaceValue)
    cursor = match + search.length
    match = source.indexOf(search, cursor)
  }
  return out + source.slice(cursor)
}

if (typeof String.prototype.replaceAll !== 'function') {
  Object.defineProperty(String.prototype, 'replaceAll', {
    configurable: true,
    writable: true,
    value: function replaceAll(this: string | null | undefined, searchValue: string | RegExp, replaceValue: ReplaceValue) {
      if (this == null) throw new TypeError('String.prototype.replaceAll called on null or undefined')
      const source = String(this)
      if (searchValue instanceof RegExp || Object.prototype.toString.call(searchValue) === '[object RegExp]') {
        const regex = searchValue as RegExp
        if (!regex.global) throw new TypeError('String.prototype.replaceAll called with a non-global RegExp argument')
        return source.replace(regex, replaceValue as never)
      }
      const search = String(searchValue)
      return search.length === 0 ? replaceAllEmpty(source, replaceValue) : replaceAllSubstring(source, search, replaceValue)
    }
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

if (typeof Element === 'function' && Element.prototype && typeof Element.prototype.toggleAttribute !== 'function') {
  Object.defineProperty(Element.prototype, 'toggleAttribute', {
    configurable: true,
    writable: true,
    value: function toggleAttribute(this: Element, qualifiedName: string, force?: boolean): boolean {
      const name = String(qualifiedName)
      if (force === undefined) {
        if (this.hasAttribute(name)) {
          this.removeAttribute(name)
          return false
        }
        this.setAttribute(name, '')
        return true
      }
      if (force) {
        if (!this.hasAttribute(name)) this.setAttribute(name, '')
        return true
      }
      this.removeAttribute(name)
      return false
    }
  })
}

if (typeof HTMLElement === 'function' && HTMLElement.prototype && !('inert' in HTMLElement.prototype)) {
  Object.defineProperty(HTMLElement.prototype, 'inert', {
    configurable: true,
    enumerable: true,
    get(this: HTMLElement): boolean {
      return this.hasAttribute('inert')
    },
    set(this: HTMLElement, value: unknown) {
      if (value) this.setAttribute('inert', '')
      else this.removeAttribute('inert')
    }
  })
}
export {}
