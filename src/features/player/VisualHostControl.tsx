import {useState, type ReactNode} from 'react'
import {Artwork} from '../../shared/Artwork'
import {Heart, ListMusic, ListOrdered, Pause, Play, Repeat1, Repeat2, Shuffle, SkipBack, SkipForward, Volume2, Captions, ChevronDown} from '../../shared/icons'
import {formatDuration} from '../../shared/time'
import {RangeControl} from '../../shared/RangeControl'
import {SeekRange} from '../../shared/SeekRange'
import {usePlayerStore} from './playerStore'

export type VisualHostCallbacks = {
  readonly onBack?: () => void
  readonly onDisplayToggle?: () => void
  readonly onCustomize?: () => void
  readonly onExpand?: () => void
  readonly onQueue?: () => void
  readonly onFavorite?: () => void
  readonly favoritePending?: boolean
  readonly displayMode?: 'lyrics' | 'cover'
  readonly compact?: boolean
}

type HostControlProps = {
  readonly className: string
  readonly compact: boolean
  readonly callbacks: VisualHostCallbacks
}

type CurrentTrack = ReturnType<typeof usePlayerStore.getState>['current']

const PLAY_CONTROLS = new Set(['playPause', 'toggle', 'play', 'pause'])
const FAVORITE_CONTROLS = new Set(['favorite', 'toggleFavorite'])
const LYRICS_CONTROLS = new Set(['lyrics', 'display'])
const BACK_CONTROLS = new Set(['back', 'close', 'collapse'])
const SEEK_CONTROLS = new Set(['seek', 'progress'])

function dispatchFavorite(trackId: string | undefined) {
  if (!trackId || typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('bilimusic-favorite-toggle', {detail: trackId}))
}

function playLabel(control: string, active: boolean): string {
  if (control === 'play') return '播放'
  if (control === 'pause') return '暂停'
  return active ? '暂停' : '播放'
}

function showsPause(control: string, active: boolean): boolean {
  return control === 'pause' || ((control === 'playPause' || control === 'toggle') && active)
}

function playClass(className: string) {
  return `${className} visual-host-play`
}

function IconButton({className, focus, label, title, disabled, pressed, busy, onClick, children}: Readonly<{className: string; focus: string; label: string; title?: string; disabled?: boolean; pressed?: boolean; busy?: boolean; onClick: () => void; children: ReactNode}>) {
  return (
    <button type="button" className={className} data-focus={focus} aria-label={label} title={title ?? label} aria-pressed={pressed} aria-busy={busy || undefined} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  )
}

function PlayControl({control, active, current, className}: Readonly<{control: string; active: boolean; current: CurrentTrack; className: string}>) {
  const label = playLabel(control, active)
  return (
    <IconButton className={playClass(className)} focus="visual:play" label={label} disabled={!current} onClick={() => void usePlayerStore.getState().toggle()}>
      {showsPause(control, active) ? <Pause size={20} fill="currentColor" aria-hidden="true" /> : <Play size={20} fill="currentColor" aria-hidden="true" />}
    </IconButton>
  )
}

function StepControl({direction, current, className}: Readonly<{direction: 'previous' | 'next'; current: CurrentTrack; className: string}>) {
  const label = direction === 'previous' ? '上一首' : '下一首'
  return (
    <IconButton
      className={className}
      focus={`visual:${direction}`}
      label={label}
      disabled={!current}
      onClick={() => {
        const store = usePlayerStore.getState()
        if (direction === 'previous') void store.previous()
        else void store.next()
      }}
    >
      {direction === 'previous' ? <SkipBack size={18} fill="currentColor" aria-hidden="true" /> : <SkipForward size={18} fill="currentColor" aria-hidden="true" />}
    </IconButton>
  )
}

