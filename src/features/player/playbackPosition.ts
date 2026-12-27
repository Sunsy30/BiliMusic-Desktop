import {isLocalTrackId} from '../../domain/track'
import {invoke, isTauri} from '@tauri-apps/api/core'

export type PlaybackCheckpoint = {seconds: number; observedAt: number}

export async function readPlaybackPosition(id: string) {
  return isTauri() && !isLocalTrackId(id) ? invoke<number>('playback_position', {trackId: id}) : 0
}

export function playbackPositionScope() {
  return isTauri() ? invoke<string>('account_session').catch(() => undefined) : Promise.resolve(undefined)
}

export async function readPlaybackCheckpoint(id: string, scope: string | undefined) {
  return scope === undefined || isLocalTrackId(id) ? null : invoke<PlaybackCheckpoint | null>('playback_checkpoint', {trackId: id, scope}).catch(() => null)
}

export async function writePlaybackPosition(id: string, seconds: number, observedAt: number, scope: string | undefined, collectionRef?: string) {
  if (scope !== undefined && !isLocalTrackId(id)) await invoke('playback_position', {trackId: id, seconds, observedAt, scope, collectionRef}).catch(() => undefined)
}

export function usablePlaybackPosition(position: number, duration: number) {
  return Number.isFinite(position) && position >= 1 && (!duration || position < duration - 1) ? position : 0
}
