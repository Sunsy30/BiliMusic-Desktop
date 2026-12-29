import {isLocalTrackId} from '../../domain/track'
import type {ReactElement, ReactNode} from 'react'
import {Artwork} from '../../shared/Artwork'
import {Heart, ListMusic, ListOrdered, Pause, Play, Repeat1, Repeat2, Shuffle, SkipBack, SkipForward, Volume2, Captions, ChevronDown} from '../../shared/icons'
import {formatDuration} from '../../shared/time'
import {RangeControl} from '../../shared/RangeControl'
import {useVisualPlayback, useVisualPlaybackSelector, type VisualPlaybackController, type VisualPlaybackRepeatMode, type VisualPlaybackTrack} from '../visual/visualPlayback'
import {getHostControlSpec, normalizeHostControlParams, resolveHostControlAvailability, type HostControlId, type HostControlParams, type HostControlSpec, type VisualHostCallbacks} from '../visual/controlRegistry'
import type {PlaybackChapter} from '../../domain/playbackChapters'
import {PlaybackProgressBar} from './PlayerProgress'

export type {VisualHostCallbacks} from '../visual/controlRegistry'

type ControlThemeVariant = 'ghost' | 'plain' | 'playback'

type HostControlProps = {
  readonly control: string
  readonly callbacks: VisualHostCallbacks
  readonly compact: boolean
  readonly params?: unknown
  readonly guard?: () => boolean
  readonly authorized?: boolean
  readonly chapters?: readonly PlaybackChapter[]
  readonly progressEndControl?: ReactNode
  readonly statusPrefix?: ReactNode
  readonly mountId?: string
  readonly slotControl?: string
  readonly primarySlot?: boolean
  readonly plainSlot?: boolean
  readonly themeVariant?: ControlThemeVariant
  readonly inert?: boolean
}

type CurrentTrack = VisualPlaybackTrack | null

function safeGuard(guard: (() => boolean) | undefined): boolean {
  if (!guard) return true
  try {
    return guard()
  } catch {
    return false
  }
}

function activeStatus(status: string): boolean {
  return status === 'playing' || status === 'buffering' || status === 'resolving'
}

