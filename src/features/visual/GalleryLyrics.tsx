import {useLayoutEffect, useMemo, useRef, type CSSProperties} from 'react'
import {resolveLyricTimeline} from '../lyrics/lyricPresentation'
import {StageLineContent} from '../lyrics/lyricStageContent'
import {createLyricStageModelFor, LyricStageController, lyricStageTypography, resolveLyricStage} from '../lyrics/lyricStageRuntime'
import {AudioFeatureHub} from './audio'
import type {VisualComposition} from './composition'
import type {VisualCatalogListing} from './host'
import type {VisualSelectionSnapshot} from './rules'
import {useVisualPlayback, useVisualPlaybackSelector} from './visualPlayback'
import {useVisualPreviewContext} from './visualPreviewContext'

type SampleLine = {text: string; secondary: string}

function timedLines(lines: readonly SampleLine[], duration: number) {
  const interval = 4000
  return Array.from({length: Math.ceil((duration * 1000) / interval)}, (_, index) => {
    const {text, secondary} = lines[index % lines.length]
    const timeMs = index * interval
    const chars = Array.from(text)
    const step = interval / chars.length
    const words = chars.map((text, i) => ({text, startTimeMs: timeMs + Math.round(i * step), endTimeMs: timeMs + Math.round((i + 1) * step)}))
    return {text, translation: secondary, timeMs, endTimeMs: timeMs + interval, words}
  })
}

// Reuse the player's stage, bindings and word renderer, but supply only
// gallery-local data. Painting explicitly avoids a second animation clock.
export function GalleryLyrics({snapshot, catalog, composition, lines}: Readonly<{snapshot: VisualSelectionSnapshot; catalog?: VisualCatalogListing; composition?: VisualComposition; lines: readonly SampleLine[]}>) {
  const playback = useVisualPlayback()
  const {subscribe, getState} = playback
  const {current, durationSeconds, sessionKey} = playback.state
  const scale = useVisualPreviewContext()?.lyricScale ?? 1
  const root = useRef<HTMLDivElement>(null)
  const stage = useRef<LyricStageController | null>(null)
  const selection = useMemo(() => resolveLyricStage(snapshot), [snapshot])
  const model = useMemo(() => {
    const clockSeconds = () => getState?.().progressSeconds ?? 0
    const timeline = resolveLyricTimeline({
      playback: {
        trackId: current?.id ?? '',
        playbackIdentity: sessionKey ?? '',
        title: current?.title ?? '',
        artist: current?.artist ?? '',
        get status() {
          return getState?.().status === 'playing' ? ('playing' as const) : ('paused' as const)
        },
        get playing() {
          return this.status === 'playing'
        },
        get progressSeconds() {
          return clockSeconds()
        },
        durationSeconds,
        rate: 1,
        clockSeconds
      },
      storedLines: timedLines(lines, durationSeconds),
      storedBiasMs: 0,
      syncedLyrics: true
    })
    return createLyricStageModelFor(selection, timeline, 'translation')
  }, [current, durationSeconds, sessionKey, getState, selection, lines])
  const activeIndex = useVisualPlaybackSelector(state => model.timeline.lineIndexAt(state.progressSeconds))
  useLayoutEffect(() => {
    if (!root.current || !selection.effects.length) return
    const controller = new LyricStageController({
      root: root.current,
      selection,
      model,
      ...(composition ? {composition} : {}),
      extensionResolver: (id, digest) => catalog?.available.find(record => record.plugin === id && (!digest || record.digest === digest))?.extension,
      audioHub: new AudioFeatureHub(),
      mode: 'base'
    })
    stage.current = controller
    const unsubscribe = subscribe?.(() => controller.paint())
    return () => {
      unsubscribe?.()
      controller.destroy()
      stage.current = null
    }
  }, [selection, model, catalog, composition, subscribe])
  // A clock tick may land before React has mounted the incoming line.
  useLayoutEffect(() => {
    stage.current?.paint()
  }, [activeIndex, model, catalog, composition])
  return (
    <div
      ref={root}
      className="lyrics-scroll composition-preview-lyrics"
      data-preview-lyrics="true"
      data-following="true"
      data-lyric-stage={selection.primary ? 'active' : undefined}
      data-lyric-layout={selection.primary ? selection.layout : undefined}
      data-lyric-scale={scale}
      style={{'--preview-lyric-scale': String(scale)} as CSSProperties}
    >
      <div className="lyric-scroll-content">
        {[activeIndex - 1, activeIndex, activeIndex + 1].map(index => {
          const line = model.lines[(index + model.lines.length) % model.lines.length]
          if (!line) return null
          const active = index === activeIndex
          const typography = lyricStageTypography(line, active, selection.layout)
          return (
            <p key={line.index} className={active ? 'active' : undefined} data-lyric-index={line.index}>
              <span className="lyric-line-scale">
                <span className="lyric-line-body">
                  <span className="lyric-original" data-stage-line={active ? line.index : undefined} data-stage-active={active ? '' : undefined} data-stage-typography={selection.primary ? typography : undefined}>
                    {active && selection.primary ? <StageLineContent line={line} pathMode={typography === 'path'} /> : line.text}
                  </span>
                  <span className="lyric-secondary" data-stage-translation={line.index}>
                    {line.supplementText}
                  </span>
                </span>
              </span>
            </p>
          )
        })}
      </div>
    </div>
  )
}
