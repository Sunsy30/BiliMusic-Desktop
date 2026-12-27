import {playbackClick} from '../../shared/playbackClick'
import {useSyncExternalStore, useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode} from 'react'
import type {StandardNode, ContentEntry} from '../../../packages/plugin-sdk/sdk.mjs'
import {WindowedRows} from '../../shared/WindowedRows'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {Artwork} from '../../shared/Artwork'
import {artworkQueue} from '../../shared/artworkQueue'
import {ChevronDown, ChevronRight, ListVideo, Music2, Check} from '../../shared/icons'
import {ReplacementDialog, ReplacementSearch, type VideoPickerProps} from '../library/ReplacementDialog'
import type {Snapshot} from './content'
import {linkAbortSignals, createCallContext} from './callContext'
import type {StandardActionSnapshot, StandardPage} from './standardPages'
import {ContentDetails} from './ContentDetails'
import {operationTimelineForLocal} from '../../services/operationTimeline'
import css from './standard.module.css'

type Model = Extract<StandardNode, {component: 'VideoPicker' | 'TrackList' | 'TrackRow'}>
type Props = {page: StandardPage; id: number; model: Model; onContent?: () => void}
const identity = (item: ContentEntry) => item.sourceEntryId
const noActionSubscribe = () => () => {}
const IDLE_ACTION_SNAPSHOT: StandardActionSnapshot = Object.freeze({busy: false})
const idleActionSnapshot = () => IDLE_ACTION_SNAPSHOT
function lockAttributes(locked: boolean) {
  return {'aria-disabled': locked ? ('true' as const) : undefined, 'data-action-locked': locked || undefined}
}
function lockedHandler(locked: boolean, run: () => void) {
  return () => {
    if (!locked) run()
  }
}
function lockedConsumer<T>(locked: boolean, run: (value: T) => void) {
  return (value: T) => {
    if (!locked) run(value)
  }
}
function useActionStatus(page: StandardPage, id: number) {
  const subscribe = typeof page.subscribeAction === 'function' ? page.subscribeAction : noActionSubscribe
  const snapshot = typeof page.getActionSnapshot === 'function' ? page.getActionSnapshot : idleActionSnapshot
  const action = useSyncExternalStore(subscribe, snapshot, snapshot)
  return {locked: action.busy, triggerBusy: action.busy && action.triggerNode === id}
}
function Cover({entry, page, snapshot}: Readonly<{entry: ContentEntry; page: StandardPage; snapshot: Snapshot}>) {
  const sources = useMemo(() => {
    const consumer = {kind: 'provider' as const, id: page.id, revision: snapshot.revision, identity: entry.sourceEntryId}
    const candidates = [...(entry.artwork ? [{ref: entry.artwork}] : []), ...(entry.artworkUrls ?? []).map(url => ({url}))]
    return candidates.flatMap(candidate => {
      try {
        return ['ref' in candidate ? page.session.artworkRequest(candidate.ref, consumer) : page.session.providerArtwork(candidate.url, consumer)]
      } catch {
        return []
      }
    })
  }, [page, entry, snapshot.revision])
  const [failed, setFailed] = useState<{entry: ContentEntry; index: number}>()
  // A previously successful fallback should not wait on failed candidates
  // again when virtualization remounts a row.
  const initial = useMemo(() => Math.max(0, sources.findIndex(artworkQueue.has)), [sources])
  const index = failed?.entry === entry ? failed.index : initial
  const next = useCallback(() => {
    if (index + 1 < sources.length) setFailed({entry, index: index + 1})
  }, [entry, index, sources.length])
  return <Artwork className={css.cover} resource={sources[index]} fallback={<Music2 />} onError={next} />
}

function directoryRequestOptions(page: StandardPage, signal: AbortSignal | undefined) {
  const timeline = operationTimelineForLocal(`view:${page.id}`)
  if (!timeline) return {signal}
  const source = page.source
  return {
    signal,
    context: createCallContext({
      traceId: timeline.id,
      signal,
      accountSession: source.accountSession,
      authScope: 'foreground',
      authVersion: source.digest,
      owner: 'host'
    })
  }
}

