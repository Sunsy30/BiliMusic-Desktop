import {useLayoutEffect, useMemo, useRef} from 'react'
import type {LyricLine} from '../../domain/lyrics'
import type {VisualExtension} from '../visual/rules'
import {createLyricStageModel} from './lyricStage'
import {StageLineContent} from './lyricStageContent'
import {createLyricStageController, lyricStageState, lyricStageTypography, type LyricStageController, type LyricStageResolution} from './lyricStageRuntime'
import {createPluginWindowTimeline, createWindowExtensionResolver} from './pluginWindowStage'

type PluginLyricsStageProps = {
  readonly selection: LyricStageResolution
  readonly extensions: ReadonlyMap<string, VisualExtension & {readonly digest: string}>
  readonly id: string
  readonly title: string
  readonly artist: string
  readonly lines: readonly LyricLine[]
  readonly biasMs: number
  readonly subtitles: boolean
  readonly language: string
  readonly activeIndex: number
  readonly playing: boolean
  readonly getPlaying: () => boolean
  readonly getPositionSeconds: () => number
  readonly getDurationSeconds: () => number
  readonly getRate: () => number
  readonly paintToken: number
  readonly primary: boolean
  readonly onFailure: (revision: number) => void
}

function stageSupplementMode(language: string): 'off' | 'romanization' | 'translation' {
  if (language === 'original') return 'off'
  if (language === 'romanization') return 'romanization'
  return 'translation'
}

export function PluginLyricsStage({selection, extensions, id, title, artist, lines, biasMs, subtitles, language, activeIndex, playing, getPlaying, getPositionSeconds, getDurationSeconds, getRate, paintToken, primary, onFailure}: PluginLyricsStageProps) {
  const root = useRef<HTMLDivElement>(null)
  const decoration = useRef<HTMLDivElement>(null)
  const controllerRef = useRef<LyricStageController | undefined>(undefined)
  const timeline = useMemo(
    () =>
      createPluginWindowTimeline({
        id,
        title,
        artist,
        lines,
        biasMs,
        subtitles,
        getPlaying,
        getRate,
        getPositionSeconds,
        getDurationSeconds
      }),
    [id, title, artist, lines, biasMs, subtitles, getPlaying, getRate, getPositionSeconds, getDurationSeconds]
  )
  const supplementMode = stageSupplementMode(language)
  const model = useMemo(() => createLyricStageModel(timeline, supplementMode, {layout: selection.layout}), [timeline, supplementMode, selection.layout])
  const resolveExtension = useMemo(() => createWindowExtensionResolver(extensions), [extensions])
  const stageActive = selection.effects.length > 0 && !selection.reducedMotion
  useLayoutEffect(() => {
    if (!stageActive) {
      controllerRef.current = undefined
      return
    }
    const lineRoot = root.current
    if (!lineRoot) return
    let controller: LyricStageController
    try {
      controller = createLyricStageController({
        root: lineRoot,
        selection,
        model,
        extensionResolver: resolveExtension,
        decorationRoot: decoration.current,
        reducedMotion: selection.reducedMotion
      })
    } catch {
      onFailure(selection.revision)
      return
    }
    if (!controller.isAvailable) {
      controller.destroy()
      onFailure(selection.revision)
      return
    }
    controllerRef.current = controller
    controller.start()
    return () => {
      if (controllerRef.current === controller) controllerRef.current = undefined
      controller.destroy()
    }
  }, [stageActive, selection, model, resolveExtension, onFailure])
  useLayoutEffect(() => {
    controllerRef.current?.setPlaying(playing)
  }, [playing])
  useLayoutEffect(() => {
    if (!stageActive) return
    controllerRef.current?.paint()
  }, [stageActive, activeIndex, paintToken, selection.revision, model])
  const stageState = lyricStageState(stageActive, selection.reducedMotion)
  const visibleIndices = primary ? visibleStageLines(activeIndex, lines.length) : []
  return (
    <div className={`floating-stage-layer${primary ? ' floating-stage-text' : ' floating-stage-decoration'}`} data-lyric-stage={stageState} data-lyric-layout={selection.layout}>
      <div className="lyric-stage-decoration" ref={decoration} aria-hidden="true" />
      {primary ? (
        <div className="floating-stage" ref={root} data-lyric-stage={stageState} data-lyric-layout={selection.layout}>
          <div className="lyric-scroll-content">
            {visibleIndices.map(index => {
              const stageLine = model.lines[index]
              if (!stageLine) return null
              const active = index === activeIndex
              const pathMode = Boolean(active && selection.layout === 'path' && stageLine.typography === 'path')
              const renderedTypography = lyricStageTypography(stageLine, active, selection.layout)
              return (
                <p key={index} data-lyric-index={index} className={stageLineClass(active, index, activeIndex)}>
                  <span className="lyric-line-body">
                    {supplementMode === 'romanization' && stageLine.line.romanization && (
                      <span className="lyric-secondary lyric-reading" data-stage-translation={index}>
                        {stageLine.line.romanization}
                      </span>
                    )}
                    <span className="lyric-original" data-stage-line={index} data-stage-active={active ? '' : undefined} data-stage-typography={renderedTypography} data-stage-long={stageLine.longLine ? '' : undefined} data-stage-mixed={stageLine.mixed ? '' : undefined}>
                      <StageLineContent line={stageLine} pathMode={pathMode} />
                    </span>
                    {supplementMode === 'translation' && stageLine.line.translation && (
                      <span className="lyric-secondary" data-stage-translation={index}>
                        {stageLine.line.translation}
                      </span>
                    )}
                  </span>
                </p>
              )
            })}
          </div>
        </div>
      ) : (
        <div className="floating-stage-anchor" ref={root} aria-hidden="true" />
      )}
    </div>
  )
}

function visibleStageLines(activeIndex: number, total: number): number[] {
  if (!total) return []
  return [activeIndex >= 0 ? activeIndex : 0]
}

function stageLineClass(active: boolean, index: number, activeIndex: number) {
  if (active) return 'active'
  return index < activeIndex ? 'past' : ''
}
