import {floatingReceiver, type LyricPacket} from './floatingTransport'
import {useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode} from 'react'
import {invoke} from '@tauri-apps/api/core'
import {emitTo} from '@tauri-apps/api/event'
import {listen} from '../../shared/documentEvents'
import {getCurrentWindow} from '@tauri-apps/api/window'
import {LockKeyhole, LockKeyholeOpen, Move, Languages, Palette, Pause, Play, SkipBack, SkipForward, X, Minus, Plus} from '../../shared/icons'
import type {FloatingFrame} from '../../services/floatingLyrics'
import {applyFloatingPreferencesSnapshot, floatingLanguages, resolveFloatingBackgroundTone, useFloatingPreferences, type FloatingBackgroundTone, type FloatingPreferences} from '../../services/floatingLyricsPreferences'
import {FloatingLyricsColors} from './FloatingLyricsColors'
import {createLyricClock} from './lyricClock'
import {lyricAt, effectiveFloatingLanguage, floatingDisplaySlots, hasLyricTranslation} from '../../domain/lyricTimeline'
import {WordLyric} from './WordLyric'
import {FloatingLyricMarquee} from './FloatingLyricMarquee'
import {FloatingCenteredLines} from './FloatingCenteredLines'
import {PluginLyricsStage} from './PluginLyricsStage'
import {buildWindowStage, validateWindowClock, validateWindowStagePayload, type PluginWindowStagePayload} from './pluginWindowStage'
import {FloatingLyricsLayoutView} from './FloatingLyricsLayoutView'
import {buildFloatingWindowBuiltin, detectFloatingWindowPlatform, floatingLayoutDeclaresRole, floatingLayoutRendersRole, isFloatingBuiltinLayout, isFloatingLayoutCompact, type FloatingLyricsLayout, type FloatingWindowVisualContext} from './floatingLyricsLayout'
import {useViewportWidth} from '../visual/layoutViewHooks'
import {VISUAL_COMPOSITION_STORAGE_KEY} from '../visual/compositionModel'
import {readVisualStateFromStorage, VISUAL_LEGACY_COMPOSITION_STORAGE_KEY, VISUAL_LEGACY_INTENTS_STORAGE_KEY, VISUAL_STATE_STORAGE_KEY, type VisualState} from '../visual/storage'

const FLOATING_VISUAL_STORAGE_KEYS = new Set<string>([VISUAL_STATE_STORAGE_KEY, VISUAL_LEGACY_INTENTS_STORAGE_KEY, VISUAL_LEGACY_COMPOSITION_STORAGE_KEY, VISUAL_COMPOSITION_STORAGE_KEY])

function readFloatingWindowVisualState(): VisualState {
  try {
    return readVisualStateFromStorage(typeof localStorage === 'undefined' ? undefined : localStorage).state
  } catch {
    return readVisualStateFromStorage(undefined).state
  }
}

function useFloatingWindowVisualState(refreshToken?: unknown): VisualState {
  const [snapshot, setSnapshot] = useState(() => ({token: refreshToken, state: readFloatingWindowVisualState()}))
  let state = snapshot.state
  if (!Object.is(snapshot.token, refreshToken)) {
    state = readFloatingWindowVisualState()
    setSnapshot({token: refreshToken, state})
  }
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key != null && !FLOATING_VISUAL_STORAGE_KEYS.has(event.key)) return
      setSnapshot(previous => ({token: previous.token, state: readFloatingWindowVisualState()}))
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])
  return state
}

