import {usePlayingChapter} from '../features/chapters/playingChapter'
import {ThemeControlIcon} from '../shared/ThemeControlIcon'
import {ChapterSeekRange} from '../features/chapters/ChapterSeekRange'
import {ChapterTrigger} from '../features/chapters/ChapterTrigger'
import {ChapterRows} from '../features/chapters/ChapterDirectory'
import {usePlaybackChapters, type PlaybackChapters} from '../features/chapters/usePlaybackChapters'
import type {PlaybackChapter} from '../domain/playbackChapters'
import {useOverlayDismiss} from '../shared/useOverlayDismiss'
import {PlayingVideoReplacement} from '../features/library/PlayingVideoReplacement'
import {useSourceTitleMetadata} from '../features/player/useSourceTitleMetadata'
import {SleepStatus} from '../features/player/SleepStatus'
import {trackSubtitle} from '../domain/sourceTitle'
import {accountKeyAt} from '../services/queryKeys'
import {createPortal} from 'react-dom'
import {fitMediaFrame, centeredLyricScroll, playerViewportLayout, lyricRowCount, observePlayerBox} from './playerLayout'
import {progressKeyAction} from './playerNavigation'
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {ArrowLeft, Captions, Expand, Heart, ListMusic, ListVideo, LoaderCircle, Music2, Pause, Play, Settings2, SkipBack, SkipForward, Sparkles, Search, SlidersHorizontal, Timer, MessageSquareText, RefreshCw, X} from '../shared/icons'
import {usePlayerStore, logicalPlaybackIdentity, playbackClock, playbackRates, reloadCurrentAudioSource} from '../features/player/playerStore'
import {currentPlaybackSessionKey, playbackSessionKey} from '../features/player/playbackSession'
import {PlaybackModeButton} from '../features/player/PlaybackModeButton'
import {PlaybackSettings} from '../features/lyrics/PlaybackSettings'
import {TrackTrimDialog, TrackTrimEntry} from '../features/player/TrackTrimDialog'
import {DanmakuCanvas} from '../features/lyrics/DanmakuCanvas'
import {useLargeDanmaku, LargeDanmakuSettings} from './danmaku'
import {SyncedVideo} from '../features/lyrics/SyncedVideo'
import {getDiagnosticVideoSource, videoSourceIssue} from '../features/lyrics/videoDiagnostics'
import {createVideoRefreshScope} from '../features/lyrics/videoRecovery'
import {canPlayLyricsVideo} from '../features/lyrics/lyricsMediaMode'
import {CopyPlaybackDiagnostics, PlaybackErrorText} from '../features/player/PlaybackError'
import {isPlaybackOffline, useOfflinePlayback} from '../features/player/offlinePlayback'
import type {PlaybackIssue} from '../features/player/playbackIssue'
import {VideoStartup} from '../features/lyrics/VideoStartup'
import {WordLyric} from '../features/lyrics/WordLyric'
import {hasTimedLyrics, lyricSupplementModes, nextLyricSupplement, type LyricSupplement} from '../domain/lrc'
import {storedLyricLines, lyricAt} from '../domain/lyricTimeline'
import {useLyricWindow} from '../features/lyrics/useLyricWindow'
import {SubtitleModeSetting} from '../features/lyrics/SubtitleModeSetting'
import {useBiliSubtitles} from '../features/lyrics/useBiliSubtitles'
import {useAutoLyricAlignment} from '../features/lyrics/useAutoLyricAlignment'
import {roundedLyricBias} from '../features/lyrics/biasWriter'
import {LyricsBackdrop} from '../features/lyrics/LyricsBackdrop'
import {commandErrorMessage, getStoredLyrics, enrichStoredLyricLines, setStoredLyricsBias} from '../services/desktopApi'
import {LyricBiasConflict, type StoredLyrics, type LyricLine} from '../domain/lyrics'
import {accountEpoch} from '../services/accountScope'
import {controlMobileAudio} from '../features/player/mobileAudio'
import {isAndroid} from '../services/platform'
import {TouchOptions} from '../shared/TouchOptions'
import {Artwork} from '../shared/Artwork'
import {formatDuration} from '../shared/time'
import {isLocalTrack, type Track} from '../domain/track'
import {LargeLyricSearch} from './LyricSearch'
import {LargeDialog} from './LargeDialog'
import type {Navigate} from './Library'
import {getVisualComposition, getVisualSelection, isBuiltinLayoutSurface, resolveVisualSurfaceLayout, subscribeVisualComposition, subscribeVisualSelection, withOptionRegionsPreserved} from '../features/visual'
import {VisualLayoutView, type VisualHostSlots} from '../features/visual/VisualLayoutView'
import {CompositionEditorDialog} from '../features/settings/PlayerCompositionSettings'
import {useVisualLyricScale} from '../features/visual/lyricScale'

const playerModes = {cover: '音乐', lyrics: '歌词', video: '视频'} as const
type PlayerMode = keyof typeof playerModes

const BUILTIN_LARGE_NODE_CLASSES: Readonly<Record<string, string>> = Object.freeze({
  'large.header': 'large-player-header',
  'large.header_actions': 'large-toolbar large-player-actions',
  'large.body': 'large-player-body',
  'large.info': 'large-player-info',
  'large.footer': 'large-player-footer',
  'large.extras': 'large-player-extras'
})

export function LargeControls() {
  const status = usePlayerStore(s => s.status),
    current = usePlayerStore(s => s.current)
  const busy = status === 'resolving' || status === 'buffering'
  return (
    <div className="large-controls">
      <button className="large-icon" data-visual-control="previous" data-visual-binding="previous" aria-label="上一首" disabled={!current} onClick={() => void usePlayerStore.getState().previous()}>
        <ThemeControlIcon slot="previous">
          <SkipBack />
        </ThemeControlIcon>
      </button>
      <button className="large-play" data-theme-part="button" data-theme-variant="playback" data-visual-control="playPause" data-visual-binding="playPause" data-primary-focus aria-label={status === 'playing' || busy ? '暂停' : '播放'} disabled={!current} onClick={() => void usePlayerStore.getState().toggle()}>
        {busy ? (
          <LoaderCircle className="spin" />
        ) : status === 'playing' ? (
          <ThemeControlIcon slot="pause">
            <Pause fill="currentColor" />
          </ThemeControlIcon>
        ) : (
          <ThemeControlIcon slot="play">
            <Play fill="currentColor" />
          </ThemeControlIcon>
        )}
      </button>
      <button className="large-icon" data-visual-control="next" data-visual-binding="next" aria-label="下一首" disabled={!current} onClick={() => void usePlayerStore.getState().next()}>
        <ThemeControlIcon slot="next">
          <SkipForward />
        </ThemeControlIcon>
      </button>
    </div>
  )
}

