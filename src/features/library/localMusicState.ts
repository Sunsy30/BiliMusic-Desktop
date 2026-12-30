import {useQuery, useQueryClient} from '@tanstack/react-query'
import {create} from 'zustand'
import {useEffect} from 'react'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {accountQueryKey} from '../../services/queryKeys'
import {localMusicChanged, localSummary, pickLocalMusic, type LocalPlaylist} from '../../services/localMusic'
import {commandErrorMessage} from '../../services/userErrors'

export type LocalAction =
  | {kind: 'track'; track: Track; playlist?: LocalPlaylist | null}
  | {kind: 'add'; ids: string[]}
  | {kind: 'create'; ids?: string[]}
  | {kind: 'manage'; playlist: LocalPlaylist}
  | {kind: 'rename'; playlist: LocalPlaylist}
  | {kind: 'delete'; playlist: LocalPlaylist}
  | {kind: 'remove'; playlist: LocalPlaylist | null; ids: string[]}
  | {kind: 'trim'; track: Track}
  | {kind: 'lyrics'; track: Track}
type State = {revision: number; importing: boolean; notice: string; action?: LocalAction}
export const useLocalMusic = create<State>(() => ({revision: 0, importing: false, notice: ''}))
export function openLocal(action?: LocalAction) {
  useLocalMusic.setState({action})
}
export function refreshLocalMusic() {
  window.dispatchEvent(new Event(localMusicChanged))
}
export function useLocalEvents() {
  const client = useQueryClient()
  useEffect(() => {
    const update = (event: Event) => {
      const track = (event as CustomEvent<Track>).detail
      client.setQueriesData<Track[]>({queryKey: accountQueryKey('local-tracks')}, rows => {
        const index = rows?.findIndex(row => row.id === track.id) ?? -1
        if (!rows || index === -1) return rows
        const next = rows.slice()
        next[index] = track
        return next
      })
    }
    window.addEventListener('bilimusic-local-music-updated', update)
    const changed = () => useLocalMusic.setState(s => ({revision: s.revision + 1}))
    const clear = () => useLocalMusic.setState({action: undefined, revision: 0, importing: false, notice: ''})
    window.addEventListener(localMusicChanged, changed)
    window.addEventListener('bilimusic-account-changing', clear)
    return () => {
      window.removeEventListener('bilimusic-local-music-updated', update)
      window.removeEventListener(localMusicChanged, changed)
      window.removeEventListener('bilimusic-account-changing', clear)
    }
  }, [client])
}
export function useLocalSummary(active = true) {
  const revision = useLocalMusic(s => s.revision)
  return useQuery({queryKey: accountQueryKey('local-music', revision), queryFn: localSummary, enabled: active, networkMode: 'always', retry: false, staleTime: Infinity, gcTime: 0})
}
export async function importMusic(directory: boolean, onImported?: () => void) {
  if (useLocalMusic.getState().importing) return
  const epoch = accountEpoch()
  const report = (notice: string) => {
    if (epoch === accountEpoch()) useLocalMusic.setState({notice})
  }
  useLocalMusic.setState({importing: true, notice: '正在选择和读取音乐…'})
  // An interrupted import may have committed earlier batches before throwing.
  let shouldRefresh = true
  try {
    const result = await pickLocalMusic(directory, c => report('正在导入 · 已处理 ' + (c.imported + c.duplicates + c.failed) + ' 首'))
    if (epoch !== accountEpoch()) return
    shouldRefresh = !result.cancelled && result.imported > 0
    if (result.cancelled) {
      report('')
      return
    }
    if (shouldRefresh) onImported?.()
    report(['已导入 ' + result.imported + ' 首', result.duplicates && '跳过重复 ' + result.duplicates + ' 首', result.failed && '失败 ' + result.failed + ' 首'].filter(Boolean).join(' · '))
  } catch (error) {
    report(commandErrorMessage(error))
  } finally {
    if (epoch === accountEpoch()) {
      useLocalMusic.setState({importing: false})
      if (shouldRefresh) refreshLocalMusic()
    }
  }
}
