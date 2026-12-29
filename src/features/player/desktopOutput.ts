import {invoke} from '@tauri-apps/api/core'
import type {Track} from '../../domain/track'
import {createNativeClock} from './nativeClock'
import {createSnapshotOrder} from './snapshotOrder'
import type {NativeAudioState, NativeControlAction} from './contracts'
import type {AutomaticResumePolicy} from './resumePolicy'
import {accountEpoch} from '../../services/accountScope'

// Installed by the trusted driver only after probing the endpoint.
export const desktopOutput = (globalThis as {__BM_DESKTOP_OUTPUT__?: boolean}).__BM_DESKTOP_OUTPUT__ === true
export const audioCommand = <T = void>(request: object) => invoke<T>('desktop_audio', {request})
const order = createSnapshotOrder()
const clock = createNativeClock()
let listener: Promise<() => void> | undefined
let consumer: ((state: NativeAudioState) => void) | undefined
function receive(s: NativeAudioState) {
  if (!order.accept(s)) return
  if (!s.action) clock.update(s, performance.now())
  consumer?.(s)
}
export function observeDesktopAudio(cb: (state: NativeAudioState) => void) {
  consumer = cb
  listener ??= import('@tauri-apps/api/event')
    .then(({listen}) => listen<NativeAudioState>('desktop-audio-state', e => receive(e.payload)))
    .catch(error => {
      listener = undefined
      throw error
    })
  return listener
}
async function snapshot() {
  const epoch = accountEpoch()
  const s = await audioCommand<NativeAudioState>({action: 'snapshot'})
  if (epoch !== accountEpoch()) throw Error('ACCOUNT_SESSION_EXPIRED')
  if (!s.engineInstanceId) return s
  if (!order.accept(s)) return order.latest ?? {}
  clock.update(s, performance.now())
  return s
}
export const desktopTransport = {
  observeMobileAudio: observeDesktopAudio,
  snapshotMobileAudio: snapshot,
  mobilePlaybackClock: () => clock.position(performance.now()),
  controlMobileAudio: (action: NativeControlAction, value = 0, settingsRevision?: number, playback?: {id: string; session?: string}) => audioCommand({action, value, settingsRevision, ...playback}),
  setMobileCollection: (id: string, collectionRef?: string) => audioCommand({action: 'collection', id, collectionRef}),
  prepareMobileAudio: (track: Track, position = 0) => audioCommand({action: 'prepare', id: track.id, value: position}),
  playMobileAudio: (track: Track, url: string, position: number, volume: number, playing = true, collectionRef?: string, rate = 1, seamless = false, upgradeUrl?: string, automaticResume?: AutomaticResumePolicy, loudnessGainDb = 0, diagnosticId?: string, accountSession?: string, source?: string) =>
    audioCommand({action: 'play', track, url, position, volume, playing, collectionRef, rate, seamless, upgradeUrl, automaticResume, loudnessGainDb, diagnosticId, accountSession, source})
}
