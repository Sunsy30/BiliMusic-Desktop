import {useQuery} from '@tanstack/react-query'
import {localCover} from '../services/localMusic'
import {accountQueryKey} from '../services/queryKeys'

const pending: (() => void)[] = []
let loading = 0
async function load(id: string, signal: AbortSignal) {
  if (loading >= 4) await new Promise<void>(resolve => pending.push(resolve))
  else loading++
  try {
    return signal.aborted ? null : await localCover(id)
  } finally {
    const next = pending.shift()
    if (next) next()
    else loading--
  }
}

export function useArtworkUrl(src?: string) {
  const id = src?.startsWith('local:music:') ? src : undefined
  const cover = useQuery({
    queryKey: accountQueryKey('local-cover', id),
    queryFn: ({signal}) => load(id!, signal),
    enabled: !!id,
    retry: false,
    networkMode: 'always',
    staleTime: Infinity,
    gcTime: 15000
  })
  return id ? (cover.data ?? undefined) : src
}