function useDirectory({model, page, id}: Props) {
  const directory = useMemo(() => page.source.open({directory: model.props.snapshot}), [model.props.snapshot, page])
  const state = useSyncExternalStore(directory.subscribe, () => directory.current)
  const [error, setError] = useState(false)
  const inFlight = useRef(false)
  const pageAbortRef = useRef<{controller: AbortController; signal: AbortSignal; dispose: () => void} | undefined>(undefined)
  useEffect(() => {
    const controller = new AbortController()
    const linked = linkAbortSignals(page.signal, controller.signal)
    pageAbortRef.current = {controller, signal: linked.signal ?? controller.signal, dispose: linked.dispose}
    return () => {
      pageAbortRef.current = undefined
      controller.abort()
      linked.dispose()
    }
  }, [page])
  const load = useCallback(
    async (more?: Snapshot) => {
      if (inFlight.current) return
      inFlight.current = true
      try {
        const signal = pageAbortRef.current?.signal
        const options = directoryRequestOptions(page, signal)
        if (more) await directory.more(more, options)
        else await directory.ensure(options)
        page.check()
        setError(false)
      } catch {
        if (!page.visible) return
        const current = directory.current
        setError(!current || current === more)
      } finally {
        inFlight.current = false
      }
    },
    [directory, page]
  )
  useEffect(() => {
    if (!directory.current) void Promise.resolve().then(() => load())
  }, [load, directory])
  const range = useCallback(
    (start: number, end: number) => {
      void page.event(id, 'range', {start, end})
      if (!error && state && end >= state.ids.length - 8 && (state.next || (state.order && state.ids.length < (state.total ?? 0)))) void load(state)
    },
    [page, id, error, state, load]
  )
  return {state, error, load, range}
}

function picker(page: StandardPage, snapshot: Snapshot, entry: ContentEntry, close: () => void, selected: (id: string) => void, locked = false): VideoPickerProps {
  const {sourceEntryId: id, title, artists, durationMs} = entry
  return {
    selection: {id, song: {title, artists: artists ?? [], durationSeconds: durationMs === undefined ? undefined : durationMs / 1000}, cover: <Cover entry={entry} page={page} snapshot={snapshot} />},
    locked,
    onClose: close,
    onSelect: ({track}) => {
      page.check()
      if (!page.visible || !page.canSelect) return
      const {bvid, cid, page: part} = track.source
      page.source.bindings.set(snapshot, id, {kind: 'source', source: {provider: 'bilibili', videoId: bvid, partId: String(cid), part}})
      page.bind(snapshot, id, track)
      selected(id)
    }
  }
}

type RowProps = {hostPlayback: boolean; hasMenu: boolean; owner: StandardPage['owner']; item: ContentEntry; rank?: number; cover: ReactNode; expanded: boolean; selected: boolean; bound: boolean; locked: boolean; play: () => void; select?: () => void; toggle: () => void}
function Song({hostPlayback, hasMenu, owner, item, rank, cover, expanded, selected, bound, locked, play, select, toggle}: Readonly<RowProps>) {
  const names = item.artists ?? []
  const artists = names.slice(0, 3).join(' / ') + (names.length > 3 ? ' 等' : '')
  const credit = expanded ? (item.artistCredit ?? names.join(' / ')) : artists
  const key = 'content-' + item.sourceEntryId
  const directoryLink = Boolean(item.directory && rank !== undefined && !hasMenu && !item.album && !item.artistCredit)
  return (
    <>
      <div className={css.song} data-material-role="row" data-place={rank} data-directory={item.directory ? true : undefined} data-open={expanded || undefined}>
        {rank !== undefined && <span className={css.rank}>{rank}</span>}
        <button
          className={'ui-btn ui-btn-ghost ' + css.primary}
          type="button"
          data-focus={key}
          data-row-primary=""
          aria-disabled={locked ? 'true' : undefined}
          data-action-locked={locked || undefined}
          onClick={event => {
            if (locked) return
            if (hostPlayback && (item.playback || bound) && !item.directory) playbackClick(play, '.' + css.cover)(event)
            else play()
          }}
          aria-current={selected || undefined}
        >
          {cover}
          <span className={css.copy} data-expanded={expanded || undefined}>
            <strong>{item.title}</strong>
            {credit ? <small>{credit}</small> : !expanded && item.subtitle && <small>{item.subtitle}</small>}
          </span>
          {directoryLink ? <ChevronRight className={css.next} size={17} aria-hidden="true" /> : <span className={css.match}>{bound && <Check size={14} aria-label="已选择视频" />}</span>}
        </button>
        {select && (
          <button
            className={'ui-btn ui-btn-ghost ' + css.action}
            type="button"
            aria-label={'选择视频 ' + item.title}
            data-focus={key + '-pick'}
            aria-disabled={locked ? 'true' : undefined}
            data-action-locked={locked || undefined}
            onClick={() => {
              if (!locked) select()
            }}
          >
            <ListVideo size={18} />
          </button>
        )}
        {!directoryLink && (
          <button
            className={'ui-btn ui-btn-ghost ' + css.action}
            type="button"
            aria-label={'展开 ' + item.title}
            data-focus={key + '-more'}
            aria-expanded={expanded}
            aria-disabled={locked ? 'true' : undefined}
            data-action-locked={locked || undefined}
            onClick={() => {
              if (!locked) toggle()
            }}
          >
            <ChevronDown size={18} />
          </button>
        )}
      </div>
      {expanded && (item.album || item.subtitle) && (
        <div className={css.details}>
          {item.album && <div>{item.album}</div>}
          {item.subtitle && <ContentDetails owner={owner} text={item.subtitle} />}
        </div>
      )}
    </>
  )
}

