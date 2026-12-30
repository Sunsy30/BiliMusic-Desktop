#!/usr/bin/env node
// Static CSS feature check against the browser targets pinned in vite.config.ts.
//
//   node scripts/css-compat.mjs              # fail on features beyond the baseline
//   node scripts/css-compat.mjs --update     # rewrite the baseline from the tree
//   node scripts/css-compat.mjs --json       # machine-readable result
//
// Targets, matching the build targets:
//   chrome66  car edition WebView (large-screen.html)
//   chrome91  Android WebView (standard edition)
//   chrome105 Windows WebView2 (standard edition)
//   safari13  Apple WebKit lower bound (standard edition)
//
// A CSS or TS file only needs the targets of the editions that can load it. The
// reachability graph walks the TypeScript imports from both entry points plus
// CSS `@import`, so a stylesheet or TS style synthesizer shared by the car
// edition is checked against chrome66 while a desktop-only file is not.
// Bundled plugin layout JSON `presentation.rules` are checked against the
// targets implied by their declared `platforms`.
//
// Two sources feed CSS scanning:
//   * doiuse/caniuse catches most legacy features (gap in flexbox, clamp(),
//     :has(), dvh, backdrop-filter, env(), inset, …).
//   * A small supplement covers features caniuse either marks "partial" or has
//     no entry for, e.g. color-mix(), aspect-ratio, @layer, scrollbar-width.
//
// Existing violations live in scripts/css-compat-baseline.json (generated, per
// file/target/feature counts). Counts above the baseline fail; counts below it
// are reported as stale so `--update` can prune them. Deliberately ignored
// features are listed in IGNORED_FEATURES with the reason.
import {globSync, readFileSync, writeFileSync} from 'node:fs'
import {dirname, relative, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import postcss from 'postcss'
import DoIUse from 'doiuse/lib/DoIUse.js'
import ts from 'typescript'

const DEFAULT_ROOT = fileURLToPath(new URL('..', import.meta.url))

export const TARGETS = {
  chrome66: {browsers: ['chrome 66'], chrome: 66, safari: 0, label: '车机 WebView'},
  chrome91: {browsers: ['chrome 91'], chrome: 91, safari: 0, label: 'Android WebView'},
  chrome105: {browsers: ['chrome 105'], chrome: 105, safari: 0, label: 'Windows WebView2'},
  safari13: {browsers: ['safari 13'], chrome: 0, safari: 13, label: 'Apple WebKit 下限'}
}

// Features whose caniuse entry says "partial" but which are genuinely missing
// from the target engine and change layout or visibility.
const KEEP_PARTIAL = new Set(['css-matches-pseudo', 'css-logical-props'])

// Progressive enhancements: the old engine ignores them and the existing
// rendering stays correct, so new usage must not fail CI.
const IGNORED_FEATURES = new Map([
  ['prefers-reduced-motion', '媒体查询在旧内核中不匹配，动画保持原样'],
  ['css-focus-visible', '只影响焦点样式，属于渐进增强'],
  ['extended-system-fonts', '只是字体回退提示']
])

// doiuse/caniuse gaps and entries reported as "partial" that are real breaks.
// `chrome`/`safari` are the first supporting major versions.
const SUPPLEMENTS = [
  {feature: 'css-color-mix', chrome: 111, safari: 16.2, value: /(^|[^\w-])color-mix\(/i},
  {feature: 'css-aspect-ratio', chrome: 88, safari: 15, prop: /^aspect-ratio$/},
  {feature: 'css-scrollbar-width', chrome: 121, safari: Infinity, prop: /^scrollbar-(width|color)$/},
  {feature: 'css-text-wrap', chrome: 114, safari: 17.5, prop: /^text-wrap$/},
  {feature: 'css-content-visibility', chrome: 85, safari: 18, prop: /^content-visibility$/},
  {feature: 'css-accent-color', chrome: 93, safari: 15.4, prop: /^accent-color$/},
  {feature: 'css-color-scheme', chrome: 81, safari: 13, prop: /^color-scheme$/},
  {feature: 'css-subgrid', chrome: 117, safari: 16, value: /(^|[^\w-])subgrid\b/},
  {feature: 'css-overflow-clip', chrome: 90, safari: 16, prop: /^overflow(-[xy])?$/, value: /\bclip\b/},
  {
    feature: 'css-unprefixed-mask',
    chrome: 120,
    safari: 15.4,
    prop: /^mask(-(image|size|position|repeat|mode|type|composite|clip|origin|border))?$/
  },
  {
    feature: 'css-text-decoration-thickness',
    chrome: 87,
    safari: 12.1,
    prop: /^(text-decoration-thickness|text-underline-offset)$/
  },
  {feature: 'css-at-layer', chrome: 99, safari: 15.4, atRule: /^layer$/},
  {feature: 'css-at-container', chrome: 105, safari: 16, atRule: /^container$/},
  {feature: 'css-at-property', chrome: 85, safari: 16.4, atRule: /^property$/},
  {feature: 'css-at-scope', chrome: 118, safari: 17.4, atRule: /^scope$/},
  {feature: 'css-at-starting-style', chrome: 117, safari: 17.5, atRule: /^starting-style$/},
  {feature: 'css-nesting', chrome: 120, safari: 17.2, selector: /&/},
  {feature: 'css-where', chrome: 88, safari: 14, selector: /:where\(/}
]

const ENTRIES = {standard: 'src/main.tsx', car: 'src/large-screen/main.tsx'}
const CSS_IMPORT_RE = /^(?:url\()?['"]([^'"]+)['"]/
const DYNAMIC_TS_PREFILTER_RE = /(?::focus-visible|\.gap\s*=|\binset\s*:)/
const NON_PROGRESSIVE_FOCUS_VISIBLE_RE = /(?<!:focus):not\(\s*:focus-visible\s*\)/
const SYNTHESIZED_INSET_RE = /(?:^|[{;\s])inset\s*:\s*[^;}\n]+/i

function posix(path) {
  return path.split('\\').join('/')
}

function targetLacks(target, minChrome, minSafari) {
  return target.chrome ? minChrome > target.chrome : minSafari > target.safari
}

function importSpecifiers(file) {
  const source = readFileSync(file, 'utf8')
  if (!file.endsWith('.css')) {
    return ts.preProcessFile(source, true, true).importedFiles.map(entry => entry.fileName)
  }
  const imports = []
  postcss.parse(source).walkAtRules('import', ({params}) => {
    const specifier = CSS_IMPORT_RE.exec(params)?.[1]
    if (specifier) imports.push(specifier)
  })
  return imports
}

function walkReachable(root, known, entry) {
  const seen = new Set()
  const stack = [resolve(root, entry)]
  while (stack.length) {
    const file = stack.pop()
    if (seen.has(file) || !known.has(file)) continue
    seen.add(file)
    for (const specifier of importSpecifiers(file)) {
      if (!specifier.startsWith('.')) continue
      const base = resolve(dirname(file), specifier)
      const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.css`, `${base}.js`, resolve(base, 'index.ts'), resolve(base, 'index.tsx'), resolve(base, 'index.css')]
      const found = candidates.find(candidate => known.has(candidate))
      if (found) stack.push(found)
    }
  }
  return new Set([...seen].map(file => posix(relative(root, file))))
}

function targetsForReachable(file, standardFiles, carFiles) {
  const inStandard = standardFiles.has(file)
  const inCar = carFiles.has(file)
  const standard = ['chrome91', 'chrome105', 'safari13']
  if (inCar && !inStandard) return ['chrome66']
  if (inStandard && !inCar) return standard
  return ['chrome66', ...standard]
}

export function targetsForPluginPlatforms(platforms) {
  if (!Array.isArray(platforms) || !platforms.length) return ['chrome66', 'chrome91', 'chrome105', 'safari13']
  const targets = []
  if (platforms.includes('car')) targets.push('chrome66')
  if (platforms.includes('android')) targets.push('chrome91')
  if (platforms.includes('windows')) targets.push('chrome105')
  if (platforms.includes('ios') || platforms.includes('macos') || platforms.includes('linux')) targets.push('safari13')
  return targets.length ? targets : ['chrome66', 'chrome91', 'chrome105', 'safari13']
}

function supplementHits(source) {
  const hits = []
  const css = postcss.parse(source)
  const add = (rule, node, text) => {
    hits.push({feature: rule.feature, line: node.source.start.line, text})
  }
  css.walkDecls(node => {
    for (const rule of SUPPLEMENTS) {
      if (!rule.prop && !rule.value) continue
      if (rule.prop && !rule.prop.test(node.prop)) continue
      if (rule.value && !rule.value.test(node.value)) continue
      add(rule, node, `${node.prop}: ${node.value}`)
    }
  })
  css.walkAtRules(node => {
    for (const rule of SUPPLEMENTS) {
      if (rule.atRule?.test(node.name)) add(rule, node, `@${node.name}`)
    }
  })
  css.walkRules(node => {
    for (const rule of SUPPLEMENTS) {
      if (rule.selector?.test(node.selector)) add(rule, node, node.selector.slice(0, 120))
    }
  })
  return hits
}

// Declarations inside an @supports guard that the target cannot satisfy never
// apply. Match the positive feature queries used for typography and theme
// fallbacks, keeping unguarded uses visible to the baseline check.
function guardedRanges(source, target) {
  const ranges = []
  const clampSupported = target.chrome ? target.chrome >= 79 : target.safari >= 13.1
  const mixSupported = target.chrome ? target.chrome >= 111 : target.safari >= 16.2
  postcss.parse(source).walkAtRules('supports', rule => {
    const clamp = /^\(\s*font-size:\s*clamp\([^()]+\)\s*\)$/i.test(rule.params)
    const mix = /^\(\s*color:\s*color-mix\(in srgb,\s*(?:white|#fff),\s*(?:black|#000)\)\s*\)$/i.test(rule.params)
    if ((clamp && !clampSupported) || (mix && !mixSupported)) ranges.push([rule.source.start.line, rule.source.end.line])
  })
  return ranges
}

export async function scanCssSource(source, file, targetName) {
  const target = TARGETS[targetName]
  const guarded = guardedRanges(source, target)
  const active = hit => !guarded.some(([start, end]) => hit.line >= start && hit.line <= end)
  const hits = []
  const plugin = new DoIUse({
    browsers: target.browsers,
    onFeatureUsage(usage) {
      if (IGNORED_FEATURES.has(usage.feature)) return
      if (usage.message.includes('only partially supported') && !KEEP_PARTIAL.has(usage.feature)) return
      hits.push({
        feature: usage.feature,
        line: usage.usage.source.start.line,
        text: usage.usage.toString()
      })
    }
  })
  await postcss([plugin]).process(source, {from: file})
  for (const hit of supplementHits(source)) {
    const rule = SUPPLEMENTS.find(candidate => candidate.feature === hit.feature)
    if (targetLacks(target, rule.chrome, rule.safari)) hits.push(hit)
  }
  return hits.filter(active)
}

export function compilePluginPresentationCss(data) {
  const rules = data?.presentation?.rules
  if (!Array.isArray(rules) || !rules.length) return ''
  const lines = []
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]
    if (!rule || typeof rule !== 'object' || !rule.set || typeof rule.set !== 'object') continue
    const decls = Object.entries(rule.set)
      .filter(([, value]) => typeof value === 'string')
      .map(([prop, value]) => `${prop}: ${value};`)
      .join(' ')
    if (!decls) continue
    const part = typeof rule.part === 'string' ? rule.part.replace(/[^A-Za-z0-9_-]/g, '-') : `rule-${index}`
    const body = `.presentation-${part} { ${decls} }`
    const media = [typeof rule.minWidth === 'number' ? `(min-width: ${rule.minWidth}px)` : '', typeof rule.maxHeight === 'number' ? `(max-height: ${rule.maxHeight}px)` : ''].filter(Boolean).join(' and ')
    lines.push(media ? `@media ${media} { ${body} }` : body)
  }
  return lines.join('\n')
}

export async function scanPluginPresentationJson(source, file, targetName) {
  const data = JSON.parse(source)
  const css = compilePluginPresentationCss(data)
  if (!css) return []
  return scanCssSource(css, file, targetName)
}

function stringLiteralText(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map(span => span.literal.text)].join(' 0 ')
  }
  return undefined
}

function isStyleGapAssignment(node) {
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false
  if (!ts.isPropertyAccessExpression(node.left) || node.left.name.text !== 'gap') return false
  const target = node.left.expression
  if (ts.isIdentifier(target)) return target.text === 'style'
  if (ts.isPropertyAccessExpression(target)) return target.name.text === 'style'
  return false
}

export function scanDynamicTsCss(source, file, targetName) {
  if (!DYNAMIC_TS_PREFILTER_RE.test(source)) return []
  const target = TARGETS[targetName]
  const lacksFocusVisible = targetLacks(target, 86, 15.4)
  const lacksInset = targetLacks(target, 87, 14.1)
  const lacksFlexGap = targetLacks(target, 84, 14.1)
  if (!lacksFocusVisible && !lacksInset && !lacksFlexGap) return []

  const hasFlexGapFallback = /\bsupportsFlexGap\b|\bgridGap\b/.test(source)
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind)
  const hits = []
  const lineOf = node => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

  const visit = node => {
    const text = stringLiteralText(node)
    if (text !== undefined) {
      if (lacksFocusVisible && NON_PROGRESSIVE_FOCUS_VISIBLE_RE.test(text)) {
        hits.push({feature: 'css-not-focus-visible', line: lineOf(node), text: text.slice(0, 120)})
      }
      if (lacksInset && SYNTHESIZED_INSET_RE.test(text)) {
        hits.push({feature: 'css-logical-props', line: lineOf(node), text: text.slice(0, 120)})
      }
    } else if (lacksFlexGap && !hasFlexGapFallback && isStyleGapAssignment(node)) {
      hits.push({feature: 'flexbox-gap', line: lineOf(node), text: node.getText(sf).slice(0, 120)})
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

function recordHits(files, entry) {
  const {file, targetName, hits} = entry
  if (!hits.length) return
  const counts = new Map()
  const examples = new Map()
  for (const hit of hits) {
    counts.set(hit.feature, (counts.get(hit.feature) ?? 0) + 1)
    if (!examples.has(hit.feature)) examples.set(hit.feature, [])
    examples.get(hit.feature).push({line: hit.line, text: hit.text})
  }
  files[file] ??= {}
  files[file][targetName] ??= {}
  for (const feature of [...counts.keys()].sort()) {
    files[file][targetName][feature] = {count: counts.get(feature), examples: examples.get(feature)}
  }
}

async function scanCssFiles(root, cssFiles, graph) {
  for (const file of cssFiles) {
    const abs = resolve(root, file)
    const source = readFileSync(abs, 'utf8')
    for (const targetName of targetsForReachable(file, graph.standardFiles, graph.carFiles)) {
      const hits = await scanCssSource(source, abs, targetName)
      recordHits(graph.files, {file, targetName, hits})
    }
  }
  return cssFiles.length
}

function scanTsFiles(root, tsFiles, graph) {
  let scanned = 0
  for (const file of tsFiles) {
    if (!graph.standardFiles.has(file) && !graph.carFiles.has(file)) continue
    const source = readFileSync(resolve(root, file), 'utf8')
    if (!DYNAMIC_TS_PREFILTER_RE.test(source)) continue
    scanned += 1
    for (const targetName of targetsForReachable(file, graph.standardFiles, graph.carFiles)) {
      const hits = scanDynamicTsCss(source, file, targetName)
      recordHits(graph.files, {file, targetName, hits})
    }
  }
  return scanned
}

async function scanPluginJsonFiles(root, pluginJsons, files) {
  let scanned = 0
  for (const file of pluginJsons) {
    const abs = resolve(root, file)
    const source = readFileSync(abs, 'utf8')
    if (!source.includes('"presentation"')) continue
    const data = JSON.parse(source)
    if (!Array.isArray(data?.presentation?.rules) || !data.presentation.rules.length) continue
    scanned += 1
    for (const targetName of targetsForPluginPlatforms(data.platforms)) {
      const hits = await scanPluginPresentationJson(source, abs, targetName)
      recordHits(files, {file, targetName, hits})
    }
  }
  return scanned
}

export async function analyzeCssCompat(root = DEFAULT_ROOT) {
  const sources = globSync('src/**/*.{css,ts,tsx,js,jsx,mjs}', {cwd: root})
  const known = new Set(sources.map(file => resolve(root, file)))
  const allCss = sources
    .filter(file => file.endsWith('.css'))
    .map(posix)
    .sort()
  const allTs = sources
    .filter(file => file.endsWith('.ts') || file.endsWith('.tsx'))
    .map(posix)
    .sort()
  const graph = {
    files: {},
    standardFiles: walkReachable(root, known, ENTRIES.standard),
    carFiles: walkReachable(root, known, ENTRIES.car)
  }
  const pluginJsons = globSync('plugins/**/*.json', {cwd: root}).map(posix).sort()

  const cssScanned = await scanCssFiles(root, allCss, graph)
  const tsScanned = scanTsFiles(root, allTs, graph)
  const jsonScanned = await scanPluginJsonFiles(root, pluginJsons, graph.files)
  return {files: graph.files, scanned: cssScanned + tsScanned + jsonScanned}
}

function collectAdded(files, baseline) {
  const added = []
  for (const [file, targets] of Object.entries(files)) {
    for (const [targetName, features] of Object.entries(targets)) {
      for (const [feature, {count, examples}] of Object.entries(features)) {
        const expected = baseline.files?.[file]?.[targetName]?.[feature]?.count ?? 0
        if (count > expected) added.push({file, target: targetName, feature, count, expected, examples})
      }
    }
  }
  return added
}

function collectStale(files, baseline) {
  const stale = []
  for (const [file, targets] of Object.entries(baseline.files ?? {})) {
    for (const [targetName, features] of Object.entries(targets)) {
      for (const [feature, entry] of Object.entries(features)) {
        const current = files[file]?.[targetName]?.[feature]?.count ?? 0
        if (current < entry.count) stale.push({file, target: targetName, feature, current, expected: entry.count})
      }
    }
  }
  return stale
}

export function diffBaseline(files, baseline) {
  return {added: collectAdded(files, baseline), stale: collectStale(files, baseline)}
}

function writeBaseline(root, baselinePath, files) {
  const generated = {version: 1, files: {}}
  for (const file of Object.keys(files).sort()) {
    generated.files[file] = {}
    for (const targetName of Object.keys(files[file]).sort()) {
      generated.files[file][targetName] = {}
      for (const feature of Object.keys(files[file][targetName]).sort()) {
        generated.files[file][targetName][feature] = {count: files[file][targetName][feature].count}
      }
    }
  }
  writeFileSync(baselinePath, `${JSON.stringify(generated, null, 2)}\n`)
  console.log(`已写入 ${posix(relative(root, baselinePath))}`)
}

function printTextReport(added, stale, scanned) {
  if (added.length) {
    console.error(`CSS 兼容性检查失败：${added.length} 个新增不兼容用法\n`)
    for (const item of added) {
      console.error(`${item.file} · ${item.target} · ${item.feature} · ${item.count - item.expected} 处新增`)
      for (const example of item.examples.slice(item.expected, item.expected + 3)) {
        console.error(`  ${item.file}:${example.line}  ${example.text}`)
      }
    }
    console.error('\n如果确认可以接受，运行 node scripts/css-compat.mjs --update 更新基线。')
  } else {
    console.log(`CSS 兼容性检查通过（${scanned} 个文件，4 个目标）`)
  }
  if (stale.length) {
    console.log(`\n基线中有 ${stale.length} 项已不再出现，运行 node scripts/css-compat.mjs --update 清理。`)
  }
}

async function main() {
  const root = DEFAULT_ROOT
  const baselinePath = resolve(root, 'scripts/css-compat-baseline.json')
  const args = new Set(process.argv.slice(2))
  const update = args.has('--update')
  const json = args.has('--json')

  let result
  try {
    result = await analyzeCssCompat(root)
  } catch (error) {
    console.error(`CSS 兼容性扫描失败: ${error.message}`)
    process.exit(1)
  }
  const {files, scanned} = result

  let baseline = {version: 1, files: {}}
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const {added, stale} = diffBaseline(files, baseline)

  if (json) {
    console.log(JSON.stringify({added, stale, scanned}, null, 2))
    process.exit(added.length ? 1 : 0)
  }
  if (update) {
    writeBaseline(root, baselinePath, files)
    process.exit(0)
  }
  printTextReport(added, stale, scanned)
  if (added.length) process.exit(1)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main()
}
