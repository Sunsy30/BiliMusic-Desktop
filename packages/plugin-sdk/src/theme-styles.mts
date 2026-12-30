import {PluginError} from './contract.mjs'

/** Public, versioned component surfaces a theme may style. */
export const THEME_PARTS = Object.freeze({
  button: Object.freeze(['primary', 'secondary', 'ghost', 'danger', 'plain', 'playback', 'icon', 'tab', 'toolbar'] as const),
  card: Object.freeze(['featured', 'group', 'item', 'plain', 'collection'] as const),
  cover: Object.freeze(['artwork', 'avatar', 'thumbnail'] as const),
  'cover-frame': Object.freeze(['dock'] as const),
  select: Object.freeze([] as const),
  menu: Object.freeze(['select', 'actions', 'sheet'] as const),
  option: Object.freeze([] as const),
  'track-row': Object.freeze([] as const),
  tabs: Object.freeze(['segmented', 'line'] as const),
  sidebar: Object.freeze(['rail', 'library', 'queue'] as const),
  titlebar: Object.freeze(['desktop'] as const)
} as const)

export const THEME_STYLE_STATES = Object.freeze(['hover', 'active', 'focus-visible', 'disabled', 'selected', 'pressed', 'expanded', 'current'] as const)

/** Colours a declaration may reference. They resolve through the active theme mode. */
export const THEME_STYLE_COLORS = Object.freeze({
  background: '--theme-background',
  surface: '--theme-surface',
  'surface-raised': '--theme-surface-raised',
  text: '--theme-text',
  'text-muted': '--theme-text-muted',
  border: '--theme-border',
  accent: '--theme-accent',
  'on-accent': '--theme-on-accent',
  brand: '--theme-brand',
  'on-brand': '--theme-on-brand',
  shadow: '--theme-shadow',
  danger: '--theme-danger',
  warning: '--theme-warning',
  success: '--theme-success',
  focus: '--theme-focus',
  selection: '--theme-selection'
} as const)

export const THEME_STYLE_LIMITS = Object.freeze({
  rules: 96,
  declarationsPerRule: 24,
  declarations: 512,
  value: 160,
  source: 16 * 1024
} as const)

export type ThemeStylePart = keyof typeof THEME_PARTS
export type ThemeStyleVariant<P extends ThemeStylePart = ThemeStylePart> = (typeof THEME_PARTS)[P][number]
export type ThemeStyleState = (typeof THEME_STYLE_STATES)[number]
export type ThemeStyleRule = {
  part: ThemeStylePart
  variant?: ThemeStyleVariant
  states?: ThemeStyleState[]
  declarations: Record<string, string>
}

type Normalizer = (value: string) => string | undefined
function invalid(): never {
  throw new PluginError('invalid_argument', 'Invalid plugin theme styles')
}
const words = (value: string) => value.trim().split(/\s+/).filter(Boolean)
const colorPattern = /^var\((--theme-(?:background|surface|surface-raised|text|text-muted|border|accent|on-accent|brand|on-brand|shadow|danger|warning|success|focus|selection))\)$/
function color(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === 'transparent' || trimmed === 'currentColor') return trimmed
  return colorPattern.test(trimmed) ? trimmed : undefined
}
function textColor(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === 'currentColor' || colorPattern.test(trimmed)) return trimmed
  return undefined
}
function backgroundColor(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === 'transparent' || colorPattern.test(trimmed)) return trimmed
  return undefined
}
const pxPattern = /^(-?(?:\d+|\d*\.\d+))px$/
function length(value: string, min: number, max: number): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '0') return '0'
  const match = pxPattern.exec(trimmed)
  if (!match) return undefined
  const number = Number(match[1])
  if (!Number.isFinite(number) || number < min || number > max) return undefined
  return `${number}px`
}
const numberPattern = /^-?(?:\d+|\d*\.\d+)$/
function unitNumber(value: string, [min, max, unit]: readonly [number, number, string]): string | undefined {
  const trimmed = value.trim()
  if (!trimmed.endsWith(unit)) return undefined
  const raw = trimmed.slice(0, -unit.length)
  if (!numberPattern.test(raw)) return undefined
  const number = Number(raw)
  if (!Number.isFinite(number) || number < min || number > max) return undefined
  return `${number}${unit}`
}
const lengths =
  (min: number, max: number, [countMin, countMax]: readonly [number, number]): Normalizer =>
  value => {
    const parts = words(value)
    if (parts.length < countMin || parts.length > countMax) return undefined
    const normalized = parts.map(part => length(part, min, max))
    return normalized.every(Boolean) ? normalized.join(' ') : undefined
  }