function useLyricWindowStream(channel: string, snapshotCommand: string, pluginWindow: boolean, onReceive: (value: FloatingFrame) => void) {
  const [frame, setFrame] = useState<FloatingFrame | null>(null),
    [, setLineTick] = useState(0)
  const [timeMs, setTimeMs] = useState(0)
  const current = useRef<FloatingFrame | null>(null),
    clock = useRef(createLyricClock())
  const lyricClock = useCallback(() => clock.current.position(performance.now()) * 1000 - (current.current?.biasMs || 0), [])
  useEffect(() => {
    document.documentElement.dataset.window = 'lyrics'
    if (pluginWindow) document.documentElement.dataset.pluginWindow = 'plugin-lyrics'
    document.getElementById('app-bootstrap')?.remove()
    let alive = true,
      tick = 0,
      index = -2
    const receive = floatingReceiver((value, clockOnly) => {
      if (!alive || value?.id == null) return
      clock.current.update(
        {
          id: value.id || channel,
          revision: (value as LyricPacket).contentVersion,
          position: value.position,
          playing: value.playing,
          rate: value.rate,
          capturedAt: value.capturedAt
        },
        performance.now(),
        Date.now()
      )
      const changed = !clockOnly || value.playing !== current.current?.playing || value.rate !== current.current?.rate
      current.current = value
      if (changed) setFrame(value)
      setTimeMs(lyricClock())
      if (!clockOnly) onReceive(value)
    })
    let snapshot: Promise<LyricPacket> | undefined
    const recover = () =>
      (snapshot ??= invoke<LyricPacket>(snapshotCommand).finally(() => {
        snapshot = undefined
      }))
    const listener = listen<LyricPacket>(channel, event => {
      if (alive) receive(event.payload, recover)
    })
    void listener
      .then(() => (current.current ? null : recover()))
      .then(value => receive(value))
      .catch(() => undefined)
    const animate = () => {
      const now = lyricClock()
      const next = lyricAt(current.current?.lines || [], now, !current.current?.subtitles)
      if (next !== index) {
        index = next
        setTimeMs(now)
        setLineTick(value => value + 1)
      }
      tick = requestAnimationFrame(animate)
    }
    tick = requestAnimationFrame(animate)
    return () => {
      alive = false
      cancelAnimationFrame(tick)
      void listener.then(stop => stop())
    }
  }, [channel, lyricClock, onReceive, pluginWindow, snapshotCommand])
  return {frame, timeMs, lyricClock}
}

export function FloatingLyricsWindow() {
  const {fontSize, locked, activeColor, inactiveColor, alignment, language, background, backgroundTone, backgroundOpacity, update} = useFloatingPreferences()
  const receiveFrame = useCallback((value: FloatingFrame) => {
    document.documentElement.dataset.theme = value.theme
    if (value.fontSize !== undefined && value.locked !== undefined)
      applyFloatingPreferencesSnapshot({
        fontSize: value.fontSize,
        locked: value.locked,
        ...(value.activeColor !== undefined ? {activeColor: value.activeColor} : {}),
        ...(value.inactiveColor !== undefined ? {inactiveColor: value.inactiveColor} : {}),
        ...(value.alignment !== undefined ? {alignment: value.alignment} : {}),
        ...(value.language !== undefined ? {language: value.language} : {}),
        ...(value.background !== undefined ? {background: value.background} : {}),
        ...(value.backgroundTone !== undefined ? {backgroundTone: value.backgroundTone} : {}),
        ...(value.backgroundOpacity !== undefined ? {backgroundOpacity: value.backgroundOpacity} : {})
      })
  }, [])
  const {frame, timeMs, lyricClock} = useLyricWindowStream('floating-lyrics-frame', 'floating_lyrics_snapshot', false, receiveFrame)
  return (
    <FloatingLyricsSurface
      externalUnlock
      frame={frame}
      timeMs={timeMs}
      clock={lyricClock}
      fontSize={fontSize}
      locked={locked}
      activeColor={activeColor}
      inactiveColor={inactiveColor}
      alignment={alignment}
      language={language}
      background={background}
      backgroundTone={backgroundTone}
      backgroundOpacity={backgroundOpacity}
      update={value => {
        update(value)
        const {fontSize, locked, activeColor, inactiveColor, alignment, language, background, backgroundTone, backgroundOpacity} = useFloatingPreferences.getState()
        void emitTo('main', 'floating-lyrics-preferences', {fontSize, locked, activeColor, inactiveColor, alignment, language, background, backgroundTone, backgroundOpacity})
      }}
      control={action => void invoke('floating_lyrics_control', {action})}
      onDrag={() => void getCurrentWindow().startDragging()}
      onClose={() => void invoke('floating_lyrics_enable', {enabled: false})}
    />
  )
}
type PluginWindowSnapshot = FloatingFrame & {readonly stage?: unknown; readonly clock?: unknown}

