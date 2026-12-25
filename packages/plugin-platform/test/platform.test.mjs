import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {createContext, runInContext} from 'node:vm'

const source = await readFile(new URL('../platform.js', import.meta.url), 'utf8')
const fixture = JSON.parse(await readFile(new URL('../fixtures/codec-conformance.json', import.meta.url), 'utf8'))

function platform() {
  const context = createContext({})
  runInContext(source, context)
  return context
}

function evaluate(context, expression) {
  return JSON.parse(runInContext(`JSON.stringify(${expression})`, context))
}

function execute(context, body) {
  return JSON.parse(runInContext(`JSON.stringify((() => { try { ${body} } catch (error) { return {ok: false, error: error?.name, message: String(error?.message ?? '')} } })())`, context))
}

const literal = value => JSON.stringify(value)
const fromUtf16 = units => units.map(unit => String.fromCharCode(unit)).join('')

const ERROR_MESSAGES = {
  unsupported_label: 'Only UTF-8 is available',
  stream_unsupported: 'Streaming text decoding is unavailable',
  invalid_utf8: 'Invalid UTF-8 input'
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function referenceBase64Encode(bytes) {
  const groups = []
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index]
    const b1 = bytes[index + 1]
    const b2 = bytes[index + 2]
    groups.push(ALPHABET[b0 >> 2])
    groups.push(ALPHABET[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)])
    groups.push(b1 === undefined ? '=' : ALPHABET[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)])
    groups.push(b2 === undefined ? '=' : ALPHABET[b2 & 63])
  }
  return groups.join('')
}

function base64Padding(text) {
  if (text.endsWith('==')) return 2
  if (text.endsWith('=')) return 1
  return 0
}

function decodeBase64Chunk(chunk) {
  let buffer = 0
  for (const character of chunk) buffer = (buffer << 6) | ALPHABET.indexOf(character)
  for (let missing = chunk.length; missing < 4; missing++) buffer <<= 6
  let outputBytes = 3
  if (chunk.length === 2) outputBytes = 1
  else if (chunk.length === 3) outputBytes = 2
  const bytes = []
  for (let offset = 0; offset < outputBytes; offset++) bytes.push((buffer >> (8 * (2 - offset))) & 0xff)
  return bytes
}

function referenceBase64Decode(text) {
  const invalid = errorKind => ({error: 'invalid_argument', errorKind})
  if (typeof text !== 'string') return invalid('invalid_argument')
  if (text.length % 4 !== 0) return invalid('base64_invalid_length')
  if (/[^A-Za-z0-9+/=]/.test(text)) return invalid('base64_invalid_character')
  const padding = base64Padding(text)
  const clean = padding ? text.slice(0, -padding) : text
  if (clean.includes('=')) return invalid('base64_invalid_padding')
  if (padding === 2 && (ALPHABET.indexOf(text[text.length - 3]) & 0x0f) !== 0) return invalid('base64_non_canonical_padding')
  if (padding === 1 && (ALPHABET.indexOf(text[text.length - 2]) & 0x03) !== 0) return invalid('base64_non_canonical_padding')
  const bytes = []
  for (let index = 0; index < clean.length; index += 4) bytes.push(...decodeBase64Chunk(clean.slice(index, index + 4)))
  return {bytes}
}

function assertFixtureEntry(entry) {
  assert.equal(typeof entry.id, 'string')
  assert.ok(entry.id.length > 0)
  if (entry.api.startsWith('TextEncoder')) {
    assert.ok(Array.isArray(entry.input.utf16), `${entry.id} has utf16 input`)
    for (const unit of entry.input.utf16) assert.ok(Number.isInteger(unit) && unit >= 0 && unit <= 0xffff, `${entry.id} has a UTF-16 code unit: ${unit}`)
  }
  if (entry.api === 'TextDecoder.decode' && entry.expected.utf16) {
    for (const unit of entry.expected.utf16) assert.ok(Number.isInteger(unit) && unit >= 0 && unit <= 0xffff, `${entry.id} has a UTF-16 code unit: ${unit}`)
  }
  if (entry.expected.error) {
    assert.equal(typeof entry.expected.errorKind, 'string')
    assert.equal(typeof entry.expected.error, 'string')
  }
}