function FavoriteControl({current, className, callbacks}: Readonly<{current: CurrentTrack; className: string; callbacks: VisualHostCallbacks}>) {
  const liked = Boolean(current?.liked)
  return (
    <IconButton
      className={`${className}${liked ? ' visual-host-liked' : ''}`}
      focus="visual:favorite"
      label={liked ? '取消喜欢' : '喜欢当前歌曲'}
      title={liked ? '取消喜欢' : '喜欢'}
      pressed={liked}
      busy={callbacks.favoritePending}
      disabled={!current}
      onClick={() => {
        if (callbacks.onFavorite) callbacks.onFavorite()
        else dispatchFavorite(current?.id)
      }}
    >
      <Heart size={18} fill={liked ? 'currentColor' : 'none'} aria-hidden="true" />
    </IconButton>
  )
}

function QueueControl({queueOpen, className, callbacks}: Readonly<{queueOpen: boolean; className: string; callbacks: VisualHostCallbacks}>) {
  return (
    <IconButton
      className={`${className}${queueOpen ? ' visual-host-active' : ''}`}
      focus="visual:queue"
      label="播放队列"
      onClick={() => {
        if (callbacks.onQueue) callbacks.onQueue()
        else usePlayerStore.getState().toggleQueue()
      }}
    >
      <ListMusic size={18} aria-hidden="true" />
    </IconButton>
  )
}

function LyricsControl({current, displayMode, className, callbacks}: Readonly<{current: CurrentTrack; displayMode: VisualHostCallbacks['displayMode']; className: string; callbacks: VisualHostCallbacks}>) {
  return (
    <IconButton className={`${className}${displayMode === 'lyrics' ? ' visual-host-active' : ''}`} focus="visual:lyrics-toggle" label="切换歌词与封面" pressed={displayMode === 'lyrics'} disabled={!current} onClick={() => callbacks.onDisplayToggle?.()}>
      <Captions size={18} aria-hidden="true" />
    </IconButton>
  )
}

function BackControl({className, callbacks}: HostControlProps) {
  return (
    <IconButton className={className} focus="visual:back" label="返回完整播放页" onClick={() => (callbacks.onBack ?? callbacks.onExpand)?.()}>
      <ChevronDown size={20} aria-hidden="true" />
    </IconButton>
  )
}

function ExpandControl({className, callbacks}: HostControlProps) {
  return (
    <IconButton className={className} focus="visual:expand" label="展开播放页" onClick={() => (callbacks.onExpand ?? callbacks.onBack)?.()}>
      <ChevronDown size={20} aria-hidden="true" />
    </IconButton>
  )
}

function modeDescriptor(shuffled: boolean, repeat: ReturnType<typeof usePlayerStore.getState>['repeatMode']) {
  if (shuffled) return {label: '随机播放', Icon: Shuffle}
  if (repeat === 'one') return {label: '单曲循环', Icon: Repeat1}
  if (repeat === 'all') return {label: '列表循环', Icon: Repeat2}
  return {label: '顺序播放', Icon: ListOrdered}
}

function ModeControl({shuffled, repeat, className}: Readonly<{shuffled: boolean; repeat: ReturnType<typeof usePlayerStore.getState>['repeatMode']; className: string}>) {
  const {label, Icon} = modeDescriptor(shuffled, repeat)
  return (
    <IconButton className={className} focus="visual:mode" label={`播放模式：${label}，点击切换`} title={label} onClick={() => usePlayerStore.getState().cyclePlaybackMode()}>
      <Icon size={18} aria-hidden="true" />
    </IconButton>
  )
}

function CoverControl({current}: Readonly<{current: CurrentTrack}>) {
  return (
    <span className="visual-host-cover" aria-hidden="true">
      <Artwork src={current?.coverUrl} adaptAspect />
    </span>
  )
}

function TitleControl({current}: Readonly<{current: CurrentTrack}>) {
  return (
    <span className="visual-host-title">
      <strong>{current?.title || '尚未播放'}</strong>
      <small>{current ? current.artist || '歌手未知' : '选择歌曲，开始聆听'}</small>
    </span>
  )
}

