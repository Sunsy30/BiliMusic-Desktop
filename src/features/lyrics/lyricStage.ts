/* eslint-disable sonarjs/cognitive-complexity, sonarjs/no-nested-conditional -- The pure stage model keeps bounded layout and timing branches in one testable module. */
import {lyricAt} from '../../domain/lyricTimeline'
import {lyricDisplayText} from '../../domain/lyricDisplay'
import {wordsMatchLyricLine, type LyricSupplement} from '../../domain/lrc'
import type {LyricLine, LyricWord} from '../../domain/lyrics'
import type {ResolvedLyricTimeline} from './lyricPresentation'

export const LYRIC_STAGE_MAX_COLUMN_GRAPHEMES = 16
export const LYRIC_STAGE_MAX_COLUMNS = 3
export const LYRIC_STAGE_MAX_PATH_GRAPHEMES = 8
export const LYRIC_STAGE_TRANSLATION_STAGGER = 0.14
const LYRIC_STAGE_FALLBACK_LINE_MS = 3000

export type LyricStageLayoutMode = 'horizontal' | 'vertical' | 'path'
export type LyricStageTypography = 'horizontal' | 'vertical' | 'path'
export type LyricStageWordTiming = 'word' | 'line'

export type LyricStageCluster = {readonly text: string; readonly index: number}
export type LyricStageWord = {
  readonly text: string
  readonly index: number
  readonly startMs: number
  readonly endMs: number
  readonly clusters: readonly LyricStageCluster[]
}

export type LyricStageLine = {
  readonly index: number
  readonly line: LyricLine
  readonly text: string
  readonly clusters: readonly LyricStageCluster[]
  readonly words: readonly LyricStageWord[] | null
  readonly supplementText: string
  readonly startMs: number
  readonly endMs: number
  readonly typography: LyricStageTypography
  readonly mixed: boolean
  readonly longLine: boolean
}

export type LyricStageTypographyPlan = {
  readonly requested: LyricStageLayoutMode
  readonly typography: LyricStageTypography
  readonly vertical: boolean
  readonly mixed: boolean
  readonly longLine: boolean
  readonly fallback: 'none' | 'horizontal'
  readonly graphemes: readonly string[]
  readonly columns: readonly (readonly string[])[]
}

export type LyricStageModel = {
  readonly timeline: ResolvedLyricTimeline
  readonly supplementMode: LyricSupplement | 'off'
  readonly layout: LyricStageLayoutMode
  readonly lines: readonly LyricStageLine[]
  readonly maxColumnGraphemes: number
  readonly maxColumns: number
}

export type LyricStageWordFrame = {
  readonly index: number
  readonly text: string
  readonly startMs: number
  readonly endMs: number
  readonly progress: number
  readonly clusters: readonly LyricStageCluster[]
}

export type LyricStageFrame = {
  readonly timeMs: number
  readonly activeIndex: number
  readonly timed: boolean
  readonly lineProgress: number
  readonly wordTiming: LyricStageWordTiming
  readonly wordIndex: number
  readonly wordProgress: number
  readonly translationProgress: number
  readonly songProgress: number
  readonly positionMs: number
  readonly playing: boolean
  readonly paused: boolean
  readonly buffering: boolean
  readonly rate: number
  readonly words: readonly LyricStageWordFrame[]
  readonly inputs: Readonly<Record<string, number>>
}

export type LyricStagePathGlyph = {
  readonly text: string
  readonly index: number
  readonly offset: number
  readonly x: number
  readonly y: number
  readonly angle: number
  readonly progress: number
}

export type LyricStagePathSampler = (offset: number) => {readonly x: number; readonly y: number; readonly angle: number}

