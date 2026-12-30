import {useQuery, useQueryClient} from '@tanstack/react-query'
import {useEffect, useMemo} from 'react'
import type {DownloadRecord} from '../../domain/downloads'
import {collectionDownloadDirectories, groupedHits, recordVideo} from '../../domain/downloadDirectories'
import {listCollectionSnapshots} from '../../services/collectionSnapshots'
import {listCollections} from '../../services/collections'
import {downloadDirectoryPage, downloadMembership, fromStoredTrack, listOfflinePlayableTracks, listPlaylists, listPlaylistTracks} from '../../services/desktopApi'
import {withTrackTitle} from '../../domain/sourceTitle'
import {favoriteVideoTrack} from '../../services/mediaSources'
import {accountQueryKey} from '../../services/queryKeys'
import {indexOfflineTracks} from '../player/offlinePlayback'

function catalogKey([name, , kind]: readonly unknown[]) {
  return name === 'linked-bili-folder' || (name === 'library' && kind === 'saved')
}

export type DownloadMode = 'all' | 'collections' | 'playlists'

export function useDownloadDirectories(records: DownloadRecord[], mode: DownloadMode, active: boolean, keyword: string, selected?: string, showCatalog = false) {
  const searching = Boolean(keyword && mode === 'all')
  const client = useQueryClient()
  const groupCollections = active && records.length > 0 && (mode === 'collections' || searching)
  const groupPlaylists = active && records.length > 0 && (mode === 'playlists' || searching)
  const collections = useQuery({queryKey: accountQueryKey('collections'), queryFn: listCollections, enabled: groupCollections, networkMode: 'always'})
  const snapshots = useQuery({queryKey: accountQueryKey('collection-snapshots'), queryFn: () => listCollectionSnapshots(), enabled: groupCollections, networkMode: 'always', retry: false})
  const playlists = useQuery({queryKey: accountQueryKey('playlists'), queryFn: listPlaylists, enabled: groupPlaylists, networkMode: 'always'})
  const ids = useMemo(() => (groupPlaylists ? [...new Set(records.map(r => r.trackId))] : []), [groupPlaylists, records])
  const videos = useMemo(() => (groupPlaylists ? [...new Set(records.map(recordVideo).filter(Boolean))] : []), [groupPlaylists, records])
  const search = mode === 'playlists' && !selected ? keyword : ''
  const membership = useQuery({
    queryKey: accountQueryKey('download-membership', playlists.dataUpdatedAt, ids, videos, search),
    queryFn: () => downloadMembership(ids, videos, search),
    enabled: groupPlaylists && Boolean(playlists.data),
    networkMode: 'always',
    gcTime: 0,
    retry: false
  })
  const detail = useQuery({
    queryKey: accountQueryKey('download-catalog', playlists.dataUpdatedAt, selected),
    enabled: groupPlaylists && !!selected && (showCatalog || !!selected?.startsWith('import:')) && !!playlists.data?.some(p => p.id === selected),
    gcTime: 0,
    networkMode: 'always',
    retry: false,
    queryFn: async ({signal}) => {
      if (!selected) return []
      // Import slots are ordered by the import resolver and carry private entry metadata.
      if (selected.startsWith('import:')) return listPlaylistTracks(selected)
      const result = []
      const total = playlists.data?.find(p => p.id === selected)?.trackCount ?? 0
      for (let offset = 0; offset < total; offset += 256) {
        if (signal.aborted) throw new Error('目录查询已取消')
        const [tracks, videos] = await downloadDirectoryPage(selected, offset)
        result.push(...tracks.map(t => withTrackTitle(fromStoredTrack(t))), ...videos.map(favoriteVideoTrack))
        if (tracks.length + videos.length < 256) break
      }
      return result
    }
  })
  useEffect(
    () =>
      client.getQueryCache().subscribe(e => {
        if (e.type !== 'updated' || !['invalidate', 'success'].includes(e.action.type)) return
        if (catalogKey(e.query.queryKey as readonly unknown[])) {
          void client.invalidateQueries({queryKey: accountQueryKey('playlists')})
        }
      }),
    [client]
  )
  const local = useQuery({
    queryKey: accountQueryKey('download-local-playable'),
    queryFn: async () => indexOfflineTracks(await listOfflinePlayableTracks()),
    enabled: active && showCatalog,
    networkMode: 'always',
    refetchOnMount: 'always',
    retry: false
  })
  useEffect(() => {
    const update = () => void client.invalidateQueries({queryKey: accountQueryKey('download-local-playable')})
    window.addEventListener('bilimusic-offline-files-changed', update)
    return () => window.removeEventListener('bilimusic-offline-files-changed', update)
  }, [client])
  const collectionGroups = useMemo(() => (groupCollections ? collectionDownloadDirectories(records, collections.data, snapshots.data ?? []) : []), [groupCollections, records, collections.data, snapshots.data])
  const playlistGroups = useMemo(() => (groupPlaylists && membership.data ? groupedHits(records, playlists.data ?? [], membership.data[0], membership.data[1], selected, detail.data) : []), [groupPlaylists, records, membership.data, playlists.data, selected, detail.data])
  return {
    collectionGroups,
    playlistGroups,
    local: local.data,
    loading: (groupCollections && (collections.isLoading || snapshots.isLoading)) || (groupPlaylists && (playlists.isLoading || membership.isLoading || detail.isLoading)),
    error: (groupCollections && (collections.error || snapshots.error)) || (groupPlaylists && (playlists.error || membership.error || detail.error))
  }
}
