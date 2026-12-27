import {useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEventHandler} from 'react'
import type {LyricLine} from '../../domain/lyrics'
import {lyricDisplayText} from '../../domain/lyricDisplay'
import {bilingualCenteredSlots, floatingCenteredSlots, packFloatingCenteredRows, translatedFloatingLines, type FloatingCenteredRow, type FloatingCenteredSegment, type FloatingCenteredSlot} from '../../domain/lyricTimeline'
import {FloatingLyricMarquee} from './FloatingLyricMarquee'
import {WordLyric} from './WordLyric'

type CenteredLanguage = 'original' | 'translation' | 'bilingual'

function segmentClass(segment: FloatingCenteredSegment) {
  if (segment.active) return 'current'
  return segment.sung ? 'sung' : 'upcoming'
}

// Batch writes before reading geometry so the browser can lay out all sentences at once.
function measureLines(root: HTMLElement, texts: string[], fontSize: number) {
  const probe = document.createElement('div')
  probe.className = 'floating-lyric-line floating-flow-measure'
  probe.setAttribute('aria-hidden', 'true')
  const labels = texts.map(text => {
    const label = document.createElement('span')
    label.textContent = lyricDisplayText(text)
    probe.appendChild(label)
    return label
  })
  root.appendChild(probe)
  try {
    const computedSize = Number.parseFloat(getComputedStyle(probe).fontSize)
    const gap = (Number.isFinite(computedSize) ? computedSize : fontSize) * 0.5
    return {gap, widths: labels.map(label => label.getBoundingClientRect().width)}
  } finally {
    probe.remove()
  }
}

export function FloatingCenteredLines({
  lines,
  timeMs,
  subtitles = false,
  clock,
  fontSize,
  identityPrefix,
  className,
  style,
  language: requestedLanguage = 'original',
  onPointerDown,
  emptyTitle,
  emptyArtist
}: {
  readonly lines: LyricLine[]
  readonly timeMs: number
  readonly subtitles?: boolean
  readonly clock?: () => number
  readonly fontSize: number
  readonly identityPrefix: string
  readonly className: string
  readonly style?: CSSProperties
  readonly language?: CenteredLanguage
  readonly onPointerDown?: PointerEventHandler<HTMLDivElement>
  readonly emptyTitle?: string
  readonly emptyArtist?: string
}) {
  const host = useRef<HTMLDivElement>(null)
  const language: CenteredLanguage = requestedLanguage === 'translation' || requestedLanguage === 'bilingual' ? requestedLanguage : 'original'
  // Translation mode renders the same sentence geometry as the original rows, using
  // translated text with the original line as fallback.
  const displayLines = useMemo(() => (language === 'translation' ? translatedFloatingLines(lines) : lines), [language, lines])
  // Bilingual rows are measured in pairs: every original sentence and its translation.
  const measurementTexts = useMemo(() => (language === 'bilingual' ? [...lines.map(line => line.text), ...lines.map(line => line.translation?.trim() ?? '')] : displayLines.map(line => line.text)), [displayLines, language, lines])
  // IPC recreates the array on every clock update. Only the ordered texts affect
  // geometry. Timing and word highlighting always use the latest frame below.
  const textKey = useMemo(() => JSON.stringify(measurementTexts), [measurementTexts])
  const [packed, setPacked] = useState<{textKey: string; available: number; gap: number; widths: number[]} | null>(null)
  useLayoutEffect(() => {
    const root = host.current
    if (!root) return
    let metrics: ReturnType<typeof measureLines> | undefined
    let width = -1
    const layout = () => {
      const available = root.clientWidth
      if (available === width) return
      width = available
      if (width <= 0) return
      metrics ??= measureLines(root, JSON.parse(textKey) as string[], fontSize)
      setPacked({textKey, available: width, gap: metrics.gap, widths: metrics.widths})
    }
    const refreshFonts = () => {
      width = -1
      metrics = undefined
      layout()
    }
    layout()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(layout)
    observer?.observe(root)
    document.fonts?.addEventListener?.('loadingdone', refreshFonts)
    return () => {
      observer?.disconnect()
      document.fonts?.removeEventListener?.('loadingdone', refreshFonts)
    }
  }, [fontSize, textKey])
  const current = packed?.textKey === textKey ? packed : null
  const rows = useMemo<FloatingCenteredRow[]>(() => {
    if (!current) return []
    if (language === 'bilingual') {
      return lines.map((_, index) => {
        const width = current.widths[index] ?? 0
        return {indices: [index], width, scrolling: width > current.available + 0.01}
      })
    }
    return packFloatingCenteredRows(current.widths, current.available, current.gap)
  }, [current, language, lines])
  const slots = useMemo<[FloatingCenteredSlot, FloatingCenteredSlot]>(() => {
    if (language !== 'bilingual') return floatingCenteredSlots(lines, timeMs, subtitles, rows)
    const pair = bilingualCenteredSlots(lines, timeMs, subtitles).map((slot, slotIndex) => {
      const segment = slot.segments[0]
      if (!segment || !current) return slot
      const width = current.widths[slotIndex === 0 ? segment.index : lines.length + segment.index] ?? 0
      return {...slot, scrolling: width > current.available + 0.01}
    })
    return [pair[0], pair[1]]
  }, [current, language, lines, rows, subtitles, timeMs])
  const segmentLine = (segment: FloatingCenteredSegment) => (language === 'translation' ? (displayLines[segment.index] ?? segment.line) : segment.line)
  const placeholder = (slot: number) => {
    if (lines.length) return '\u00a0'
    if (slot === 0) return emptyTitle || '开始播放，让歌词陪着你'
    return emptyArtist || '\u00a0'
  }
  return (
    <div ref={host} className={className} style={style} onPointerDown={onPointerDown} data-floating-layout="flow">
      {slots.map((slot, slotIndex) => {
        const active = slot.segments.some(segment => segment.active || segment.sung)
        if (!slot.segments.length) {
          return (
            <div key={`empty-${slotIndex}`} data-slot={slotIndex} className="floating-lyric-line upcoming">
              <FloatingLyricMarquee identity={`${identityPrefix}:empty:${slotIndex}`} active={false} timeMs={timeMs}>
                <span>{placeholder(slotIndex)}</span>
              </FloatingLyricMarquee>
            </div>
          )
        }
        if (slot.scrolling && slot.segments.length === 1) {
          const segment = slot.segments[0]
          const line = segmentLine(segment)
          return (
            <div key={`scroll-${slotIndex}-${segment.index}`} data-slot={slotIndex} className={`floating-lyric-line ${segment.active || segment.sung ? 'current' : 'upcoming'}`}>
              <FloatingLyricMarquee identity={`${identityPrefix}:flow:${language}:${segment.index}:${line.timeMs}:${line.text}`} line={line} active={segment.scroll ?? segment.active} timeMs={timeMs} clock={clock} nextTimeMs={lines[segment.index + 1]?.timeMs}>
                <WordLyric line={line} timeMs={timeMs} active={segment.active} clock={segment.active ? clock : undefined} />
              </FloatingLyricMarquee>
            </div>
          )
        }
        return (
          <div key={`flow-${slotIndex}-${slot.segments[0].index}`} data-slot={slotIndex} data-flow-row className={`floating-lyric-line ${active ? 'current' : 'upcoming'}`}>
            {slot.segments.map(segment => {
              const line = segmentLine(segment)
              return (
                <span key={segment.index} className={`floating-flow-segment ${segmentClass(segment)}`}>
                  <WordLyric line={line} timeMs={timeMs} active={segment.active} clock={segment.active ? clock : undefined} />
                </span>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