export type LyricStagePlaybackDescriptor = {
  readonly status: string
  readonly playing: boolean
  readonly paused: boolean
  readonly buffering: boolean
  readonly rate: number
  readonly positionSeconds: number
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function ratioAt(timeMs: number, startMs: number, endMs: number): number {
  if (!Number.isFinite(timeMs) || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0
  if (endMs <= startMs) return timeMs >= startMs ? 1 : 0
  return clamp01((timeMs - startMs) / (endMs - startMs))
}

function inRange(codePoint: string, ranges: readonly (readonly [number, number])[]): boolean {
  const code = codePoint.codePointAt(0)
  if (code === undefined) return false
  return ranges.some(([start, end]) => code >= start && code <= end)
}

function isCombining(codePoint: string): boolean {
  return inRange(codePoint, [
    [0x0300, 0x036f],
    [0x1ab0, 0x1aff],
    [0x1dc0, 0x1dff],
    [0x20d0, 0x20ff],
    [0xfe20, 0xfe2f]
  ])
}

function isVariationSelector(codePoint: string): boolean {
  return inRange(codePoint, [
    [0xfe00, 0xfe0f],
    [0xe0100, 0xe01ef]
  ])
}

function isEmojiModifier(codePoint: string): boolean {
  return inRange(codePoint, [[0x1f3fb, 0x1f3ff]])
}

function isRegionalIndicator(codePoint: string): boolean {
  return inRange(codePoint, [[0x1f1e6, 0x1f1ff]])
}

function isTag(codePoint: string): boolean {
  return inRange(codePoint, [[0xe0020, 0xe007f]])
}

function isExtend(codePoint: string): boolean {
  return isCombining(codePoint) || isVariationSelector(codePoint) || isEmojiModifier(codePoint) || isTag(codePoint) || codePoint === '\u20e3'
}

function fallbackGraphemes(text: string): string[] {
  const result: string[] = []
  let current = ''
  let joinNext = false
  let regionalCount = 0
  for (const codePoint of Array.from(text)) {
    if (!current) {
      current = codePoint
      regionalCount = isRegionalIndicator(codePoint) ? 1 : 0
      continue
    }
    if (codePoint === '\u200d') {
      current += codePoint
      joinNext = true
      continue
    }
    if (joinNext) {
      current += codePoint
      joinNext = false
      continue
    }
    if (isExtend(codePoint)) {
      current += codePoint
      continue
    }
    if (isRegionalIndicator(codePoint) && regionalCount === 1) {
      current += codePoint
      regionalCount = 0
      continue
    }
    if (codePoint === '\n' && current === '\r') {
      current += codePoint
      continue
    }
    result.push(current)
    current = codePoint
    regionalCount = isRegionalIndicator(codePoint) ? 1 : 0
  }
  if (current) result.push(current)
  return result
}

/** Split display text into user-perceived characters without touching UTF-16 halves. */
export function graphemeClusters(text: string): LyricStageCluster[] {
  const value = String(text ?? '')
  if (!value) return []
  let segments: string[] | undefined
  const Segmenter = (Intl as unknown as {Segmenter?: new (locales?: string | string[], options?: {granularity?: string}) => {segment(input: string): Iterable<{segment: string}>}}).Segmenter
  if (typeof Segmenter === 'function') {
    try {
      const segmenter = new Segmenter(undefined, {granularity: 'grapheme'})
      segments = Array.from(segmenter.segment(value), entry => entry.segment)
    } catch {
      segments = undefined
    }
  }
  const list = segments ?? fallbackGraphemes(value)
  return list.map((segment, index) => Object.freeze({text: segment, index}))
}

function isCjk(codePoint: string): boolean {
  return inRange(codePoint, [
    [0x2e80, 0x9fff],
    [0xf900, 0xfaff],
    [0xfb00, 0xfb4f],
    [0xac00, 0xd7af]
  ])
}

function isLatinLike(codePoint: string): boolean {
  return inRange(codePoint, [
    [0x30, 0x39],
    [0x41, 0x5a],
    [0x61, 0x7a],
    [0xc0, 0x24f],
    [0x1e00, 0x1eff]
  ])
}

function chunkColumns(graphemes: readonly string[], maxColumnChars: number): string[][] {
  const size = Math.max(1, Math.floor(maxColumnChars))
  const columns: string[][] = []
  for (let index = 0; index < graphemes.length; index += size) columns.push(graphemes.slice(index, index + size))
  return columns
}

export function planLyricTypography(text: string, options: {readonly requested?: LyricStageLayoutMode; readonly maxColumnGraphemes?: number; readonly maxColumns?: number} = {}): LyricStageTypographyPlan {
  const requested = options.requested ?? 'horizontal'
  const maxColumnGraphemes = Math.max(1, Math.floor(options.maxColumnGraphemes ?? LYRIC_STAGE_MAX_COLUMN_GRAPHEMES))
  const maxColumns = Math.max(1, Math.floor(options.maxColumns ?? LYRIC_STAGE_MAX_COLUMNS))
  const graphemes = graphemeClusters(lyricDisplayText(text)).map(cluster => cluster.text)
  let cjk = 0
  let latin = 0
  for (const grapheme of graphemes) {
    for (const codePoint of Array.from(grapheme)) {
      if (isCjk(codePoint)) cjk++
      else if (isLatinLike(codePoint)) latin++
    }
  }
  const mixed = cjk > 0 && latin > 0
  const longLine = graphemes.length > maxColumnGraphemes * maxColumns || (requested === 'path' && graphemes.length > LYRIC_STAGE_MAX_PATH_GRAPHEMES)
  const vertical = requested === 'vertical' && cjk > 0
  let typography: LyricStageTypography
  if (requested === 'horizontal') typography = 'horizontal'
  else if (requested === 'path' && !longLine && graphemes.length <= LYRIC_STAGE_MAX_PATH_GRAPHEMES) typography = 'path'
  else if (vertical && !longLine) typography = 'vertical'
  else typography = 'horizontal'
  const fallback = requested !== 'horizontal' && typography === 'horizontal' ? 'horizontal' : 'none'
  const columns = typography === 'vertical' || typography === 'path' ? chunkColumns(graphemes, maxColumnGraphemes) : graphemes.length ? [graphemes] : []
  return Object.freeze({
    requested,
    typography,
    vertical: typography === 'vertical',
    mixed,
    longLine,
    fallback,
    graphemes: Object.freeze(graphemes),
    columns: Object.freeze(columns.map(column => Object.freeze(column)))
  })
}

function lineEndMs(lines: readonly LyricLine[], index: number): number {
  const line = lines[index]
  const next = (lines[index + 1] as LyricLine | undefined)?.timeMs
  const lastWordEnd = line.words?.at(-1)?.endTimeMs
  const explicit = line.endTimeMs !== undefined && Number.isFinite(line.endTimeMs) ? line.endTimeMs : lastWordEnd !== undefined && Number.isFinite(lastWordEnd) ? lastWordEnd : undefined
  const start = line.timeMs
  if (next !== undefined && Number.isFinite(next) && next > start) {
    if (explicit !== undefined && explicit > start) return Math.min(explicit, next)
    return next
  }
  if (explicit !== undefined) return Math.max(start, explicit)
  return start + LYRIC_STAGE_FALLBACK_LINE_MS
}

function validWords(line: LyricLine): line is LyricLine & {words: LyricWord[]} {
  return Boolean(line.words?.length && wordsMatchLyricLine(line.words, line.timeMs, line.text))
}

function lineWords(line: LyricLine): LyricStageWord[] | null {
  if (!validWords(line)) return null
  return line.words.map((word, index) => {
    const text = lyricDisplayText(word.text)
    return Object.freeze({
      text,
      index,
      startMs: word.startTimeMs,
      endMs: word.endTimeMs,
      clusters: Object.freeze(graphemeClusters(text))
    })
  })
}

function supplementField(mode: LyricSupplement | 'off'): 'translation' | 'romanization' | undefined {
  return mode === 'translation' || mode === 'romanization' ? mode : undefined
}

export function createLyricStageModel(timeline: ResolvedLyricTimeline, supplementMode: LyricSupplement | 'off' = 'off', options: {readonly layout?: LyricStageLayoutMode; readonly maxColumnGraphemes?: number; readonly maxColumns?: number} = {}): LyricStageModel {
  const layout = options.layout ?? 'horizontal'
  const maxColumnGraphemes = Math.max(1, Math.floor(options.maxColumnGraphemes ?? LYRIC_STAGE_MAX_COLUMN_GRAPHEMES))
  const maxColumns = Math.max(1, Math.floor(options.maxColumns ?? LYRIC_STAGE_MAX_COLUMNS))
  const field = supplementField(supplementMode)
  const lines = timeline.lines.map((line, index) => {
    const text = lyricDisplayText(line.text)
    const plan = planLyricTypography(text, {requested: layout, maxColumnGraphemes, maxColumns})
    return Object.freeze({
      index,
      line,
      text,
      clusters: Object.freeze(graphemeClusters(text)),
      words: lineWords(line),
      supplementText: field ? line[field] || '' : '',
      startMs: line.timeMs,
      endMs: lineEndMs(timeline.lines, index),
      typography: plan.typography,
      mixed: plan.mixed,
      longLine: plan.longLine
    })
  })
  return Object.freeze({timeline, supplementMode, layout, lines: Object.freeze(lines), maxColumnGraphemes, maxColumns})
}

export function describeLyricStagePlayback(timeline: ResolvedLyricTimeline): LyricStagePlaybackDescriptor {
  const playback = timeline.playback
  const status = playback.status
  const playing = status === 'playing' && playback.playing
  const buffering = status === 'buffering' || status === 'resolving'
  const paused = !playing && !buffering
  const positionSeconds = playing ? playback.clockSeconds() : playback.progressSeconds
  return Object.freeze({
    status,
    playing,
    paused,
    buffering,
    rate: Number.isFinite(playback.rate) && playback.rate > 0 ? playback.rate : 1,
    positionSeconds: Number.isFinite(positionSeconds) ? Math.max(0, positionSeconds) : 0
  })
}

export function sampleLyricLineProgress(line: LyricStageLine, timeMs: number): number {
  return ratioAt(timeMs, line.startMs, line.endMs)
}

export function sampleLyricBlockProgress(model: LyricStageModel, timeMs?: number): LyricStageFrame {
  const timeline = model.timeline
  const playback = describeLyricStagePlayback(timeline)
  const explicitTime = typeof timeMs === 'number' && Number.isFinite(timeMs)
  const lyricTimeMs = explicitTime ? timeMs : timeline.timeMsAt(playback.playing ? playback.positionSeconds : undefined)
  const activeIndex = timeline.timed ? lyricAt(timeline.lines, lyricTimeMs, timeline.holdUntilNext) : -1
  const activeLine = activeIndex >= 0 ? model.lines[activeIndex] : undefined
  const lineProgress = activeLine ? sampleLyricLineProgress(activeLine, lyricTimeMs) : 0
  const translationProgress = clamp01((lineProgress - LYRIC_STAGE_TRANSLATION_STAGGER) / (1 - LYRIC_STAGE_TRANSLATION_STAGGER))
  let wordTiming: LyricStageWordTiming = 'line'
  let words: LyricStageWordFrame[] = []
  let wordIndex = -1
  let wordProgress = lineProgress
  if (activeLine?.words?.length) {
    wordTiming = 'word'
    words = activeLine.words.map(word => {
      const progress = ratioAt(lyricTimeMs, word.startMs, word.endMs)
      return Object.freeze({
        index: word.index,
        text: word.text,
        startMs: word.startMs,
        endMs: word.endMs,
        progress,
        clusters: word.clusters
      })
    })
    for (let index = words.length - 1; index >= 0; index--) {
      if (lyricTimeMs >= words[index].startMs) {
        wordIndex = index
        break
      }
    }
    if (wordIndex < 0) wordIndex = 0
    wordProgress = words[wordIndex]?.progress ?? lineProgress
  }
  const duration = timeline.playback.durationSeconds
  const effectivePositionSeconds = explicitTime ? Math.max(0, (lyricTimeMs + timeline.biasMs) / 1000) : playback.positionSeconds
  const songProgress = Number.isFinite(duration) && duration > 0 ? clamp01(effectivePositionSeconds / duration) : 0
  const positionMs = effectivePositionSeconds * 1000
  const inputs = Object.freeze({
    'lyrics.line': lineProgress,
    'lyrics.word': wordTiming === 'word' ? wordProgress : lineProgress,
    'lyrics.translation': translationProgress,
    'lyrics.clock': lyricTimeMs,
    'player.progress': songProgress,
    'player.clock': positionMs,
    'host.clock': positionMs,
    'control.value': songProgress,
    'control.press': 0,
    'theme.mode': 0,
    'audio.bands': 0,
    'audio.energy': 0,
    'audio.peak': 0
  })
  return Object.freeze({
    timeMs: lyricTimeMs,
    activeIndex,
    timed: timeline.timed,
    lineProgress,
    wordTiming,
    wordIndex,
    wordProgress,
    translationProgress,
    songProgress,
    positionMs,
    playing: playback.playing,
    paused: playback.paused,
    buffering: playback.buffering,
    rate: playback.rate,
    words: Object.freeze(words),
    inputs
  })
}

export function stageDriverProgress(driver: string, frame: LyricStageFrame): number {
  switch (driver) {
    case 'lyrics.line':
      return frame.lineProgress
    case 'lyrics.word':
      return frame.wordTiming === 'word' ? frame.wordProgress : frame.lineProgress
    case 'lyrics.translation':
      return frame.translationProgress
    case 'lyrics.clock':
      return frame.lineProgress
    case 'player.progress':
    case 'player.surface':
    case 'player.clock':
    case 'host.clock':
    case 'control.value':
      return frame.songProgress
    case 'list.visibility':
      return frame.activeIndex >= 0 ? 1 : 0
    case 'audio.bands':
    case 'audio.energy':
    case 'audio.peak': {
      const value = frame.inputs[driver]
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    }
    default:
      return frame.songProgress
  }
}

export function layoutClustersOnPath(clusters: readonly LyricStageCluster[], sampleAt: LyricStagePathSampler, options: {readonly start?: number; readonly end?: number} = {}): LyricStagePathGlyph[] {
  if (!clusters.length) return []
  const start = clamp01(options.start ?? 0.08)
  const end = Math.max(start, clamp01(options.end ?? 0.92))
  const span = end - start
  return clusters.map((cluster, position) => {
    const offset = clusters.length === 1 ? (start + end) / 2 : start + (span * position) / (clusters.length - 1)
    let point: {x: number; y: number; angle: number}
    try {
      point = sampleAt(offset)
    } catch {
      point = {x: 0, y: 0, angle: 0}
    }
    const x = Number.isFinite(point.x) ? point.x : 0
    const y = Number.isFinite(point.y) ? point.y : 0
    const angle = Number.isFinite(point.angle) ? point.angle : 0
    return Object.freeze({
      text: cluster.text,
      index: cluster.index,
      offset,
      x,
      y,
      angle,
      progress: span <= 0 ? 0 : clamp01((offset - start) / span)
    })
  })
}
