import {accountEpoch} from '../../services/accountScope'
import {useState} from 'react'
import {ChevronRight, Minus, Plus, SkipForward} from '../../shared/icons'
import type {Track} from '../../domain/track'
import {clearTrackTrim, effectiveTrackBounds, formatTrackTrimSummary, MIN_PLAYABLE_SPAN_SECONDS, saveSelectedTrims, saveTrackTrim, useTrackTrim} from '../../services/trackTrim'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {formatDuration} from '../../shared/time'
import {usePlayerStore} from './playerStore'

function parseInput(raw: string) {
  if (!raw.trim()) return 0
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.min(36000, Math.round(parsed)) : 0
}

function TrimStepper({side, value, max, update, capture}: {readonly side: 'intro' | 'outro'; readonly value: number; readonly max: number; readonly update: (seconds: number) => void; readonly capture?: number}) {
  const label = side === 'intro' ? '片头' : '片尾'
  const id = `track-trim-${side}`
  return (
    <div className="track-trim-row">
      <label htmlFor={id}>
        跳过{label}
        <small>（秒）</small>
      </label>
      <div className="sleep-stepper-box">
        <button type="button" data-focus={`${id}-decrease`} aria-label={`${label}减少 1 秒`} disabled={value <= 0} onClick={() => update(value - 1)}>
          <Minus size={14} />
        </button>
        <input id={id} data-focus={id} type="number" inputMode="numeric" min={0} max={max} value={value} onChange={event => update(parseInput(event.target.value))} />
        <button type="button" data-focus={`${id}-increase`} aria-label={`${label}增加 1 秒`} disabled={value >= max} onClick={() => update(value + 1)}>
          <Plus size={14} />
        </button>
      </div>
      {capture !== undefined && (
        <button type="button" data-focus={`${id}-capture`} className="track-trim-capture" disabled={capture <= 0 || capture > max} onClick={() => update(capture)}>
          {side === 'intro' ? '取当前' : '取剩余'} {formatDuration(capture)}
        </button>
      )}
    </div>
  )
}

type TrimTarget = {track: Track; tracks?: never} | {tracks: readonly Track[]; track?: never}

function trimDuration(track: Track | undefined, isCurrent: boolean, playerDuration: number) {
  return isCurrent && playerDuration > 0 ? playerDuration : (track?.durationSeconds ?? 0)
}