function usePluginWindowStream(onFrame: (value: FloatingFrame) => void) {
  const [frame, setFrame] = useState<FloatingFrame | null>(null)
  const [stage, setStage] = useState<PluginWindowStagePayload | null>(null)
  const [timeMs, setTimeMs] = useState(0)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [playing, setPlaying] = useState(false)
  const [paintToken, setPaintToken] = useState(0)
  const current = useRef<FloatingFrame | null>(null)
  const hostClock = useRef<ReturnType<typeof validateWindowClock>>(null)
  const lyricClock = useRef(createLyricClock())
  const playback = useRef({playing: false, rate: 1, durationSeconds: 0})
  const latestClockSequence = useRef(-1)
  const appliedHostClock = useRef<ReturnType<typeof validateWindowClock>>(null)
  const getPositionSeconds = useCallback(() => Math.max(0, lyricClock.current.position(performance.now())), [])
  const getDurationSeconds = useCallback(() => playback.current.durationSeconds, [])
  const getRate = useCallback(() => playback.current.rate, [])
  const getPlaying = useCallback(() => playback.current.playing, [])
  useEffect(() => {
    document.documentElement.dataset.window = 'lyrics'
    document.documentElement.dataset.pluginWindow = 'plugin-lyrics'
    document.getElementById('app-bootstrap')?.remove()
    let alive = true,
      seenStage = false,
      seenClock = false,
      tick = 0,
      index = -2,
      stageRevision = -1
    const readTime = () => Math.max(0, lyricClock.current.position(performance.now())) * 1000 - (current.current?.biasMs || 0)
    const applyClock = (immediate: boolean) => {
      const nextFrame = current.current,
        nextHost = hostClock.current
      if (nextHost && nextFrame && nextHost.id === nextFrame.id) {
        if (appliedHostClock.current === nextHost) return
        appliedHostClock.current = nextHost
        playback.current = {playing: nextHost.playing, rate: nextHost.rate, durationSeconds: nextHost.durationSeconds}
        lyricClock.current.update(
          {
            id: `${nextHost.id}:${nextHost.session}`,
            position: nextHost.position,
            playing: nextHost.playing,
            rate: nextHost.rate,
            capturedAt: nextHost.capturedAt
          },
          performance.now(),
          Date.now()
        )
      } else if (nextFrame) {
        appliedHostClock.current = null
        const rate = Number.isFinite(nextFrame.rate) && nextFrame.rate > 0 ? nextFrame.rate : 1
        playback.current = {playing: Boolean(nextFrame.playing), rate, durationSeconds: nextHost?.id === nextFrame.id ? nextHost.durationSeconds : 0}
        lyricClock.current.update(
          {
            id: nextFrame.id || 'plugin-window',
            position: nextFrame.position,
            playing: Boolean(nextFrame.playing),
            rate,
            ...(nextFrame.revision === undefined ? {} : {revision: nextFrame.revision})
          },
          performance.now(),
          Date.now()
        )
      } else return
      setPlaying(playback.current.playing)
      if (immediate) {
        const now = readTime()
        setTimeMs(now)
        setActiveIndex(lyricAt(current.current?.lines || [], now, !current.current?.subtitles))
        setPaintToken(value => value + 1)
      }
    }
    const receiveFrame = floatingReceiver(value => {
      if (!alive || value?.id == null) return
      current.current = value
      setFrame(value)
      onFrame(value)
      applyClock(false)
      const now = readTime()
      setTimeMs(now)
      setActiveIndex(lyricAt(value.lines || [], now, !value.subtitles))
      setPaintToken(item => item + 1)
    })
    const receiveStage = (value: unknown) => {
      if (!alive) return
      if (value == null) {
        stageRevision = -1
        setStage(null)
        return
      }
      const parsed = validateWindowStagePayload(value)
      if (parsed && parsed.revision >= stageRevision) {
        stageRevision = parsed.revision
        setStage(parsed)
      }
    }
    const receiveClock = (value: unknown) => {
      if (!alive) return
      const next = validateWindowClock(value)
      if (!next || next.sequence <= latestClockSequence.current) return
      latestClockSequence.current = next.sequence
      hostClock.current = next
      applyClock(true)
    }
    let snapshot: Promise<PluginWindowSnapshot> | undefined
    const recover = () =>
      (snapshot ??= invoke<PluginWindowSnapshot>('plugin_window_snapshot').finally(() => {
        snapshot = undefined
      }))
    const listeners = [
      listen<LyricPacket>('plugin-window-frame', event => {
        if (alive) receiveFrame(event.payload, recover)
      }),
      listen<unknown>('plugin-window-stage', event => {
        seenStage = true
        receiveStage(event.payload)
      }),
      listen<unknown>('plugin-window-clock', event => {
        seenClock = true
        receiveClock(event.payload)
      })
    ]
    void Promise.all(listeners)
      .then(recover)
      .then(value => {
        if (!alive || !value || value.id == null) return
        receiveFrame(value)
        if (!seenStage && 'stage' in value) receiveStage(value.stage)
        if (!seenClock && 'clock' in value) receiveClock(value.clock)
        return undefined
      })
      .catch(() => undefined)
    const animate = () => {
      const now = readTime()
      const next = lyricAt(current.current?.lines || [], now, !current.current?.subtitles)
      if (next !== index) {
        index = next
        setTimeMs(now)
        setActiveIndex(next)
        setPaintToken(value => value + 1)
      }
      tick = requestAnimationFrame(animate)
    }
    tick = requestAnimationFrame(animate)
    return () => {
      alive = false
      cancelAnimationFrame(tick)
      for (const pending of listeners) void pending.then(stop => stop()).catch(() => undefined)
    }
  }, [onFrame])
  return {frame, stage, timeMs, activeIndex, playing, paintToken, getPlaying, getPositionSeconds, getDurationSeconds, getRate}
}

