import {create} from 'zustand'
import type {Track} from '../../domain/track'
type DownloadDestinations = {directory?: string; retryDirectories?: Record<string, string>}
export type DownloadOptions = {audioId: number; exportFormat: 'auto' | 'original' | 'flac'; skipExisting?: boolean} & DownloadDestinations
export type DownloadRequest = {id: number; tracks: Track[]} & DownloadDestinations
let nextRequestId = 0
export const useDownloadRequest = create<{request: DownloadRequest | null}>(() => ({request: null}))
export function chooseDownload(tracks: Track[], directory?: string, retryDirectories?: Record<string, string>) {
  const items = [...new Map(tracks.filter(track => track.source.provider === 'bilibili').map(track => [track.id, track])).values()]
  if (items.length) useDownloadRequest.setState({request: {id: ++nextRequestId, tracks: items, directory, retryDirectories}})
}
export function clearDownloadRequest(expected?: DownloadRequest) {
  if (expected && useDownloadRequest.getState().request !== expected) return
  useDownloadRequest.setState({request: null})
}
window.addEventListener('bilimusic-account-changing', () => clearDownloadRequest())
