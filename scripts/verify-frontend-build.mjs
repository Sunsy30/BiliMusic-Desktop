import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {isAbsolute, relative, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parse as parseAcorn} from 'acorn'

const TARGET_VERSIONS = {
  chrome66: {chrome: 66, safari: 0},
  chrome91: {chrome: 91, safari: 0},
  chrome105: {chrome: 105, safari: 0},
  safari13: {chrome: 0, safari: 13}
}

const GLOBAL_HOSTS = new Set(['globalThis', 'window', 'self'])

const RUNTIME_API_RULES = [
  {api: 'Element.prototype.replaceChildren', property: 'replaceChildren', kind: 'member', chrome: 86, safari: 14},
  {api: 'Element.prototype.toggleAttribute', property: 'toggleAttribute', prototypeOwner: 'Element', kind: 'member', chrome: 69, safari: 12},
  {api: 'HTMLElement.prototype.inert', property: 'inert', prototypeOwner: 'HTMLElement', kind: 'property-write', chrome: 102, safari: 15.5},
  {api: 'String.prototype.replaceAll', property: 'replaceAll', prototypeOwner: 'String', kind: 'member', chrome: 85, safari: 13.1},
  {api: 'queueMicrotask', property: 'queueMicrotask', kind: 'global', chrome: 71, safari: 12.1},
  {api: 'Object.hasOwn', property: 'hasOwn', object: 'Object', kind: 'static', chrome: 93, safari: 15.4},
  {api: 'Array.prototype.at', property: 'at', prototypeOwner: 'Array', kind: 'member-single-arg', chrome: 92, safari: 15.4}
]

function rulesForTarget(target) {
  const version = TARGET_VERSIONS[target]
  if (!version) return []
  return RUNTIME_API_RULES.filter(rule => (version.chrome ? rule.chrome > version.chrome : rule.safari > version.safari))
}

function memberPropertyName(node) {
  if (!node || node.type !== 'MemberExpression') return undefined
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') return node.property.value
  return undefined
}

function literalString(node) {
  return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined
}

function isIdentifierNamed(node, name) {
  return node?.type === 'Identifier' && node.name === name
}

function isPrototypeOf(node, ownerName) {
  return node?.type === 'MemberExpression' && isIdentifierNamed(node.object, ownerName) && memberPropertyName(node) === 'prototype'
}

function isDefinePropertyCall(node) {
  return node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && isIdentifierNamed(node.callee.object, 'Object') && memberPropertyName(node.callee) === 'defineProperty' && node.arguments.length >= 2
}

function resolvePolyfillTarget(targetNode, prop) {
  if (prop === 'replaceChildren') return 'Element.prototype.replaceChildren'
  if (prop === 'toggleAttribute' && isPrototypeOf(targetNode, 'Element')) return 'Element.prototype.toggleAttribute'
  if (prop === 'inert' && isPrototypeOf(targetNode, 'HTMLElement')) return 'HTMLElement.prototype.inert'
  if (prop === 'replaceAll' && isPrototypeOf(targetNode, 'String')) return 'String.prototype.replaceAll'
  if (prop === 'queueMicrotask') return 'queueMicrotask'
  if (prop === 'hasOwn' && isIdentifierNamed(targetNode, 'Object')) return 'Object.hasOwn'
  if (prop === 'at' && isPrototypeOf(targetNode, 'Array')) return 'Array.prototype.at'
  return undefined
}

function detectPolyfillApi(node) {
  if (isDefinePropertyCall(node)) {
    return resolvePolyfillTarget(node.arguments[0], literalString(node.arguments[1]))
  }
  if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left?.type === 'MemberExpression') {
    return resolvePolyfillTarget(node.left.object, memberPropertyName(node.left))
  }
  return undefined
}

function matchesApiReference(node, rule) {
  if (!node) return false
  if (rule.kind === 'global') {
    if (isIdentifierNamed(node, rule.property)) return true
    return node.type === 'MemberExpression' && node.object?.type === 'Identifier' && GLOBAL_HOSTS.has(node.object.name) && memberPropertyName(node) === rule.property
  }
  if (rule.kind === 'static') {
    return node.type === 'MemberExpression' && isIdentifierNamed(node.object, rule.object) && memberPropertyName(node) === rule.property
  }
  return node.type === 'MemberExpression' && memberPropertyName(node) === rule.property
}