export function PluginLyricsWindow() {
  const receiveFrame = useCallback((value: FloatingFrame) => {
    if (value.theme === 'light' || value.theme === 'dark') document.documentElement.dataset.theme = value.theme
  }, [])
  const {frame, stage, timeMs, activeIndex, playing, paintToken, getPlaying, getPositionSeconds, getDurationSeconds, getRate} = usePluginWindowStream(receiveFrame)
  const builtStage = useMemo(() => buildWindowStage(stage), [stage])
  const [failedRevision, setFailedRevision] = useState<number | undefined>(undefined)
  const onStageFailure = useCallback((revision: number) => setFailedRevision(revision), [])
  const selection = builtStage && builtStage.selection.effects.length > 0 && !builtStage.selection.reducedMotion && failedRevision !== builtStage.selection.revision ? builtStage.selection : undefined
  const renderStage = (stageLanguage: string) =>
    selection && builtStage && frame ? (
      <PluginLyricsStage
        selection={selection}
        extensions={builtStage.extensions}
        id={frame.id}
        title={frame.title}
        artist={frame.artist}
        lines={frame.lines || []}
        biasMs={frame.biasMs || 0}
        subtitles={Boolean(frame.subtitles)}
        language={stageLanguage}
        activeIndex={activeIndex}
        playing={playing}
        getPlaying={getPlaying}
        getPositionSeconds={getPositionSeconds}
        getDurationSeconds={getDurationSeconds}
        getRate={getRate}
        paintToken={paintToken}
        primary={Boolean(selection.primary)}
        onFailure={onStageFailure}
      />
    ) : null
  const stageLanguage = frame ? effectiveFloatingLanguage(frame.lines || [], frame.language || 'original') : 'original'
  const stageContent = renderStage(stageLanguage)
  const originalStageContent = renderStage('original')
  return (
    <FloatingLyricsSurface
      pluginWindow
      externalUnlock
      layout={builtStage?.layout}
      layoutParams={stage?.params}
      visualContext={stage ? {platform: stage.platform, device: stage.device} : undefined}
      visualStateToken={stage}
      stage={selection ? {state: 'active', layout: selection.layout, overlay: !selection.primary, content: stageContent, originalContent: originalStageContent} : undefined}
      frame={frame}
      timeMs={timeMs}
      fontSize={frame?.fontSize ?? 28}
      locked={false}
      activeColor={frame?.activeColor}
      inactiveColor={frame?.inactiveColor}
      alignment={frame?.alignment}
      language={frame?.language}
      background={frame?.background}
      backgroundTone={frame?.backgroundTone}
      backgroundOpacity={frame?.backgroundOpacity}
      update={() => undefined}
      control={() => undefined}
      onDrag={() => void getCurrentWindow().startDragging()}
      onClose={() => void invoke('plugin_window_close').catch(() => undefined)}
    />
  )
}
type FloatingLineSlots = ReturnType<typeof floatingDisplaySlots>

