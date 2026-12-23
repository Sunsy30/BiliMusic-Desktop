import postcss from 'postcss'
import type {ThemeDocument, ThemeStyleRule, ThemeStyleState} from '@bilimusic/plugin-sdk/theme'
import {contract, theme} from './sdk-source.js'

const {THEME_LIMITS, THEME_PARTS, THEME_STYLE_STATES, validateThemeDocument, validateThemeStyles} = theme

const partPattern = /^[a-z][a-z-]*$/
const variantPattern = /^[a-z0-9-]+$/
const statePattern = /^[a-z-]+$/
function invalid(reason: string): never {
  throw new contract.PluginError('invalid_argument', `Invalid plugin theme styles: ${reason}`)
}

type ParsedSelector = {part: string; variant?: string; states: ThemeStyleState[]}

function parseStates(stateText: string): ThemeStyleState[] {
  if (!stateText) return []
  const states: ThemeStyleState[] = []
  for (const state of stateText.slice(1).split(':')) {
    if (!statePattern.test(state) || !(THEME_STYLE_STATES as readonly string[]).includes(state)) invalid(`unknown state: :${state}`)
    if (states.includes(state as ThemeStyleState)) invalid(`duplicate state: :${state}`)
    states.push(state as ThemeStyleState)
  }
  return states
}

function parseSelector(selector: string): ParsedSelector {
  if (selector.includes(',')) invalid('selector lists are not allowed')
  const colon = selector.indexOf(':')
  const stateText = colon >= 0 ? selector.slice(colon) : ''
  let head = colon >= 0 ? selector.slice(0, colon) : selector
  const bracket = head.indexOf('[')
  let variant: string | undefined
  if (bracket >= 0) {
    const close = head.lastIndexOf(']')
    if (close !== head.length - 1 || head.indexOf(']') !== close) invalid(`unsupported selector: ${selector}`)
    variant = head.slice(bracket + 1, close)
    head = head.slice(0, bracket)
  }
  const part = head
  if (!partPattern.test(part)) invalid(`unsupported selector: ${selector}`)
  if (!Object.hasOwn(THEME_PARTS, part)) invalid(`unknown part: ${part}`)
  const variants = THEME_PARTS[part as keyof typeof THEME_PARTS] as readonly string[]
  if (variant !== undefined && (!variantPattern.test(variant) || !variants.includes(variant))) invalid(`unknown variant: ${part}[${variant}]`)
  const states = parseStates(stateText)
  return variant === undefined ? {part, states} : {part, variant, states}
}

function parseDeclarations(node: postcss.Rule): Record<string, string> {
  const declarations: Record<string, string> = {}
  for (const child of node.nodes) {
    if (child.type === 'comment') continue
    if (child.type !== 'decl' || child.important) invalid('only plain declarations are allowed')
    const property = child.prop.trim()
    if (property in declarations) invalid(`duplicate declaration: ${property}`)
    declarations[property] = child.value.trim()
  }
  return declarations
}

function parseRule(node: postcss.Rule): ThemeStyleRule {
  if (node.nodes.some(child => child.type !== 'decl' && child.type !== 'comment')) invalid('nested rules are not allowed')
  const {part, variant, states} = parseSelector(node.selector.trim())
  const rule: ThemeStyleRule = {part: part as ThemeStyleRule['part'], declarations: parseDeclarations(node)}
  if (variant !== undefined) rule.variant = variant as NonNullable<ThemeStyleRule['variant']>
  if (states.length) rule.states = states
  return rule
}

/**
 * Compile the restricted authoring CSS of `styles` into structured rules.
 *
 * Selectors are a deliberately tiny DSL, not host CSS: `part[variant]:state`.
 * Only the public parts, variants and state names in the SDK are accepted; the
 * host sees the validated array, never a selector string.
 */
export function compileThemeStyles(source: string): ThemeStyleRule[] {
  if (new TextEncoder().encode(source).length > THEME_LIMITS.document) invalid('source is too large')
  let root: postcss.Root
  try {
    root = postcss.parse(source)
  } catch (error) {
    invalid(error instanceof Error ? error.message : 'stylesheet is malformed')
  }
  const rules: ThemeStyleRule[] = []
  for (const node of root.nodes) {
    if (node.type === 'comment') continue
    if (node.type !== 'rule') invalid('only plain style rules are allowed')
    rules.push(parseRule(node))
  }
  return validateThemeStyles(rules)
}

/**
 * Parse a theme source document in authoring form. `styles` may be the
 * restricted CSS string or an already compiled rule array.
 */
export function parseThemeSource(text: string): ThemeDocument {
  if (new TextEncoder().encode(text).length > THEME_LIMITS.document) throw new contract.PluginError('invalid_argument', 'Invalid plugin theme size')
  let keys = 0
  let value: unknown
  try {
    value = JSON.parse(text, (_, item) => {
      if (item && typeof item === 'object' && !Array.isArray(item)) keys += Object.keys(item).length
      return item
    })
  } catch {
    throw new contract.PluginError('invalid_argument', 'Invalid plugin theme JSON')
  }
  const count = Array.from(text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/g)).filter(match => match[0].endsWith(':')).length
  if (keys !== count) throw new contract.PluginError('invalid_argument', 'Invalid plugin theme duplicate key')
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if (typeof record.styles === 'string') record.styles = compileThemeStyles(record.styles)
  }
  return validateThemeDocument(value)
}