export function ContentList(props: Readonly<Props>) {
  const {model, page, id, onContent} = props
  const {locked, triggerBusy} = useActionStatus(page, id)
  const {state, error, load, range} = useDirectory(props)
  const [expanded, setExpanded] = useState(page.memory.expanded)
  const [selected, setSelected] = useState(page.memory.selected)
  const [editing, setEditing] = useState<ContentEntry>()
  const rows = useMemo(() => (state ? Array.from(state.items.values()) : []), [state])
  useLayoutEffect(() => {
    if (state && onContent) onContent()
  }, [onContent, state])
  if (!state && !error) return <ListSkeleton label="正在加载歌曲" immediate />
  if (!state)
    return (
      <button type="button" className="ui-btn" {...lockAttributes(locked)} onClick={lockedHandler(locked, () => void load())}>
        重试
      </button>
    )
  function row(item: ContentEntry, rank?: number) {
    const key = item.sourceEntryId
    const hostPlayback = 'directory' in page.declaration || !page.runtime.tree.row(id)?.actions.press
    return (
      <Song
        hostPlayback={hostPlayback && page.canPlay}
        item={item}
        owner={page.owner}
        rank={rank}
        hasMenu={Boolean(page.runtime.tree.row(id)?.actions.menu)}
        cover={<Cover page={page} entry={item} snapshot={state!} />}
        expanded={expanded === key}
        selected={selected === key}
        bound={Boolean(page.source.bindings.get(state!, key))}
        locked={locked}
        play={() => {
          if (locked) return
          page.remember('selected', key)
          setSelected(key)
          if (hostPlayback && page.play(state!, key)) return
          void page.event(id, 'press', key, key)
        }}
        select={page.canSelect && !item.directory ? () => !locked && setEditing(item) : undefined}
        toggle={() => {
          if (locked) return
          page.remember('expanded', expanded === key ? undefined : key)
          setExpanded(page.memory.expanded)
          if (expanded !== key) void page.event(id, 'menu', key, key)
        }}
      />
    )
  }
  const item = 'sourceEntryId' in model.props ? state.items.get(model.props.sourceEntryId) : undefined
  if (model.component === 'VideoPicker' && item)
    return (
      <div className={css.picker} {...lockAttributes(locked)}>
        <ReplacementSearch
          {...picker(
            page,
            state,
            item,
            lockedHandler(locked, () => void page.event(id, 'cancel', undefined, item.sourceEntryId)),
            lockedConsumer(locked, (key: string) => void page.event(id, 'select', key, key)),
            locked
          )}
        />
      </div>
    )
  return (
    <>
      {error && (
        <button type="button" className="ui-btn" {...lockAttributes(locked)} onClick={lockedHandler(locked, () => void load(state))}>
          重试
        </button>
      )}
      {model.component === 'TrackList' ? (
        <div data-busy={triggerBusy || undefined} aria-busy={triggerBusy || undefined} {...lockAttributes(locked)}>
          <WindowedRows rows={rows} identity={identity} onRange={range}>
            {(entry, index, measure) => <article {...measure}>{row(entry, model.props.ranked ? (entry.rank ?? index + 1) : undefined)}</article>}
          </WindowedRows>
        </div>
      ) : null}
      {model.component === 'TrackRow' && item && row(item, model.props.rank)}
      {(!rows.length || (model.component !== 'TrackList' && !item)) && (
        <div role="status" className={css.status}>
          暂无歌曲
        </div>
      )}
      {editing && state.items.get(editing.sourceEntryId) === editing && (
        <ReplacementDialog
          {...picker(
            page,
            state,
            editing,
            lockedHandler(locked, () => setEditing(undefined)),
            lockedConsumer(locked, (key: string) => {
              setEditing(undefined)
              void page.event(id, 'selectVideo', key, key)
            }),
            locked
          )}
        />
      )}
    </>
  )
}