function matchesApiUsage(node, rule) {
  if (rule.kind === 'property-write') {
    return node.type === 'AssignmentExpression' && node.operator === '=' && matchesApiReference(node.left, rule) && !(rule.prototypeOwner && isPrototypeOf(node.left.object, rule.prototypeOwner))
  }
  if (node.type !== 'CallExpression') return false
  if (rule.kind === 'member-single-arg' && node.arguments.length !== 1) return false
  return matchesApiReference(node.callee, rule)
}

function checkTypeofComparison(left, right, rule) {
  if (left.type !== 'UnaryExpression' || left.operator !== 'typeof' || !matchesApiReference(left.argument, rule)) return undefined
  const value = literalString(right)
  if (value === 'function') return 'positive'
  if (value === 'undefined') return 'negative'
  return undefined
}

function invertApiCheck(check) {
  if (!check) return undefined
  return check === 'positive' ? 'negative' : 'positive'
}

function checkBinaryApiTest(testNode, rule) {
  if (testNode.operator === 'in') {
    return literalString(testNode.left) === rule.property ? 'positive' : undefined
  }
  if (!['==', '===', '!=', '!=='].includes(testNode.operator)) return undefined
  const raw = checkTypeofComparison(testNode.left, testNode.right, rule) ?? checkTypeofComparison(testNode.right, testNode.left, rule)
  if (!raw) return undefined
  const negated = testNode.operator === '!=' || testNode.operator === '!=='
  return negated ? invertApiCheck(raw) : raw
}

function testChecksApi(testNode, rule) {
  if (!testNode || typeof testNode !== 'object') return undefined
  if (testNode.type === 'BinaryExpression') return checkBinaryApiTest(testNode, rule)
  if (testNode.type === 'UnaryExpression' && testNode.operator === '!') {
    return matchesApiReference(testNode.argument, rule) ? 'negative' : invertApiCheck(testChecksApi(testNode.argument, rule))
  }
  if (matchesApiReference(testNode, rule)) return 'positive'
  if (testNode.type === 'LogicalExpression' && testNode.operator === '&&') {
    return testChecksApi(testNode.left, rule) ?? testChecksApi(testNode.right, rule)
  }
  return undefined
}

function parentGuardsChild(parent, child, rule) {
  if (parent.type === 'IfStatement' || parent.type === 'ConditionalExpression') {
    const check = testChecksApi(parent.test, rule)
    return (check === 'positive' && child === parent.consequent) || (check === 'negative' && child === parent.alternate)
  }
  if (parent.type === 'LogicalExpression' && child === parent.right) {
    const check = testChecksApi(parent.left, rule)
    return (parent.operator === '&&' && check === 'positive') || (parent.operator === '||' && check === 'negative')
  }
  return false
}

function isGuardedCall(ancestors, rule) {
  for (let i = ancestors.length - 1; i >= 1; i -= 1) {
    if (parentGuardsChild(ancestors[i - 1], ancestors[i], rule)) return true
  }
  return false
}

function childNodes(node) {
  const children = []
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue
    const value = node[key]
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item.type === 'string') children.push(item)
      }
    } else if (value && typeof value.type === 'string') {
      children.push(value)
    }
  }
  return children
}

function walkAst(root, visit) {
  const ancestors = []
  function step(node) {
    ancestors.push(node)
    visit(node, ancestors)
    for (const child of childNodes(node)) step(child)
    ancestors.pop()
  }
  if (root && typeof root === 'object') step(root)
}

function parseJs(code, name) {
  try {
    return parseAcorn(code, {ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true})
  } catch {
    try {
      return parseAcorn(code, {ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true})
    } catch (error) {
      throw new Error(`Unable to parse emitted JavaScript ${name}: ${error.message}`)
    }
  }
}

function inspectJsFile(name, code, rules) {
  const ast = parseJs(code, name)
  const polyfills = new Set()
  const used = new Map()
  walkAst(ast, (node, ancestors) => {
    const polyfill = detectPolyfillApi(node)
    if (polyfill) polyfills.add(polyfill)
    for (const rule of rules) {
      if (!used.has(rule.api) && matchesApiUsage(node, rule) && !isGuardedCall(ancestors, rule)) {
        used.set(rule.api, rule)
      }
    }
  })
  return {polyfills, used}
}