test('shared conformance fixture is versioned and uses bounded UTF-16 code units', () => {
  assert.equal(fixture.version, 1)
  assert.equal(fixture.cases.length, 75)
  const apis = new Set(fixture.cases.map(entry => entry.api))
  assert.deepEqual([...apis].sort(), ['TextDecoder.decode', 'TextEncoder.encode', 'TextEncoder.encodeInto', 'base64.decode', 'base64.encode'])
  for (const entry of fixture.cases) assertFixtureEntry(entry)
})

for (const [index, entry] of fixture.cases.entries()) {
  test(`${String(index + 1).padStart(2, '0')} ${entry.api} ${entry.id}`, () => {
    if (entry.api === 'TextEncoder.encode') {
      const context = platform()
      const result = execute(context, `const bytes = new TextEncoder().encode(${literal(fromUtf16(entry.input.utf16))}); return {ok: true, bytes: Array.from(bytes)}`)
      assert.equal(result.ok, true, result.message)
      assert.deepEqual(result.bytes, entry.expected.bytes)
      return
    }
    if (entry.api === 'TextEncoder.encodeInto') {
      const context = platform()
      const result = execute(context, `const destination = Uint8Array.from(${literal(entry.input.destination)}); const output = new TextEncoder().encodeInto(${literal(fromUtf16(entry.input.utf16))}, destination); return {ok: true, read: output.read, written: output.written, destination: Array.from(destination)}`)
      assert.equal(result.ok, true, result.message)
      assert.deepEqual({read: result.read, written: result.written, destination: result.destination}, entry.expected)
      return
    }
    if (entry.api === 'TextDecoder.decode') {
      const context = platform()
      const {label = 'utf-8', fatal = false, ignoreBOM = false, stream = false, viewOffset, viewLength, bytes} = entry.input
      context.fixtureOffset = viewOffset
      context.fixtureLength = viewLength
      const setup = viewOffset === undefined ? `const input = Uint8Array.from(${literal(bytes)});` : `const raw = Uint8Array.from(${literal(bytes)}); const input = new Uint8Array(raw.buffer, fixtureOffset, fixtureLength);`
      const decodeCall = stream ? 'decoder.decode(input, {stream: true})' : 'decoder.decode(input)'
      const result = execute(context, `${setup} const decoder = new TextDecoder(${literal(label)}, {fatal: ${Boolean(fatal)}, ignoreBOM: ${Boolean(ignoreBOM)}}); const output = ${decodeCall}; return {ok: true, utf16: Array.from({length: output.length}, (_, index) => output.charCodeAt(index))}`)
      if (entry.expected.error) {
        assert.equal(result.ok, false, `${entry.id} must throw`)
        assert.equal(result.error, entry.expected.error)
        assert.equal(result.message, ERROR_MESSAGES[entry.expected.errorKind])
      } else {
        assert.equal(result.ok, true, result.message)
        assert.deepEqual(result.utf16, entry.expected.utf16)
      }
      return
    }
    if (entry.api === 'base64.encode') {
      const text = referenceBase64Encode(entry.input.bytes)
      assert.equal(text, entry.expected.text)
      assert.equal(Buffer.from(entry.input.bytes).toString('base64'), text)
      return
    }
    if (entry.api === 'base64.decode') {
      const result = referenceBase64Decode(entry.input.text)
      if (entry.expected.error) {
        assert.deepEqual(result, entry.expected)
      } else {
        assert.deepEqual(result, entry.expected)
        assert.deepEqual([...Buffer.from(entry.input.text, 'base64')], entry.expected.bytes)
        assert.equal(Buffer.from(entry.expected.bytes).toString('base64'), entry.input.text)
      }
      return
    }
    assert.fail(`unexpected fixture api ${entry.api}`)
  })
}

