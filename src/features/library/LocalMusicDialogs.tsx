import {useState, type ReactNode} from 'react'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {addLocalTracks, createLocalPlaylist, deleteLocalPlaylist, removeLocalTracks, renameLocalPlaylist} from '../../services/localMusic'
import {isMobile} from '../../services/platform'
import {commandErrorMessage} from '../../services/userErrors'
import {ListPlus, ListMusic, Pencil, Plus, Trash2, FileText, SkipForward} from '../../shared/icons'
import {SharedDialog} from '../../shared/SharedDialog'
import {TrackTrimDialog} from '../player/TrackTrimDialog'
import {usePlayerStore} from '../player/playerStore'
import {openLocal, refreshLocalMusic, useLocalEvents, useLocalMusic, useLocalSummary, type LocalAction} from './localMusicState'
import './local-music.css'

type LyricsRenderer = (track: Track, close: () => void) => ReactNode
const close = () => openLocal()
export function LocalMusicDialogs({lyrics}: {readonly lyrics: LyricsRenderer}) {
  useLocalEvents()
  const action = useLocalMusic(s => s.action)
  if (!action) return null
  if (action.kind === 'trim') return <TrackTrimDialog key={action.track.id} track={action.track} onClose={close} />
  if (action.kind === 'lyrics') return <>{lyrics(action.track, close)}</>
  return <LocalDialog key={action.kind} action={action} />
}
type DialogAction = Exclude<LocalAction, {kind: 'lyrics' | 'trim'}>
function useDialogRequest(action: DialogAction) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return
    const epoch = accountEpoch()
    setBusy(true)
    try {
      await fn()
      if (epoch !== accountEpoch()) return
      if (useLocalMusic.getState().action === action) close()
      refreshLocalMusic()
    } catch (e) {
      if (epoch === accountEpoch()) {
        setBusy(false)
        setError(commandErrorMessage(e))
      }
    }
  }
  return {busy, error, run}
}

