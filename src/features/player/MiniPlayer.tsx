import {usePanelReveal} from '../../shared/usePanelReveal'
import {usePanelPresence} from '../../shared/usePanelPresence'
import {playbackClick} from '../../shared/playbackClick'
import {usePlayingChapter} from '../chapters/playingChapter'
import {EntryList} from './EntryList'
import {useEffect, useMemo, useRef, useState, type ComponentType, type Dispatch, type RefObject, type SetStateAction} from 'react'
import {getCurrentWindow} from '@tauri-apps/api/window'
import {Captions, Heart, ListMusic, Maximize2, Pause, Play, SkipBack, SkipForward, Volume2, VolumeX, X} from '../../shared/icons'
import {inDesktopShell} from '../../services/desktopApi'
import {setMiniPlayerPanel} from '../../services/immersiveWindow'
import {lyricAt} from '../../domain/lyricTimeline'
import {Artwork} from '../../shared/Artwork'
import {RangeControl} from '../../shared/RangeControl'
import {useMarquee} from '../../shared/useMarquee'
import {formatDuration, formatTrackDuration} from '../../shared/time'
import {useBiliSubtitles, useStoredPlaybackLyrics} from '../lyrics/useBiliSubtitles'
import {usePlayerStore} from './playerStore'
import {useVolumeWheel} from './useVolumeWheel'
import {VisualLayoutView, type VisualHostSlots} from '../visual/VisualLayoutView'
import {isBuiltinLayoutSurface, resolveVisualSurfaceLayout, type ResolvedVisualSurface, type ResolvedVisualSurfaceLayout} from '../visual/layoutSurface'

type Props = {
  readonly busy: boolean
  readonly onRestore: (lyrics?: boolean, queue?: boolean) => void
  readonly onFavorite: () => void
  readonly favoritePending: boolean
  readonly onError: (cause: unknown) => void
  readonly volumeAccessory?: ComponentType<import('./VisualVolumeControl').PlayerVolumeProps>
  readonly layoutSurface?: ResolvedVisualSurface
  readonly windowSurface?: ResolvedVisualSurfaceLayout
}

const BUILTIN_WINDOW_NODE_CLASSES: Readonly<Record<string, string>> = Object.freeze({
  'player.window_actions': 'mini-window-actions',
  'player.window_controls': 'mini-player-controls',
  'player.title': 'mini-player-info'
})

function MiniHideButton({onHide}: {readonly onHide: () => void}) {
  return (
    <button type="button" data-visual-control="collapse" data-visual-binding="collapse" title="关闭窗口" aria-label="关闭窗口" onClick={onHide}>
      <X size={13} />
    </button>
  )
}

function MiniRestoreButton({busy, onRestore}: {readonly busy: boolean; readonly onRestore: () => void}) {
  return (
    <button type="button" data-visual-control="back" data-visual-binding="back" title="恢复完整窗口" aria-label="恢复完整窗口" disabled={busy} onClick={onRestore}>
      <Maximize2 size={12} />
    </button>
  )
}

function MiniArtworkButton({busy, onToggle}: {readonly busy: boolean; readonly onToggle: () => void}) {
  const current = usePlayerStore(state => state.current)
  return (
    <button className="mini-artwork-button" data-theme-part="cover-frame" data-visual-control="cover" data-visual-binding="lyrics" title="切换歌词显示" aria-label="切换歌词显示" disabled={!current || busy} onClick={onToggle}>
      <Artwork src={current?.coverUrl} adaptAspect visualRole="artwork" visualKey={current ? `track:${current.id}` : undefined} />
    </button>
  )
}

function MiniInfo({hidden, lyricsVisible}: {readonly hidden: boolean; readonly lyricsVisible: boolean}) {
  const current = usePlayerStore(state => state.current)
  const chapter = usePlayingChapter()
  return (
    <>
      {!hidden && (
        <>
          <MarqueeText text={chapter?.title || current?.title || 'BiliMusic'} title />
          <MiniLyric visible={lyricsVisible} />
        </>
      )}
    </>
  )
}

