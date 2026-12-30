import {create} from 'zustand'
import type {MouseEvent} from 'react'
import type {DownloadRecord} from '../../domain/downloads'
import {openLocal} from './localMusicState'
import {isLocalTrack, type Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import type {TrackActionRowPrimary} from './trackActionModel'
import type {PlaylistSelection} from './playlistSelection'

export type TrackMenuActions = {
  visibilityScope?: string
  openParts?: () => void
  rowPrimary?: TrackActionRowPrimary
  play?: () => void
  playNext?: () => void
  favorite?: () => void | Promise<void>
  favoritePending?: boolean
  replaceVideo?: () => void
  linkedVideo?: {onRemove?: () => void; multipart: boolean}
  videoCard?: {multipart: boolean}
  editLyrics?: boolean
  recentHistory?: boolean
  downloadRecord?: DownloadRecord
  removeDownload?: () => void
}
export type TrackMenu = TrackMenuActions & {track: Track; x: number; y: number; playlistId?: string; tracks?: Track[]; epoch?: number; token?: number}
let menuSequence = 0
export const useTrackActions = create<{menu: TrackMenu | null; adding: PlaylistSelection | null}>(() => ({menu: null, adding: null}))
export function showTrackMenu(event: MouseEvent, track: Track, playlistId?: string, tracks?: Track[], actions?: TrackMenuActions) {
  event.preventDefault()
  event.stopPropagation()
  if (isLocalTrack(track)) return openLocal({kind: 'track', track})
  useTrackActions.setState({menu: {track, x: event.clientX, y: event.clientY, playlistId, tracks, epoch: accountEpoch(), ...actions, token: ++menuSequence}})
}
export function chooseTrackPlaylist(tracks: Track[]) {
  if (tracks.some(isLocalTrack)) {
    if (tracks.every(isLocalTrack)) openLocal({kind: 'add', ids: tracks.map(track => track.id)})
    return
  }
  if (tracks.length) useTrackActions.setState({menu: null, adding: {items: tracks.map(track => (track.resolveParts ? {kind: 'video', bvid: track.source.bvid, title: track.title} : {kind: 'track', track}))}})
}
export function chooseVideoPlaylist(video: {bvid: string; title: string}) {
  useTrackActions.setState({menu: null, adding: {items: [{kind: 'video', bvid: video.bvid, title: video.title}]}})
}
export function clearTrackPlaylistSelection() {
  useTrackActions.setState({adding: null})
}
export function clearTrackActions() {
  useTrackActions.setState({menu: null, adding: null})
}
