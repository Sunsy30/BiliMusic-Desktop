import {VISUAL, parseLayoutPresentation, type LayoutPresentation} from '../../../packages/plugin-sdk/contract.mjs'

export type VisualStyleOverride = {
  readonly node: string
  readonly part: string
  readonly property: string
  readonly value: string
}

const STYLE_PART_SET = new Set<string>(VISUAL.presentation.parts)
const STYLE_PROPERTY_SET = new Set<string>(VISUAL.presentation.properties)
const STYLE_PROPERTY_KINDS = VISUAL.options.styleKinds as Readonly<Record<string, string>>
const PRESENTATION_NODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
const VISUAL_NODE_SEGMENT = /^[a-z][a-z0-9_-]{0,63}$/

function isPresentationNodeId(value: string): boolean {
  if (PRESENTATION_NODE.test(value)) return true
  if (value.length > 128) return false
  const segments = value.split('.')
  return segments.length >= 1 && segments.length <= 3 && segments.every(segment => VISUAL_NODE_SEGMENT.test(segment))
}
const STYLE_VALUE = /^[a-zA-Z0-9 #.,%()+*/-]+$/
const STYLE_FORBIDDEN = /\b(fixed|sticky|revert|inherit|unset|initial)\b/i
const STYLE_TOKEN = /--[a-zA-Z0-9-]+|[a-zA-Z-][a-zA-Z0-9-]* *|[()]/g

function nextStyleTokenDepth(word: string, depth: number): number | undefined {
  if (word === '(') return depth >= 5 ? undefined : depth + 1
  if (word === ')') return depth <= 0 ? undefined : depth - 1
  return depth
}

function knownStyleToken(word: string): boolean {
  const spec = VISUAL.presentation
  return (word.startsWith('--') ? spec.tokens : spec.functions).some(item => item === word)
}

function validStyleTokens(value: string): boolean {
  let depth = 0
  for (const match of value.matchAll(STYLE_TOKEN)) {
    const word = match[0].trim()
    if (word !== '(' && word !== ')' && !word.startsWith('--') && value[match.index + match[0].length] !== '(') continue
    if (word === '(' || word === ')') {
      const next = nextStyleTokenDepth(word, depth)
      if (next === undefined) return false
      depth = next
    } else if (!knownStyleToken(word)) return false
  }
  return depth === 0
}

/** Values must stay inside the presentation declaration language: no
 * selectors, at-rules, escapes, URLs or arbitrary CSS functions. */
export function isSafeVisualStyleValue(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 384 && !value.includes('/*') && STYLE_VALUE.test(value) && !STYLE_FORBIDDEN.test(value) && validStyleTokens(value)
}

export function visualStylePropertyKind(property: string): string | undefined {
  return STYLE_PROPERTY_KINDS[property]
}

export function normalizeVisualStyleOverride(value: unknown): VisualStyleOverride | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  for (const key of Object.keys(raw)) if (key !== 'node' && key !== 'part' && key !== 'property' && key !== 'value') return undefined
  const node = raw.node
  const part = raw.part
  const property = raw.property
  const text = raw.value
  if (typeof node !== 'string' || !isPresentationNodeId(node)) return undefined
  if (typeof part !== 'string' || !STYLE_PART_SET.has(part)) return undefined
  if (typeof property !== 'string' || !STYLE_PROPERTY_SET.has(property)) return undefined
  if (!isSafeVisualStyleValue(text)) return undefined
  return Object.freeze({node, part, property, value: text})
}

export function normalizeVisualStyleOverrides(value: unknown, limit = 128): readonly VisualStyleOverride[] {
  if (!Array.isArray(value) || value.length > limit) return Object.freeze([])
  const result: VisualStyleOverride[] = []
  for (const item of value) {
    const normalized = normalizeVisualStyleOverride(item)
    if (normalized) result.push(normalized)
  }
  return Object.freeze(result)
}