test('platform script has no module loader or host bridge dependency', () => {
  assert.doesNotMatch(source, /\bimport\s*\(/)
  assert.doesNotMatch(source, /\brequire\s*\(/)
  assert.doesNotMatch(source, /__bilimusicRuntimeSend|createSdk|bootstrap/)
})

test('AbortController provides a default AbortError reason and throwIfAborted', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const controller = new AbortController()
      const signal = controller.signal
      const before = {aborted: signal.aborted, reasonUndefined: signal.reason === undefined}
      let beforeThrow = 'none'
      try { signal.throwIfAborted() } catch (error) { beforeThrow = String(error) }
      controller.abort()
      let afterThrowMatched = false
      try { signal.throwIfAborted() } catch (error) { afterThrowMatched = error === signal.reason }
      controller.abort('ignored')
      return {
        before,
        beforeThrow,
        afterThrowMatched,
        aborted: signal.aborted,
        reasonName: signal.reason.name,
        reasonMessage: signal.reason.message,
        reasonIsError: signal.reason instanceof Error
      }
    })()`
  )
  assert.deepEqual(result, {
    before: {aborted: false, reasonUndefined: true},
    beforeThrow: 'none',
    afterThrowMatched: true,
    aborted: true,
    reasonName: 'AbortError',
    reasonMessage: '操作已取消',
    reasonIsError: true
  })
})

test('AbortController preserves custom reasons and abort listener semantics', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const controller = new AbortController()
      const signal = controller.signal
      const events = []
      const reason = {code: 42}
      let firstThisMatches = false
      let ignoredOtherType = true
      let removedCalled = false
      const removed = () => { removedCalled = true }
      signal.addEventListener('abort', function (event) {
        firstThisMatches = this === signal
        events.push(['first', event.type, event.target === signal])
      }, {once: true})
      signal.addEventListener('abort', () => { events.push(['second']); throw new Error('listener failure') })
      signal.addEventListener('abort', () => { events.push(['third']) })
      signal.addEventListener('other', () => { events.push(['other']) })
      signal.addEventListener('abort', 'not-a-function')
      signal.removeEventListener('abort', removed)
      controller.abort(reason)
      controller.abort('later')
      const after = {aborted: signal.aborted, sameReason: signal.reason === reason, removedCalled}
      let thrownReason = null
      try { signal.throwIfAborted() } catch (error) { thrownReason = error }
      return {events, firstThisMatches, removedCalled, after, thrownReasonIsReason: thrownReason === reason}
    })()`
  )
  assert.equal(result.firstThisMatches, true)
  assert.equal(result.removedCalled, false)
  assert.deepEqual(result.after, {aborted: true, sameReason: true, removedCalled: false})
  assert.equal(result.thrownReasonIsReason, true)
  assert.deepEqual(result.events, [['first', 'abort', true], ['second'], ['third']])
})

test('AbortSignal removeEventListener prevents later delivery', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const controller = new AbortController()
      const signal = controller.signal
      let called = false
      const listener = () => { called = true }
      signal.addEventListener('abort', listener)
      signal.removeEventListener('abort', listener)
      controller.abort()
      return {called, aborted: signal.aborted}
    })()`
  )
  assert.deepEqual(result, {called: false, aborted: true})
})

test('queueMicrotask rejects non-function callbacks synchronously', () => {
  const context = platform()
  const result = runInContext(
    `(() => {
      try {
        queueMicrotask(undefined)
        return 'no-error'
      } catch (error) {
        return error.name + ':' + (error instanceof TypeError)
      }
    })()`,
    context
  )
  assert.equal(result, 'TypeError:true')
})

test('queueMicrotask defers callbacks until after the current task', async () => {
  const context = platform()
  runInContext(
    `globalThis.__order = []
    queueMicrotask(() => {
      __order.push('called')
      Promise.resolve().then(() => __order.push('nested'))
    })
    __order.push('sync')`,
    context
  )
  assert.deepEqual(evaluate(context, '__order'), ['sync'])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(evaluate(context, '__order'), ['sync', 'called', 'nested'])
})

test('TextEncoder defaults, destination views and type checks match the runtime contract', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const encoder = new TextEncoder()
      const buffer = new ArrayBuffer(4)
      const view = new Uint8Array(buffer, 1, 2)
      const into = encoder.encodeInto('ab', view)
      let destinationError = null
      try { encoder.encodeInto('a', [0]) } catch (error) { destinationError = error.name }
      let clampedError = null
      try { encoder.encodeInto('a', new Uint8ClampedArray(2)) } catch (error) { clampedError = error.name }
      return {
        encoding: encoder.encoding,
        defaultEncode: Array.from(encoder.encode()),
        undefinedEncode: Array.from(encoder.encode(undefined)),
        into,
        buffer: Array.from(new Uint8Array(buffer)),
        destinationError,
        clampedError
      }
    })()`
  )
  assert.deepEqual(result, {
    encoding: 'utf-8',
    defaultEncode: [],
    undefinedEncode: [],
    into: {read: 2, written: 2},
    buffer: [0, 97, 98, 0],
    destinationError: 'TypeError',
    clampedError: 'TypeError'
  })
})