export function LargeProgress({chapters}: {readonly chapters?: readonly PlaybackChapter[]}) {
  const position = usePlayerStore(s => s.progressSeconds),
    duration = usePlayerStore(s => s.durationSeconds)
  const sessionKey = usePlayerStore(s => playbackSessionKey(logicalPlaybackIdentity(), s))
  const [draft, setDraft] = useState<number | null>(null)
  useEffect(() => {
    if (draft === null) return
    const back = (event: Event) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      setDraft(null)
    }
    window.addEventListener('bilimusic-back', back, true)
    return () => window.removeEventListener('bilimusic-back', back, true)
  }, [draft])
  return (
    <div className={`large-progress${draft !== null ? ' adjusting' : ''}`} data-visual-control="seek" data-visual-binding="seek">
      <ChapterSeekRange
        duration={duration}
        trackKey={sessionKey}
        readTrackKey={currentPlaybackSessionKey}
        chapters={chapters}
        onSeek={seconds => {
          usePlayerStore.getState().seek(seconds)
          setDraft(null)
        }}
        data-focus="playback-seek"
        aria-label="播放进度"
        aria-valuetext={`${formatDuration(draft ?? position, duration >= 3600)}，${draft === null ? '按确定调整进度' : '左右调整，确定保存，返回取消'}`}
        min={0}
        max={Math.max(1, duration)}
        value={Math.min(duration, draft ?? position)}
        disabled={!duration}
        onBlur={() => setDraft(null)}
        onKeyDown={e => {
          const action = progressKeyAction(e.key, draft, position, duration, e.repeat)
          if (!action) return
          if (action.kind === 'leave') {
            setDraft(null)
            return
          }
          e.preventDefault()
          e.stopPropagation()
          if (action.kind === 'seek') {
            usePlayerStore.getState().seek(action.value)
            setDraft(null)
          } else setDraft(action.value)
        }}
        onValueChange={value => {
          if (draft !== null) setDraft(value)
          else usePlayerStore.getState().seek(value)
        }}
      />
      <div>
        <span>{formatDuration(draft ?? position, duration >= 3600)}</span>
        <span>{draft !== null ? '确定保存 · 返回取消' : ''}</span>
        <span>{formatDuration(duration)}</span>
      </div>
    </div>
  )
}

export function LargeDock({onOpenPlayer, onBack, onSleep, onQueue, onFavorite}: {readonly onOpenPlayer: () => void; readonly onBack?: () => void; readonly onSleep: () => void; readonly onQueue: () => void; readonly onFavorite: () => void}) {
  const visualSelection = useSyncExternalStore(subscribeVisualSelection, getVisualSelection, getVisualSelection)
  const visualComposition = useSyncExternalStore(subscribeVisualComposition, getVisualComposition, getVisualComposition)
  const current = usePlayerStore(s => s.current)
  const queue = usePlayerStore(s => s.queue)
  const totalRows = usePlayerStore(s => s.occurrences?.entries.length ?? s.queue.length)
  const surface = useMemo(() => resolveVisualSurfaceLayout(visualSelection, visualComposition, 'large-screen-dock') ?? resolveVisualSurfaceLayout(undefined, visualComposition, 'large-screen-dock'), [visualSelection, visualComposition])
  const builtinPage = isBuiltinLayoutSurface(surface)
  const slots: VisualHostSlots = {
    title: (
      <button type="button" className="large-dock-song" data-focus="dock-song" data-visual-control="title" data-visual-binding="title" disabled={!current} onClick={onOpenPlayer}>
        <Artwork variant="thumbnail" adaptAspect src={current?.coverUrl} />
        <span>
          <strong>{current?.displayTitle || current?.title || '让音乐开始'}</strong>
          <small>{current?.artist || current?.source.uploaderName || '选择一首喜欢的歌'}</small>
        </span>
      </button>
    ),
    transport: <LargeControls />,
    actions: (
      <button aria-label="定时暂停" onClick={onSleep} disabled={!current}>
        定时
      </button>
    ),
    queue: (
      <button data-visual-control="queue" data-visual-binding="queue" onClick={onQueue} aria-label={`播放队列，${queue.length}首`}>
        <ThemeControlIcon slot="queue">
          <ListMusic />
        </ThemeControlIcon>
        <span>队列</span>
        <small>{totalRows}</small>
      </button>
    )
  }
  const dockCallbacks = {
    ...(onBack ? {onBack} : {}),
    onExpand: onOpenPlayer,
    onQueue,
    onFavorite
  }
  if (!surface) {
    return <VisualLayoutView layout={{schema: 1, surface: 'large-screen-dock', root: null as never}} layoutRef="builtin/unresolved" surface="large-screen-dock" params={{}} callbacks={dockCallbacks} className="builtin-large-dock-layout" recovery="invalid" />
  }
  return (
    <VisualLayoutView
      snapshot={surface.snapshot ?? visualSelection}
      layout={surface.layout}
      layoutRef={surface.layoutRef}
      layoutEntry={surface.entry}
      origin={surface.origin}
      surface={surface.surface}
      params={surface.params}
      appearance={surface.appearance}
      override={surface.override}
      slots={builtinPage ? slots : undefined}
      nodeClasses={builtinPage ? {'large.dock_actions': 'large-dock-actions'} : undefined}
      callbacks={dockCallbacks}
      className={builtinPage ? 'builtin-large-dock-layout' : 'external-large-dock-layout'}
    />
  )
}