// Only these host-authored parts are addressable. The plugin has no DOM access.
const parts: Readonly<Record<string, string>> = {
  'heading': '.visual-host-title',
  'heading.primary': '.visual-host-title strong',
  'heading.secondary': '.visual-host-title small',
  'control': '.visual-host-control.ui-btn',
  'control.pressed': 'button:active',
  'track': '.presentation-track',
  'track.art': '.presentation-track .presentation-cover',
  'track.meta': '.presentation-track > div:last-child',
  'track.field': '.presentation-track > div > *',
  'track.title': '.presentation-track strong',
  'queue': '.presentation-list',
  'queue.row': '.presentation-list .ui-btn',
  'queue.selected': '.presentation-list .ui-btn[aria-pressed=true]',
  'lyrics': '.lyrics-scroll',
  'lyrics.line': '.lyrics-scroll p',
  'lyrics.current': '.lyrics-scroll p.active',
  'lyrics.currentText': '.lyrics-scroll p.active .lyric-original',
  'lyrics.inactive': '.lyrics-scroll p:not(.active)',
  'lyrics.text': '.lyric-original',
  'lyrics.translation': '.lyric-secondary',
  'lyrics.body': '.lyric-line-body',
  'lyrics.following': '.lyrics-scroll[data-following] p',
  'lyrics.context': '.lyrics-scroll[data-following] p:not(.active):not(:focus-visible)',
  'decoration': '.lyric-stage-decoration',
  'paths': '.lyric-stage-paths',
  'shape': '.lyric-stage-path-line',
  'dial': '.visual-volume-control.visual-turntable',
  'dial.body': '.visual-volume-body',
  'dial.input': '.visual-volume-body .visual-volume-dial',
  'dial.heading': '.visual-volume-heading',
  'dial.center': '.visual-volume-dial-center',
  'dial.ring': '.visual-volume-dial-ring',
  'dial.rim': '.visual-turntable-rim',
  'transport': '.visual-host-transport',
  'playPause': 'button[data-visual-control="playPause"]',
  'queue.icon': '[data-region="player.queue"] svg',
  'queue.label': '[data-region="player.queue"] button::after',
  'select': '.ui-btn.presentation-select',
  'status': '.presentation-title',
  'progress': '.visual-host-progress',
  'progress.track': '.visual-host-progress .chapter-seek',
  'progress.time': '.visual-host-progress small',
  'progress.duration': '.visual-host-progress small:last-child',
  'progress.input': ".visual-host-progress input[type='range']",
  'control.region': '[data-accept="control"]',
  'previous': '[data-visual-control="previous"]',
  'next': '[data-visual-control="next"]',
  'favorite': '[data-visual-control="favorite"]',
  'art': '.visual-cover-display-art',
  'node': '',
  'surface': '',
  'background': '::before'
}
export function presentationBackdrop(presentation?: LayoutPresentation) {
  if (!presentation) return undefined
  return parseLayoutPresentation(presentation).rules.find(rule => rule.part === 'surface' && !rule.node && !rule.minWidth && !rule.maxHeight)?.set.background
}

// Stage word spans reset the platform shadow. Forward only an explicitly
// authored line shadow, keeping it inside this presentation and its media rule.
function wordShadow(target: string, part: string, declared: boolean, nestedExclusion = '') {
  return part === 'lyrics.text' && declared ? target + ' [data-stage-word]' + nestedExclusion + '{text-shadow:inherit}' : ''
}

function appendNestedExclusion(selector: string, nestedExclusion: string) {
  if (!nestedExclusion) return selector
  const pseudo = selector.indexOf('::')
  if (pseudo >= 0) return selector.slice(0, pseudo) + nestedExclusion + selector.slice(pseudo)
  return selector + nestedExclusion
}

// Scope rules to the real host boundary ID instead of repeating :root.
// Repeating the same boundary ID for user overrides raises specificity by one
// ID level so overrides win across different parts on the same instance.
function partTarget(root: string, node: string | undefined, part: string, shape?: string, nestedExclusion = '') {
  const nodeScope = node ? ' [data-layout-id="' + node + '"]' : ''
  const suffix = (parts[part] && part !== 'background' ? ' ' : '') + parts[part] + (shape ? '[data-stage-path="' + shape + '"]' : '')
  const target = root + nodeScope + suffix
  if (!nestedExclusion || part === 'surface' || (!node && part === 'background')) return target
  return appendNestedExclusion(target, nestedExclusion)
}

const SLOT_BOUND_PARTS = new Set(['playPause', 'previous', 'next', 'favorite'])

// Scope slot rules only to swapped positions so unbound and unswapped controls
// keep the exact pre-binding selector specificity on all engines (including Chromium 66).
function slotPartTarget(root: string, node: string | undefined, part: string, suffix = '', nestedExclusion = '') {
  const nodeScope = node ? ' [data-layout-id="' + node + '"]' : ''
  const slot = '[data-visual-slot="' + part + '"]'
  const tail = suffix + nestedExclusion
  return root + nodeScope + ' .visual-button-swapped ' + slot + tail + ',' + root + nodeScope + ' ' + slot + '[data-button-swapped="true"]' + tail
}