function MiniFavoriteButton({favoritePending, onFavorite}: {readonly favoritePending: boolean; readonly onFavorite: () => void}) {
  const current = usePlayerStore(state => state.current)
  return (
    <button
      className={current?.liked ? 'liked' : ''}
      type="button"
      data-visual-control="favorite"
      data-visual-binding="favorite"
      disabled={!current}
      aria-busy={favoritePending}
      aria-pressed={Boolean(current?.liked)}
      title={current?.liked ? '取消喜欢' : '喜欢'}
      aria-label={current?.liked ? '取消喜欢' : '喜欢'}
      onClick={onFavorite}
    >
      <Heart size={19} fill={current?.liked ? 'currentColor' : 'none'} />
    </button>
  )
}

function MiniTransport() {
  const current = usePlayerStore(state => state.current)
  const status = usePlayerStore(state => state.status)
  const active = status === 'playing' || status === 'resolving' || status === 'buffering'
  return (
    <>
      <button type="button" data-visual-control="previous" data-visual-binding="previous" data-playback-space-pointer title="上一首" aria-label="上一首" disabled={!current} onClick={() => void usePlayerStore.getState().previous()}>
        <SkipBack size={17} fill="currentColor" />
      </button>
      <button
        type="button"
        data-theme-part="button"
        data-theme-variant="playback"
        data-visual-control="playPause"
        data-visual-binding="playPause"
        data-playback-space-pointer
        data-playback-toggle
        className="mini-play-toggle"
        title={active ? '暂停' : '播放'}
        aria-label={active ? '暂停' : '播放'}
        disabled={!current}
        onClick={() => void usePlayerStore.getState().toggle()}
      >
        {active ? <Pause size={21} fill="currentColor" /> : <Play size={21} fill="currentColor" />}
      </button>
      <button type="button" data-visual-control="next" data-visual-binding="next" data-playback-space-pointer title="下一首" aria-label="下一首" disabled={!current} onClick={() => void usePlayerStore.getState().next()}>
        <SkipForward size={17} fill="currentColor" />
      </button>
    </>
  )
}

function MiniQueueButton({busy, open, triggerRef, onToggle}: {readonly busy: boolean; readonly open: boolean; readonly triggerRef: RefObject<HTMLButtonElement | null>; readonly onToggle: () => void}) {
  return (
    <button ref={triggerRef} type="button" data-visual-control="queue" data-visual-binding="queue" title="迷你播放队列" aria-label="迷你播放队列" aria-expanded={open} disabled={busy} onClick={onToggle}>
      <ListMusic size={17} />
    </button>
  )
}

function MiniLyricsButton({busy, visible, onToggle}: {readonly busy: boolean; readonly visible: boolean; readonly onToggle: () => void}) {
  const current = usePlayerStore(state => state.current)
  return (
    <button type="button" data-visual-control="lyrics" data-visual-binding="lyrics" title="显示歌词" aria-label="显示歌词" aria-pressed={visible} disabled={!current || busy} onClick={onToggle}>
      <Captions size={17} />
    </button>
  )
}

function LegacyMiniLayout({
  layoutSurface,
  lyricsVisible,
  onBack,
  onRestore,
  onQueue,
  onFavorite,
  favoritePending
}: {
  readonly layoutSurface: ResolvedVisualSurface
  readonly lyricsVisible: boolean
  readonly onBack: () => void
  readonly onRestore: () => void
  readonly onQueue: () => void
  readonly onFavorite: () => void
  readonly favoritePending: boolean
}) {
  return (
    <VisualLayoutView
      snapshot={layoutSurface.snapshot}
      layout={layoutSurface.resolved.layout}
      layoutRef={layoutSurface.layoutRef}
      surface={layoutSurface.surface}
      params={layoutSurface.params}
      appearance={layoutSurface.appearance}
      override={layoutSurface.override}
      lyrics={
        <div className="mini-layout-lyrics">
          <MiniLyric visible={lyricsVisible} />
        </div>
      }
      callbacks={{onBack, onExpand: onRestore, onQueue, onFavorite, favoritePending}}
    />
  )
}