export function TrackTrimDialog({track, tracks, onClose}: TrimTarget & {readonly onClose: () => void}) {
  const [session] = useState(() => ({epoch: accountEpoch(), scope: useTrackTrim.getState().scope}))
  const [error, setError] = useState('')
  const [ids] = useState(() => [...new Set(tracks?.map(item => item.id))])
  const entries = useTrackTrim(state => state.entries)
  const saved = entries[track?.id ?? ids[0]]
  const mixed = tracks && ids.some(id => entries[id]?.introSeconds !== saved?.introSeconds || entries[id]?.outroSeconds !== saved?.outroSeconds)
  const initial = mixed ? undefined : saved
  const currentId = usePlayerStore(state => state.current?.id)
  const playerDuration = usePlayerStore(state => state.durationSeconds)
  const progressSeconds = usePlayerStore(state => (track ? state.progressSeconds : 0))
  const isPlayingTrack = !!track && currentId === track.id
  const duration = trimDuration(track, isPlayingTrack, playerDuration)
  const maxTotal = duration > MIN_PLAYABLE_SPAN_SECONDS ? Math.floor(duration - MIN_PLAYABLE_SPAN_SECONDS) : 36000

  const [intro, setIntro] = useState(() => initial?.introSeconds ?? 0)
  const [outro, setOutro] = useState(() => initial?.outroSeconds ?? 0)

  const maxIntro = Math.max(0, maxTotal - outro)
  const maxOutro = Math.max(0, maxTotal - intro)
  const effective = effectiveTrackBounds({introSeconds: intro, outroSeconds: outro}, duration)
  const currentPos = Math.max(0, Math.round(progressSeconds))
  const outroFromCurrent = duration > 0 ? Math.max(0, Math.round(duration - currentPos)) : 0

  const updateIntro = (next: number) => setIntro(Math.max(0, Math.min(maxIntro, Math.round(next))))
  const updateOutro = (next: number) => setOutro(Math.max(0, Math.min(maxOutro, Math.round(next))))

  const applySelection = (start: number, end: number) => {
    const failure = saveSelectedTrims(ids, start, end, session.epoch, session.scope)
    if (failure) return setError(failure)
    const player = usePlayerStore.getState()
    if (player.current && ids.includes(player.current.id)) {
      const bounds = effectiveTrackBounds({introSeconds: start, outroSeconds: end}, player.durationSeconds || player.current.durationSeconds)
      if (player.progressSeconds < bounds.introSeconds) player.seek(bounds.introSeconds)
    }
    onClose()
  }

  const save = () => {
    if (!track) return applySelection(intro, outro)
    const cleanIntro = effective.introSeconds
    let cleanOutro = Math.max(0, outro)
    if (duration > 0) {
      cleanOutro = effective.endSeconds !== undefined ? Math.max(0, Math.round(duration - effective.endSeconds)) : 0
    }
    saveTrackTrim(track.id, cleanIntro, cleanOutro)
    if (isPlayingTrack && cleanIntro > 0 && usePlayerStore.getState().progressSeconds < cleanIntro) {
      usePlayerStore.getState().seek(cleanIntro)
    }
    onClose()
  }

  const clear = () => {
    if (!track) return applySelection(0, 0)
    clearTrackTrim(track.id)
    onClose()
  }

  const startPct = duration > 0 ? Math.min(100, (effective.introSeconds / duration) * 100) : 0
  const endSec = effective.endSeconds ?? duration
  const spanPct = duration > 0 ? Math.max(0, Math.min(100 - startPct, ((endSec - effective.introSeconds) / duration) * 100)) : 100

  return (
    <CollectionDialog title="跳过片头片尾" className="sleep-timer-settings track-trim-dialog" onClose={onClose}>
      <p className="track-trim-subtitle">
        {track ? (
          <span>{track.displayTitle || track.title}</span>
        ) : (
          <>
            将覆盖所选 {ids.length} 首的设置。每首至少保留 {MIN_PLAYABLE_SPAN_SECONDS} 秒，不足则完整播放。
          </>
        )}
        {duration > 0 && <small>总长 {formatDuration(duration)}</small>}
      </p>
      {duration > 0 && (
        <div className="track-trim-preview" aria-label="保留播放区间">
          <div className="track-trim-bar" aria-hidden="true">
            <span className="track-trim-active" style={{left: `${startPct}%`, width: `${spanPct}%`}} />
          </div>
          <div className="track-trim-range">
            <span>{formatDuration(effective.introSeconds)}</span>
            <small>{intro > 0 || outro > 0 ? `播放 ${formatDuration(Math.max(0, endSec - effective.introSeconds))}` : '完整播放'}</small>
            <span>{formatDuration(endSec)}</span>
          </div>
        </div>
      )}
      <form
        className="track-trim-form"
        onSubmit={event => {
          event.preventDefault()
          save()
        }}
      >
        <div className="track-trim-fields">
          <TrimStepper side="intro" value={intro} max={maxIntro} update={updateIntro} capture={isPlayingTrack ? currentPos : undefined} />
          <TrimStepper side="outro" value={outro} max={maxOutro} update={updateOutro} capture={isPlayingTrack && duration > 0 ? outroFromCurrent : undefined} />
        </div>
        {error && (
          <p role="alert" className="inline-error">
            {error}
          </p>
        )}
        <footer className="track-trim-footer">
          {(mixed || saved || (!tracks && (intro > 0 || outro > 0))) && (
            <button type="button" data-focus="trim-clear" className="sleep-timer-cancel" onClick={clear}>
              清除设置
            </button>
          )}
          <button type="submit" data-focus="trim-save" className="mobile-page-primary" disabled={!!tracks && !intro && !outro}>
            {tracks ? '统一应用' : '保存'}
          </button>
        </footer>
      </form>
    </CollectionDialog>
  )
}

export function TrackTrimEntry({track, onOpen}: {readonly track: Track; readonly onOpen: () => void}) {
  const saved = useTrackTrim(state => state.entries[track.id])
  return (
    <button type="button" className="sleep-timer-entry" onClick={onOpen}>
      <SkipForward size={18} />
      <span>跳过片头片尾</span>
      <small>{formatTrackTrimSummary(saved)}</small>
      <ChevronRight size={16} />
    </button>
  )
}
