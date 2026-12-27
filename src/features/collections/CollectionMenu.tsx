import {CollectionRemovalDialog} from './CollectionRemovalDialog'
import {accountQueryKey} from '../../services/queryKeys'
import {useState, type ReactNode} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {Play, FolderInput, Bookmark, Folder, Check} from '../../shared/icons'
import {ActionMenu} from '../../shared/ActionMenu'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {FolderEditor} from './CollectionFolderControls'
import {changeCollection, listCollections, type Collection} from '../../services/collections'
import {commandErrorMessage} from '../../services/desktopApi'
const useCollections = () => useQuery({queryKey: accountQueryKey('collections'), queryFn: listCollections})
type CollectionInfo = Omit<Collection, 'folderId'>
export function CollectionMenu({item, contextPosition, onOpen, additionalActions}: {readonly item: CollectionInfo; readonly contextPosition?: {left: number; top: number; nonce: number}; readonly onOpen?: () => void; readonly additionalActions?: (close: () => void) => ReactNode}) {
  const q = useCollections(),
    client = useQueryClient(),
    [picking, setPicking] = useState(false),
    [removing, setRemoving] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const saved = q.data?.items.find(i => i.bvid === item.bvid)
  const change = async (action: 'save' | 'move', folder = '') => {
    setBusy(true)
    setError('')
    try {
      await changeCollection(action, item.bvid, folder, {...item, folderId: folder})
      await client.invalidateQueries({queryKey: accountQueryKey('collections')})
      setPicking(false)
    } catch (e) {
      setError(commandErrorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <ActionMenu sheet label={`合集操作：${item.title || item.bvid}`} contextPosition={contextPosition} triggerAttributes={{'data-theme-variant': 'toolbar'}}>
        {close => (
          <>
            {additionalActions?.(close)}
            {onOpen && (
              <button
                role="menuitem"
                onClick={() => {
                  close()
                  onOpen()
                }}
              >
                <Play size={16} />
                打开合集
              </button>
            )}
            <button
              role="menuitem"
              onClick={() => {
                close()
                setPicking(true)
              }}
            >
              <FolderInput size={16} />
              收藏到文件夹…
            </button>
            {saved && (
              <button
                role="menuitem"
                disabled={busy}
                onClick={() => {
                  close()
                  setRemoving(true)
                }}
              >
                <Bookmark size={16} />
                取消收藏
              </button>
            )}
          </>
        )}
      </ActionMenu>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      {removing && <CollectionRemovalDialog item={item} onClose={() => setRemoving(false)} />}
      {picking && (
        <CollectionDialog title="收藏到" canClose={() => !busy} onClose={() => setPicking(false)}>
          <p>{item.title || item.bvid}</p>
          <div className="collection-folder-options">
            {[{id: '', name: '默认收藏夹'}, ...(q.data?.folders || []).filter(f => f.scope !== 'creators')].map(f => (
              <button key={f.id} disabled={busy} onClick={() => void change(saved ? 'move' : 'save', f.id)}>
                <Folder size={17} />
                <span>{f.name}</span>
                {saved?.folderId === f.id && <Check size={17} />}
              </button>
            ))}
          </div>
          <FolderEditor action="create" onDone={() => void client.invalidateQueries({queryKey: accountQueryKey('collections')})} />
          {error && (
            <p role="alert" className="inline-error">
              {error}
            </p>
          )}
        </CollectionDialog>
      )}
    </>
  )
}