function floatingLineContent(line: FloatingLineSlots[number]['line'], active: boolean, slot: number, lines: FloatingFrame['lines'], frame: FloatingFrame | null, timeMs: number, clock?: () => number): ReactNode {
  if (line) return <WordLyric line={line} timeMs={timeMs} active={active} clock={active ? clock : undefined} />
  if (lines.length) return <span>{'\u00a0'}</span>
  if (slot === 0) return <span>{frame?.title || '开始播放，让歌词陪着你'}</span>
  return <span>{frame?.artist || '\u00a0'}</span>
}

function renderFloatingLines({
  frame,
  lines,
  renderSlots,
  alignment,
  displayLanguage,
  timeMs,
  clock,
  fontSize,
  dragStart,
  compact
}: {
  readonly frame: FloatingFrame | null
  readonly lines: FloatingFrame['lines']
  readonly renderSlots: FloatingLineSlots
  readonly alignment: string
  readonly displayLanguage: string
  readonly timeMs: number
  readonly clock?: () => number
  readonly fontSize: number
  readonly dragStart: (event: ReactPointerEvent) => void
  readonly compact?: boolean
}): ReactNode {
  if (alignment === 'center' && displayLanguage !== 'romanization' && !compact) {
    const centeredLanguage = displayLanguage === 'translation' || displayLanguage === 'bilingual' ? displayLanguage : 'original'
    return (
      <FloatingCenteredLines
        lines={lines}
        timeMs={timeMs}
        subtitles={Boolean(frame?.subtitles)}
        clock={clock}
        fontSize={fontSize}
        identityPrefix={`${frame?.id ?? 'none'}`}
        language={centeredLanguage}
        className="floating-lyric-lines"
        emptyTitle={frame?.title || '开始播放，让歌词陪着你'}
        emptyArtist={frame?.artist || '\u00a0'}
        onPointerDown={dragStart}
      />
    )
  }
  return (
    <div className="floating-lyric-lines" data-reading={displayLanguage === 'romanization' || undefined} onPointerDown={dragStart}>
      {renderSlots.map(({line, index, active}, slot) => (
        <div key={slot} data-slot={slot} className={`floating-lyric-line ${active ? 'current' : 'upcoming'}`}>
          <FloatingLyricMarquee
            identity={`${frame?.id}:${index}:${line?.timeMs}:${line?.text}`}
            line={line}
            active={active || (displayLanguage === 'bilingual' && slot === 1 && Boolean(renderSlots[0]?.active)) || (displayLanguage === 'romanization' && Boolean(renderSlots[1]?.active))}
            timeMs={timeMs}
            clock={clock}
            centerSlot={alignment === 'center' && displayLanguage !== 'romanization' ? slot : undefined}
            nextTimeMs={lines[index + 1]?.timeMs}
          >
            {floatingLineContent(line, active, slot, lines, frame, timeMs, clock)}
          </FloatingLyricMarquee>
        </div>
      ))}
    </div>
  )
}

type FloatingLineOptions = {
  readonly frame: FloatingFrame | null
  readonly lines: FloatingFrame['lines']
  readonly alignment: string
  readonly displayLanguage: string
  readonly timeMs: number
  readonly clock?: () => number
  readonly fontSize: number
  readonly dragStart: (event: ReactPointerEvent) => void
  readonly compact?: boolean
}

function activeFloatingTranslation(lines: FloatingFrame['lines'], timeMs: number, subtitles: boolean): string | undefined {
  const index = lyricAt(lines, timeMs, !subtitles)
  const line = index >= 0 ? lines[index] : lines[0]
  return line?.translation?.trim()
}