const colorList =
  (countMin: number, countMax: number): Normalizer =>
  value => {
    const parts = words(value)
    if (parts.length < countMin || parts.length > countMax) return undefined
    const normalized = parts.map(color)
    return normalized.every(Boolean) ? normalized.join(' ') : undefined
  }
const borderStyles = new Set(['none', 'solid', 'dashed', 'dotted', 'double'])
function borderStyleList(value: string): string | undefined {
  const parts = words(value)
  if (!parts.length || parts.length > 4 || !parts.every(part => borderStyles.has(part))) return undefined
  return parts.join(' ')
}
const borderWidthList = lengths(0, 8, [1, 4])
const radiusList = lengths(0, 32, [1, 4])
const radiusSingle: Normalizer = value => length(value, 0, 32)
const paddingList = lengths(0, 48, [1, 4])
const marginList = lengths(0, 48, [1, 4])
const gapList = lengths(0, 48, [1, 2])
const sizeValue = lengths(0, 96, [1, 1])
function borderShorthand(value: string): string | undefined {
  const parts = words(value)
  if (parts.length !== 3) return undefined
  let width: string | undefined, style: string | undefined, paint: string | undefined
  for (const part of parts) {
    if (width === undefined && length(part, 0, 8)) width = length(part, 0, 8)
    else if (style === undefined && borderStyles.has(part)) style = part
    else if (paint === undefined && color(part)) paint = color(part)
    else return undefined
  }
  return width && style && paint ? `${width} ${style} ${paint}` : undefined
}
function shadowLayer(layer: string): string | undefined {
  const parts = words(layer)
  const inset = parts[0] === 'inset'
  if (inset) parts.shift()
  if (parts.length < 3 || parts.length > 6) return undefined
  const paintIndex = parts.findIndex(part => color(part) !== undefined)
  if (paintIndex < 0) return undefined
  const paint = color(parts[paintIndex] as string)
  const lengthsOnly = parts.filter((_, index) => index !== paintIndex)
  if (lengthsOnly.length < 2 || lengthsOnly.length > 4) return undefined
  const values = [length(lengthsOnly[0] as string, -32, 32), length(lengthsOnly[1] as string, -32, 32), lengthsOnly[2] !== undefined ? length(lengthsOnly[2], 0, 32) : undefined, lengthsOnly[3] !== undefined ? length(lengthsOnly[3], -16, 32) : undefined]
  for (let index = 0; index < lengthsOnly.length; index++) {
    if (values[index] === undefined) return undefined
  }
  const rendered = values.filter((item): item is string => item !== undefined)
  return `${inset ? 'inset ' : ''}${rendered.join(' ')} ${paint}`
}
function shadow(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === 'none') return 'none'
  const layers = trimmed.split(',').map(layer => layer.trim())
  if (layers.length < 1 || layers.length > 2) return undefined
  const normalized: string[] = []
  for (const layer of layers) {
    const parsed = shadowLayer(layer)
    if (!parsed) return undefined
    normalized.push(parsed)
  }
  return normalized.join(', ')
}
type TransformCall = {fn: string; raw: string}
type TransformLimits = {translate: number; scaleMin: number; scaleMax: number; rotate: number}
const baseTransformLimits: TransformLimits = {translate: 24, scaleMin: 0.8, scaleMax: 1.2, rotate: 10}
const stateTransformLimits: TransformLimits = {translate: 8, scaleMin: 0.98, scaleMax: 1.02, rotate: 2}
function skipSpaces(text: string, index: number): number {
  let cursor = index
  while (cursor < text.length && /\s/.test(text.charAt(cursor))) cursor++
  return cursor
}
function identifierEnd(text: string, index: number): number {
  let cursor = index
  while (cursor < text.length && /[a-zA-Z]/.test(text.charAt(cursor))) cursor++
  return cursor
}
function argumentEnd(text: string, index: number): number | undefined {
  let cursor = index
  while (cursor < text.length && text.charAt(cursor) !== ')') {
    if (text.charAt(cursor) === '(') return undefined
    cursor++
  }
  return cursor < text.length ? cursor : undefined
}
function nextTransformCall(text: string, index: number): {call: TransformCall; next: number} | undefined {
  let cursor = index
  if (cursor > 0) {
    const skipped = skipSpaces(text, cursor)
    if (skipped === cursor) return undefined
    cursor = skipped
  }
  const nameStart = cursor
  cursor = identifierEnd(text, cursor)
  if (cursor === nameStart || text.charAt(cursor) !== '(') return undefined
  const end = argumentEnd(text, cursor + 1)
  if (end === undefined) return undefined
  return {call: {fn: text.slice(nameStart, cursor), raw: text.slice(cursor + 1, end).trim()}, next: end + 1}
}
function transformCalls(text: string): TransformCall[] | undefined {
  const calls: TransformCall[] = []
  let index = 0
  while (index < text.length) {
    const parsed = nextTransformCall(text, index)
    if (!parsed) return undefined
    calls.push(parsed.call)
    if (calls.length > 4) return undefined
    index = parsed.next
  }
  return calls.length ? calls : undefined
}
function transformCall({fn, raw}: TransformCall, limits: TransformLimits): string | undefined {
  const args: string[] = []
  for (const commaPart of raw.split(',')) {
    const segment = commaPart.trim()
    if (!segment) return undefined
    args.push(...segment.split(/\s+/))
  }
  if (fn === 'translateX' || fn === 'translateY') {
    if (args.length !== 1) return undefined
    const value = length(args[0] as string, -limits.translate, limits.translate)
    return value === undefined ? undefined : `${fn}(${value})`
  }
  if (fn === 'translate') {
    if (args.length < 1 || args.length > 2) return undefined
    const values = args.map(arg => length(arg, -limits.translate, limits.translate))
    return values.some(item => item === undefined) ? undefined : `translate(${values.join(', ')})`
  }
  if (fn === 'scale') return scaleCall(args, limits)
  if (fn === 'rotate') return rotateCall(args, limits)
  return undefined
}
function scaleCall(args: string[], limits: TransformLimits): string | undefined {
  if (args.length !== 1 || !numberPattern.test(args[0] as string)) return undefined
  const factor = Number(args[0])
  return Number.isFinite(factor) && factor >= limits.scaleMin && factor <= limits.scaleMax ? `scale(${factor})` : undefined
}
function rotateCall(args: string[], limits: TransformLimits): string | undefined {
  if (args.length !== 1 || !(args[0] as string).endsWith('deg')) return undefined
  const angle = Number((args[0] as string).slice(0, -3))
  return Number.isFinite(angle) && angle >= -limits.rotate && angle <= limits.rotate ? `rotate(${angle}deg)` : undefined
}
function transform(value: string, stateful: boolean): string | undefined {
  const trimmed = value.trim()
  if (trimmed === 'none') return 'none'
  const calls = transformCalls(trimmed)
  if (!calls) return undefined
  const parts: string[] = []
  for (const call of calls) {
    const parsed = transformCall(call, stateful ? stateTransformLimits : baseTransformLimits)
    if (!parsed) return undefined
    parts.push(parsed)
  }
  return parts.join(' ')
}
const transitionProperties = new Set(['transform', 'box-shadow', 'background-color', 'color', 'border-color'])
const transitionTimings = new Set(['ease', 'linear', 'ease-in', 'ease-out', 'ease-in-out'])
function duration(raw: string): string | undefined {
  if (!raw.endsWith('ms') && !raw.endsWith('s')) return undefined
  const unit = raw.endsWith('ms') ? 'ms' : 's'
  const text = raw.slice(0, -unit.length)
  if (!numberPattern.test(text)) return undefined
  const number = Number(text)
  if (!Number.isFinite(number) || number < 0) return undefined
  const limit = unit === 'ms' ? 300 : 0.3
  if (number > limit) return undefined
  return `${number}${unit}`
}
function transitionItem(item: string): string | undefined {
  const parts = words(item)
  if (parts.length < 2 || parts.length > 3) return undefined
  const property = parts[0] as string
  if (!transitionProperties.has(property)) return undefined
  const time = duration(parts[1] as string)
  if (!time) return undefined
  const timing = parts[2] as string | undefined
  if (timing !== undefined && !transitionTimings.has(timing)) return undefined
  return `${property} ${time}${timing ? ' ' + timing : ''}`
}
function transition(value: string): string | undefined {
  const items = value.split(',').map(item => item.trim())
  if (!items.length || items.length > 3) return undefined
  const normalized: string[] = []
  for (const item of items) {
    const parsed = transitionItem(item)
    if (!parsed) return undefined
    normalized.push(parsed)
  }
  return normalized.join(', ')
}
function textTransform(value: string): string | undefined {
  const trimmed = value.trim()
  return ['none', 'uppercase', 'lowercase', 'capitalize'].includes(trimmed) ? trimmed : undefined
}
function textDecoration(value: string): string | undefined {
  const parts = words(value)
  const allowed = new Set(['none', 'underline', 'overline', 'line-through'])
  if (!parts.length || parts.length > 3 || !parts.every(part => allowed.has(part))) return undefined
  if (parts.includes('none') && parts.length > 1) return undefined
  return parts.join(' ')
}
function letterSpacing(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === 'normal') return 'normal'
  return unitNumber(trimmed, [-2, 4, 'px']) ?? unitNumber(trimmed, [-0.1, 0.2, 'em'])
}
function lineHeight(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === 'normal') return 'normal'
  const px = unitNumber(trimmed, [10, 64, 'px'])
  if (px) return px
  if (!numberPattern.test(trimmed)) return undefined
  const number = Number(trimmed)
  return Number.isFinite(number) && number >= 0.8 && number <= 3 ? String(number) : undefined
}
const selectors: Record<ThemeStyleState, string> = {
  hover: ':hover',
  active: ':active',
  'focus-visible': ':focus-visible',
  disabled: ':is(:disabled, [aria-disabled="true"])',
  selected: ':is([aria-selected="true"], [data-selected="true"])',
  pressed: '[aria-pressed="true"]',
  expanded: '[aria-expanded="true"]',
  current: '[data-current-row]'
}
const normalizers: Record<string, Normalizer> = {
  color: textColor,
  background: backgroundColor,
  'background-color': backgroundColor,
  border: borderShorthand,
  'border-top': borderShorthand,
  'border-right': borderShorthand,
  'border-bottom': borderShorthand,
  'border-left': borderShorthand,
  'border-color': colorList(1, 4),
  'border-style': borderStyleList,
  'border-width': borderWidthList,
  'border-radius': radiusList,
  'border-top-left-radius': radiusSingle,
  'border-top-right-radius': radiusSingle,
  'border-bottom-right-radius': radiusSingle,
  'border-bottom-left-radius': radiusSingle,
  'box-shadow': shadow,
  padding: paddingList,
  'padding-top': paddingList,
  'padding-right': paddingList,
  'padding-bottom': paddingList,
  'padding-left': paddingList,
  margin: marginList,
  'margin-top': marginList,
  'margin-right': marginList,
  'margin-bottom': marginList,
  'margin-left': marginList,
  gap: gapList,
  'row-gap': gapList,
  'column-gap': gapList,
  'min-height': sizeValue,
  'min-width': sizeValue,
  'font-weight': value => {
    const trimmed = value.trim()
    if (trimmed === 'normal' || trimmed === 'bold') return trimmed
    return /^[1-9]00$/.test(trimmed) ? trimmed : undefined
  },
  'letter-spacing': letterSpacing,
  'text-transform': textTransform,
  'text-decoration': textDecoration,
  'line-height': lineHeight,
  transform: value => transform(value, false),
  transition
}
const allowedProperties = new Set(Object.keys(normalizers))
const stateLayoutProperties = new Set([
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'gap',
  'row-gap',
  'column-gap',
  'min-height',
  'min-width',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-width',
  'border-style',
  'font-weight',
  'letter-spacing',
  'line-height',
  'text-transform'
])
const ruleKeys = new Set(['part', 'variant', 'states', 'declarations'])
const stateSet = new Set<string>(THEME_STYLE_STATES)
const partVariants = (part: ThemeStylePart) => new Set<string>(THEME_PARTS[part])