export function LargePlayer({
  onBack,
  onQueue,
  onFavorite,
  onMore,
  onSleep,
  navigate,
  duplicatePreview
}: {
  readonly duplicatePreview?: boolean
  readonly onBack: () => void
  readonly onQueue: () => void
  readonly onFavorite: () => void
  readonly onMore: (track: Track) => void
  readonly onSleep: () => void
  readonly navigate: Navigate
}) {
  const sourceClient = useQueryClient()
  const chapters = usePlaybackChapters(true)
  const visualSelection = useSyncExternalStore(subscribeVisualSelection, getVisualSelection, getVisualSelection)
  const visualComposition = useSyncExternalStore(subscribeVisualComposition, getVisualComposition, getVisualComposition)
  const [replacingVideo, setReplacingVideo] = useState<Track | null>(null)
  const current = usePlayerStore(s => s.current),
    error = usePlayerStore(s => s.error)
  const status = usePlayerStore(s => s.status)
  const playbackFailed = status === 'error'
  const offline = isPlaybackOffline(useOfflinePlayback(s => s.offline))
  useSourceTitleMetadata(current)
  const [savedMode, setMode] = useState<PlayerMode>(() => {
    const saved = localStorage.getItem('lyrics-media-mode')
    return saved === 'video' || saved === 'lyrics' ? saved : 'cover'
  })
  const local = isLocalTrack(current)
  const mode = local && savedMode === 'video' ? 'cover' : savedMode
  const lyricsOnly = mode === 'lyrics'
  const [fullscreenRequested, setFullscreen] = useState(false),
    [settings, setSettings] = useState(false),
    [compositionOpen, setCompositionOpen] = useState(false),
    [trimOpen, setTrimOpen] = useState(false),
    [revision, setRevision] = useState(0)
  const chooseMode = (value: PlayerMode) => {
    setMode(value)
    setFullscreen(false)
    localStorage.setItem('lyrics-media-mode', value)
  }
  const largeSurface = useMemo(() => resolveVisualSurfaceLayout(visualSelection, visualComposition, 'large-screen') ?? resolveVisualSurfaceLayout(undefined, visualComposition, 'large-screen'), [visualSelection, visualComposition])
  const trigger = useRef<HTMLButtonElement>(null),
    [shown, setShown] = useState(true),
    [activity, setActivity] = useState(0)
  const [lyricTools, setLyricTools] = useState<HTMLDivElement | null>(null)
  const player = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState<ReturnType<typeof playerViewportLayout>>({density: 'regular', wideMedia: false})
  const {density, wideMedia} = layout
  const mediaStage = useRef<HTMLDivElement>(null),
    [stageSize, setStageSize] = useState({width: 0, height: 0})
  const [videoAspect, setVideoAspect] = useState({trackId: '', ratio: 16 / 9})
  const [coverAspect, setCoverAspect] = useState<{url?: string; ratio: number}>()
  const hasTrack = Boolean(current)
  useLayoutEffect(() => {
    // The parent is already inside the safe area, including on builds where
    // Android gives the WebView native margins instead of CSS insets.
    const area = player.current?.parentElement
    if (!area) return
    return observePlayerBox(area, () => {
      const next = playerViewportLayout(area.clientWidth, area.clientHeight)
      setLayout(previous => (previous.density === next.density && previous.wideMedia === next.wideMedia ? previous : next))
    })
  }, [hasTrack])
  useLayoutEffect(() => {
    const stage = mediaStage.current
    if (!stage) return
    return observePlayerBox(stage, () => {
      const width = stage.clientWidth,
        height = stage.clientHeight
      setStageSize(previous => (previous.width === width && previous.height === height ? previous : {width, height}))
    })
  }, [hasTrack, density, wideMedia, lyricsOnly])
  const epoch = accountEpoch(),
    playbackSession = usePlayerStore(logicalPlaybackIdentity)
  const trackId = current?.id,
    bvid = local ? '' : current?.source.bvid || '',
    cid = bvid ? current?.source.cid || 0 : 0
  const canPlayVideo = mode === 'video' && canPlayLyricsVideo(current, offline, status === 'resolving')
  // eslint-disable-next-line react-hooks/use-memo -- createVideoRefreshScope is a factory keyed by these values.
  const videoRefresh = useMemo(createVideoRefreshScope, [epoch, playbackSession, trackId, bvid, cid, revision, canPlayVideo])
  useLayoutEffect(() => videoRefresh.activate(), [videoRefresh])
  const [readyFrame, setReadyFrame] = useState<{scope: typeof videoRefresh; url: string}>()
  const ready = useCallback((url: string) => setReadyFrame({scope: videoRefresh, url}), [videoRefresh, setReadyFrame])
  const [failedFrame, setFailedFrame] = useState<{scope: typeof videoRefresh; issue: PlaybackIssue}>()
  const fail = useCallback(
    (issue: PlaybackIssue) => {
      if (epoch === accountEpoch() && playbackSession === logicalPlaybackIdentity() && !isPlaybackOffline()) setFailedFrame({scope: videoRefresh, issue})
    },
    [epoch, playbackSession, videoRefresh]
  )
  const sourceKey = accountKeyAt(epoch, 'large-video', trackId, bvid, cid, revision)
  const source = useQuery({
    queryKey: sourceKey,
    queryFn: () => getDiagnosticVideoSource(bvid, cid),
    enabled: canPlayVideo && cid > 0,
    retry: false
  })
  const sourceFailure = source.isError && !source.data && !source.isFetching ? videoSourceIssue(source.error) : null
  const frameFailure = failedFrame?.scope === videoRefresh ? failedFrame.issue : null
  const videoFailure = canPlayVideo ? (frameFailure ?? sourceFailure) : null
  const mediaIssue = error || videoFailure
  const video = canPlayVideo && !videoFailure
  if (fullscreenRequested && !video) setFullscreen(false)
  const fullscreen = fullscreenRequested && video
  const videoRatio = videoAspect.trackId === current?.id ? videoAspect.ratio : 16 / 9
  const coverRatio = coverAspect && coverAspect.url === current?.coverUrl ? coverAspect.ratio : 1
  const mediaFit = fitMediaFrame(stageSize.width, stageSize.height, wideMedia && !video ? coverRatio : videoRatio)
  const wasFullscreen = useRef(false)
  useLayoutEffect(() => {
    if (!fullscreen) {
      if (wasFullscreen.current) {
        const target = trigger.current ?? player.current?.querySelector<HTMLButtonElement>('.large-player-modes [aria-pressed="true"]')
        target?.focus({preventScroll: true})
      }
      wasFullscreen.current = false
      return
    }
    wasFullscreen.current = true
    if (settings) return
    if (!shown) document.querySelector<HTMLElement>('.large-video-surface')?.focus({preventScroll: true})
    else if (!document.activeElement?.closest('.large-video-controls')) document.querySelector<HTMLElement>('.large-video-controls button')?.focus({preventScroll: true})
  }, [fullscreen, shown, settings])
  const reloadVideo = useCallback(
    (compatible: boolean) =>
      videoRefresh.refresh(
        () => video && !isPlaybackOffline() && epoch === accountEpoch() && playbackSession === logicalPlaybackIdentity(),
        () => getDiagnosticVideoSource(bvid, cid, true, compatible || isAndroid, source.data?.diagnostic),
        fresh => {
          setReadyFrame(undefined)
          sourceClient.setQueryData(accountKeyAt(epoch, 'large-video', trackId, bvid, cid, revision), fresh)
        }
      ),
    [videoRefresh, video, epoch, playbackSession, bvid, cid, source.data?.diagnostic, sourceClient, trackId, revision, setReadyFrame]
  )
  const videoReady = video && readyFrame?.scope === videoRefresh && readyFrame.url === source.data?.videoUrl
  const danmaku = useLargeDanmaku(cid, videoReady)
  useEffect(() => {
    if (!fullscreen || !isAndroid) {
      return
    }
    void controlMobileAudio('videoFullscreen', 1).catch(() => undefined)
    return () => {
      void controlMobileAudio('videoFullscreen', 0).catch(() => undefined)
    }
  }, [fullscreen])
  useEffect(() => {
    if (!fullscreen) return
    const back = (e: Event) => {
      if (document.querySelector('.large-dialog,[data-overflow-panel]')) {
        return
      }
      e.preventDefault()
      if (!shown) {
        setShown(true)
        setActivity(n => n + 1)
        return
      }
      setFullscreen(false)
    }
    window.addEventListener('bilimusic-back', back)
    return () => window.removeEventListener('bilimusic-back', back)
  }, [fullscreen, shown])
  useEffect(() => {
    if (!fullscreen || settings || chapters.directoryOpen) {
      return
    }
    const timer = window.setTimeout(() => {
      setShown(false)
    }, 3500)
    return () => clearTimeout(timer)
  }, [fullscreen, settings, activity, chapters.directoryOpen])
  const reveal = () => {
    setShown(true)
    setActivity(n => n + 1)
  }
  const backLabel = duplicatePreview ? '返回查重' : '返回浏览'
  const backButton = (
    <button className="large-text-button" data-visual-control="back" data-visual-binding="back" data-focus="player-back" aria-label={backLabel} onClick={onBack}>
      <ArrowLeft />
      <span>{backLabel}</span>
    </button>
  )
  if (!current) return <header className="large-player-header">{backButton}</header>
  const title = chapters.song?.title || current.displayTitle || current.title
  const queueButton = (
    <button data-visual-control="queue" data-visual-binding="queue" aria-label="队列" onClick={onQueue}>
      <ThemeControlIcon slot="queue" vectorSlot="list-video">
        <ListVideo />
      </ThemeControlIcon>
      <span>队列</span>
    </button>
  )
  const issue = mediaIssue && (
    <div className="large-error" role="alert">
      <PlaybackErrorText issue={mediaIssue} />
      <div className="playback-issue-actions">
        {(!error || playbackFailed) && (
          <button
            type="button"
            onClick={() => {
              if (error) void usePlayerStore.getState().toggle()
              else setRevision(value => value + 1)
            }}
          >
            重试
          </button>
        )}
        <CopyPlaybackDiagnostics issue={mediaIssue} track={current} />
      </div>
    </div>
  )
  const frame = (
    <>
      {source.data ? (
        <SyncedVideo key={current.id} onReload={reloadVideo} src={source.data.videoUrl} poster={current.coverUrl} track={current} codecs={source.data.codecs} diagnostic={source.data.diagnostic} active onReady={ready} onFailed={fail} />
      ) : (
        <VideoStartup key={current.id} poster={current.coverUrl} message="正在准备画面…" />
      )}
    </>
  )
  const modeSwitch = (
    <div className="large-player-modes" role="group" aria-label="播放界面" data-visual-control="lyrics" data-visual-binding="display.toggle">
      {(Object.keys(playerModes) as PlayerMode[])
        .filter(value => !local || value !== 'video')
        .map(value => (
          <button key={value} type="button" data-focus={`player-${value === 'cover' ? 'music' : value}`} data-focus-down={value === 'video' && video ? 'video-fullscreen' : undefined} aria-pressed={mode === value} onClick={() => chooseMode(value)}>
            {playerModes[value]}
          </button>
        ))}
    </div>
  )
  const headerHeading = (
    <div className="large-player-heading">
      <h1 title={title}>{title}</h1>
      <p>
        <SleepStatus />
        {chapters.song?.artist ?? trackSubtitle(current)}
      </p>
    </div>
  )
  const replaceVideoButton =
    current.importedEntry?.trackId === current.id ? (
      <button aria-label="更换视频" onClick={() => setReplacingVideo(current)}>
        <RefreshCw />
        <span>更换视频</span>
      </button>
    ) : null
  const mediaPane = (
    <div className="large-media-stage" ref={mediaStage}>
      <div
        className="large-media-frame"
        style={stageSize.width ? mediaFit : undefined}
        onLoadedMetadataCapture={e => {
          const element = e.target
          if (element instanceof HTMLVideoElement && element.videoWidth && element.videoHeight) setVideoAspect({trackId: current.id, ratio: element.videoWidth / element.videoHeight})
        }}
      >
        {video ? (
          <div
            className={`large-video${fullscreen ? ' expanded' : ''}`}
            role={fullscreen ? 'dialog' : undefined}
            aria-modal={fullscreen ? true : undefined}
            aria-label={fullscreen ? '全屏视频' : '视频小窗'}
            onPointerMove={fullscreen ? reveal : undefined}
            onKeyDownCapture={
              fullscreen
                ? e => {
                    if (!shown) {
                      e.preventDefault()
                      e.stopPropagation()
                      reveal()
                    } else reveal()
                  }
                : undefined
            }
          >
            {frame}
            {videoReady && danmaku.visible && danmaku.query.data && <DanmakuCanvas items={danmaku.query.data} scale={danmaku.size} opacity={danmaku.opacity} density={2 ** (danmaku.density - 3)} />}
            {!fullscreen && (
              <button
                tabIndex={-1}
                aria-hidden="true"
                className="large-video-tap"
                onClick={() => {
                  setFullscreen(true)
                  reveal()
                }}
              />
            )}
            {fullscreen && (
              <>
                <button className="large-video-surface" tabIndex={shown ? -1 : 0} aria-label="显示视频播放控制" onClick={reveal} />
                <div className="large-video-controls" hidden={!shown} onFocus={reveal}>
                  <header>
                    <button
                      onClick={() => {
                        setFullscreen(false)
                      }}
                    >
                      <ArrowLeft />
                      退出全屏
                    </button>
                    <strong>{chapters.song?.title ?? current.title}</strong>
                    <button aria-pressed={danmaku.visible} aria-label={danmaku.visible ? '关闭弹幕' : '显示弹幕'} onClick={danmaku.toggle}>
                      <MessageSquareText />
                      弹幕
                    </button>
                    <ChapterTrigger model={chapters} variant="text" />
                    <button onClick={() => setSettings(true)}>
                      <Settings2 />
                      播放设置
                    </button>
                  </header>
                  <LargeProgress chapters={chapters.items} />
                  <LargeControls />
                </div>
              </>
            )}
          </div>
        ) : (
          <span className="large-player-cover" data-theme-part="cover-frame">
            <Artwork adaptAspect variant="progressive" className="large-player-cover-artwork" src={current.coverUrl} onAspectRatio={ratio => setCoverAspect({url: current.coverUrl, ratio})} />
          </span>
        )}
      </div>
      {video && !fullscreen && (
        <button
          ref={trigger}
          className="large-video-open"
          aria-label="全屏播放视频"
          data-focus="video-fullscreen"
          data-focus-left="player-back"
          data-focus-up="player-back"
          style={{'--large-frame-right': `${(stageSize.width - mediaFit.width) / 2}px`, '--large-frame-bottom': `${(stageSize.height - mediaFit.height) / 2}px`} as CSSProperties}
          onClick={() => {
            setFullscreen(true)
            reveal()
          }}
        >
          <Expand />
          <span>全屏</span>
        </button>
      )}
    </div>
  )
  const titleBlock = (
    <div className="large-player-title">
      <h1 title={wideMedia ? title : undefined}>{title}</h1>
      <p>{chapters.song?.artist ?? trackSubtitle(current)}</p>
    </div>
  )
  const progressElement = <LargeProgress chapters={chapters.items} />
  const controlsElement = <LargeControls />
  const favoriteButton = local ? null : (
    <button className={current.liked ? 'liked' : ''} data-visual-control="favorite" data-visual-binding="favorite" aria-pressed={current.liked} aria-label={current.liked ? '取消喜欢' : '喜欢'} onClick={onFavorite}>
      <Heart fill={current.liked ? 'currentColor' : 'none'} />
    </button>
  )
  const collectionButton = (
    <button aria-label="选集" onClick={() => navigate({kind: 'collection', item: {bvid: current.source.bvid, title: current.videoTitle || current.title, coverUrl: current.coverUrl || '', uploaderName: current.source.uploaderName || '', folderId: ''}})}>
      <ListVideo />
      <span>选集</span>
    </button>
  )
  const settingsButton = (
    <button aria-label="设置" onClick={() => setSettings(true)}>
      <Settings2 />
      <span>设置</span>
    </button>
  )
  const moreButton = (
    <button aria-label="当前歌曲更多操作" onClick={() => onMore(current)}>
      ···
    </button>
  )
  const lyricsContent = chapters.directoryOpen && !fullscreen && !lyricsOnly ? <LargeChapterDirectory model={chapters} /> : <LargeLyrics track={current} toolsHost={lyricTools} density={density} fullStage={lyricsOnly} />
  const lyricsToolsHost = <div className="large-lyrics-tools-host" ref={setLyricTools} />
  const largeSlots: VisualHostSlots = {
    back: backButton,
    ...(lyricsOnly ? {heading: headerHeading} : {}),
    ...(!lyricsOnly ? {toolbar: <ChapterTrigger model={chapters} variant="text" />} : {}),
    queue: lyricsOnly ? null : queueButton,
    ...(!lyricsOnly && replaceVideoButton ? {replace_video: replaceVideoButton} : {}),
    lyrics_toggle: modeSwitch,
    cover: lyricsOnly ? null : mediaPane,
    title: lyricsOnly ? null : titleBlock,
    progress: lyricsOnly ? null : progressElement,
    transport: lyricsOnly ? null : controlsElement,
    ...(!lyricsOnly && issue ? {error: issue} : {}),
    lyrics: lyricsContent,
    favorite: favoriteButton,
    mode: <PlaybackModeButton />,
    ...(!local && !lyricsOnly ? {collection: collectionButton} : {}),
    ...(lyricsOnly ? {lyrics_queue: queueButton, lyrics_chapter: <ChapterTrigger model={chapters} variant="text" />, lyrics_progress: progressElement, lyrics_transport: controlsElement} : {}),
    actions: (
      <>
        {settingsButton}
        {!lyricsOnly && moreButton}
      </>
    ),
    volume: null,
    lyrics_tools: lyricsToolsHost,
    ...(lyricsOnly && issue ? {lyrics_error: issue} : {})
  }
  const builtinPage = isBuiltinLayoutSurface(largeSurface)
  const preserveVideoRegions = video && largeSurface ? ['player.cover'] : undefined
  const activeLargeSurface = largeSurface && preserveVideoRegions ? withOptionRegionsPreserved(largeSurface, preserveVideoRegions) : largeSurface
  const largeNodeClasses = lyricsOnly ? {...BUILTIN_LARGE_NODE_CLASSES, 'large.info': ''} : BUILTIN_LARGE_NODE_CLASSES
  const layoutCallbacks = {
    onBack,
    onExpand: onBack,
    onQueue,
    onFavorite,
    onDisplayToggle: () => chooseMode(mode === 'lyrics' ? 'cover' : 'lyrics')
  }
  return (
    <div ref={player} className={`large-player${fullscreen ? ' is-fullscreen' : ''}`} data-mode={mode} data-density={density} data-wide-media={(wideMedia && !lyricsOnly) || undefined} data-media-error={mediaIssue ? true : undefined}>
      <LyricsBackdrop cover={lyricsOnly ? undefined : current.coverUrl} />
      {activeLargeSurface ? (
        <VisualLayoutView
          snapshot={activeLargeSurface.snapshot ?? visualSelection}
          layout={activeLargeSurface.layout}
          layoutRef={activeLargeSurface.layoutRef}
          layoutEntry={activeLargeSurface.entry}
          origin={activeLargeSurface.origin}
          surface={activeLargeSurface.surface}
          params={activeLargeSurface.params}
          appearance={activeLargeSurface.appearance}
          override={activeLargeSurface.override}
          slots={builtinPage ? largeSlots : {lyrics: largeSlots.lyrics, playbackStatus: <SleepStatus inline />}}
          nodeClasses={builtinPage ? largeNodeClasses : undefined}
          preserveOptionRegions={preserveVideoRegions}
          callbacks={layoutCallbacks}
          chapters={chapters.items}
          className={builtinPage ? 'builtin-large-layout' : 'external-large-layout'}
        />
      ) : null}
      {chapters.directoryOpen && (fullscreen || lyricsOnly) && (
        <LargeDialog title="章节" drawer className="large-chapters-dialog" onClose={chapters.close}>
          <ChapterRows
            items={chapters.items}
            duration={chapters.duration}
            focusCurrent
            onSeek={seconds => {
              chapters.seek(seconds)
              chapters.close()
            }}
          />
        </LargeDialog>
      )}
      {replacingVideo && (
        <PlayingVideoReplacement
          track={replacingVideo}
          onClose={() => setReplacingVideo(null)}
          renderDialog={body => (
            <LargeDialog title="更换视频" className="import-match-large-dialog" onClose={() => setReplacingVideo(null)}>
              {body}
            </LargeDialog>
          )}
        />
      )}
      {settings && (
        <LargeDialog className="large-playback-settings" title="播放设置" onClose={() => setSettings(false)}>
          <div className="large-setting-stack" data-video={video || undefined}>
            <PlaybackSettings track={current} kind="audio" onChanged={reloadCurrentAudioSource} />
            {video && <PlaybackSettings track={current} kind="video" onChanged={() => setRevision(n => n + 1)} />}
            <button type="button" data-focus="player-composition" onClick={() => setCompositionOpen(true)}>
              <SlidersHorizontal />
              <span>自定义播放搭配</span>
            </button>
            <RateSetting />
            {video && <LargeDanmakuSettings state={danmaku} />}
            {!local && (
              <>
                <CaptionSetting inSettings />
                <CaptionLanguageSetting />
                <TrackTrimEntry
                  track={current}
                  onOpen={() => {
                    setSettings(false)
                    setTrimOpen(true)
                  }}
                />
              </>
            )}
            <button
              onClick={() => {
                setSettings(false)
                onSleep()
              }}
            >
              <Timer />
              定时暂停
            </button>
          </div>
        </LargeDialog>
      )}
      {compositionOpen && <CompositionEditorDialog large initialTarget={largeSurface?.target ?? 'layout:large-screen'} onClose={() => setCompositionOpen(false)} />}
      {current && !local && trimOpen && <TrackTrimDialog key={current.id} track={current} onClose={() => setTrimOpen(false)} />}
    </div>
  )
}
function LargeChapterDirectory({model}: {readonly model: PlaybackChapters}) {
  const panel = useRef<HTMLElement>(null)
  useOverlayDismiss(panel, true, model.close)
  return (
    <section ref={panel} className="large-lyrics large-chapter-directory" aria-label="章节">
      <header>
        <h2>章节</h2>
        {model.switchSource ? (
          <button type="button" data-focus="chapter-source" onClick={model.switchSource}>
            {model.origin === 'official' ? '切换到自定义' : '切换到 B 站章节'}
          </button>
        ) : (
          <small>{model.origin === 'official' ? 'B 站章节' : '自定义'}</small>
        )}
        <button type="button" className="large-icon" aria-label="收起章节" onClick={model.close}>
          <X />
        </button>
      </header>
      <ChapterRows items={model.items} duration={model.duration} focusCurrent onSeek={model.seek} />
    </section>
  )
}

