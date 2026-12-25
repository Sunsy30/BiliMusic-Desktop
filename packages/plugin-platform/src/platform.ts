// Pure JavaScript platform globals for the BiliMusic plugin sandbox.
// This file is the single source for the generated runtime (`platform.js`) and
// the shared TypeScript global declarations; do not add host capabilities here.
// The logic realm has no browser globals. These primitives operate on local data only.

/** @internal Optional host-installed pure codec bridge; removed before plugin code runs. */
const nativeCodecBridge = (() => {
  const root = globalThis as unknown as Record<string, unknown>
  const bridge = root.__bilimusicPrivateNativeCodec as
    | {
        textEncode(input: string): Uint8Array
        textEncodeInto(input: string, capacity: number): [number, number, Uint8Array]
        textDecode(input: Uint8Array, fatal: boolean, ignoreBOM: boolean): string
      }
    | undefined
  if (!bridge) return undefined
  delete root.__bilimusicPrivateNativeCodec
  return bridge
})()

/** @internal Private console natives captured and deleted before plugin code runs. */
const nativeLogBridge = (() => {
  const root = globalThis as unknown as Record<string, unknown>
  const take = (name: string): ((...args: unknown[]) => void) => {
    const fn = root[name]
    delete root[name]
    return typeof fn === 'function' ? (fn as (...args: unknown[]) => void) : noopLog
  }
  return {
    debug: take('__bilimusicLogDebug'),
    info: take('__bilimusicLogInfo'),
    warn: take('__bilimusicLogWarn'),
    error: take('__bilimusicLogError')
  }
})()

/** @internal Fallback console sink when the host did not install log natives. */
function noopLog(): void {}

/** @internal Native text capability selection, updated by the host per request. */
let nativeTextMode = 0

/** @internal Host-only hook captured and deleted by the host; omitted from declarations. */
function setNativeTextMode(mask: number): void {
  nativeTextMode = Number(mask) >>> 0
}
if (nativeCodecBridge) (globalThis as unknown as Record<string, unknown>).__bilimusicPrivateTextCodecMode = setNativeTextMode

/**
 * Minimal `AbortSignal` implementation exposed to the plugin sandbox.
 *
 * It mirrors the browser API needed by plugin code: a single `abort` event
 * type, synchronous listener dispatch and an optional abort reason. Unlike the
 * browser API there is no event bubbling or `onabort` property.
 */
class AbortSignal {
  #aborted = false
  #reason: unknown
  #listeners = new Map<(this: AbortSignal, event: {readonly type: 'abort'; readonly target: AbortSignal}) => void, boolean>()

  /** Whether the signal has been aborted. */
  get aborted(): boolean {
    return this.#aborted
  }

  /** The reason passed to `abort()`, or a default `AbortError` when none was supplied. */
  get reason(): unknown {
    return this.#reason
  }

  /**
   * Register a listener for the `abort` event.
   *
   * Only `type: 'abort'` is supported. Set `options.once` to remove the listener
   * after its first invocation. The same listener registered twice is kept once.
   */
  addEventListener(type: 'abort', listener: (this: AbortSignal, event: {readonly type: 'abort'; readonly target: AbortSignal}) => void, options?: {readonly once?: boolean}): void {
    if (type === 'abort' && typeof listener === 'function') this.#listeners.set(listener, options?.once === true)
  }

  /** Remove a previously registered `abort` listener. */
  removeEventListener(type: 'abort', listener: (this: AbortSignal, event: {readonly type: 'abort'; readonly target: AbortSignal}) => void): void {
    if (type === 'abort') this.#listeners.delete(listener)
  }