function singleFloatingSlot(slots: FloatingLineSlots): FloatingLineSlots {
  if (slots.length <= 1) return slots
  const active = slots.find(slot => slot.active)
  if (active) return [active]
  const current = slots.find(slot => slot.line)
  return current ? [current] : [slots[0]]
}

function layoutSurfaceState(layout: FloatingLyricsLayout | undefined, viewportWidth: number, displayLanguage: string, slots: FloatingLineSlots, originalSlots: FloatingLineSlots) {
  const builtinLayout = isFloatingBuiltinLayout(layout)
  const compactLayout = Boolean(layout && !builtinLayout && isFloatingLayoutCompact(viewportWidth))
  const layoutHasTranslation = Boolean(layout && floatingLayoutRendersRole(layout, 'translation', viewportWidth))
  let compactSlots = slots
  if (compactLayout) compactSlots = displayLanguage === 'romanization' || (displayLanguage === 'bilingual' && !layoutHasTranslation) ? slots : singleFloatingSlot(slots)
  const compactOriginalSlots = compactLayout ? singleFloatingSlot(originalSlots) : originalSlots
  const layoutTitleVisible = Boolean(layout && floatingLayoutRendersRole(layout, 'title', viewportWidth))
  const layoutTitleDeclared = Boolean(layout && floatingLayoutDeclaresRole(layout, 'title', viewportWidth))
  const showDragTitle = !layout || builtinLayout || (!compactLayout && !layoutTitleVisible && !layoutTitleDeclared)
  return {compactLayout, compactSlots, compactOriginalSlots, showDragTitle}
}

function resolveFloatingOriginalLyrics(input: {
  readonly displayLanguage: string
  readonly stage: {readonly overlay: boolean; readonly content: ReactNode; readonly originalContent?: ReactNode} | undefined
  readonly defaultLyrics: ReactNode
  readonly lineOptions: FloatingLineOptions
  readonly compactOriginalSlots: FloatingLineSlots
}): ReactNode {
  if (input.displayLanguage === 'romanization') return input.defaultLyrics
  if (input.stage && !input.stage.overlay) return input.stage.originalContent ?? input.defaultLyrics
  return renderFloatingLines({...input.lineOptions, displayLanguage: 'original', renderSlots: input.compactOriginalSlots})
}

function floatingSurfaceContent({
  layout,
  layoutParams,
  stage,
  defaultLyrics,
  originalLyrics,
  frame,
  activeTranslation,
  dragStart,
  lineOptions,
  slots
}: {
  readonly layout?: FloatingLyricsLayout
  readonly layoutParams?: Readonly<Record<string, unknown>>
  readonly stage?: {readonly overlay: boolean; readonly content: ReactNode}
  readonly defaultLyrics: ReactNode
  readonly originalLyrics: ReactNode
  readonly frame: FloatingFrame | null
  readonly activeTranslation?: string
  readonly dragStart: (event: ReactPointerEvent) => void
  readonly lineOptions: FloatingLineOptions
  readonly slots: FloatingLineSlots
}): ReactNode {
  if (layout) {
    const view = (
      <FloatingLyricsLayoutView layout={layout} title={frame?.title || '开始播放，让歌词陪着你'} artist={frame?.artist || ''} lyrics={defaultLyrics} originalLyrics={originalLyrics} translation={activeTranslation} decoration={stage?.overlay ? stage.content : undefined} params={layoutParams} onPointerDown={dragStart} />
    )
    // The legacy two-line window renders a stage overlay beside the lyric rows.
    // Keep that overlay behaviour without adding a decoration region to the
    // built-in default template; author layouts still place it via their tree.
    if (isFloatingBuiltinLayout(layout) && stage?.overlay) {
      return (
        <>
          {stage.content}
          {view}
        </>
      )
    }
    return view
  }
  if (stage && !stage.overlay) {
    return (
      <div className="floating-lyric-lines floating-stage-body" onPointerDown={dragStart}>
        {stage.content}
      </div>
    )
  }
  return (
    <>
      {stage?.content}
      {renderFloatingLines({...lineOptions, renderSlots: slots})}
    </>
  )
}

