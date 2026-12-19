import type {CompiledWidget} from '../visual/compiler'

export type TurntableAppearance = {
  readonly accent: string
  readonly accentAlt: string
  readonly face: string
  readonly faceAlt: string
  readonly rim: string
  readonly ink: string
  readonly glow: number
  readonly faceAlpha: number
  readonly rimWidth: number
  readonly ticks: number
  readonly grooves: number
  readonly sparkle: number
  readonly showCover: boolean
  readonly caption: string
  readonly blur: number
}

export type TurntableSparkle = {readonly left: number; readonly top: number; readonly size: number; readonly opacity: number; readonly delay: number}

const DEFAULTS: Readonly<Record<string, string | number | boolean>> = Object.freeze({
  accent: 'var(--cyan)',
  accent_alt: 'var(--cyan)',
  face: 'var(--panel)',
  face_alt: 'var(--panel-raised)',
  rim: 'var(--line)',
  ink: 'var(--ink)',
  glow: 0,
  face_alpha: 1,
  rim_width: 4,
  ticks: 24,
  grooves: 0,
  sparkle: 0,
  show_cover: false,
  caption: '',
  blur: 0
})

const COLOR_PATTERN = /^(?:#[\da-fA-F]{3,8}|var\(--[a-z][\w-]*\))$/
const TEXT_PATTERN = /[^\p{Cc}]/u

type DeclaredParam = NonNullable<ReturnType<CompiledWidget['params']['get']>>

function resolvedOverride(declared: DeclaredParam, override: unknown): unknown {
  let value: unknown = declared.resolved
  if (declared.type === 'number' && typeof override === 'number' && Number.isFinite(override)) {
    value = Math.min(declared.max ?? override, Math.max(declared.min ?? override, override))
  } else if (declared.type === 'boolean' && typeof override === 'boolean') {
    value = override
  } else if ((declared.type === 'color' || declared.type === 'string' || declared.type === 'enum') && typeof override === 'string') {
    value = override
  }
  return value
}

function rawValue(widget: CompiledWidget, overrides: Readonly<Record<string, unknown>> | undefined, id: string): unknown {
  const declared = widget.params.get(id)
  const override = overrides && Object.prototype.hasOwnProperty.call(overrides, id) ? overrides[id] : undefined
  if (declared) return resolvedOverride(declared, override)
  if (override !== undefined) return override
  return DEFAULTS[id]
}

function colorValue(widget: CompiledWidget, overrides: Readonly<Record<string, unknown>> | undefined, id: string): string {
  const value = rawValue(widget, overrides, id)
  if (typeof value === 'string' && COLOR_PATTERN.test(value)) return value
  const fallback = DEFAULTS[id]
  return typeof fallback === 'string' ? fallback : 'var(--cyan)'
}

function numberValue(widget: CompiledWidget, overrides: Readonly<Record<string, unknown>> | undefined, id: string, min: number, max: number, integer = false): number {
  const value = rawValue(widget, overrides, id)
  if (value === undefined) return 0
  const numeric = typeof value === 'number' && Number.isFinite(value) ? value : Number(value)
  if (!Number.isFinite(numeric)) return 0
  const bounded = Math.min(max, Math.max(min, numeric))
  return integer ? Math.round(bounded) : bounded
}

export function turntableAppearance(widget: CompiledWidget, overrides?: Readonly<Record<string, unknown>>): TurntableAppearance {
  const captionRaw = rawValue(widget, overrides, 'caption')
  const caption = typeof captionRaw === 'string' && captionRaw.length <= 32 && TEXT_PATTERN.test(captionRaw) ? captionRaw : ''
  const showCoverRaw = rawValue(widget, overrides, 'show_cover')
  return Object.freeze({
    accent: colorValue(widget, overrides, 'accent'),
    accentAlt: colorValue(widget, overrides, 'accent_alt'),
    face: colorValue(widget, overrides, 'face'),
    faceAlt: colorValue(widget, overrides, 'face_alt'),
    rim: colorValue(widget, overrides, 'rim'),
    ink: colorValue(widget, overrides, 'ink'),
    glow: numberValue(widget, overrides, 'glow', 0, 1),
    faceAlpha: numberValue(widget, overrides, 'face_alpha', 0, 1),
    rimWidth: numberValue(widget, overrides, 'rim_width', 1, 20),
    ticks: numberValue(widget, overrides, 'ticks', 0, 48, true),
    grooves: numberValue(widget, overrides, 'grooves', 0, 1),
    sparkle: numberValue(widget, overrides, 'sparkle', 0, 48, true),
    showCover: showCoverRaw === true,
    caption,
    blur: numberValue(widget, overrides, 'blur', 0, 32)
  })
}

function softColor(value: string, alpha: number): string {
  const match = /^#([\da-fA-F]{3}|[\da-fA-F]{6})$/.exec(value)
  if (!match) return value
  const hex =
    match[1].length === 3
      ? match[1]
          .split('')
          .map(char => char + char)
          .join('')
      : match[1]
  const red = Number.parseInt(hex.slice(0, 2), 16)
  const green = Number.parseInt(hex.slice(2, 4), 16)
  const blue = Number.parseInt(hex.slice(4, 6), 16)
  return `rgba(${red}, ${green}, ${blue}, ${Math.max(0, Math.min(1, alpha))})`
}

export function turntableSkinStyle(appearance: TurntableAppearance): Record<string, string | number> {
  return {
    '--tt-face-soft': softColor(appearance.face, appearance.faceAlpha),
    '--tt-shadow': softColor(appearance.accent, 0.34),
    '--tt-ink-soft': softColor(appearance.ink, 0.68),
    '--tt-rim-soft': softColor(appearance.rim, 0.78),
    '--tt-rim-border': softColor(appearance.rim, 0.86),
    '--tt-accent-soft': softColor(appearance.accent, 0.46),
    '--tt-accent': appearance.accent,
    '--tt-accent-alt': appearance.accentAlt,
    '--tt-face': appearance.face,
    '--tt-face-alt': appearance.faceAlt,
    '--tt-rim': appearance.rim,
    '--tt-ink': appearance.ink,
    '--tt-glow': appearance.glow,
    '--tt-face-alpha': appearance.faceAlpha,
    '--tt-rim-width': `${appearance.rimWidth}px`,
    '--tt-grooves': appearance.grooves,
    '--tt-blur': `${appearance.blur}px`
  }
}

export function turntableSparkles(count: number): TurntableSparkle[] {
  const total = Math.max(0, Math.min(48, Math.round(Number.isFinite(count) ? count : 0)))
  const result: TurntableSparkle[] = []
  let seed = 0x9e3779b9
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000
  }
  for (let index = 0; index < total; index++) {
    const angle = next() * Math.PI * 2
    const radius = 0.56 + next() * 0.42
    result.push({
      left: Math.round((50 + Math.cos(angle) * radius * 50) * 100) / 100,
      top: Math.round((50 + Math.sin(angle) * radius * 50) * 100) / 100,
      size: 1 + Math.round(next() * 2),
      opacity: Math.round((0.25 + next() * 0.65) * 100) / 100,
      delay: Math.round(next() * 2400)
    })
  }
  return result
}
