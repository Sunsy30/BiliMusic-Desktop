import {selectionFeedback} from '../../services/selectionFeedback'
import {createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode} from 'react'
import {Artwork} from '../../shared/Artwork'
import {entryPlayer, usePlayerStore} from '../player/playerStore'
import {rowLabel, visibleRows} from '../player/entryPlayer'
import {VisualPlaybackProvider} from './VisualPlaybackProvider'
import {useVisualPreviewContext} from './visualPreviewContext'
import {useVisualPlayback} from './visualPlayback'

import type {LayoutNavigation, LayoutPage as Mode} from '../../../packages/plugin-sdk/contract.mjs'
type Navigation = {
  config: LayoutNavigation
  index: number
  count: number
  mode: Mode
  lyrics: () => void
  select: () => void
  move: (delta: number) => void
  display: ReactNode
}
const actionLabels = {track: '显示曲目', lyrics: '显示歌词', queue: '播放队列', confirm: '播放选中歌曲', back: '返回'}
const Context = createContext<Navigation | null>(null)

export function LayoutNavigator({children, guard, preview, config}: Readonly<{config: LayoutNavigation; children: ReactNode; preview: boolean; guard: () => boolean}>) {
  const playback = useVisualPlayback()
  const [page, setPage] = useState<Mode>(config.initial)
  const previous = useRef<Mode>(config.initial)
  const [selection, setSelection] = useState<{index: number; source: unknown} | null>(null)
  const current = playback.state.current
  const queue = usePlayerStore(s => (preview ? undefined : s.queue))
  const entries = usePlayerStore(s => (preview ? undefined : s.occurrences))
  const rows = useMemo(() => entries && visibleRows(entries), [entries])
  const sample = preview ? playback.sampleQueue : undefined
  const count = sample?.length ?? rows?.length ?? queue?.length ?? (current ? 1 : 0)
  const playing = useMemo(() => (rows ? rows.findIndex(row => row.queueEntryId === entries?.current) : (queue?.findIndex(track => track.id === current?.id) ?? 0)), [queue, current?.id, rows, entries])
  const source = entries ?? queue
  const cursor = selection?.source === source ? (selection?.index ?? null) : null
  const setCursor = (i: number | null) => setSelection(i === null ? null : {index: i, source})
  const previewPage = useVisualPreviewContext()?.page
  const mode = preview && previewPage && config.pages[previewPage] ? previewPage : page
  const index = Math.min(Math.max(0, count - 1), cursor ?? Math.max(0, playing))
  const lastPick = useRef(selection)
  useEffect(() => {
    if (!preview && mode === 'queue' && selection && lastPick.current && selection.source === lastPick.current.source && selection.index !== lastPick.current.index) selectionFeedback()
    lastPick.current = selection
  }, [mode, preview, selection])
  const size = config.rows ?? 5
  const start = Math.max(0, Math.min(index - Math.floor((size - 1) / 2), count - size))
  function dispatch(event: 'menu' | 'select' | 'seek' | 'after') {
    if (!guard()) return
    const target = config.pages[mode]?.[event]
    if (!target) return
    if (target === 'confirm') return choose(index)
    const next = target === 'back' ? previous.current : target
    previous.current = mode
    setCursor(next === 'queue' ? Math.max(0, playing) : null)
    setPage(next)
  }
  const toggleQueue = config.pages[mode]?.menu ? () => dispatch('menu') : playback.actions.toggleQueue
  function choose(i: number) {
    if (!guard() || preview || i < 0 || i >= count) return
    if (entries && rows) {
      if (entryPlayer.queue !== entries) return
      void entryPlayer.select(rows[i].queueEntryId)
    } else if (queue && usePlayerStore.getState().queue === queue) {
      void usePlayerStore.getState().play(queue[i])
    } else return
    dispatch('after')
  }
  const trackDisplay =
    mode === 'track' ? (
      <div className="presentation-track">
        <Artwork src={current?.coverUrl} className="presentation-cover" variant="progressive" />
        <div>
          <small>{playing >= 0 && count > 0 ? playing + 1 + ' / ' + count : ''}</small>
          <strong>{current?.title || '暂无歌曲'}</strong>
          <span>{current?.artist}</span>
        </div>
      </div>
    ) : null
  const display =
    mode === 'queue' ? (
      <div className="presentation-list">
        {Array.from({length: Math.min(count, size)}, (_, n) => {
          const i = start + n
          return (
            <button type="button" className="ui-btn ui-btn-ghost" key={i} aria-pressed={i === index} disabled={preview} onClick={() => choose(i)}>
              {rows ? rowLabel(rows[i], i) : sample?.[i]?.title || queue?.[i]?.displayTitle || queue?.[i]?.title || current?.title}
            </button>
          )
        })}
        {!count && '暂无歌曲'}
      </div>
    ) : (
      trackDisplay
    )
  const value: Navigation = {
    config,
    index,
    count,
    mode,
    display,
    lyrics: () => dispatch('seek'),
    select: () => dispatch('select'),
    move: delta => setSelection(s => ({source, index: Math.max(0, Math.min(count - 1, (s && s.source === source ? s.index : index) + delta))}))
  }
  return (
    <Context.Provider value={value}>
      <VisualPlaybackProvider playback={{...playback, actions: {...playback.actions, toggleQueue}}}>{children}</VisualPlaybackProvider>
    </Context.Provider>
  )
}

