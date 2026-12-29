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
  useEffect(() => {
    if (retryAt === undefined) return
    let timer: number | undefined
    const checkDeadline = () => {
      // The rate limit may already have expired when the refresh result arrives.
      const current = Date.now()
      const remaining = retryAt - current
      setNow(current)
      if (remaining > 0) timer = window.setTimeout(checkDeadline, Math.min(remaining, 2_147_483_647))
    }
    checkDeadline()
    return () => window.clearTimeout(timer)
  }, [retryAt])

  const canRetry = !offline && !refreshing && (retryAt === undefined || retryAt <= now)
  const refresh = useCallback(async () => {
    if (folderId === undefined || !canRetry) return
    await reloadLinkedFolder(client, folderId).catch(() => undefined)
  }, [client, folderId, canRetry])

  useEffect(() => {
    if (folderId === undefined || localPending || offline) return
    void loadStaleLinkedFolder(client, folderId)?.catch(() => undefined)
  }, [client, epoch, folderId, localPending, offline])

  let message = ''
  if (pause) message = biliPauseMessage(pause, now)
  else if (error) message = commandErrorMessage(error)
  return {refreshing, refresh, error, read: data?.read ?? 0, message, pause, paused: Boolean(pause), canRetry}
}
