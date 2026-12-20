import {createContext, useContext, useMemo, useRef, useState, type ReactNode} from 'react'
import {Artwork} from '../../shared/Artwork'
import {entryPlayer, usePlayerStore} from '../player/playerStore'
import {rowLabel, visibleRows} from '../player/entryPlayer'
import {VisualPlaybackProvider} from './VisualPlaybackProvider'
import {useVisualPlayback} from './visualPlayback'

type Mode = 'track' | 'lyrics' | 'queue'
type Rotary = {
  mode: Mode
  lyrics: () => void
  select: () => void
  move: (delta: number) => void
  display: ReactNode
}
const Context = createContext<Rotary | null>(null)

export function RotaryPlayer({children, guard, preview}: {children: ReactNode; preview: boolean; guard: () => boolean}) {
  const playback = useVisualPlayback()
  const [page, setPage] = useState<'track' | 'lyrics'>('track')
  const [selection, setSelection] = useState<{index: number; source: unknown} | null>(null)
  const current = playback.state.current
  const queue = usePlayerStore(s => preview ? undefined : s.queue)
  const entries = usePlayerStore(s => preview ? undefined : s.occurrences)
  const rows = useMemo(() => entries && visibleRows(entries), [entries])
  const count = rows?.length ?? queue?.length ?? (current ? 1 : 0)
  const playing = useMemo(() => rows ? rows.findIndex(row => row.queueEntryId === entries?.current)
    : queue?.findIndex(track => track.id === current?.id) ?? 0, [queue, current?.id, rows, entries])
  const source = entries ?? queue
  const cursor = selection?.source === source ? selection?.index ?? null : null
  const setCursor = (i: number | null) => setSelection(i === null ? null : {index: i, source})
  const mode = cursor === null ? page : 'queue'
  const index = Math.min(Math.max(0, count - 1), cursor ?? 0)
  const start = Math.max(0, Math.min(index - 1, count - 4))
  const toggleQueue = () => setCursor(cursor === null ? Math.max(0, playing) : null)
  function choose(i: number) {
    if (!guard() || preview || i < 0 || i >= count) return
    if (entries && rows) {
      if (entryPlayer.queue !== entries) return
      void entryPlayer.select(rows[i].queueEntryId)
    } else if (queue && usePlayerStore.getState().queue === queue) {
      void usePlayerStore.getState().play(queue[i])
    } else return
    setCursor(null)
    setPage('track')
  }
  const display = mode === 'queue' ? <div className="rotary-list">
    {Array.from({length: Math.min(count, 4)}, (_, n) => {
      const i = start + n
      return <button type="button" className="ui-btn ui-btn-ghost" key={i} aria-pressed={i === index} disabled={preview}
        onClick={() => choose(i)}>{rows ? rowLabel(rows[i], i) : queue?.[i]?.displayTitle || queue?.[i]?.title || current?.title}</button>
    })}
    {!count && '暂无歌曲'}
  </div> : mode === 'track' ? <div className="rotary-track">
    <Artwork src={current?.coverUrl} className="rotary-cover" variant="progressive" />
    <div><small>{playing >= 0 && count > 0 ? (playing + 1) + ' / ' + count : ''}</small>
      <strong>{current?.title || '暂无歌曲'}</strong><span>{current?.artist}</span></div>
  </div> : null
  const value: Rotary = {
    mode, display,
    lyrics: () => setPage('lyrics'),
    select: () => mode === 'queue' ? choose(index) : setPage(page === 'track' ? 'lyrics' : 'track'),
    move: delta => setSelection(s => s && {...s, index: Math.max(0, Math.min(count - 1, s.index + delta))})
  }
  return <Context.Provider value={value}>
    <VisualPlaybackProvider playback={{...playback, actions: {...playback.actions, toggleQueue}}}>{children}</VisualPlaybackProvider>
  </Context.Provider>
}

export function RotaryTitle({children}: {children: ReactNode}) {
  const rotary = useContext(Context)
  const {state} = useVisualPlayback()
  if (!rotary || rotary.mode === 'lyrics') return children
  return <strong className="rotary-title">{rotary.mode === 'queue' ? '播放队列' : state.status === 'paused' ? '已暂停' : '正在播放'}</strong>
}

export function RotaryDisplay({children}: {children: ReactNode}) {
  const rotary = useContext(Context)
  if (!rotary) return children
  return <><div className="rotary-lyrics" style={{visibility: rotary.mode === 'lyrics' ? 'visible' : 'hidden'}}>{children}</div>{rotary.display}</>
}

export function RotaryWheel({children}: {children: ReactNode}) {
  const rotary = useContext(Context)
  const last = useRef<number | null>(null)
  if (!rotary) return children
  const menu = rotary.mode === 'queue'
  return <>
    <div className="rotary-keys" data-menu={menu} onPointerDownCapture={e => {
      if (!menu && (e.target as Element).closest('[data-focus="player.seek-dial"]')) rotary.lyrics()
    }}>{children}</div>
    {menu && <div className="rotary-picker" role="group" aria-label="转动选择歌曲" tabIndex={0}
      onKeyDown={e => {
        if (e.key === 'Enter') rotary.select()
        else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') rotary.move(e.key === 'ArrowUp' ? -1 : 1)
        else return
        e.preventDefault()
        e.stopPropagation()
      }}
      onPointerDown={e => {
        if (!e.isPrimary) return
        e.currentTarget.setPointerCapture(e.pointerId)
        const b = e.currentTarget.getBoundingClientRect()
        last.current = Math.atan2(e.clientY - b.y - b.height / 2, e.clientX - b.x - b.width / 2)
      }}
      onLostPointerCapture={() => {last.current = null}}
      onPointerMove={e => {
        if (last.current === null || !e.currentTarget.hasPointerCapture(e.pointerId)) return
        const b = e.currentTarget.getBoundingClientRect()
        const x = e.clientX - b.x - b.width / 2, y = e.clientY - b.y - b.height / 2
        if (Math.hypot(x, y) < b.width * .17) return
        const d = Math.atan2(y, x) - last.current
        const steps = Math.trunc(Math.atan2(Math.sin(d), Math.cos(d)) / .4)
        if (steps) {
          rotary.move(steps)
          last.current += steps * .4
        }
      }} />}
    <button type="button" className="ui-btn rotary-center" aria-label={menu ? '播放选中歌曲' : rotary.mode === 'track' ? '显示歌词' : '显示曲目'} onClick={rotary.select} />
  </>
}