function LocalDialog({action}: {readonly action: DialogAction}) {
  const summary = useLocalSummary(action.kind === 'add')
  const [name, setName] = useState(action.kind === 'rename' ? action.playlist.name : '')
  const {busy, error, run} = useDialogRequest(action)
  const buttons = (label: string, confirm: () => Promise<unknown>, danger = false, disabled = false) => (
    <>
      <button type="button" className="ui-btn ui-btn-secondary" data-focus="local-cancel" disabled={busy} onClick={close}>
        取消
      </button>
      <button type="button" className={'ui-btn ' + (danger ? 'ui-btn-danger' : 'ui-btn-primary')} data-focus="local-confirm" disabled={busy || disabled} onClick={() => void run(confirm)}>
        {label}
      </button>
    </>
  )
  let title: string, body: ReactNode, footer: ReactNode
  switch (action.kind) {
    case 'track': {
      const {track, playlist} = action
      title = track.title
      body = (
        <>
          <button
            className="ui-btn ui-btn-ghost"
            data-focus="local-next"
            onClick={() => {
              usePlayerStore.getState().playNext([track])
              close()
            }}
          >
            <ListPlus />
            下一首播放
          </button>
          <button className="ui-btn ui-btn-ghost" data-focus="local-add" onClick={() => openLocal({kind: 'add', ids: [track.id]})}>
            <ListMusic />
            加入本地歌单
          </button>
          <button className="ui-btn ui-btn-ghost" data-focus="local-trim" onClick={() => openLocal({kind: 'trim', track})}>
            <SkipForward />
            跳过片头片尾
          </button>
          <button className="ui-btn ui-btn-ghost" data-focus="local-lyrics" onClick={() => openLocal({kind: 'lyrics', track})}>
            <FileText />
            匹配或导入歌词
          </button>
          {playlist !== undefined && (
            <button className="ui-btn ui-btn-ghost" data-focus="local-remove" onClick={() => openLocal({kind: 'remove', ids: [track.id], playlist})}>
              <Trash2 />
              {playlist ? '从歌单移除' : '移出本地音乐'}
            </button>
          )}
        </>
      )
      break
    }
    case 'add':
      title = '加入本地歌单'
      body = (
        <>
          <button className="ui-btn ui-btn-ghost" data-focus="local-new" disabled={busy} onClick={() => openLocal({kind: 'create', ids: action.ids})}>
            <Plus />
            新建本地歌单
          </button>
          {summary.error && <p role="alert">{commandErrorMessage(summary.error)}</p>}
          {summary.data?.playlists.map(p => (
            <button key={p.id} className="ui-btn ui-btn-ghost" data-focus={'local-add-' + p.id} disabled={busy} onClick={() => void run(() => addLocalTracks(p.id, action.ids))}>
              <ListMusic />
              <span>{p.name}</span>
              <small>{p.count} 首</small>
            </button>
          ))}
        </>
      )
      break
    case 'manage':
      title = action.playlist.name
      body = (
        <>
          <button className="ui-btn ui-btn-ghost" data-focus="local-rename" onClick={() => openLocal({...action, kind: 'rename'})}>
            <Pencil />
            重命名
          </button>
          <button className="ui-btn ui-btn-ghost" data-focus="local-delete" onClick={() => openLocal({...action, kind: 'delete'})}>
            <Trash2 />
            删除歌单
          </button>
        </>
      )
      break
    case 'rename':
    case 'create': {
      const save = async () => {
        if (action.kind === 'rename') return renameLocalPlaylist(action.playlist.id, name.trim())
        await createLocalPlaylist(name.trim(), action.ids)
      }
      title = action.kind === 'rename' ? '重命名歌单' : '新建本地歌单'
      body = (
        <input
          aria-label="歌单名称"
          data-focus="local-name"
          placeholder="歌单名称"
          maxLength={100}
          disabled={busy}
          value={name}
          onChange={e => setName(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && name.trim()) void run(save)
          }}
        />
      )
      const creating = action.kind === 'create' && action.ids?.length ? '新建并加入' : '新建'
      footer = buttons(action.kind === 'rename' ? '保存' : creating, save, false, !name.trim())
      break
    }
    case 'delete':
      title = '删除本地歌单？'
      body = <p>删除「{action.playlist.name}」后，歌曲仍保留在全部歌曲和其他本地歌单中。</p>
      footer = buttons('删除歌单', () => deleteLocalPlaylist(action.playlist.id), true)
      break
    case 'remove': {
      const {playlist, ids} = action
      title = playlist ? '从歌单移除？' : '移出本地音乐？'
      body = removalMessage(playlist?.name, ids.length)
      footer = buttons('移除', () => removeSongs(action), true)
      break
    }
  }
  return (
    <SharedDialog title={title} onClose={close} dismissible={!busy} mobileSheet className="local-dialog" footer={footer} initialFocus={panel => panel.querySelector('input') ?? panel.querySelector('[data-focus="local-cancel"]')}>
      <div className="local-options">{body}</div>
      {error && (
        <p role="alert" className="inline-error">
          {error}
        </p>
      )}
    </SharedDialog>
  )
}

function removalMessage(playlist: string | undefined, count: number) {
  if (playlist)
    return (
      <p>
        将 {count} 首歌从「{playlist}」移除。全部歌曲和其他歌单不受影响。
      </p>
    )
  return (
    <p>
      将从全部歌曲和所有本地歌单中移除 {count} 首歌。{isMobile ? '应用内的音乐副本也会删除。' : ''}原文件会保留。
    </p>
  )
}

async function removeSongs({playlist, ids}: Extract<LocalAction, {kind: 'remove'}>) {
  if (playlist) return removeLocalTracks(playlist.id, ids)
  if (ids.includes(usePlayerStore.getState().current?.id ?? '')) throw new Error('请先切换到其他歌曲，再移除当前曲目。')
  const count = await removeLocalTracks(null, ids)
  const player = usePlayerStore.getState()
  const removing = new Set(ids)
  if (player.queue.some(track => removing.has(track.id))) player.removeQueueRows(ids)
  return count
}