test('TextEncoder.encodeInto regression covers strings longer than 50 UTF-16 units', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const text = 'x'.repeat(51)
      const bytes = new Uint8Array(51)
      const into = new TextEncoder().encodeInto(text, bytes)
      return {into, decoded: new TextDecoder().decode(bytes)}
    })()`
  )
  assert.deepEqual(result, {into: {read: 51, written: 51}, decoded: 'x'.repeat(51)})
})

test('TextDecoder properties, defaults and ArrayBuffer inputs', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      const decoder = new TextDecoder()
      const configured = new TextDecoder(' UTF8 ', {fatal: true, ignoreBOM: true})
      const bytes = new Uint8Array(new ArrayBuffer(2))
      bytes[0] = 97
      bytes[1] = 98
      const fromArrayBuffer = decoder.decode(bytes.buffer)
      const fromDataView = decoder.decode(new DataView(bytes.buffer))
      const fromView = decoder.decode(new Uint8Array(bytes.buffer, 1, 1))
      const fromArray = decoder.decode([97, 98])
      let streamFalse = decoder.decode(bytes, {stream: false})
      return {
        encoding: decoder.encoding,
        fatal: decoder.fatal,
        ignoreBOM: decoder.ignoreBOM,
        configured: {encoding: configured.encoding, fatal: configured.fatal, ignoreBOM: configured.ignoreBOM},
        defaultDecode: decoder.decode(),
        fromArrayBuffer,
        fromDataView,
        fromView,
        fromArray,
        streamFalse
      }
    })()`
  )
  assert.deepEqual(result, {
    encoding: 'utf-8',
    fatal: false,
    ignoreBOM: false,
    configured: {encoding: 'utf-8', fatal: true, ignoreBOM: true},
    defaultDecode: '',
    fromArrayBuffer: 'ab',
    fromDataView: 'ab',
    fromView: 'b',
    fromArray: 'ab',
    streamFalse: 'ab'
  })
})

test('optional host codec bridge is consumed, hidden and selected by the host hook', () => {
  const calls = []
  const context = createContext({})
  context.__bilimusicPrivateNativeCodec = {
    textEncode(value) {
      calls.push(['encode', value])
      return Uint8Array.of(1, 2, 3)
    },
    textEncodeInto(value, capacity) {
      calls.push(['encodeInto', value, capacity])
      return [1, 2, Uint8Array.of(4, 5)]
    },
    textDecode(bytes, fatal, ignoreBOM) {
      calls.push(['decode', Array.from(bytes), fatal, ignoreBOM])
      return 'native'
    }
  }
  runInContext(source, context)
  assert.equal(context.__bilimusicPrivateNativeCodec, undefined)
  const hook = context.__bilimusicPrivateTextCodecMode
  assert.equal(typeof hook, 'function')
  runInContext('delete globalThis.__bilimusicPrivateTextCodecMode', context)
  const fallback = evaluate(context, `Array.from(new TextEncoder().encode('a'))`)
  assert.deepEqual(fallback, [97])
  assert.deepEqual(calls, [])
  hook(1)
  const result = evaluate(
    context,
    `(() => {
      const encoder = new TextEncoder()
      const destination = Uint8Array.of(9, 9, 9)
      const into = encoder.encodeInto('ab', destination)
      const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})
      return {
        encoded: Array.from(encoder.encode('x')),
        into,
        destination: Array.from(destination),
        decoded: decoder.decode(Uint8Array.of(7, 8)),
        bridgeVisible: typeof __bilimusicPrivateNativeCodec,
        hookVisible: typeof __bilimusicPrivateTextCodecMode
      }
    })()`
  )
  assert.deepEqual(result, {
    encoded: [1, 2, 3],
    into: {read: 1, written: 2},
    destination: [4, 5, 9],
    decoded: 'native',
    bridgeVisible: 'undefined',
    hookVisible: 'undefined'
  })
  assert.deepEqual(calls, [
    ['encodeInto', 'ab', 3],
    ['encode', 'x'],
    ['decode', [7, 8], true, true]
  ])
})

