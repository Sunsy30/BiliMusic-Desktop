import {useInfiniteQuery} from '@tanstack/react-query'
import {accountEpoch} from '../../services/accountScope'
import {getSubscribedSeasons, type SubscribedSeasonPage} from '../../services/collections'
import {importAccountSession} from '../../services/importedEntries'
import {accountKeyAt} from '../../services/queryKeys'

// Stop eager loading on a stalled cursor, but leave the next page available by hand.
// Either kind of subscription represents progress, even if the active tab filters it out.
export function subscriptionPageAdvanced(pages: readonly SubscribedSeasonPage[] = []) {
  const last = pages[pages.length - 1]
  if (!last?.nextPage) return false
  const keys = (page: SubscribedSeasonPage) => [...page.items.map(item => item.reference), ...(page.folders ?? []).map(folder => folder.id)]
  const unseen = new Set(keys(last))
  for (let i = pages.length - 2; i >= 0 && unseen.size; i--) {
    for (const key of keys(pages[i])) unseen.delete(key)
  }
  return unseen.size > 0
}

// One paged subscription feed contains both public folders and video collections.
export function useSubscribedFolders(epoch: number, enabled: boolean, staleTime: number) {
  const firstPage: {page: number; session?: string} = {page: 1}
  return useInfiniteQuery({
    queryKey: accountKeyAt(epoch, 'bili-subscribed-seasons'),
    enabled,
    initialPageParam: firstPage,
    queryFn: async ({pageParam}) => {
      const session = pageParam.session ?? (await importAccountSession())
      if (accountEpoch() !== epoch) throw new Error('ACCOUNT_SESSION_EXPIRED')
      const page = await getSubscribedSeasons(pageParam.page, session)
      if (accountEpoch() !== epoch) throw new Error('ACCOUNT_SESSION_EXPIRED')
      return {...page, session}
    },
    getNextPageParam: last => (last.nextPage == null ? undefined : {page: last.nextPage, session: last.session}),
    retry: false,
    staleTime,
    refetchOnWindowFocus: false
  })
}
