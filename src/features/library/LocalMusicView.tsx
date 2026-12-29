import {TrackNumber} from './TrackNumber'
import {useQuery} from '@tanstack/react-query'
import {useMemo, useState, useRef, useEffect} from 'react'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {readLocalTracks, type LocalPlaylist} from '../../services/localMusic'
import {isMobile} from '../../services/platform'
import {accountQueryKey} from '../../services/queryKeys'
import {commandErrorMessage} from '../../services/userErrors'
import {Artwork} from '../../shared/Artwork'
import {Check, ChevronDown, FileAudio, FolderOpen, FolderInput, ListChecks, ListMusic, ListPlus, MoreHorizontal, Play, Plus, Square, SquareCheck, SkipForward, Trash2, X} from '../../shared/icons'
import {ListSearch, matchesListSearch} from '../../shared/ListSearch'
import {playbackClick} from '../../shared/playbackClick'
import {SharedDialog} from '../../shared/SharedDialog'
import {StickyListToolbar} from '../../shared/StickyListToolbar'
import {formatTrackDuration} from '../../shared/time'
import {WindowedRows} from '../../shared/WindowedRows'
import {TrackTrimDialog} from '../player/TrackTrimDialog'
import {logicalPlaybackIdentity, playbackIntent, usePlayerStore} from '../player/playerStore'
import {importMusic, openLocal, useLocalMusic, useLocalSummary} from './localMusicState'
import './local-music.css'

const matching = (tracks: Track[], filter: string) => (filter.trim() ? tracks.filter(t => matchesListSearch(filter, t.title, t.artist, t.album)) : tracks)
const identity = (track: Track) => track.id
type ViewProps = {readonly large?: boolean; readonly active?: boolean; readonly fill?: boolean}
export function LocalMusicView(props: ViewProps) {
  return <Library key={accountEpoch()} {...props} />
}
function Library({large, active = true, fill}: ViewProps) {
  const summary = useLocalSummary(active)
  const {revision, importing, notice} = useLocalMusic()
  const [selection, setSelection] = useState<LocalPlaylist | null>(null)
  const playlistVersion = useRef(0)
  const [dialog, setDialog] = useState<'import' | 'lists'>()
  const playlist = summary.data ? (summary.data.playlists.find(item => item.id === selection?.id) ?? null) : selection
  const reset = (p: LocalPlaylist | null) => {
    playlistVersion.current++
    setSelection(p)
    setDialog(undefined)
    useLocalMusic.setState({notice: ''})
  }
  const pick = (directory: boolean) => {
    setDialog(undefined)
    const version = playlistVersion.current
    void importMusic(directory, () => {
      // Show the imported tracks unless the user has since chosen another list.
      if (version === playlistVersion.current) setSelection(null)
    })
  }
  const total = playlist?.count ?? summary.data?.total
  return (
    <section className="local-music library-tab-content" data-large={large || undefined} aria-label="本地音乐">
      <div className="local-heading">
        <button type="button" className="ui-btn ui-btn-ghost" aria-label="切换本地歌单" data-focus="local-lists" onClick={() => setDialog('lists')}>
          <span>{playlist?.name ?? '全部歌曲'}</span>
          <ChevronDown />
        </button>
        {total !== undefined && <small>{total} 首</small>}
        {playlist ? (
          <button type="button" className="ui-btn ui-btn-ghost" aria-label="管理本地歌单" data-focus="local-manage" onClick={() => openLocal({kind: 'manage', playlist})}>
            <MoreHorizontal />
          </button>
        ) : (
          <button type="button" className="ui-btn ui-btn-ghost" title="新建本地歌单" aria-label="新建本地歌单" data-focus="local-create" onClick={() => openLocal({kind: 'create'})}>
            <Plus />
            <span>新建歌单</span>
          </button>
        )}
        <button type="button" className="ui-btn ui-btn-secondary" data-focus="local-import" disabled={importing} onClick={() => setDialog('import')}>
          <FolderInput />
          <span>{importing ? '导入中' : '导入'}</span>
        </button>
      </div>
      {notice && (
        <p className="local-notice" role="status">
          {notice}
        </p>
      )}
      {summary.error ? (
        <p role="alert">
          {commandErrorMessage(summary.error)}{' '}
          <button className="ui-btn ui-btn-secondary" data-focus="local-retry" onClick={() => void summary.refetch()}>
            重试
          </button>
        </p>
      ) : (
        <Songs key={(playlist?.id ?? 'root') + ':' + revision} playlist={playlist} active={active} large={large} fill={fill} />
      )}
      {dialog === 'lists' && (
        <SharedDialog title="本地歌单" mobileSheet className="local-dialog" onClose={() => setDialog(undefined)}>
          <div className="local-options">
            {[null, ...(summary.data?.playlists ?? [])].map(p => (
              <button key={p?.id ?? 'root'} className="ui-btn ui-btn-ghost" data-focus={'local-list-' + (p?.id ?? 'root')} onClick={() => reset(p)} aria-pressed={p?.id === playlist?.id}>
                {p ? <ListMusic /> : <FileAudio />}
                <span>{p?.name ?? '全部歌曲'}</span>
                <small>{p?.count ?? summary.data?.total ?? 0} 首</small>
                {p?.id === playlist?.id && <Check />}
              </button>
            ))}
            <button
              className="ui-btn ui-btn-ghost"
              data-focus="local-create-list"
              onClick={() => {
                setDialog(undefined)
                openLocal({kind: 'create'})
              }}
            >
              <Plus />
              新建本地歌单
            </button>
          </div>
        </SharedDialog>
      )}
      {dialog === 'import' && (
        <SharedDialog title="导入本地音乐" className="local-dialog" mobileSheet onClose={() => setDialog(undefined)}>
          <div className="local-options">
            <button className="ui-btn ui-btn-ghost" data-focus="local-files" onClick={() => pick(false)}>
              <FileAudio />
              <span>选择歌曲</span>
              <small>可多选</small>
            </button>
            <button className="ui-btn ui-btn-ghost" data-focus="local-directory" onClick={() => pick(true)}>
              <FolderOpen />
              <span>选择文件夹</span>
              <small>包含子文件夹</small>
            </button>
            <p>音乐会加入此设备的全部歌曲。{isMobile ? '音频将复制到应用内，请留出足够空间。' : '直接播放原文件，移动或删除后需要重新导入。'}</p>
          </div>
        </SharedDialog>
      )}
    </section>
  )
}

