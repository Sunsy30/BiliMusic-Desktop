import type {QueryClient} from '@tanstack/react-query'
import {invoke} from '@tauri-apps/api/core'
import type {CacheStatus} from '../../services/bindings.gen'
import {usePlayerStore} from '../player/playerStore'

export function playbackCacheChanged(client: QueryClient, status?: CacheStatus) {
  if (status) client.setQueryData(['playback-cache'], status)
  else void client.invalidateQueries({queryKey: ['playback-cache']})
  window.dispatchEvent(new Event('bilimusic-offline-files-changed'))
}

export async function clearPlaybackCache(client: QueryClient) {
  let status: CacheStatus | undefined
  try {
    const playingTrackId = usePlayerStore.getState().current?.id ?? null
    status = await invoke<CacheStatus>('playback_cache_clear', {playingTrackId})
    return status
  } finally {
    // An I/O error can happen after some tracks have already been removed.
    playbackCacheChanged(client, status)
  }
}
