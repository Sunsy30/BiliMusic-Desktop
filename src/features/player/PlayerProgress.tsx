import {useContext, useState, type ReactNode} from 'react'
import {SeekPreviewRatio} from '../visual/seekPreview'
import {logicalPlaybackIdentity, usePlayerStore} from './playerStore'
import {currentPlaybackSessionKey, playbackSessionKey} from './playbackSession'
import {ChapterSeekRange} from '../chapters/ChapterSeekRange'
import type {PlaybackChapter} from '../../domain/playbackChapters'
import {formatDuration} from '../../shared/time'

export type PlaybackProgressBarProps = {
  readonly position: number
  readonly duration: number
  readonly trackId?: string
  readonly sessionKey?: string
  readonly getSessionKey?: () => string | undefined
  readonly onSeek: (seconds: number) => void
  readonly chapters?: readonly PlaybackChapter[]
  readonly endControl?: ReactNode
  readonly statusPrefix?: ReactNode
  readonly className?: string
  readonly ariaLabel?: string
  readonly compact?: boolean
  readonly chapterTime?: boolean
  readonly focus?: string
  readonly disabled?: boolean
  readonly mountId?: string
  readonly controlId?: string
}

/** Shared progress surface for dock/page progress and the official host
 * progress control. SeekRange owns pointer gestures, chapter preview and
 * cancellation; both entry points only subscribe to their own time fields and
 * bind gestures to the real playback session plus occurrence instead of track id. */
export function PlaybackProgressBar({position, duration, trackId, sessionKey, getSessionKey, onSeek, chapters, endControl, statusPrefix, className = 'progress', ariaLabel = '播放进度', compact = false, chapterTime = false, focus, disabled = false, mountId, controlId}: PlaybackProgressBarProps) {
  const progressKey = sessionKey ?? trackId
  const [preview, setPreview] = useState<{key?: string; seconds: number}>()
  const dialRatio = useContext(SeekPreviewRatio)
  const displayPosition = dialRatio !== undefined && duration > 0 ? dialRatio * duration : position
  const shown = preview && preview.key === progressKey ? preview.seconds : displayPosition
  const classes = compact ? `${className} visual-host-progress-compact` : className
  return (
    <div className={classes} data-chapter-time={chapterTime ? true : undefined} data-visual-mount={mountId} data-visual-control={controlId ?? 'seek'} data-visual-binding="seek">
      <small>
        {statusPrefix}
        {formatDuration(shown, duration >= 3600)}
      </small>
      <ChapterSeekRange
        aria-label={ariaLabel}
        data-focus={focus}
        duration={duration}
        trackKey={progressKey}
        readTrackKey={getSessionKey}
        value={Math.max(0, Math.min(displayPosition, duration || 0))}
        disabled={disabled}
        chapters={chapters}
        onPreview={seconds => setPreview(seconds === undefined ? undefined : {key: progressKey, seconds})}
        onSeek={onSeek}
      />
      {endControl || <small>{formatDuration(duration)}</small>}
    </div>
  )
}

export function PlayerProgress({chapters, endControl}: {readonly chapters?: readonly PlaybackChapter[]; readonly endControl?: ReactNode}) {
  const position = usePlayerStore(state => state.progressSeconds)
  const duration = usePlayerStore(state => state.durationSeconds)
  const id = usePlayerStore(state => state.current?.id)
  const sessionKey = usePlayerStore(state => playbackSessionKey(logicalPlaybackIdentity(), state))
  return <PlaybackProgressBar className="progress" chapterTime={Boolean(endControl)} position={position} duration={duration} trackId={id} sessionKey={sessionKey} getSessionKey={currentPlaybackSessionKey} chapters={chapters} endControl={endControl} onSeek={seconds => usePlayerStore.getState().seek(seconds)} />
}