type SongProps = ViewProps & {readonly playlist: LocalPlaylist | null}
function Songs({playlist, large, active, fill}: SongProps) {
  const [filter, onFilter] = useState('')
  const request = useRef(0)
  useEffect(
    () => () => {
      request.current++
    },
    [active, filter]
  )
  const [preview, setPreview] = useState<Track[]>([])
  const [trim, setTrim] = useState<Track[]>()
  const [selection, select] = useState<Set<string> | null>(null)
  const current = usePlayerStore(s => s.current?.id)
  const revision = useLocalMusic(s => s.revision)
  const id = playlist?.id ?? null
  const result = useQuery({queryKey: accountQueryKey('local-tracks', id, revision), queryFn: ({signal}) => readLocalTracks(id, signal, setPreview), enabled: active, retry: false, networkMode: 'always', staleTime: Infinity, gcTime: 0, structuralSharing: false})
  const tracks = result.data ?? preview
  const rows = useMemo(() => matching(tracks, filter), [tracks, filter])
  const play = (track: Track) => {
    const epoch = accountEpoch()
    const session = logicalPlaybackIdentity()
    const intent = playbackIntent()
    const token = ++request.current
    const start = (songs: Track[]) => usePlayerStore.getState().playFromList(songs, track.id, {kind: 'playlist', title: playlist?.name ?? '本地音乐'})
    if (result.data) void start(rows)
    else
      void result.refetch({cancelRefetch: false}).then(({data}) => {
        if (data && request.current === token && playbackIntent() === intent && logicalPlaybackIdentity() === session && epoch === accountEpoch() && revision === useLocalMusic.getState().revision) return start(matching(data, filter))
        return undefined
      })
  }
  function activate(track: Track) {
    if (!selection) return play(track)
    const next = new Set(selection)
    if (!next.delete(track.id)) next.add(track.id)
    select(next)
  }
  const action = (track: Track) => openLocal({kind: 'track', track, playlist})
  if (result.error)
    return (
      <p role="alert">
        {commandErrorMessage(result.error)}{' '}
        <button className="ui-btn ui-btn-secondary" data-focus="local-refresh" onClick={() => void result.refetch()}>
          重试
        </button>
      </p>
    )
  if (result.data && !tracks.length)
    return (
      <div className="local-empty">
        <ListMusic />
        <strong>{playlist ? '歌单还是空的' : '还没有本地音乐'}</strong>
        <p>{playlist ? '在全部歌曲中多选歌曲，加入这个歌单。' : '选择歌曲或文件夹导入，再用本地歌单分类。'}</p>
      </div>
    )
  return (
    <>
      {trim && <TrackTrimDialog tracks={trim} onClose={() => setTrim(undefined)} />}
      <StickyListToolbar sticky={!fill} className="local-tools">
        {selection ? (
          <div className="local-batch">
            <button className="ui-btn ui-btn-ghost" data-focus="local-all" onClick={() => select(new Set(selection.size === rows.length ? [] : rows.map(identity)))}>
              {selection.size === rows.length ? '取消全选' : '全选'}
            </button>
            <small>{selection.size} 首</small>
            <button className="ui-btn ui-btn-ghost" data-focus="local-to-list" disabled={!selection.size} aria-label="加入本地歌单" onClick={() => openLocal({kind: 'add', ids: [...selection]})}>
              <ListPlus />
              <span>加入</span>
            </button>
            <button className="ui-btn ui-btn-ghost" data-focus="local-batch-trim" disabled={!selection.size} aria-label="跳过片头片尾" title="跳过片头片尾" onClick={() => setTrim(tracks.filter(track => selection.has(track.id)))}>
              <SkipForward />
              <span>片头尾</span>
            </button>
            <button className="ui-btn ui-btn-ghost" data-focus="local-batch-remove" disabled={!selection.size} aria-label="移除所选歌曲" onClick={() => openLocal({kind: 'remove', playlist, ids: [...selection]})}>
              <Trash2 />
            </button>
            <button className="ui-btn ui-btn-ghost" data-focus="local-exit" aria-label="退出多选" onClick={() => select(null)}>
              <X />
            </button>
          </div>
        ) : (
          <div className="library-list-toolbar local-toolbar">
            <div className="collection-actions">
              <button type="button" className="collection-primary" aria-label="播放全部" data-focus="local-play" disabled={!rows.length} onClick={() => play(rows[0])}>
                <Play size={16} />
                <span>播放全部</span>
              </button>
              <button type="button" className="collection-flat-button" data-focus="local-select" aria-label="多选" disabled={!result.data || !rows.length} onClick={() => select(new Set())}>
                <ListChecks size={18} />
                <span>多选</span>
              </button>
            </div>
            <div className="library-toolbar-icons">
              <ListSearch focusId="local-search" query={filter} count={rows.length} onChange={onFilter} label="搜索本地音乐" />
            </div>
          </div>
        )}
      </StickyListToolbar>
      {result.isPending && (
        <p className="local-notice" role="status">
          正在读取音乐…
        </p>
      )}
      {result.data && !rows.length && <p className="collection-empty">没有匹配的音乐</p>}
      <div data-virtual-scroll={fill || undefined}>
        <WindowedRows rows={rows} identity={identity} estimate={large ? 86 : 66} className="local-rows" spatialNavigation={large} rowGroup>
          {(track, index, measure) => (
            <article
              key={track.id}
              {...measure}
              className="local-row"
              data-theme-part="track-row"
              data-material-role="row"
              data-current-row={track.id === current ? current : undefined}
              data-selected={selection?.has(track.id) || undefined}
              onContextMenu={event => {
                event.preventDefault()
                if (!selection) action(track)
              }}
            >
              <button type="button" className="local-song" data-row-primary data-playback-space-pointer={!selection || undefined} data-focus={'local-track-' + track.id} aria-pressed={selection?.has(track.id)} onClick={selection || large ? () => activate(track) : playbackClick(() => play(track), '.artwork')}>
                {selection && (selection.has(track.id) ? <SquareCheck /> : <Square />)}
                {!large && !selection && <TrackNumber index={index} />}
                <Artwork variant="thumbnail" src={track.coverUrl} />
                <span>
                  <strong>{track.title}</strong>
                  <small>{[track.artist, track.album].filter(Boolean).join(' · ') || '未知歌手'}</small>
                </span>
                <small>{formatTrackDuration(track.durationSeconds)}</small>
              </button>
              {!selection && (
                <button className="ui-btn ui-btn-ghost" aria-label={'更多操作 · ' + track.title} data-focus={'local-more-' + track.id} onClick={() => action(track)}>
                  <MoreHorizontal />
                </button>
              )}
            </article>
          )}
        </WindowedRows>
      </div>
    </>
  )
}