export function NavigationSlot({children, id}: Readonly<{children: ReactNode; id?: string}>) {
  const navigation = useContext(Context)
  if (!navigation || !id) return <>{children}</>
  if (id === navigation.config.display) return <PageContent>{children}</PageContent>
  if (id === navigation.config.heading) return <PageTitle>{children}</PageTitle>
  return <>{children}</>
}

function PageTitle({children}: Readonly<{children: ReactNode}>) {
  const navigation = useContext(Context)
  const {state} = useVisualPlayback()
  if (!navigation || navigation.mode === 'lyrics') return <>{children}</>
  const status = state.status === 'paused' ? '已暂停' : '正在播放'
  return <strong className="presentation-title">{navigation.mode === 'queue' ? '播放队列' : status}</strong>
}

function PageContent({children}: Readonly<{children: ReactNode}>) {
  const navigation = useContext(Context)
  if (!navigation) return <>{children}</>
  return (
    <>
      <div className="presentation-lyrics" style={{visibility: navigation.mode === 'lyrics' ? 'visible' : 'hidden'}}>
        {children}
      </div>
      {navigation.display}
    </>
  )
}

function markDialPosition(ring: HTMLElement, x: number, y: number) {
  const rect = ring.getBoundingClientRect()
  const angle = Math.atan2(y - rect.top - rect.height / 2, x - rect.left - rect.width / 2)
  ring.style.setProperty('--dial-angle', angle + Math.PI / 2 + 'rad')
}

export function NavigationInput({children, id}: Readonly<{children: ReactNode; id?: string}>) {
  const navigation = useContext(Context)
  const last = useRef<number | null>(null)
  if (!navigation || id !== navigation.config.input) return <>{children}</>
  const axis = navigation.config.axis ?? 'vertical'
  const step = navigation.config.step ?? (axis === 'rotate' ? 0.4 : 0.15)
  const coordinate = (x: number, y: number, b: DOMRect) => {
    if (axis === 'rotate') return Math.atan2(y, x)
    return axis === 'horizontal' ? x / b.width : y / b.height
  }
  const menu = navigation.mode === 'queue'
  return (
    <>
      <div
        className="presentation-keys"
        onPointerMoveCapture={event => {
          if (!event.isPrimary || !event.buttons || axis !== 'rotate') return
          const ring = (event.target as Element).closest<HTMLElement>('[data-focus="player.seek-dial"]')
          if (ring) markDialPosition(ring, event.clientX, event.clientY)
        }}
        data-menu={menu}
        onPointerDownCapture={e => {
          if (!menu && (e.target as Element).closest('[data-focus="player.seek-dial"]')) navigation.lyrics()
        }}
      >
        {children}
      </div>
      {menu && (
        <div
          className="presentation-picker"
          data-axis={axis}
          role="slider"
          aria-valuemin={1}
          aria-valuemax={Math.max(1, navigation.count)}
          aria-valuenow={navigation.index + 1}
          aria-disabled={!navigation.count}
          aria-label="选择歌曲"
          tabIndex={0}
          onKeyDown={e => {
            if (e.key === 'Enter') navigation.select()
            else if (['ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft'].includes(e.key)) navigation.move(e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 1)
            else return
            e.preventDefault()
            e.stopPropagation()
          }}
          onPointerDown={e => {
            if (!e.isPrimary) return
            e.currentTarget.setPointerCapture(e.pointerId)
            const b = e.currentTarget.getBoundingClientRect()
            last.current = coordinate(e.clientX - b.x - b.width / 2, e.clientY - b.y - b.height / 2, b)
          }}
          onPointerCancel={() => {
            last.current = null
          }}
          onLostPointerCapture={() => {
            last.current = null
          }}
          onPointerMove={e => {
            if (last.current === null || !e.currentTarget.hasPointerCapture(e.pointerId)) return
            const b = e.currentTarget.getBoundingClientRect()
            const x = e.clientX - b.x - b.width / 2,
              y = e.clientY - b.y - b.height / 2
            if (axis === 'rotate' && Math.hypot(x, y) < 1) return
            if (axis === 'rotate') markDialPosition(e.currentTarget, e.clientX, e.clientY)
            const d = coordinate(x, y, b) - last.current
            const steps = Math.trunc((axis === 'rotate' ? Math.atan2(Math.sin(d), Math.cos(d)) : d) / step)
            if (steps) {
              navigation.move(steps)
              last.current += steps * step
            }
          }}
        />
      )}
      {navigation.config.pages[navigation.mode]?.select && <button type="button" className="ui-btn presentation-select" aria-label={actionLabels[navigation.config.pages[navigation.mode]!.select!]} onClick={navigation.select} />}
    </>
  )
}
