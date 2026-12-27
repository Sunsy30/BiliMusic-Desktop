import {useCallback, useEffect, useState} from 'react'
import {skipToken, useQuery, useQueryClient} from '@tanstack/react-query'
import {accountEpoch} from '../../services/accountScope'
import {biliPauseMessage, biliRequestPause} from '../../services/biliRequestStatus'
import {linkedRefreshKey, loadStaleLinkedFolder, reloadLinkedFolder, type LinkedRefreshState} from '../../services/linkedFolders'
import {commandErrorMessage} from '../../services/userErrors'

// Cached views only display the refresh state. Keep page counts in the query
// cache for first-load observers without rerendering a populated list per page.
const statusOnly = (state: LinkedRefreshState): LinkedRefreshState => ({...state, read: 0})

export function useLinkedFolderRefresh(folderId: number | undefined, localPending: boolean, offline: boolean, refreshedAt: number | undefined) {
  const client = useQueryClient()
  const epoch = accountEpoch()
  const {data} = useQuery<LinkedRefreshState>({
    queryKey: linkedRefreshKey(folderId),
    queryFn: skipToken,
    select: refreshedAt ? statusOnly : undefined
  })
  const refreshing = Boolean(data?.refreshing)
  const error = data?.error
  const pause = biliRequestPause(error)
  const retryAt = pause?.retryAt
  // Re-render once the button can be enabled. Do not send a request from the timer.
  const [now, setNow] = useState(() => Date.now())
  const wait = Math.max(0, (retryAt ?? 0) - now)
  useEffect(() => {
    const remaining = Math.max(0, (retryAt ?? 0) - Date.now())
    if (!remaining) return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(remaining, 2_147_483_647))
    return () => window.clearTimeout(timer)
  }, [retryAt])

  const canRetry = !offline && !refreshing && !wait
  const refresh = useCallback(async () => {
    if (folderId === undefined || !canRetry) return
    await reloadLinkedFolder(client, folderId).catch(() => undefined)
  }, [client, folderId, canRetry])

  useEffect(() => {
    if (folderId === undefined || localPending || offline) return
    void loadStaleLinkedFolder(client, folderId)?.catch(() => undefined)
  }, [client, epoch, folderId, localPending, offline])

  const message = pause ? biliPauseMessage(pause) : error ? commandErrorMessage(error) : ''
  return {refreshing, refresh, error, read: data?.read ?? 0, message, pause, paused: Boolean(pause), canRetry}
}
