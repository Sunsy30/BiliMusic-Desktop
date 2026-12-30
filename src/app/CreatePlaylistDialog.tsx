import {useRef, useState} from 'react'
import {useMutation, useQueryClient} from '@tanstack/react-query'
import type {Playlist} from '../domain/library'
import {useAccountChangingReset} from '../runtime/appShellCore'
import {commandErrorMessage, createLinkedPlaylist, createPlaylist} from '../services/desktopApi'
import {accountQueryKey} from '../services/queryKeys'
import {OverlayRoot} from '../shared/Frames'
import {X} from '../shared/icons'
import {useModalFocus} from '../shared/useModalFocus'
import {useOverlayDismiss} from '../shared/useOverlayDismiss'

type Props = {
  readonly onClose: () => void
  readonly onCreated: (playlist: Playlist) => void
}

/**
 * Isolated create-playlist modal extracted from `App.tsx` so typing the draft
 * name, toggling linked-folder sync, or surfacing creation errors never
 * re-renders the shell tree or kept-alive views.
 */
export function CreatePlaylistDialog({onClose, onCreated}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const [playlistName, setPlaylistName] = useState('')
  const [createLinked, setCreateLinked] = useState(false)
  const queryClient = useQueryClient()

  useModalFocus(dialogRef, true)
  useOverlayDismiss(dialogRef, true, onClose)
  useAccountChangingReset(onClose)

  const createList = useMutation({
    mutationFn: (name: string) => (createLinked ? createLinkedPlaylist(name) : createPlaylist(name)),
    onSuccess: playlist => {
      void queryClient.invalidateQueries({queryKey: accountQueryKey('playlists')})
      onCreated(playlist)
    }
  })

  return (
    <OverlayRoot
      ref={dialogRef}
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <form
        className="playlist-create-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="新建歌单"
        onSubmit={event => {
          event.preventDefault()
          if (playlistName.trim()) createList.mutate(playlistName)
        }}
      >
        <header>
          <h3>新建歌单</h3>
          <button type="button" aria-label="关闭" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the new-playlist dialog focuses its name field when it opens */}
        <input autoFocus aria-label="歌单名称" maxLength={createLinked ? 40 : 80} value={playlistName} onChange={event => setPlaylistName(event.target.value)} placeholder="歌单名称" />
        <label className="create-linked-option">
          <input type="checkbox" checked={createLinked} disabled={createList.isPending} onChange={event => setCreateLinked(event.target.checked)} />
          <span>
            与 B 站收藏夹同步<small>在 B 站账号下新建私密收藏夹</small>
          </span>
        </label>
        {createList.isError && (
          <p className="inline-error" role="alert">
            {commandErrorMessage(createList.error)}
          </p>
        )}
        <button disabled={createList.isPending || !playlistName.trim()}>创建歌单</button>
      </form>
    </OverlayRoot>
  )
}