export function FloatingLyricsSurface({
  frame,
  timeMs,
  clock,
  stage,
  layout,
  layoutParams,
  visualContext,
  visualStateToken,
  fontSize,
  locked,
  activeColor = '#b4f3e9',
  inactiveColor = '#91a6b5',
  alignment = 'edges',
  language = 'original',
  background = false,
  backgroundTone = 'auto',
  backgroundOpacity = 60,
  externalUnlock = false,
  pluginWindow = false,
  update,
  control,
  onDrag,
  onClose
}: {
  readonly frame: FloatingFrame | null
  readonly timeMs: number
  readonly clock?: () => number
  readonly stage?: {readonly state: 'active' | 'reduced'; readonly layout: string; readonly overlay: boolean; readonly content: ReactNode; readonly originalContent?: ReactNode}
  readonly layout?: FloatingLyricsLayout
  readonly layoutParams?: Readonly<Record<string, unknown>>
  readonly visualContext?: FloatingWindowVisualContext
  readonly visualStateToken?: unknown
  readonly fontSize: number
  readonly locked: boolean
  readonly activeColor?: string
  readonly inactiveColor?: string
  readonly alignment?: FloatingPreferences['alignment']
  readonly language?: FloatingPreferences['language']
  readonly background?: boolean
  readonly backgroundTone?: FloatingBackgroundTone
  readonly backgroundOpacity?: number
  readonly externalUnlock?: boolean
  readonly pluginWindow?: boolean
  readonly update: (value: Partial<FloatingPreferences>) => void
  readonly control: (action: string) => void
  readonly onDrag: () => void
  readonly onClose: () => void
}) {
  const viewportWidth = useViewportWidth()
  const visualState = useFloatingWindowVisualState(visualStateToken)
  const layoutPlatform = visualContext?.platform ?? detectFloatingWindowPlatform()
  const layoutDevice = visualContext?.device
  const trustedLayout = useMemo(() => buildFloatingWindowBuiltin(visualState.intents, visualState.composition, {platform: layoutPlatform, ...(layoutDevice ? {device: layoutDevice} : {})}), [layoutDevice, layoutPlatform, visualState.composition, visualState.intents])
  const effectiveLayout = useMemo(() => layout ?? trustedLayout.layout, [layout, trustedLayout.layout])
  const effectiveLayoutParams = layout ? layoutParams : (layoutParams ?? trustedLayout.params)
  const [colorsOpen, setColorsOpen] = useState(false)
  const dragStart = (event: ReactPointerEvent) => {
    if (!locked && (event.button === 0 || event.button == null)) onDrag()
  }
  const lines = frame?.lines || [],
    displayLanguage = effectiveFloatingLanguage(lines, language),
    slots = floatingDisplaySlots(lines, timeMs, Boolean(frame?.subtitles), displayLanguage),
    originalSlots = displayLanguage === 'original' ? slots : floatingDisplaySlots(lines, timeMs, Boolean(frame?.subtitles), 'original')
  const {compactLayout, compactSlots, compactOriginalSlots, showDragTitle} = layoutSurfaceState(effectiveLayout, viewportWidth, displayLanguage, slots, originalSlots)
  const resolvedBackgroundTone = background ? resolveFloatingBackgroundTone(activeColor, inactiveColor, backgroundTone) : undefined
  const hasTranslation = hasLyricTranslation(lines)
  const hasReading = lines.some(line => Boolean(line.romanization?.trim()))
  const choices = floatingLanguages.filter(item => item.id === 'original' || (item.id === 'romanization' ? hasReading : hasTranslation))
  const mode = choices.findIndex(item => item.id === displayLanguage)
  const activeTranslation = activeFloatingTranslation(lines, timeMs, Boolean(frame?.subtitles))
  const lyricFrame = effectiveLayout && frame && !isFloatingBuiltinLayout(effectiveLayout) ? {...frame, title: '', artist: ''} : frame
  const lineOptions = {frame: lyricFrame, lines, alignment, displayLanguage, timeMs, clock, fontSize, dragStart, compact: compactLayout}
  const defaultLyrics = stage && !stage.overlay ? stage.content : renderFloatingLines({...lineOptions, renderSlots: compactSlots})
  const originalLyrics = resolveFloatingOriginalLyrics({displayLanguage, stage, defaultLyrics, lineOptions, compactOriginalSlots})
  const mainContent = floatingSurfaceContent({layout: effectiveLayout, layoutParams: effectiveLayoutParams, stage, defaultLyrics, originalLyrics, frame, activeTranslation, dragStart, lineOptions, slots})
  return (
    <section
      className="floating-lyrics-window"
      data-locked={locked}
      data-colors-open={colorsOpen && !locked}
      data-plugin-window={pluginWindow || undefined}
      data-background={background || undefined}
      data-background-tone={resolvedBackgroundTone}
      data-floating-layout-surface={effectiveLayout?.reference}
      data-lyric-stage={stage?.state}
      data-lyric-layout={stage?.layout}
      aria-label={pluginWindow ? '独立歌词窗口' : '双行悬浮歌词'}
      style={
        {
          '--floating-font-size': `${fontSize}px`,
          '--floating-active': activeColor,
          '--floating-inactive': inactiveColor,
          '--floating-background-opacity': String(Math.min(85, Math.max(20, backgroundOpacity)) / 100)
        } as CSSProperties
      }
    >
      <header className="floating-controls">
        <span
          className="floating-drag"
          title={showDragTitle ? undefined : '拖动歌词窗口'}
          onPointerDown={event => {
            if (!locked && (event.button === 0 || event.button == null)) onDrag()
          }}
        >
          <Move size={14} />
          {showDragTitle ? <span>{frame?.title || 'BiliMusic'}</span> : null}
        </span>
        {!pluginWindow && (
          <button
            aria-label="锁定悬浮歌词"
            title="锁定位置，悬停可解锁"
            onClick={() => {
              setColorsOpen(false)
              update({locked: true})
            }}
          >
            <LockKeyhole size={15} />
          </button>
        )}
        <button aria-label={pluginWindow ? '关闭歌词窗口' : '关闭悬浮歌词'} onClick={onClose}>
          <X size={17} />
        </button>
      </header>
      {locked && !externalUnlock && !pluginWindow && (
        <button className="floating-unlock" aria-label="解锁悬浮歌词" onClick={() => update({locked: false})}>
          <LockKeyholeOpen size={15} />
          <span>解锁</span>
        </button>
      )}
      {mainContent}
      {!pluginWindow && (
        <footer className="floating-controls">
          <button aria-label="上一首" onClick={() => control('previous')}>
            <SkipBack size={15} />
          </button>
          <button aria-label={frame?.playing ? '暂停' : '播放'} onClick={() => control('toggle')}>
            {frame?.playing ? <Pause size={16} /> : <Play size={16} />}
          </button>
          <button aria-label="下一首" onClick={() => control('next')}>
            <SkipForward size={15} />
          </button>
          <span className="floating-tool-divider" />
          <button aria-label="歌词颜色" aria-expanded={colorsOpen} onClick={() => setColorsOpen(!colorsOpen)}>
            <Palette size={16} />
          </button>
          {(hasTranslation || hasReading) && (
            <button type="button" className="floating-lyric-language" title={`悬浮歌词 · ${choices[mode].label}`} aria-label={`悬浮歌词显示${choices[mode].label}，点击切换`} onClick={() => update({language: choices[(mode + 1) % choices.length].id})}>
              <Languages size={16} />
              <span>{choices[mode].label}</span>
            </button>
          )}
          <span className="floating-font-controls">
            <button aria-label="减小歌词字号" disabled={fontSize <= 18} onClick={() => update({fontSize: fontSize - 2})}>
              <Minus size={14} />
            </button>
            <output aria-label="歌词字号">{fontSize}</output>
            <button aria-label="增大歌词字号" disabled={fontSize >= 48} onClick={() => update({fontSize: fontSize + 2})}>
              <Plus size={14} />
            </button>
          </span>
        </footer>
      )}
      {!pluginWindow && colorsOpen && !locked && (
        <div className="floating-colors-popover" role="group" aria-label="桌面歌词颜色">
          <header>
            <span>歌词颜色</span>
            <button aria-label="关闭颜色设置" onClick={() => setColorsOpen(false)}>
              <X size={14} />
            </button>
          </header>
          <FloatingLyricsColors activeColor={activeColor} inactiveColor={inactiveColor} update={update} />
        </div>
      )}
    </section>
  )
}