function extractEntryScripts(html) {
  const entries = new Set()
  for (const match of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    const src = match[1].replace(/^\.\//, '').replace(/^\//, '')
    if (src && src !== 'boot.js') entries.add(src)
  }
  for (const match of html.matchAll(/<meta\b[^>]*\bname=["']bilimusic-android-entry["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/gi)) {
    const src = match[1].replace(/^\.\//, '').replace(/^\//, '')
    if (src) entries.add(src)
  }
  return entries
}

function collectEntryPolyfills(inspected) {
  const hasExplicitEntries = inspected.some(item => item.entry)
  const entryPolyfills = new Set()
  for (const item of inspected) {
    if (item.standalone) continue
    if (!item.entry && (hasExplicitEntries || item.beforeEntry)) continue
    for (const api of item.polyfills) entryPolyfills.add(api)
  }
  return entryPolyfills
}

function formatViolations(target, violations) {
  const lines = violations.map(item => '  - ' + item.message).join('\n')
  return 'Incompatible runtime APIs for ' + target + ':\n' + lines
}

export function scanJsRuntimeCompat(entries, target) {
  const rules = rulesForTarget(target)
  if (!rules.length) return {target, polyfills: [], violations: []}
  const inspected = entries.map(item => ({...item, ...inspectJsFile(item.name, item.code, rules)}))
  const entryPolyfills = collectEntryPolyfills(inspected)
  const violations = []
  for (const item of inspected) {
    const available = item.standalone || item.beforeEntry ? item.polyfills : new Set([...entryPolyfills, ...item.polyfills])
    for (const [api, rule] of item.used) {
      if (!available.has(api)) {
        const verb = rule.kind === 'property-write' ? 'assignment' : 'call'
        violations.push({file: item.name, api, message: `Unpolyfilled ${api} ${verb} in ${item.name} is incompatible with ${target}`})
      }
    }
  }
  return {target, polyfills: [...entryPolyfills].sort(), violations}
}

export async function verifyStandaloneJsFiles(paths, target) {
  assert.ok(paths.length > 0 && target, 'Expected JavaScript file paths and target')
  const entries = await Promise.all(
    paths.map(async filePath => ({
      name: filePath,
      code: await readFile(resolve(filePath), 'utf8'),
      standalone: true
    }))
  )
  const report = scanJsRuntimeCompat(entries, target)
  assert.equal(report.violations.length, 0, formatViolations(target, report.violations))
  return report
}

export async function verifyFrontendBuild(directory, edition, target, platform) {
  assert.ok(directory && edition && target, 'Expected output directory, edition and frontend target')
  const root = resolve(directory)
  const manifest = JSON.parse(await readFile(resolve(root, 'frontend-build.json'), 'utf8'))
  assert.equal(manifest.edition, edition, 'Unexpected frontend edition')
  assert.equal(manifest.target, target, 'Unexpected Vite target')
  if (platform) assert.equal(manifest.platform, platform, 'Unexpected frontend platform')
  for (const required of ['index.html', 'boot.js', 'boot.css']) {
    assert.ok(Object.hasOwn(manifest.files, required), `Missing frontend asset ${required}`)
  }
  assert.ok(
    Object.keys(manifest.files).some(name => /^assets\/.+\.js$/.test(name)),
    'Missing application bundle'
  )
  const contents = new Map()
  await Promise.all(
    Object.entries(manifest.files).map(async ([name, expected]) => {
      const path = resolve(root, name)
      const within = relative(root, path)
      assert.ok(within && !isAbsolute(within) && within !== '..' && !within.startsWith('..' + sep), `Invalid asset path ${name}`)
      const buffer = await readFile(path)
      const actual = createHash('sha256').update(buffer).digest('hex')
      assert.equal(actual, expected, `Frontend asset checksum mismatch for ${name}`)
      if (name === 'index.html' || name === 'boot.js' || /^assets\/.+\.js$/.test(name)) {
        contents.set(name, buffer.toString('utf8'))
      }
    })
  )
  const htmlEntries = extractEntryScripts(contents.get('index.html') ?? '')
  const jsEntries = []
  for (const [name, code] of contents.entries()) {
    if (name === 'boot.js') jsEntries.push({name, code, beforeEntry: true})
    else if (/^assets\/.+\.js$/.test(name)) jsEntries.push({name, code, entry: htmlEntries.has(name)})
  }
  const compat = scanJsRuntimeCompat(jsEntries, target)
  assert.equal(compat.violations.length, 0, formatViolations(target, compat.violations))
  return manifest
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args[0] === '--standalone') {
    const [, target, ...files] = args
    const report = await verifyStandaloneJsFiles(files, target)
    console.log(`standalone · ${report.target} · ${files.length} files verified`)
  } else {
    const {edition, platform, target, files} = await verifyFrontendBuild(...args)
    console.log(`${edition} · ${platform} · ${target} · ${Object.keys(files).length} assets verified`)
  }
}