test('TextDecoder chunked fallback handles chunk boundaries, BOM, invalid input and large inputs', () => {
  const context = platform()
  for (const size of [4095, 4096, 4097, 1048576]) {
    const result = execute(context, `const bytes = new Uint8Array(${size}).fill(0x61); const output = new TextDecoder('utf-8', {fatal: true}).decode(bytes); return {ok: output.length === ${size} && output === 'a'.repeat(${size}), length: output.length}`)
    assert.deepEqual(result, {ok: true, length: size}, `ASCII decode size ${size}`)
  }

  const mixed = 'a'.repeat(4095) + 'é€😀' + 'b'.repeat(4097)
  const mixedBytes = Array.from(Buffer.from(mixed, 'utf8'))
  const mixedResult = execute(context, `const bytes = Uint8Array.from(${JSON.stringify(mixedBytes)}); const output = new TextDecoder('utf-8', {fatal: true}).decode(bytes); return {ok: output === ${JSON.stringify(mixed)}, length: output.length}`)
  assert.deepEqual(mixedResult, {ok: true, length: mixed.length})

  const invalid = Buffer.concat([Buffer.alloc(4095, 0x61), Buffer.from([0xff]), Buffer.alloc(4097, 0x62)])
  const invalidBytes = Array.from(invalid)
  const invalidResult = execute(context, `const bytes = Uint8Array.from(${JSON.stringify(invalidBytes)}); const output = new TextDecoder('utf-8').decode(bytes); return {ok: output === ${JSON.stringify('a'.repeat(4095) + '\uFFFD' + 'b'.repeat(4097))}, length: output.length}`)
  assert.deepEqual(invalidResult, {ok: true, length: 8193})
  const fatalResult = execute(context, `const bytes = Uint8Array.from(${JSON.stringify(invalidBytes)}); const output = new TextDecoder('utf-8', {fatal: true}).decode(bytes); return {ok: output.length > 0}`)
  assert.deepEqual(fatalResult, {ok: false, error: 'TypeError', message: 'Invalid UTF-8 input'})

  const trailingInvalid = execute(context, `const bytes = new Uint8Array(4097).fill(0x61); bytes[bytes.length - 1] = 0xff; const output = new TextDecoder('utf-8', {fatal: true}).decode(bytes); return {ok: output.length > 0}`)
  assert.deepEqual(trailingInvalid, {ok: false, error: 'TypeError', message: 'Invalid UTF-8 input'})

  const bomResult = execute(
    context,
    `const bytes = new Uint8Array(5003); bytes.fill(0x61, 3); bytes.set([0xef, 0xbb, 0xbf], 0); const stripped = new TextDecoder('utf-8', {fatal: true}).decode(bytes); const kept = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes); return {ok: stripped === 'a'.repeat(5000) && kept === '\\uFEFF' + 'a'.repeat(5000), strippedLength: stripped.length, keptLength: kept.length}`
  )
  assert.deepEqual(bomResult, {ok: true, strippedLength: 5000, keptLength: 5001})

  const largeMixedResult = evaluate(
    context,
    `(() => {
      const pattern = [0x61, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80];
      const repeats = 104857;
      const bytes = new Uint8Array(pattern.length * repeats);
      for (let index = 0; index < bytes.length; index++) bytes[index] = pattern[index % pattern.length];
      const output = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
      const expected = 'a\\u00e9\\u20ac\\ud83d\\ude00'.repeat(repeats);
      return {ok: output === expected, length: output.length, expectedLength: expected.length};
    })()`
  )
  assert.deepEqual(largeMixedResult, {ok: true, length: 524285, expectedLength: 524285})

  const largeReplacement = execute(context, `const bytes = new Uint8Array(1048576).fill(0xff); const output = new TextDecoder('utf-8').decode(bytes); return {ok: output === '\\uFFFD'.repeat(1048576), length: output.length}`)
  assert.deepEqual(largeReplacement, {ok: true, length: 1048576})
})