  /**
   * Throw the signal's abort reason if it has been aborted; otherwise do nothing.
   *
   * Matches the standard `AbortSignal.throwIfAborted()` helper used by code
   * that cooperatively checks cancellation outside promise callbacks.
   */
  throwIfAborted(): void {
    if (this.#aborted) throw this.#reason
  }

  /** @internal Host-internal helper; intentionally omitted from public declarations. */
  static abort(signal: AbortSignal, reason?: unknown): void {
    if (signal.#aborted) return
    signal.#aborted = true
    signal.#reason = reason ?? Object.assign(new Error('操作已取消'), {name: 'AbortError'})
    const event = {type: 'abort' as const, target: signal}
    for (const [listener, once] of [...signal.#listeners]) {
      if (once) signal.#listeners.delete(listener)
      try {
        listener.call(signal, event)
      } catch {
        // Remaining listeners still need cancellation.
      }
    }
  }
}

/**
 * Controls an {@link AbortSignal} for cooperative cancellation in plugin code.
 *
 * `abort()` is idempotent and dispatches the `abort` event synchronously. After
 * aborting, subsequent calls are ignored and the first reason is preserved.
 */
class AbortController {
  #signal = new AbortSignal()

  /** The signal whose state this controller manages. */
  get signal(): AbortSignal {
    return this.#signal
  }

  /**
   * Abort the associated signal and notify its listeners.
   *
   * @param reason Optional abort reason; defaults to an `AbortError` `Error`.
   */
  abort(reason?: unknown): void {
    AbortSignal.abort(this.#signal, reason)
  }
}

/**
 * UTF-8 `TextEncoder` implementation for the plugin sandbox.
 *
 * It produces standard UTF-8 bytes, replacing unpaired UTF-16 surrogates with
 * U+FFFD exactly like the platform polyfill.
 */
class TextEncoder {
  /** The encoding name, always `utf-8`. */
  get encoding(): 'utf-8' {
    return 'utf-8'
  }

  /**
   * Encode a string as UTF-8 bytes.
   *
   * Unpaired surrogates are replaced with U+FFFD. The whole encoded output is
   * returned as a new `Uint8Array`.
   */
  encode(input: string = ''): Uint8Array {
    const text = String(input)
    if (nativeCodecBridge && (nativeTextMode & 1) !== 0) return nativeCodecBridge.textEncode(text)
    const chunkSize = 16 * 1024
    const chunks: Uint8Array[] = []
    let buffer = new Uint8Array(chunkSize)
    let length = 0
    const flush = () => {
      if (length === 0) return
      chunks.push(buffer.subarray(0, length))
      buffer = new Uint8Array(chunkSize)
      length = 0
    }
    for (const character of text) {
      let value = character.codePointAt(0)!
      if (value >= 0xd800 && value <= 0xdfff) value = 0xfffd
      const width = utf8Width(value)
      if (length + width > buffer.length) flush()
      writeUtf8Scalar(buffer, length, value, width)
      length += width
    }
    flush()
    let total = 0
    for (const chunk of chunks) total += chunk.length
    const output = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      output.set(chunk, offset)
      offset += chunk.length
    }
    return output
  }

  /**
   * Writes complete UTF-8 bytes that fit in `destination`, never splitting a surrogate pair.
   * Returns the number of UTF-16 code units read (`read`) and bytes written (`written`).
   */
  encodeInto(source: string, destination: Uint8Array): {read: number; written: number} {
    if (!(destination instanceof Uint8Array)) throw new TypeError('destination must be a Uint8Array')
    const text = String(source)
    if (nativeCodecBridge && (nativeTextMode & 1) !== 0) {
      const [read, written, bytes] = nativeCodecBridge.textEncodeInto(text, destination.length)
      if (written > 0) destination.set(bytes)
      return {read, written}
    }
    let read = 0
    let written = 0
    for (const character of text) {
      let value = character.codePointAt(0)!
      if (value >= 0xd800 && value <= 0xdfff) value = 0xfffd
      const width = utf8Width(value)
      if (written + width > destination.length) break
      writeUtf8Scalar(destination, written, value, width)
      read += character.length
      written += width
    }
    return {read, written}
  }
}

/**
 * UTF-8-only `TextDecoder` implementation for the plugin sandbox.
 *
 * Only UTF-8 labels are accepted; streaming is not supported. Malformed input
 * is replaced with U+FFFD unless `fatal` is enabled, and a leading BOM is
 * stripped unless `ignoreBOM` is enabled.
 */
class TextDecoder {
  /** The decoded text encoding, always `utf-8`. */
  declare readonly encoding: 'utf-8'
  /** Whether malformed UTF-8 throws a `TypeError` instead of emitting U+FFFD. */
  declare readonly fatal: boolean
  /** Whether a leading U+FEFF byte order mark is preserved instead of removed. */
  declare readonly ignoreBOM: boolean

  /**
   * Only UTF-8 labels are accepted (`utf-8`, `utf8`, `unicode-1-1-utf-8`, case and surrounding
   * whitespace ignored); other labels throw `RangeError`. Supports `fatal` and `ignoreBOM`.
   */
  constructor(label: string = 'utf-8', options: {fatal?: boolean; ignoreBOM?: boolean} = {}) {
    const {fatal = false, ignoreBOM = false} = options
    if (!['utf-8', 'utf8', 'unicode-1-1-utf-8'].includes(String(label).trim().toLowerCase())) {
      throw new RangeError('Only UTF-8 is available')
    }
    Object.defineProperties(this, {
      encoding: {value: 'utf-8'},
      fatal: {value: Boolean(fatal)},
      ignoreBOM: {value: Boolean(ignoreBOM)}
    })
  }

  /**
   * Decodes UTF-8 bytes only. Streaming is unsupported: `options.stream` set to true throws
   * `TypeError`. Malformed sequences become U+FFFD unless `fatal` is set, in which case a
   * `TypeError` is thrown. A leading BOM is removed unless `ignoreBOM` is set.
   */
  decode(input: ArrayBufferView | ArrayBuffer = new Uint8Array(), options?: {stream?: false}): string {
    if (options?.stream) throw new TypeError('Streaming text decoding is unavailable')
    const bytes = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input as ArrayBuffer)
    if (nativeCodecBridge && (nativeTextMode & 1) !== 0) return nativeCodecBridge.textDecode(bytes, this.fatal, this.ignoreBOM)
    const chunkSize = 4096
    const chunks: string[] = []
    let pending: number[] = []
    const flush = () => {
      if (pending.length === 0) return
      chunks.push(String.fromCodePoint.apply(null, pending))
      pending = []
    }
    const emit = (value: number) => {
      pending.push(value)
      if (pending.length >= chunkSize) flush()
    }
    const replace = () => {
      if (this.fatal) throw new TypeError('Invalid UTF-8 input')
      emit(0xfffd)
    }
    for (let index = 0; index < bytes.length;) {
      const first = bytes[index++]
      if (first < 0x80) {
        emit(first)
        continue
      }
      const count = utf8SequenceLength(first)
      if (!count) {
        replace()
        continue
      }
      const decoded = decodeUtf8Sequence(bytes, index, first, count)
      index = decoded.next
      if (!decoded.valid) {
        replace()
        continue
      }
      emit(decoded.value)
    }
    flush()
    const text = chunks.join('')
    if (!this.ignoreBOM && text.charCodeAt(0) === 0xfeff) return text.slice(1)
    return text
  }
}

/** @internal UTF-8 byte width (1-4) of a scalar value. */
function utf8Width(value: number): number {
  if (value < 0x80) return 1
  if (value < 0x800) return 2
  if (value < 0x10000) return 3
  return 4
}

/** @internal Write one encoded UTF-8 scalar into a destination view. */
function writeUtf8Scalar(destination: Uint8Array, offset: number, value: number, width: number): void {
  if (width === 1) {
    destination[offset] = value
    return
  }
  if (width === 2) {
    destination[offset] = 0xc0 | (value >> 6)
    destination[offset + 1] = 0x80 | (value & 0x3f)
    return
  }
  if (width === 3) {
    destination[offset] = 0xe0 | (value >> 12)
    destination[offset + 1] = 0x80 | ((value >> 6) & 0x3f)
    destination[offset + 2] = 0x80 | (value & 0x3f)
    return
  }
  destination[offset] = 0xf0 | (value >> 18)
  destination[offset + 1] = 0x80 | ((value >> 12) & 0x3f)
  destination[offset + 2] = 0x80 | ((value >> 6) & 0x3f)
  destination[offset + 3] = 0x80 | (value & 0x3f)
}

/** @internal Number of continuation bytes expected for a UTF-8 lead byte, or 0 when invalid. */
function utf8SequenceLength(first: number): number {
  if (first >= 0xc2 && first <= 0xdf) return 1
  if (first >= 0xe0 && first <= 0xef) return 2
  if (first >= 0xf0 && first <= 0xf4) return 3
  return 0
}

/** @internal Allowed range for a UTF-8 continuation byte at an offset. */
function continueBounds(first: number, offset: number): {minimum: number; maximum: number} {
  if (offset !== 0) return {minimum: 0x80, maximum: 0xbf}
  if (first === 0xe0) return {minimum: 0xa0, maximum: 0xbf}
  if (first === 0xf0) return {minimum: 0x90, maximum: 0xbf}
  if (first === 0xed) return {minimum: 0x80, maximum: 0x9f}
  if (first === 0xf4) return {minimum: 0x80, maximum: 0x8f}
  return {minimum: 0x80, maximum: 0xbf}
}

/** @internal Decode one complete UTF-8 sequence without consuming invalid continuations. */
function decodeUtf8Sequence(bytes: Uint8Array, index: number, first: number, count: number): {valid: true; value: number; next: number} | {valid: false; next: number} {
  let value = first & (0x7f >> (count + 1))
  let cursor = index
  for (let offset = 0; offset < count; offset++) {
    const next: number | undefined = bytes[cursor]
    const {minimum, maximum} = continueBounds(first, offset)
    if (next === undefined || next < minimum || next > maximum) return {valid: false, next: cursor}
    cursor++
    value = (value << 6) | (next & 0x3f)
  }
  return {valid: true, value, next: cursor}
}

/**
 * Schedules `callback` after the current JavaScript task using the realm's promise microtask queue.
 * It needs no host timer and is available in both logic and standard contexts.
 */
function queueMicrotask(callback: () => void): void {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function')
  void invokeMicrotask(callback)
}

/** @internal Run a microtask callback after awaiting the current microtask queue. */
async function invokeMicrotask(callback: () => void): Promise<void> {
  await Promise.resolve()
  callback()
}

/**
 * Console API exposed to plugin logic and standard pages.
 *
 * Methods are always available. When enhanced plugin logging is disabled the
 * host discards calls without reading or serializing arguments. Enabled calls
 * are rendered by the host's bounded serializer, not by `JSON.stringify`.
 */
declare const console: {
  debug(...args: unknown[]): void
  log(...args: unknown[]): void
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

// Framework schedulers can yield within the current invocation, without a host timer.
;(() => {
  const target = globalThis as unknown as Record<string, unknown>
  target.queueMicrotask = queueMicrotask
  target.console = {
    debug: nativeLogBridge.debug,
    log: nativeLogBridge.info,
    info: nativeLogBridge.info,
    warn: nativeLogBridge.warn,
    error: nativeLogBridge.error
  }
  if (target.console !== console) throw new Error('failed to install console')
  Object.assign(globalThis, {AbortSignal, AbortController, TextEncoder, TextDecoder})
})()
