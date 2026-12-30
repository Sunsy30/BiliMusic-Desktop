import {useEffect, useRef, useState} from 'react'
import {useQueryClient} from '@tanstack/react-query'
import {FolderHeart, Layers, UserRoundPlus} from '../shared/icons'
import {FollowingImport} from '../features/collections/FollowingImport'
import {ImportFavorites} from '../features/library/ImportFavorites'
import {FavoriteFolderImport} from '../features/library/FavoriteFolderImport'
import {SubscribedSeasonImport} from '../features/library/SubscribedSeasonImport'
import {accountEpoch} from '../services/accountScope'
import {commandErrorMessage, listPlaylists} from '../services/desktopApi'
import {accountKeyAt} from '../services/queryKeys'
import {ActionableErrorBanner} from '../shared/ActionableErrorBanner'
import {LargeDialog} from './LargeDialog'
import type {LibraryTab, Navigate} from './Library'

const entries = {
  playlists: {title: '导入 B 站收藏夹', Icon: FolderHeart},
  collections: {title: '导入 B 站订阅合集', Icon: Layers},
  creators: {title: '导入 B 站关注', Icon: UserRoundPlus}
}

export function LargeLibraryImport({scope, navigate, onViewCollections, onImported}: {readonly scope: Exclude<LibraryTab, 'local'>; readonly navigate: Navigate; readonly onViewCollections: () => void; readonly onImported: (message: string) => void}) {
  const client = useQueryClient()
  const {title, Icon} = entries[scope]
  const [picker, setPicker] = useState(false)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const revision = useRef(0)
  const close = () => {
    revision.current++
    setPicker(false)
    setOpen(false)
    setBusy(false)
    setError(null)
  }
  useEffect(() => {
    const reset = () => {
      close()
      onImported('')
    }
    window.addEventListener('bilimusic-account-changing', reset)
    return () => {
      revision.current++
      window.removeEventListener('bilimusic-account-changing', reset)
    }
  }, [onImported])
  const openPlaylist = async (id: string) => {
    const epoch = accountEpoch(),
      request = revision.current
    const current = () => epoch === accountEpoch() && request === revision.current
    setError(null)
    try {
      const playlists = await client.query({queryKey: accountKeyAt(epoch, 'playlists'), queryFn: listPlaylists, staleTime: 0})
      if (!current()) return
      const playlist = playlists.find(item => item.id === id)
      if (!playlist) throw new Error('暂时无法打开歌单，请返回列表查看。')
      close()
      navigate({kind: 'playlist', playlist})
    } catch (cause) {
      if (!current()) return
      if (picker) {
        close()
        onImported(commandErrorMessage(cause))
      } else setError(cause)
    }
  }
  const login = () => {
    close()
    navigate({kind: 'settings'})
  }

  return (
    <>
      <button
        type="button"
        className="large-library-import"
        data-focus={`library-import-${scope}`}
        onClick={() => {
          onImported('')
          if (scope === 'playlists') setPicker(true)
          else setOpen(true)
        }}
      >
        <Icon size={22} />
        <span>{scope === 'playlists' ? '导入歌单' : title}</span>
      </button>
      {picker && (
        <ImportFavorites
          onClose={close}
          onLogin={login}
          onImported={id => void openPlaylist(id)}
          onViewCollections={onViewCollections}
          onLargeFavorites={() => {
            setPicker(false)
            setOpen(true)
          }}
        />
      )}
      {open && (
        <LargeDialog
          title={title}
          className="large-library-import-dialog"
          onClose={() => {
            if (!busy || scope === 'playlists') close()
          }}
        >
          {error != null && <ActionableErrorBanner compact error={error} context={{feature: title, domain: 'catalog'}} onLogin={login} />}
          {scope === 'playlists' && <FavoriteFolderImport manualPagination busy={busy} onBusyChange={setBusy} onStop={close} onLogin={login} onImported={id => void openPlaylist(id)} />}
          {scope === 'collections' && (
            <SubscribedSeasonImport
              busy={busy}
              onBusyChange={setBusy}
              onLogin={login}
              manualPagination
              onViewCollections={() => {
                onViewCollections()
                close()
              }}
            />
          )}
          {scope === 'creators' && (
            <FollowingImport
              busy={busy}
              onBusyChange={setBusy}
              onLogin={login}
              manualPagination
              onDone={count => {
                onImported(`已导入 ${count} 位 UP 主`)
                close()
              }}
            />
          )}
        </LargeDialog>
      )}
    </>
  )
}