test('TextEncoder chunked fallback handles chunk boundaries, surrogates and large inputs', () => {
  const context = platform()
  for (const size of [16383, 16384, 16385, 1048576, 1301424]) {
    const result = evaluate(
      context,
      `(() => {
        const bytes = new TextEncoder().encode('a'.repeat(${size}));
        let ok = bytes.length === ${size};
        for (let index = 0; ok && index < bytes.length; index++) if (bytes[index] !== 0x61) ok = false;
        return {ok, length: bytes.length};
      })()`
    )
    assert.deepEqual(result, {ok: true, length: size}, `ASCII encode size ${size}`)
  }

  const encodeMatches = (text, label) => {
    const expected = Array.from(Buffer.from(text, 'utf8'))
    const result = evaluate(
      context,
      `(() => {
        const expected = ${JSON.stringify(expected)};
        const bytes = new TextEncoder().encode(${JSON.stringify(text)});
        let ok = bytes.length === expected.length;
        for (let index = 0; ok && index < bytes.length; index++) if (bytes[index] !== expected[index]) ok = false;
        return {ok, length: bytes.length};
      })()`
    )
    assert.deepEqual(result, {ok: true, length: expected.length}, label)
  }

  encodeMatches('a'.repeat(16383) + 'é', 'two-byte character at chunk boundary')
  encodeMatches('a'.repeat(16383) + '€', 'three-byte character at chunk boundary')
  encodeMatches('a'.repeat(16381) + '😀', 'four-byte character at chunk boundary')
  encodeMatches('a'.repeat(16383) + '\ud800' + 'b', 'lone high surrogate at chunk boundary')
  encodeMatches('a'.repeat(16382) + '\udc00€', 'lone low surrogate at chunk boundary')
  encodeMatches('', 'empty encode')
  encodeMatches('aé€😀'.repeat(4000), 'mixed text across multiple chunks')

  const largeMixed = evaluate(
    context,
    `(() => {
      const pattern = [0x61, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80];
      const repeats = 300000;
      const bytes = new TextEncoder().encode('a\\u00e9\\u20ac\\ud83d\\ude00'.repeat(repeats));
      let ok = bytes.length === repeats * pattern.length;
      for (let index = 0; ok && index < bytes.length; index++) if (bytes[index] !== pattern[index % pattern.length]) ok = false;
      return {ok, length: bytes.length};
    })()`
  )
  assert.deepEqual(largeMixed, {ok: true, length: 3000000})
})

test('console methods call the captured native log bridges without exposing them', () => {
  const calls = []
  const context = createContext({
    __bilimusicLogDebug: (...args) => calls.push(['debug', ...args]),
    __bilimusicLogInfo: (...args) => calls.push(['info', ...args]),
    __bilimusicLogWarn: (...args) => calls.push(['warn', ...args]),
    __bilimusicLogError: (...args) => calls.push(['error', ...args])
  })
  runInContext(source, context)
  assert.deepEqual(evaluate(context, 'Object.getOwnPropertyNames(globalThis).filter(name => name.startsWith("__bilimusicLog"))'), [])
  assert.deepEqual(
    evaluate(
      context,
      `(() => {
        console.debug('d')
        console.log('l', 1)
        console.info('i')
        console.warn('w')
        console.error('e')
        return [typeof console.debug, typeof console.log, typeof console.info, typeof console.warn, typeof console.error]
      })()`
    ),
    ['function', 'function', 'function', 'function', 'function']
  )
  assert.deepEqual(calls, [
    ['debug', 'd'],
    ['info', 'l', 1],
    ['info', 'i'],
    ['warn', 'w'],
    ['error', 'e']
  ])
})

test('console methods are no-ops when the host does not install log bridges', () => {
  const context = platform()
  const result = evaluate(
    context,
    `(() => {
      console.debug('d')
      console.log('l')
      console.info('i')
      console.warn('w')
      console.error('e')
      return [typeof console.log, typeof console.warn]
    })()`
  )
  assert.deepEqual(result, ['function', 'function'])
})