function MiniVolumeGroup(props: {readonly open: boolean; readonly accessoryVisible: boolean; readonly hasLayoutSurface: boolean; readonly triggerRef: RefObject<HTMLButtonElement | null>; readonly onToggle: () => void}) {
  const {open, accessoryVisible, hasLayoutSurface, triggerRef, onToggle} = props
  const volume = usePlayerStore(state => state.volume)
  const muted = usePlayerStore(state => state.muted)
  const displayVolume = muted ? 0 : volume
  const volumeWheel = useVolumeWheel()
  const panel = useRef<HTMLDivElement>(null)
  const visible = open && !accessoryVisible && !hasLayoutSurface
  const present = usePanelPresence(visible, 110)
  usePanelReveal(panel, visible)
  return (
    <div ref={volumeWheel} className="mini-volume-group" data-visual-control="volume" data-visual-binding="volume">
      <button ref={triggerRef} type="button" title="音量" aria-label="音量" aria-expanded={open} onClick={onToggle}>
        {muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
      </button>
      {present && !accessoryVisible && !hasLayoutSurface && (
        <div className="mini-volume-panel" ref={panel} inert={!open}>
          <RangeControl data-playback-space-range aria-label="迷你播放器音量" min={0} max={1} step={0.01} value={displayVolume} onChange={event => usePlayerStore.getState().setVolume(Number(event.target.value))} />
          <small>{Math.round(displayVolume * 100)}%</small>
        </div>
      )}
    </div>
  )
}

function MiniVolumeAccessory(props: {
  readonly layoutSurface?: ResolvedVisualSurface
  readonly Accessory?: ComponentType<import('./VisualVolumeControl').PlayerVolumeProps>
  readonly lyricsVisible: boolean
  readonly setLyricsVisible: Dispatch<SetStateAction<boolean>>
  readonly busy: boolean
  readonly onClose: () => void
  readonly onRestore: () => void
  readonly onFavorite: () => void
  readonly favoritePending: boolean
  readonly onQueue: () => void
  readonly onAccessoryAvailable: (available: boolean) => void
}) {
  const {layoutSurface, Accessory, lyricsVisible, setLyricsVisible, busy, onClose, onRestore, onFavorite, favoritePending, onQueue, onAccessoryAvailable} = props
  const hasCurrent = usePlayerStore(state => Boolean(state.current))
  return (
    <div className="mini-volume-accessory">
      {layoutSurface ? (
        <LegacyMiniLayout layoutSurface={layoutSurface} lyricsVisible={lyricsVisible} onBack={onClose} onRestore={onRestore} onQueue={onQueue} onFavorite={onFavorite} favoritePending={favoritePending} />
      ) : (
        Accessory && <Accessory surface="mini-player" setLyrics={setLyricsVisible} onAvailable={onAccessoryAvailable} disabled={busy || !hasCurrent} />
      )}
    </div>
  )
}

export function MiniPlayer({busy, onRestore, onFavorite, favoritePending, onError, volumeAccessory: Accessory, layoutSurface, windowSurface}: Props) {
  const [volumeOpen, setVolumeOpen] = useState(false)
  const [queueOpen, setQueueOpen] = useState(false)
  const [accessoryVisible, setAccessoryVisible] = useState(false)
  const volumeExpanded = volumeOpen && (accessoryVisible || Boolean(layoutSurface))
  const layoutExpanded = volumeOpen && Boolean(layoutSurface)
  const expanded = queueOpen || volumeExpanded
  const [lyricsVisible, setLyricsVisible] = useState(true)
  const root = useRef<HTMLElement>(null)
  const volumeTrigger = useRef<HTMLButtonElement>(null)
  const queueTrigger = useRef<HTMLButtonElement>(null)
  const builtinWindow = useMemo(() => windowSurface ?? resolveVisualSurfaceLayout(undefined, undefined, 'mini-player-window'), [windowSurface])
  const windowBuiltin = isBuiltinLayoutSurface(builtinWindow)
  const hideWindow = () => {
    if (inDesktopShell) void getCurrentWindow().close().catch(onError)
    else onRestore()
  }
  useEffect(() => {
    root.current?.focus({preventScroll: true})
  }, [])
  useEffect(() => {
    const element = root.current
    if (!element) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (volumeOpen) {
        setVolumeOpen(false)
        volumeTrigger.current?.focus({preventScroll: true})
      } else if (queueOpen) {
        setQueueOpen(false)
        queueTrigger.current?.focus({preventScroll: true})
      } else onRestore()
    }
    element.addEventListener('keydown', onKeyDown)
    return () => element.removeEventListener('keydown', onKeyDown)
  }, [volumeOpen, queueOpen, onRestore])
  useEffect(() => {
    void setMiniPlayerPanel(expanded).catch(cause => {
      setVolumeOpen(false)
      setQueueOpen(false)
      onError(cause)
    })
  }, [expanded])
  useEffect(
    () => () => {
      void setMiniPlayerPanel(false).catch(() => undefined)
    },
    []
  )
  useEffect(() => {
    if (!volumeOpen) return
    const close = (event: PointerEvent) => {
      if (!(event.target as Element).closest('.mini-volume-group, .mini-volume-accessory, .mini-player-controls, .mini-window-actions')) setVolumeOpen(false)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [volumeOpen])
  const toggleLyrics = () => setLyricsVisible(value => !value)
  const toggleQueue = () => {
    setVolumeOpen(false)
    setQueueOpen(value => !value)
  }
  const toggleVolume = () => {
    setQueueOpen(false)
    setVolumeOpen(value => !value)
  }
  const closeVolume = () => {
    setVolumeOpen(false)
    volumeTrigger.current?.focus({preventScroll: true})
  }
  const openQueueFromVolume = () => {
    setVolumeOpen(false)
    setQueueOpen(true)
  }
  const windowSlots: VisualHostSlots = {
    collapse: <MiniHideButton onHide={hideWindow} />,
    back: <MiniRestoreButton busy={busy} onRestore={() => onRestore()} />,
    cover: <MiniArtworkButton busy={busy} onToggle={toggleLyrics} />,
    title: <MiniInfo hidden={layoutExpanded} lyricsVisible={lyricsVisible} />,
    favorite: <MiniFavoriteButton favoritePending={favoritePending} onFavorite={onFavorite} />,
    transport: <MiniTransport />,
    queue: <MiniQueueButton busy={busy} open={queueOpen} triggerRef={queueTrigger} onToggle={toggleQueue} />,
    lyrics_toggle: <MiniLyricsButton busy={busy} visible={lyricsVisible} onToggle={toggleLyrics} />,
    volume: <MiniVolumeGroup open={volumeOpen} accessoryVisible={accessoryVisible} hasLayoutSurface={Boolean(layoutSurface)} triggerRef={volumeTrigger} onToggle={toggleVolume} />,
    progress: <MiniProgress />
  }
  const windowCallbacks = {
    onBack: () => onRestore(),
    onExpand: () => onRestore(),
    onQueue: toggleQueue,
    onFavorite,
    favoritePending
  }
  return (
    <section ref={root} className="mini-player" data-queue-open={queueOpen || undefined} data-volume-expanded={volumeExpanded || undefined} data-tauri-drag-region aria-label="迷你播放器" tabIndex={-1}>
      <div className="mini-player-drag" data-tauri-drag-region aria-hidden="true" />
      {!windowBuiltin && (
        <div className="mini-window-actions">
          <MiniHideButton onHide={hideWindow} />
          <MiniRestoreButton busy={busy} onRestore={() => onRestore()} />
        </div>
      )}
      {builtinWindow ? (
        <VisualLayoutView
          snapshot={builtinWindow.snapshot}
          layout={builtinWindow.layout}
          layoutRef={builtinWindow.layoutRef}
          layoutEntry={builtinWindow.entry}
          origin={builtinWindow.origin}
          surface={builtinWindow.surface}
          params={builtinWindow.params}
          appearance={builtinWindow.appearance}
          override={builtinWindow.override}
          slots={windowBuiltin ? windowSlots : undefined}
          nodeClasses={windowBuiltin ? BUILTIN_WINDOW_NODE_CLASSES : undefined}
          callbacks={windowCallbacks}
          className={windowBuiltin ? 'builtin-mini-layout' : 'external-mini-layout'}
        />
      ) : null}
      {windowBuiltin && volumeOpen && (layoutSurface || Accessory) && (
        <MiniVolumeAccessory
          layoutSurface={layoutSurface}
          Accessory={Accessory}
          lyricsVisible={lyricsVisible}
          setLyricsVisible={setLyricsVisible}
          busy={busy}
          onClose={closeVolume}
          onRestore={() => onRestore()}
          onFavorite={onFavorite}
          favoritePending={favoritePending}
          onQueue={openQueueFromVolume}
          onAccessoryAvailable={setAccessoryVisible}
        />
      )}
      {queueOpen && <MiniQueue />}
    </section>
  )
}
function MiniQueue() {
  const entries = usePlayerStore(state => state.occurrences)
  if (entries)
    return (
      <div className="mini-queue" data-virtual-scroll="" aria-label="迷你播放队列">
        <header>
          <span>播放队列</span>
          <small>{entries.entries.length} 首</small>
        </header>
        <EntryList queue={entries} compact />
      </div>
    )
  return <TrackQueue />
}
function TrackQueue() {
  const queue = usePlayerStore(state => state.queue)
  const current = usePlayerStore(state => state.current)
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    panel.current?.querySelector('[aria-current="true"]')?.scrollIntoView({block: 'nearest'})
  }, [current?.id, queue.length])
  return (
    <div ref={panel} className="mini-queue" aria-label="迷你播放队列">
      <header>
        <span>播放队列</span>
        <small>{queue.length} 首</small>
      </header>
      {queue.map((track, index) => (
        <button key={track.id} type="button" aria-current={track.id === current?.id || undefined} onClick={playbackClick(() => void usePlayerStore.getState().playFromList(queue, track.id, usePlayerStore.getState().queueSource), '.mini-queue button > span')}>
          <span>{index + 1}</span>
          <strong>{track.title}</strong>
          <small>{formatTrackDuration(track.durationSeconds)}</small>
        </button>
      ))}
      {!queue.length && <p>暂无歌曲</p>}
    </div>
  )
}
function MiniLyric({visible}: {readonly visible: boolean}) {
  const track = usePlayerStore(state => state.current)
  const position = usePlayerStore(state => state.progressSeconds)
  const subtitles = useBiliSubtitles()
  const {saved, lyrics} = useStoredPlaybackLyrics(visible ? track?.id : undefined)
  const captions = subtitles.active ? subtitles.lines : undefined
  const chapter = usePlayingChapter()
  const lines = captions ?? chapter?.lines ?? lyrics
  const bias = captions || chapter ? 0 : (saved.data?.biasMs ?? 0)
  const line = visible ? lines[lyricAt(lines, position * 1000 - bias)]?.text : undefined
  const artist = chapter?.artist ?? track?.artist
  return <MarqueeText text={line || artist || (track ? '歌手未知' : '选择歌曲，开始聆听')} />
}
function MarqueeText({text, title = false}: {readonly text: string; readonly title?: boolean}) {
  const element = useRef<HTMLDivElement>(null),
    track = useRef<HTMLDivElement>(null),
    copy = useRef<HTMLSpanElement>(null)
  const overflow = useMarquee(element, track, copy, text, true, 30, true)
  return (
    <div ref={element} className={`mini-marquee${title ? ' mini-track-title' : ''}${overflow ? ' scrolling' : ''}`} title={text} data-tauri-drag-region>
      <div ref={track} className="mini-marquee-track" data-tauri-drag-region>
        <span ref={copy} data-tauri-drag-region>
          {text}
        </span>
        <span className="mini-marquee-repeat" aria-hidden="true" data-tauri-drag-region>
          {text}
        </span>
      </div>
    </div>
  )
}
function MiniProgress() {
  const position = usePlayerStore(state => state.progressSeconds)
  const duration = usePlayerStore(state => state.durationSeconds)
  return (
    <div className="mini-player-progress" data-visual-control="seek" data-visual-binding="seek" title={`${formatDuration(position)} / ${formatDuration(duration)}`}>
      <RangeControl data-playback-space-range aria-label="迷你播放器播放进度" min={0} max={Math.max(1, duration)} step={0.1} value={Math.min(position, duration || 0)} onChange={event => usePlayerStore.getState().seek(Number(event.target.value))} />
    </div>
  )
}