function SimpleDisplay({control, rate}: Readonly<{control: 'duration' | 'speed'; rate: number}>) {
  if (control === 'duration') return <span className="visual-host-duration">{formatDuration(usePlayerStore.getState().durationSeconds)}</span>
  return (
    <span className="visual-host-speed" aria-label={`播放速度 ${rate}x`}>
      {rate}x
    </span>
  )
}

export function VisualHostProgress({compact = false}: Readonly<{compact?: boolean}>) {
  const position = usePlayerStore(state => state.progressSeconds)
  const duration = usePlayerStore(state => state.durationSeconds)
  const id = usePlayerStore(state => state.current?.id)
  const [preview, setPreview] = useState<{id?: string; seconds: number}>()
  const shown = preview && preview.id === id ? preview.seconds : position
  const progressClass = compact ? 'visual-host-progress visual-host-progress-compact' : 'visual-host-progress'
  return (
    <div className={progressClass}>
      <small>{formatDuration(shown, duration >= 3600)}</small>
      <SeekRange aria-label="播放进度" duration={duration} trackKey={id} value={Math.max(0, Math.min(position, duration || 0))} onPreview={seconds => setPreview(seconds === undefined ? undefined : {id, seconds})} onSeek={seconds => usePlayerStore.getState().seek(seconds)} />
      <small>{formatDuration(duration)}</small>
    </div>
  )
}

export function VisualHostVolume({compact = false}: Readonly<{compact?: boolean}>) {
  const volume = usePlayerStore(state => state.volume)
  const setVolume = usePlayerStore(state => state.setVolume)
  const percent = Math.round(Math.max(0, Math.min(1, volume)) * 100)
  const volumeClass = compact ? 'visual-host-volume visual-host-volume-compact' : 'visual-host-volume'
  return (
    <div className={volumeClass}>
      <Volume2 size={16} aria-hidden="true" />
      <RangeControl aria-label="音量" min={0} max={1} step={0.01} value={volume} onChange={event => setVolume(Number(event.target.value))} />
      <small>{percent}%</small>
    </div>
  )
}

export function VisualHostControl({control, callbacks = {}, compact = false}: Readonly<{control: string; callbacks?: VisualHostCallbacks; compact?: boolean}>) {
  const current = usePlayerStore(state => state.current)
  const status = usePlayerStore(state => state.status)
  const queueOpen = usePlayerStore(state => state.queueOpen)
  const shuffled = usePlayerStore(state => state.shuffled)
  const repeat = usePlayerStore(state => state.repeatMode)
  const rate = usePlayerStore(state => state.rate)
  const active = status === 'playing' || status === 'buffering' || status === 'resolving'
  const className = compact ? 'ui-btn ui-btn-ghost visual-host-control visual-host-control-compact' : 'ui-btn ui-btn-ghost visual-host-control'
  const shared = {className, compact, callbacks}
  if (PLAY_CONTROLS.has(control)) return <PlayControl control={control} active={active} current={current} className={className} />
  if (control === 'previous' || control === 'next') return <StepControl direction={control} current={current} className={className} />
  if (FAVORITE_CONTROLS.has(control)) return <FavoriteControl current={current} className={className} callbacks={callbacks} />
  if (control === 'queue') return <QueueControl queueOpen={queueOpen} className={className} callbacks={callbacks} />
  if (LYRICS_CONTROLS.has(control)) return <LyricsControl current={current} displayMode={callbacks.displayMode} className={className} callbacks={callbacks} />
  if (SEEK_CONTROLS.has(control)) return <VisualHostProgress compact={compact} />
  if (control === 'volume') return <VisualHostVolume compact={compact} />
  if (BACK_CONTROLS.has(control)) return <BackControl {...shared} />
  if (control === 'expand') return <ExpandControl {...shared} />
  if (control === 'mode') return <ModeControl shuffled={shuffled} repeat={repeat} className={className} />
  if (control === 'cover') return <CoverControl current={current} />
  if (control === 'title') return <TitleControl current={current} />
  if (control === 'duration' || control === 'speed') return <SimpleDisplay control={control} rate={rate} />
  return null
}