function parameterLabel(spec: HostControlSpec | undefined, params: HostControlParams, fallback: string): string {
  const value = params.label
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

function IconButton({
  className,
  focus,
  label,
  title,
  disabled,
  pressed,
  busy,
  onClick,
  mountId,
  control,
  slotControl,
  themeVariant = 'ghost',
  inert = false,
  children
}: Readonly<{
  className: string
  focus?: string
  label: string
  title?: string
  disabled?: boolean
  pressed?: boolean
  busy?: boolean
  onClick: () => void
  mountId?: string
  control?: string
  slotControl?: string
  themeVariant?: ControlThemeVariant
  inert?: boolean
  children: ReactNode
}>) {
  if (inert) {
    return (
      <span className={className} data-theme-part="button" data-theme-variant={themeVariant} data-visual-mount={mountId} data-visual-control={control} data-visual-binding={control} data-visual-slot={slotControl} aria-hidden="true">
        {children}
      </span>
    )
  }
  return (
    <button
      type="button"
      className={className}
      data-theme-part="button"
      data-theme-variant={themeVariant}
      data-visual-mount={mountId}
      data-visual-control={control}
      data-visual-binding={control}
      data-visual-slot={slotControl}
      data-focus={focus}
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed}
      aria-busy={busy || undefined}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

function playLabel(spec: HostControlSpec, active: boolean, params: Readonly<Record<string, string | number | boolean>>): string {
  if (spec.id === 'play') return parameterLabel(spec, params, '播放')
  if (spec.id === 'pause') return parameterLabel(spec, params, '暂停')
  return parameterLabel(spec, params, active ? '暂停' : '播放')
}

function showsPause(spec: HostControlSpec, active: boolean): boolean {
  return spec.id === 'pause' || ((spec.id === 'playPause' || spec.kind === 'toggle') && active)
}

function modeDescriptor(shuffled: boolean, repeat: VisualPlaybackRepeatMode) {
  if (shuffled) return {label: '随机播放', Icon: Shuffle}
  if (repeat === 'one') return {label: '单曲循环', Icon: Repeat1}
  if (repeat === 'all') return {label: '列表循环', Icon: Repeat2}
  return {label: '顺序播放', Icon: ListOrdered}
}

function CoverControl({current, mountId}: Readonly<{current: CurrentTrack; mountId?: string}>) {
  return (
    <span className="visual-host-cover" data-theme-part="cover-frame" data-visual-mount={mountId} data-visual-control="cover" data-visual-binding="cover" aria-hidden="true">
      <Artwork src={current?.coverUrl} adaptAspect />
    </span>
  )
}

function TitleControl({current, mountId, statusPrefix}: Readonly<{current: CurrentTrack; mountId?: string; statusPrefix?: ReactNode}>) {
  return (
    <span className="visual-host-title" data-visual-mount={mountId} data-visual-control="title" data-visual-binding="title">
      <strong>{current?.title || '尚未播放'}</strong>
      <small>
        {statusPrefix}
        {current ? current.artist || '歌手未知' : '选择歌曲，开始聆听'}
      </small>
    </span>
  )
}

function SimpleDisplay({control, duration, rate, mountId}: Readonly<{control: 'duration' | 'speed'; duration: number; rate: number; mountId?: string}>) {
  if (control === 'duration')
    return (
      <span className="visual-host-duration" data-visual-mount={mountId} data-visual-control="duration" data-visual-binding="duration">
        {formatDuration(duration)}
      </span>
    )
  return (
    <span className="visual-host-speed" data-visual-mount={mountId} data-visual-control="speed" data-visual-binding="speed" aria-label={`播放速度 ${rate}x`}>
      {rate}x
    </span>
  )
}

export type VisualHostProgressProps = {
  readonly compact?: boolean
  readonly chapters?: readonly PlaybackChapter[]
  readonly endControl?: ReactNode
  readonly statusPrefix?: ReactNode
  readonly params?: unknown
  readonly guard?: () => boolean
  readonly authorized?: boolean
  readonly mountId?: string
}

export function VisualHostProgress({compact = false, chapters, endControl, statusPrefix, params, guard, authorized, mountId}: VisualHostProgressProps) {
  const playback = useVisualPlayback()
  const position = useVisualPlaybackSelector(state => state.progressSeconds)
  const duration = useVisualPlaybackSelector(state => state.durationSeconds)
  const id = useVisualPlaybackSelector(state => state.current?.id)
  const sessionKey = useVisualPlaybackSelector(state => state.sessionKey ?? state.current?.id)
  const spec = getHostControlSpec('seek')
  const normalized = normalizeHostControlParams('seek', params)
  const label = parameterLabel(spec, normalized, '播放进度')
  const readState = () => playback.getState?.() ?? playback.state
  const onSeek = (seconds: number) => {
    if (authorized === false) return
    if (guard && !safeGuard(guard)) return
    const latest = readState()
    if (latest.durationSeconds <= 0) return
    const availability = resolveHostControlAvailability(spec, {preview: playback.preview, state: {current: latest.current, status: latest.status, durationSeconds: latest.durationSeconds}, callbacks: {}, authorized: true, params})
    if (!availability.available) return
    playback.actions.seek(seconds)
  }
  const getSessionKey = () => {
    const latest = readState()
    return latest.sessionKey ?? latest.current?.id
  }
  return (
    <PlaybackProgressBar
      className="visual-host-progress"
      compact={compact}
      position={position}
      duration={duration}
      trackId={id}
      sessionKey={sessionKey}
      getSessionKey={getSessionKey}
      onSeek={onSeek}
      // Keep the progress.track styling hook even without live chapters.
      chapters={chapters ?? (playback.preview ? [] : undefined)}
      endControl={endControl}
      statusPrefix={statusPrefix}
      ariaLabel={label}
      focus={spec?.focus}
      disabled={authorized === false}
      mountId={mountId}
      controlId="seek"
    />
  )
}

export type VisualHostVolumeProps = {
  readonly compact?: boolean
  readonly params?: unknown
  readonly guard?: () => boolean
  readonly authorized?: boolean
  readonly mountId?: string
}

export function VisualHostVolume({compact = false, params, guard, authorized, mountId}: VisualHostVolumeProps) {
  const playback = useVisualPlayback()
  const volume = useVisualPlaybackSelector(state => state.volume)
  const spec = getHostControlSpec('volume')
  const normalized = normalizeHostControlParams('volume', params)
  const label = parameterLabel(spec, normalized, '音量')
  const percent = Math.round(Math.max(0, Math.min(1, volume)) * 100)
  const volumeClass = compact ? 'visual-host-volume visual-host-volume-compact' : 'visual-host-volume'
  return (
    <div className={volumeClass} data-visual-mount={mountId} data-visual-control="volume" data-visual-binding="volume">
      <Volume2 size={16} aria-hidden="true" />
      <RangeControl
        data-focus={spec?.focus}
        aria-label={label}
        min={0}
        max={1}
        step={0.01}
        value={volume}
        disabled={authorized === false}
        onChange={event => {
          if (guard && !safeGuard(guard)) return
          playback.actions.setVolume(Number(event.target.value))
        }}
      />
      <small>{percent}%</small>
    </div>
  )
}

function runIfAvailable(spec: HostControlSpec, playback: VisualPlaybackController, callbacks: VisualHostCallbacks, params: HostControlParams, guard: (() => boolean) | undefined, action: () => void) {
  if (!safeGuard(guard)) return
  const availability = resolveHostControlAvailability(spec, {
    preview: playback.preview,
    state: {current: playback.state.current, status: playback.state.status, durationSeconds: playback.state.durationSeconds},
    callbacks,
    authorized: true,
    params
  })
  if (!availability.available) return
  action()
}

type ControlRenderContext = {
  readonly statusPrefix?: ReactNode
  readonly spec: HostControlSpec
  readonly playback: VisualPlaybackController
  readonly callbacks: VisualHostCallbacks
  readonly params: HostControlParams
  readonly className: string
  readonly active: boolean
  readonly current: CurrentTrack
  readonly disabled: boolean
  readonly focus: string
  readonly run: (action: () => void) => void
  readonly mountId?: string
  readonly slotControl?: string
  readonly primarySlot?: boolean
  readonly themeVariant: ControlThemeVariant
  readonly inert: boolean
}

type ControlRenderer = (context: ControlRenderContext) => ReactElement

function renderPlay(context: ControlRenderContext) {
  const {spec, playback, params, className, active, disabled, focus, run, mountId, slotControl, primarySlot, themeVariant, inert} = context
  const label = playLabel(spec, active, params)
  const playClassName = primarySlot === false || className.includes('visual-host-play') || className.includes('visual-host-control-plain') ? className : `${className} visual-host-play`
  return (
    <IconButton
      className={playClassName}
      focus={focus}
      mountId={mountId}
      control={spec.id}
      slotControl={slotControl}
      themeVariant={themeVariant}
      inert={inert}
      label={label}
      disabled={disabled}
      onClick={() =>
        run(() => {
          if (spec.id === 'play' && active) return
          if (spec.id === 'pause' && !active) return
          playback.actions.toggle()
        })
      }
    >
      {showsPause(spec, active) ? <Pause size={20} fill="currentColor" aria-hidden="true" /> : <Play size={20} fill="currentColor" aria-hidden="true" />}
    </IconButton>
  )
}

function renderStep(context: ControlRenderContext) {
  const {spec, playback, params, className, disabled, focus, run, mountId, slotControl, themeVariant, inert} = context
  return (
    <IconButton
      className={className}
      focus={focus}
      mountId={mountId}
      control={spec.id}
      slotControl={slotControl}
      themeVariant={themeVariant}
      inert={inert}
      label={parameterLabel(spec, params, spec.purpose)}
      disabled={disabled}
      onClick={() =>
        run(() => {
          if (spec.id === 'previous') playback.actions.previous()
          else playback.actions.next()
        })
      }
    >
      {spec.id === 'previous' ? <SkipBack size={18} fill="currentColor" aria-hidden="true" /> : <SkipForward size={18} fill="currentColor" aria-hidden="true" />}
    </IconButton>
  )
}

function renderFavorite(context: ControlRenderContext) {
  const {spec, playback, callbacks, params, className, current, disabled, focus, run, mountId, slotControl, themeVariant, inert} = context
  const liked = Boolean(current?.liked)
  return (
    <IconButton
      className={`${className}${liked ? ' visual-host-liked' : ''}`}
      focus={focus}
      mountId={mountId}
      control={spec.id}
      slotControl={slotControl}
      themeVariant={themeVariant}
      inert={inert}
      label={parameterLabel(spec, params, liked ? '取消喜欢' : '喜欢当前歌曲')}
      title={parameterLabel(spec, params, liked ? '取消喜欢' : '喜欢')}
      pressed={liked}
      busy={callbacks.favoritePending}
      disabled={disabled}
      onClick={() => run(() => playback.actions.toggleFavorite())}
    >
      <Heart size={18} fill={liked ? 'currentColor' : 'none'} aria-hidden="true" />
    </IconButton>
  )
}

function renderQueue(context: ControlRenderContext) {
  const {spec, playback, params, className, disabled, focus, run, mountId, slotControl, themeVariant, inert} = context
  return (
    <IconButton
      className={`${className}${playback.state.queueOpen ? ' visual-host-active' : ''}`}
      focus={focus}
      mountId={mountId}
      control={spec.id}
      slotControl={slotControl}
      themeVariant={themeVariant}
      inert={inert}
      label={parameterLabel(spec, params, spec.purpose)}
      disabled={disabled}
      onClick={() => run(() => playback.actions.toggleQueue())}
    >
      <ListMusic size={18} aria-hidden="true" />
    </IconButton>
  )
}

function renderLyrics(context: ControlRenderContext) {
  const {spec, callbacks, params, className, disabled, focus, run, mountId, slotControl, themeVariant, inert} = context
  return (
    <IconButton
      className={`${className}${callbacks.displayMode === 'lyrics' ? ' visual-host-active' : ''}`}
      focus={focus}
      mountId={mountId}
      control={spec.id}
      slotControl={slotControl}
      themeVariant={themeVariant}
      inert={inert}
      label={parameterLabel(spec, params, spec.purpose)}
      pressed={callbacks.displayMode === 'lyrics'}
      disabled={disabled}
      onClick={() => run(() => callbacks.onDisplayToggle?.())}
    >
      <Captions size={18} aria-hidden="true" />
    </IconButton>
  )
}

function renderBack(context: ControlRenderContext) {
  const {spec, callbacks, params, className, disabled, focus, run, mountId, slotControl, themeVariant, inert} = context
  return (
    <IconButton className={className} focus={focus} mountId={mountId} control={spec.id} slotControl={slotControl} themeVariant={themeVariant} inert={inert} label={parameterLabel(spec, params, spec.purpose)} disabled={disabled} onClick={() => run(() => (callbacks.onBack ?? callbacks.onExpand)?.())}>
      <ChevronDown size={20} aria-hidden="true" />
    </IconButton>
  )
}

function renderExpand(context: ControlRenderContext) {
  const {spec, callbacks, params, className, disabled, focus, run, mountId, slotControl, themeVariant, inert} = context
  return (
    <IconButton className={className} focus={focus} mountId={mountId} control={spec.id} slotControl={slotControl} themeVariant={themeVariant} inert={inert} label={parameterLabel(spec, params, spec.purpose)} disabled={disabled} onClick={() => run(() => (callbacks.onExpand ?? callbacks.onBack)?.())}>
      <ChevronDown size={20} aria-hidden="true" />
    </IconButton>
  )
}

function renderMode(context: ControlRenderContext) {
  const {spec, playback, params, className, disabled, focus, run, mountId, slotControl, themeVariant, inert} = context
  const {label, Icon} = modeDescriptor(playback.state.shuffled, playback.state.repeatMode)
  return (
    <IconButton
      className={className}
      focus={focus}
      mountId={mountId}
      control={spec.id}
      slotControl={slotControl}
      themeVariant={themeVariant}
      inert={inert}
      label={parameterLabel(spec, params, `播放模式：${label}，点击切换`)}
      title={label}
      disabled={disabled}
      onClick={() => run(() => playback.actions.cyclePlaybackMode())}
    >
      <Icon size={18} aria-hidden="true" />
    </IconButton>
  )
}

function renderCover(context: ControlRenderContext) {
  return <CoverControl current={context.current} mountId={context.mountId} />
}

function renderTitle(context: ControlRenderContext) {
  return <TitleControl statusPrefix={context.statusPrefix} current={context.current} mountId={context.mountId} />
}

function renderSimpleDisplay(context: ControlRenderContext) {
  const control = context.spec.id === 'speed' ? 'speed' : 'duration'
  return <SimpleDisplay control={control} duration={context.playback.state.durationSeconds} rate={context.playback.state.rate} mountId={context.mountId} />
}

const CONTROL_RENDERERS: Readonly<Partial<Record<HostControlId, ControlRenderer>>> = Object.freeze({
  playPause: renderPlay,
  play: renderPlay,
  pause: renderPlay,
  previous: renderStep,
  next: renderStep,
  favorite: renderFavorite,
  queue: renderQueue,
  lyrics: renderLyrics,
  back: renderBack,
  close: renderBack,
  collapse: renderBack,
  expand: renderExpand,
  mode: renderMode,
  cover: renderCover,
  title: renderTitle,
  duration: renderSimpleDisplay,
  speed: renderSimpleDisplay
})

export function VisualHostControl({control, callbacks = {}, compact = false, params, guard, authorized, chapters, progressEndControl, statusPrefix, mountId, slotControl, primarySlot, plainSlot = false, themeVariant, inert = false}: Readonly<HostControlProps>): ReactElement {
  const playback = useVisualPlayback()
  const spec = getHostControlSpec(control)
  if (!spec) return <></>
  if (spec.id === 'seek') return <VisualHostProgress compact={compact} params={params} guard={guard} authorized={authorized} chapters={chapters} endControl={progressEndControl} statusPrefix={statusPrefix} mountId={mountId} />
  if (spec.id === 'volume') return <VisualHostVolume compact={compact} params={params} guard={guard} authorized={authorized} mountId={mountId} />
  const normalized = normalizeHostControlParams(spec.id, params)
  const current = playback.state.current
  if (spec.id === 'favorite' && isLocalTrackId(current?.id)) return <></>
  const status = playback.state.status
  const active = activeStatus(status)
  let baseClassName = 'ui-btn ui-btn-ghost visual-host-control'
  if (plainSlot) baseClassName = 'ui-btn visual-host-control visual-host-control-plain'
  else if (compact) baseClassName = 'ui-btn ui-btn-ghost visual-host-control visual-host-control-compact'
  const className = !plainSlot && primarySlot ? `${baseClassName} visual-host-play` : baseClassName
  const resolvedThemeVariant = themeVariant ?? (plainSlot ? 'plain' : 'ghost')
  const isAuthorized = authorized ?? safeGuard(guard)
  const availability = resolveHostControlAvailability(spec, {
    preview: playback.preview,
    state: {current, status, durationSeconds: playback.state.durationSeconds},
    callbacks,
    authorized: isAuthorized,
    params
  })
  const renderer = CONTROL_RENDERERS[spec.id]
  if (!renderer) return <></>
  return renderer({
    statusPrefix,
    spec,
    playback,
    callbacks,
    params: normalized,
    className,
    active,
    current,
    disabled: availability.disabled,
    focus: spec.focus,
    mountId,
    slotControl,
    primarySlot,
    themeVariant: resolvedThemeVariant,
    inert,
    run: action => runIfAvailable(spec, playback, callbacks, normalized, guard, action)
  })
}

export type {HostControlId}