function RateSetting() {
  const rate = usePlayerStore(s => s.rate)
  return (
    <section className="large-setting-section">
      <h3>播放速度</h3>
      <div className="large-options">
        {playbackRates.map(r => (
          <button key={r} aria-pressed={rate === r} onClick={() => void usePlayerStore.getState().setRate(r)}>
            {r}×
          </button>
        ))}
      </div>
    </section>
  )
}
function CaptionSetting({inSettings = false}: {readonly inSettings?: boolean}) {
  const {mode, setMode, choice} = useBiliSubtitles()
  if (inSettings) return <SubtitleModeSetting mode={mode} onChange={setMode} />
  return (
    <button type="button" className="large-caption-toggle" aria-pressed={mode !== 'off'} onClick={() => setMode(mode === 'off' ? 'lyrics' : 'off')}>
      {choice?.ai ? <Sparkles /> : <Captions />}
      <span>{choice?.ai ? 'AI 字幕' : '视频字幕'}</span>
    </button>
  )
}

function CaptionLanguageSetting() {
  const {active, choices, choice, select} = useBiliSubtitles()
  if (!active || choices.length < 2) return null
  return <TouchOptions icon={<Captions />} label="字幕版本" selected={choice?.language ?? ''} options={choices.map(({language, label}) => ({value: language, label: label || language}))} onChange={select} />
}