function normalizeStates(value: unknown): ThemeStyleState[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.length || value.length > THEME_STYLE_STATES.length) invalid()
  if (!value.every(state => typeof state === 'string' && stateSet.has(state))) invalid()
  if (new Set(value).size !== value.length) invalid()
  return [...value] as ThemeStyleState[]
}
function normalizeDeclaration(property: string, raw: unknown, stateful: boolean): string {
  if (!allowedProperties.has(property) || typeof raw !== 'string' || !raw.trim() || raw.length > THEME_STYLE_LIMITS.value) invalid()
  if (stateful && stateLayoutProperties.has(property)) invalid()
  const normalized = property === 'transform' && stateful ? transform(raw, true) : normalizers[property]?.(raw)
  if (normalized === undefined) invalid()
  return normalized
}
function normalizeDeclarations(input: unknown, stateful: boolean): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
  const entries = Object.entries(input as Record<string, unknown>)
  if (!entries.length || entries.length > THEME_STYLE_LIMITS.declarationsPerRule) invalid()
  const output: Record<string, string> = {}
  for (const [property, raw] of entries) {
    output[property] = normalizeDeclaration(property, raw, stateful)
  }
  return output
}
// These roots own native hit targets and drawer gestures. A theme may paint
// them, but must not move them or replace their host-managed transitions.
const chromePaint = new Set(['color', 'background', 'background-color', 'border-color', 'border-radius', 'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius', 'box-shadow'])
function normalizeRule(input: unknown): ThemeStyleRule {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
  const rule = input as Record<string, unknown>
  if (Object.keys(rule).some(key => !ruleKeys.has(key))) invalid()
  const part = rule.part
  if (typeof part !== 'string' || !Object.prototype.hasOwnProperty.call(THEME_PARTS, part)) invalid()
  const variant = rule.variant
  if (variant !== undefined && (typeof variant !== 'string' || !partVariants(part as ThemeStylePart).has(variant))) invalid()
  const states = normalizeStates(rule.states)
  const declarations = normalizeDeclarations(rule.declarations, states !== undefined)
  if ((part === 'titlebar' || part === 'sidebar') && Object.keys(declarations).some(property => !chromePaint.has(property))) invalid()
  return {
    part: part as ThemeStylePart,
    ...(variant !== undefined ? {variant: variant as ThemeStyleVariant} : {}),
    ...(states ? {states} : {}),
    declarations
  }
}