function compileSlotPartRule(root: string, node: string | undefined, part: string, entries: readonly (readonly [string, string])[], media?: string, nestedExclusion = '') {
  if (!SLOT_BOUND_PARTS.has(part) || !entries.length) return ''
  const target = slotPartTarget(root, node, part, '', nestedExclusion)
  const wrap = (body: string) => (media ? '@media ' + media + '{' + body + '}' : body)
  if (part === 'favorite') {
    return wrap(target + '{' + entries.map(([k, v]) => k + ':' + v).join(';') + '}')
  }
  const color: string[] = []
  const rest: string[] = []
  for (const [k, v] of entries) {
    if (k === 'color') color.push(k + ':' + v)
    else rest.push(k + ':' + v)
  }
  const lines: string[] = []
  if (rest.length) lines.push(wrap(target + '{' + rest.join(';') + '}'))
  // Keep functional state colors (liked heart / active toggle) following the
  // mounted action while position rules continue to own shape and background.
  if (color.length) lines.push(wrap(slotPartTarget(root, node, part, ':not(.visual-host-liked):not(.visual-host-active)', nestedExclusion) + '{' + color.join(';') + '}'))
  return lines.join('\n')
}

export type CompilePartRulesOptions = {
  readonly depth?: number
  readonly isolateNested?: boolean
}

export function compilePartRules(presentation: LayoutPresentation | undefined, scope: string, overrides: readonly VisualStyleOverride[] = [], options: CompilePartRulesOptions = {}) {
  const parsed = presentation ? parseLayoutPresentation(presentation) : {rules: []}
  const {rules, navigation} = parsed
  const depth = Math.max(0, Math.floor(options.depth ?? 0))
  const nestedExclusion = options.isolateNested ? ':not([data-presentation-isolated~="' + scope + '"])' : ''
  const boundaryId = '#visual-layout-' + scope
  const root = '[data-presentation="' + scope + '"]'
  const baseRoot = boundaryId.repeat(1 + depth * 2) + root
  const overrideRoot = boundaryId.repeat(2 + depth * 2) + root
  const baseSlotRules: string[] = []
  const overrideSlotRules: string[] = []
  const base = rules
    .map(({node, part, shape, set, minWidth, maxHeight}) => {
      if (part === 'surface' && !minWidth && !maxHeight) return set.color ? baseRoot + '{color:' + set.color + '}' : ''
      const target = partTarget(baseRoot, node, part, shape, nestedExclusion)
      const label = part === 'queue.label' && navigation?.label ? 'content:"' + navigation.label + '";' : ''
      const content = part === 'background' ? 'content:"";pointer-events:none;' : label
      const media = [minWidth && '(min-width:' + minWidth + 'px)', maxHeight && '(max-height:' + maxHeight + 'px)'].filter(Boolean).join(' and ')
      const entries = Object.entries(set)
      const slotRule = compileSlotPartRule(baseRoot, node, part, entries, media || undefined, nestedExclusion)
      if (slotRule) baseSlotRules.push(slotRule)
      const body = target + '{' + content + entries.map(([k, v]) => k + ':' + v).join(';') + '}' + wordShadow(target, part, 'text-shadow' in set, nestedExclusion)
      return media ? '@media ' + media + '{' + body + '}' : body
    })
    .join('\n')
  const overrideRules = overrides
    .map(({node, part, property, value}) => {
      // Align with static surface rules: outer .visual-layout-surface paints
      // surface.background so semi-transparent backdrops never double-alpha.
      if (part === 'surface') return property === 'color' ? overrideRoot + '{color:' + value + '}' : ''
      const target = partTarget(overrideRoot, node, part, undefined, nestedExclusion)
      const content = part === 'background' ? 'content:"";pointer-events:none;' : ''
      const slotRule = compileSlotPartRule(overrideRoot, node, part, [[property, value]], undefined, nestedExclusion)
      if (slotRule) overrideSlotRules.push(slotRule)
      return target + '{' + content + property + ':' + value + '}' + wordShadow(target, part, property === 'text-shadow', nestedExclusion)
    })
    .join('\n')
  return [base, overrideRules, baseSlotRules.join('\n'), overrideSlotRules.join('\n')].filter(Boolean).join('\n')
}