function largeLyricBaseScale() {
  try {
    const saved = Number(localStorage.getItem('large-lyrics-size'))
    return [0.85, 1, 1.2].includes(saved) ? saved : 1
  } catch {
    return 1
  }
}

function LargeLyrics({track, toolsHost, density, fullStage}: {readonly track: Track; readonly toolsHost: HTMLElement | null; readonly density: ReturnType<typeof playerViewportLayout>['density']; readonly fullStage: boolean}) {
  const visualLyricScale = useVisualLyricScale()
  const client = useQueryClient(),
    epoch = accountEpoch(),
    key = accountKeyAt(epoch, 'large-lyrics', track.id)
  const stored = useQuery({queryKey: key, queryFn: () => getStoredLyrics(track.id), networkMode: 'always'})
  const [enriched, setEnriched] = useState<{stored: StoredLyrics; lines: LyricLine[]}>()
  const [chooserOpen, setChooserOpen] = useState(false)
  const [biasOpen, setBiasOpen] = useState(false),
    [biasBusy, setBiasBusy] = useState(false),
    [biasError, setBiasError] = useState('')
  useEffect(() => {
    let alive = true
    if (stored.data) {
      void enrichStoredLyricLines(stored.data)
        .then(lines => {
          if (alive && lines) setEnriched({stored: stored.data!, lines})
        })
        .catch(() => undefined)
    }
    return () => {
      alive = false
    }
  }, [stored.data])
  useEffect(() => {
    const update = (event: Event) => {
      const value = (event as CustomEvent<StoredLyrics>).detail
      if (value.trackId !== track.id || epoch !== accountEpoch()) return
      void client.cancelQueries({queryKey: key, exact: true}, {revert: false})
      client.setQueryData(key, value)
    }
    window.addEventListener('bilimusic-lyrics-updated', update)
    return () => window.removeEventListener('bilimusic-lyrics-updated', update)
  }, [track.id, client, epoch])
  const chapter = usePlayingChapter()
  const captions = useBiliSubtitles(),
    bias = captions.lines || chapter ? 0 : stored.data?.biasMs || 0
  const matched = useMemo(() => (stored.data ? storedLyricLines(stored.data) : []), [stored.data])
  const timedMatch = useMemo(() => hasTimedLyrics(stored.data?.rawText), [stored.data?.rawText])
  const lines = captions.lines ?? chapter?.lines ?? (enriched && enriched.stored === stored.data ? enriched.lines : matched)
  const timed = Boolean(captions.lines) || (chapter?.timed ?? timedMatch)
  const Line = timed ? 'button' : 'p'
  const canAdjustBias = !chapter && timedMatch && !captions.lines
  const applyBiasConflict = (latest: StoredLyrics | null) => {
    if (client.getQueryData(key) !== stored.data) return
    client.setQueryData(key, latest)
    if (latest) window.dispatchEvent(new CustomEvent('bilimusic-lyric-bias', {detail: latest}))
  }
  const autoAlignment = useAutoLyricAlignment({track, stored: stored.data, lines, enabled: false, manualEnabled: track.source.provider === 'bilibili' && biasOpen && canAdjustBias && !biasBusy, biasOpen, onAligned: () => setBiasError(''), onConflict: applyBiasConflict})
  const [supplementPreference, setSupplementPreference] = useState<LyricSupplement>(() => {
    const saved = localStorage.getItem('lyrics-supplement')
    return saved === 'romanization' || saved === 'translation' ? saved : 'off'
  })
  const supplementModes = useMemo(() => lyricSupplementModes(lines), [lines])
  const supplementMode = !captions.lines && supplementModes.includes(supplementPreference) ? supplementPreference : 'off'
  const cycleSupplement = () => {
    const next = nextLyricSupplement(supplementMode, supplementModes)
    setSupplementPreference(next)
    localStorage.setItem('lyrics-supplement', next)
  }
  const supplementLabel = `附加歌词：${supplementMode === 'romanization' ? '音译' : supplementMode === 'translation' ? '翻译' : '关闭'}，点击切换`
  const [index, setIndex] = useState(-1),
    [focusedIndex, setFocusedIndex] = useState<number | null>(null)
  const viewport = useRef<HTMLElement>(null),
    scroll = useRef<HTMLDivElement>(null),
    [viewportSize, setViewportSize] = useState({width: 0, height: 0, fontSize: 0})
  const [windowBrowsing, setWindowBrowsing] = useState(false)
  const browsing = useRef(false),
    resumeTimer = useRef(0),
    [browseRevision, setBrowseRevision] = useState(0)
  const gesture = useRef({y: 0, moved: false})
  const resumeFollowing = () => {
    clearTimeout(resumeTimer.current)
    browsing.current = false
    setWindowBrowsing(false)
    setFocusedIndex(null)
    setBrowseRevision(n => n + 1)
  }
  const pauseFollowing = () => {
    if (!browsing.current && lyricRange.windowed && scroll.current) {
      scroll.current.scrollTo({top: scroll.current.scrollTop, behavior: 'instant'})
      lyricRange.updateBrowse()
      setWindowBrowsing(true)
    }
    browsing.current = true
    clearTimeout(resumeTimer.current)
  }
  const resumeLater = () => {
    clearTimeout(resumeTimer.current)
    resumeTimer.current = window.setTimeout(resumeFollowing, 5000)
  }
  useEffect(() => () => clearTimeout(resumeTimer.current), [])
  const {width: viewportWidth, height: viewportHeight, fontSize} = viewportSize
  const rows = lyricRowCount(viewportHeight, supplementMode !== 'off', fontSize)
  useLayoutEffect(() => {
    const element = viewport.current
    if (!element) return
    return observePlayerBox(element, () => {
      const style = getComputedStyle(element)
      const width = element.clientWidth,
        height = element.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0),
        fontSize = fullStage && scroll.current ? parseFloat(getComputedStyle(scroll.current).fontSize) || 0 : 0
      setViewportSize(previous => (previous.width === width && previous.height === height && previous.fontSize === fontSize ? previous : {width, height, fontSize}))
    })
  }, [density, fullStage, lines.length, visualLyricScale])
  useEffect(() => {
    resumeFollowing()
  }, [track.id, stored.data, captions.lines, fullStage])
  useEffect(() => {
    setChooserOpen(false)
    setBiasOpen(false)
  }, [track.id])
  const clock = useCallback(() => playbackClock() * 1000 - bias, [bias])
  const playing = usePlayerStore(state => state.status === 'playing')
  useEffect(() => {
    if (!timed) {
      setIndex(-1)
      return
    }
    const update = () => setIndex(lyricAt(lines, clock()))
    update()
    const timer = window.setInterval(update, 100)
    return () => clearInterval(timer)
  }, [timed, lines, clock])
  const adjustBias = async (delta: number) => {
    if (!stored.data || !canAdjustBias || biasBusy || autoAlignment.busy || epoch !== accountEpoch()) return
    const playingTrack = usePlayerStore.getState().current
    if (playingTrack?.id !== track.id) return
    const valid = () => epoch === accountEpoch() && usePlayerStore.getState().current === playingTrack
    setBiasBusy(true)
    setBiasError('')
    try {
      const next = await setStoredLyricsBias(track.id, roundedLyricBias(stored.data.biasMs + delta), stored.data, 'manual')
      if (valid()) window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: next}))
    } catch (error) {
      if (valid()) {
        if (error instanceof LyricBiasConflict) applyBiasConflict(error.lyrics)
        setBiasError(commandErrorMessage(error))
      }
    } finally {
      setBiasBusy(false)
    }
  }
  const rowHeight = Math.max(44, (viewportHeight - (rows - 1) * 6) / rows)
  const lyricRange = useLyricWindow(lines, focusedIndex ?? index, windowBrowsing, scroll, rowHeight + 6, 0.5)
  const lastCentered = useRef('')
  useLayoutEffect(() => {
    if (!timed || browsing.current) return
    const container = scroll.current,
      at = focusedIndex ?? Math.max(0, index)
    const line = container?.querySelector<HTMLElement>(`[data-lyric-index="${at}"]`)
    if (!container || !line) return
    const offset = line.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
    const next = centeredLyricScroll(offset, line.clientHeight, container.clientHeight, container.scrollHeight)
    const identity = `${track.id}:${supplementMode}:${fullStage}:${viewportWidth}:${viewportHeight}:${fontSize}`
    // Lyrics follow the song, so line changes stay smooth even under reduced
    // motion (the car edition runs with "best performance" a lot). Only the
    // first centering of a new track/lyric identity jumps.
    const distant = lyricRange.windowed && Math.abs(next - container.scrollTop) > container.clientHeight * 3
    if (lastCentered.current === identity && !distant) container.scrollTo({top: next, behavior: 'smooth'})
    else container.scrollTop = next
    lastCentered.current = identity
  }, [timed, index, focusedIndex, lines, viewportWidth, viewportHeight, fontSize, rows, supplementMode, browseRevision, track.id, fullStage, lyricRange.windowed])
  const tools = (
    <div className="large-lyrics-tools">
      {!captions.lines && supplementModes.length > 1 && (
        <button className="large-supplement-toggle" aria-label={supplementLabel} title={supplementLabel} aria-pressed={supplementMode !== 'off'} onClick={cycleSupplement}>
          <span aria-hidden="true">{supplementMode === 'romanization' ? '音' : supplementMode === 'translation' ? '译' : '原'}</span>
        </button>
      )}
      {!chapter && (
        <button aria-label="匹配歌词" onClick={() => setChooserOpen(true)}>
          <Search />
          <span>匹配歌词</span>
        </button>
      )}
      {canAdjustBias && (
        <button
          aria-label="歌词偏移"
          onClick={() => {
            autoAlignment.openBiasEditor()
            setBiasOpen(true)
          }}
        >
          <SlidersHorizontal />
          <span>歌词偏移</span>
        </button>
      )}
    </div>
  )
  return (
    <section
      ref={viewport}
      className="large-lyrics"
      onFocusCapture={e => {
        const target = e.target.closest<HTMLElement>('[data-lyric-index]')
        if (target && e.currentTarget.contains(target) && !browsing.current) setFocusedIndex(Number(target.dataset.lyricIndex))
      }}
      onBlurCapture={e => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocusedIndex(null)
      }}
      aria-label={captions.active ? '字幕' : '歌词'}
    >
      {lines.length ? (
        <div
          ref={scroll}
          className="large-lyric-window"
          role="presentation"
          data-supplement={supplementMode}
          data-windowed={lyricRange.windowed || undefined}
          style={{'--large-lyric-row-height': `${rowHeight}px`, '--large-lyric-inset': `${timed ? Math.max(0, (viewportHeight - rowHeight) / 2) : 0}px`, ...(visualLyricScale > 1 ? {'--large-lyric-scale': String(largeLyricBaseScale() * visualLyricScale)} : {})} as CSSProperties}
          onPointerDown={e => {
            gesture.current = {y: e.clientY, moved: false}
            if (e.pointerType !== 'mouse') pauseFollowing()
          }}
          onPointerMove={e => {
            if (Math.abs(e.clientY - gesture.current.y) > 8 && e.buttons) gesture.current.moved = true
          }}
          onPointerCancel={() => {
            gesture.current.moved = true
            resumeLater()
          }}
          onPointerUp={() => {
            if (browsing.current) resumeLater()
          }}
          onWheel={() => {
            pauseFollowing()
            resumeLater()
          }}
          onScroll={() => {
            if (browsing.current) {
              lyricRange.updateBrowse()
              resumeLater()
            }
          }}
          onClickCapture={e => {
            if (gesture.current.moved && e.detail > 0) {
              e.preventDefault()
              e.stopPropagation()
            }
          }}
          onKeyDown={e => {
            if (!timed || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
            const target = (e.target as HTMLElement).closest<HTMLElement>('[data-lyric-index]')
            if (!target) return
            const next = Number(target.dataset.lyricIndex) + (e.key === 'ArrowDown' ? 1 : -1)
            const destination = scroll.current?.querySelector<HTMLElement>(`[data-lyric-index="${next}"]`)
            if (!destination) return
            e.preventDefault()
            e.stopPropagation()
            clearTimeout(resumeTimer.current)
            browsing.current = false
            setWindowBrowsing(false)
            destination.focus({preventScroll: true})
            setFocusedIndex(next)
          }}
        >
          {lyricRange.topSpacerPx > 0 && <div aria-hidden="true" style={{flex: 'none', height: lyricRange.topSpacerPx - 6}} />}
          {lines.slice(lyricRange.start, lyricRange.end).map((line, offset) => {
            const at = lyricRange.start + offset
            return (
              <Line
                key={`${at}:${line.timeMs}`}
                data-lyric-index={at}
                className={`large-lyric-line${timed && at === index ? ' active' : timed && at < index ? ' past' : ''}`}
                aria-current={timed && at === index ? 'true' : undefined}
                onClick={
                  timed
                    ? () => {
                        resumeFollowing()
                        usePlayerStore.getState().seek((line.timeMs + bias) / 1000)
                      }
                    : undefined
                }
              >
                <span className="large-lyric-original">
                  <WordLyric line={line} active={timed && at === index} timeMs={clock()} clock={playing ? clock : undefined} />
                </span>
                {supplementMode !== 'off' && line[supplementMode] && <span className="large-lyric-secondary">{line[supplementMode]}</span>}
              </Line>
            )
          })}
          {lyricRange.bottomSpacerPx > 0 && <div aria-hidden="true" style={{flex: 'none', height: lyricRange.bottomSpacerPx - 6}} />}
        </div>
      ) : (
        <div className="large-lyrics-empty">
          <Music2 />
          <h2>{captions.busy || stored.isPending ? '正在寻找歌词…' : '暂无歌词'}</h2>
          {captions.message && <p>{captions.message}</p>}
          {track.source.provider === 'bilibili' && <CaptionSetting />}
        </div>
      )}
      {lines.length > 0 && captions.message && (
        <p className="large-caption-notice" role="status">
          {captions.message}
        </p>
      )}
      {toolsHost && createPortal(tools, toolsHost)}
      {chooserOpen && <LargeLyricSearch key={track.id} track={track} stored={stored.data} onClose={() => setChooserOpen(false)} onSaved={captions.clearOverride} />}
      {biasOpen && canAdjustBias && (
        <LargeDialog title="歌词偏移" onClose={() => setBiasOpen(false)}>
          <p className="large-muted">{((stored.data?.biasMs || 0) / 1000).toFixed(1)} 秒</p>
          <div className="large-options">
            {track.source.provider === 'bilibili' && (
              <button disabled={autoAlignment.busy || biasBusy} aria-busy={autoAlignment.busy} onClick={() => void autoAlignment.run()}>
                {autoAlignment.busy ? <LoaderCircle className="spin" /> : <Sparkles />}自动对齐
              </button>
            )}
            <button aria-disabled={biasBusy || autoAlignment.busy} onClick={() => void adjustBias(-500)}>
              提前 0.5秒
            </button>
            <button aria-disabled={biasBusy || autoAlignment.busy} onClick={() => void adjustBias(500)}>
              延后 0.5秒
            </button>
            <button aria-disabled={biasBusy || autoAlignment.busy} onClick={() => void adjustBias(-(stored.data?.biasMs || 0))}>
              重置
            </button>
          </div>
          {(biasError || autoAlignment.message) && (
            <p className={biasError || autoAlignment.failed ? 'large-error' : 'large-muted'} role={biasError || autoAlignment.failed ? 'alert' : 'status'}>
              {biasError || autoAlignment.message}
            </p>
          )}
        </LargeDialog>
      )}
    </section>
  )
}