type SurfaceColors = {foreground?: string; background?: string}
function applyColors(colors: SurfaceColors, declarations: Record<string, string>): void {
  for (const [property, value] of Object.entries(declarations)) {
    if (property === 'color') colors.foreground = value
    else if (property === 'background' || property === 'background-color') colors.background = value
  }
}
function assertReadablePair(colors: SurfaceColors): void {
  if (colors.foreground !== undefined && colors.background !== undefined && colors.foreground === colors.background) invalid()
}
function baseKey(part: ThemeStylePart, variant?: string): string {
  return `${part}|${variant ?? ''}`
}
function stateKey(rule: ThemeStyleRule): string {
  return `${rule.part}|${rule.variant ?? ''}|${(rule.states ?? []).join(',')}`
}
function scopedBaseColors(rules: ThemeStyleRule[]): Map<string, SurfaceColors> {
  const generic = new Map<ThemeStylePart, SurfaceColors>()
  const scoped = new Map<string, SurfaceColors>()
  for (const rule of rules) {
    if (rule.states) continue
    if (rule.variant === undefined) {
      const colors = generic.get(rule.part) ?? {}
      applyColors(colors, rule.declarations)
      generic.set(rule.part, colors)
    }
  }
  for (const [part, colors] of generic) {
    scoped.set(baseKey(part), {...colors})
    assertReadablePair(colors)
  }
  for (const rule of rules) {
    if (rule.states || rule.variant === undefined) continue
    const key = baseKey(rule.part, rule.variant)
    const colors = scoped.get(key) ?? {...(generic.get(rule.part) ?? {})}
    applyColors(colors, rule.declarations)
    scoped.set(key, colors)
    assertReadablePair(colors)
  }
  for (const [part, colors] of generic) {
    for (const variant of THEME_PARTS[part]) {
      const key = baseKey(part, variant)
      if (!scoped.has(key)) {
        scoped.set(key, {...colors})
        assertReadablePair(colors)
      }
    }
  }
  return scoped
}
function assertStateReadable(base: Map<string, SurfaceColors>, rule: ThemeStyleRule, stateColors: SurfaceColors): void {
  const inheritedScopes = rule.variant !== undefined ? [base.get(baseKey(rule.part, rule.variant)) ?? {}] : [base.get(baseKey(rule.part)) ?? {}, ...THEME_PARTS[rule.part].map(variant => base.get(baseKey(rule.part, variant)) ?? {})]
  for (const inherited of inheritedScopes) {
    const colors: SurfaceColors = {...inherited, ...stateColors}
    assertReadablePair(colors)
  }
}
function assertReadableRules(rules: ThemeStyleRule[]): void {
  const base = scopedBaseColors(rules)
  // Check each base rule on its own as well: a later rule could override one
  // side of an otherwise hidden foreground/background pair.
  for (const rule of rules) {
    if (rule.states) continue
    const colors: SurfaceColors = {}
    applyColors(colors, rule.declarations)
    assertReadablePair(colors)
  }
  const states = new Map<string, {rule: ThemeStyleRule; colors: SurfaceColors}>()
  for (const rule of rules) {
    if (!rule.states) continue
    const key = stateKey(rule)
    const entry = states.get(key) ?? {rule, colors: {}}
    applyColors(entry.colors, rule.declarations)
    states.set(key, entry)
  }
  for (const {rule, colors} of states.values()) {
    assertReadablePair(colors)
    assertStateReadable(base, rule, colors)
  }
}

/** Validate, normalise and bound the declarative component styles of a theme. */
export function validateThemeStyles(input: unknown): ThemeStyleRule[] {
  if (!Array.isArray(input) || input.length > THEME_STYLE_LIMITS.rules) invalid()
  let declarations = 0
  const rules = input.map(normalizeRule)
  for (const rule of rules) {
    declarations += Object.keys(rule.declarations).length
    if (declarations > THEME_STYLE_LIMITS.declarations) invalid()
  }
  assertReadableRules(rules)
  return rules
}

function selector(rule: ThemeStyleRule): string {
  const base = `:root[data-extension-theme] [data-theme-part="${rule.part}"]` + (rule.variant ? `[data-theme-variant="${rule.variant}"]` : '')
  const states = (rule.states ?? []).map(state => selectors[state]).join('')
  return `${base}${states}:not([data-host-trusted]):not([data-host-trusted] *)`
}

/** Compile validated rules to the scoped stylesheet applied by the host. */
export function renderThemeStyles(rules: ThemeStyleRule[]): string {
  const validated = validateThemeStyles(rules)
  if (!validated.length) return ''
  const body = validated
    .map(rule => {
      const ruleCss = `${selector(rule)}{${Object.entries(rule.declarations)
        .map(([property, value]) => `${property}:${value}`)
        .join(';')}}`
      // Hover feedback is only meaningful on devices whose primary input can hover.
      // Touch presses stay on :active and keyboard focus stays on :focus-visible.
      return rule.states?.includes('hover') ? `@media (hover: hover) and (pointer: fine){${ruleCss}}` : ruleCss
    })
    .join('')
  const motion = ':root[data-extension-theme] [data-theme-part]:not([data-host-trusted]):not([data-host-trusted] *)'
  return body + `@media (prefers-reduced-motion: reduce){${motion}{transition-duration:0.01ms !important;transition-delay:0ms !important;animation-duration:0.01ms !important;}}`
}
