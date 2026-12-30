import {documentSession} from '../../shared/documentSession'
import {invoke} from '@tauri-apps/api/core'
import {isLocalTrack, type Track} from '../../domain/track'
import type {AudioFeatureProvider} from '../visual/audio'
import {createNativeClock} from './nativeClock'
import {createSnapshotOrder} from './snapshotOrder'
import type {NativeAudioState, NativeControlAction} from './contracts'
import type {AutomaticResumePolicy} from './resumePolicy'
import {accountEpoch} from '../../services/accountScope'
import {nativeQueueEnvelope} from './nativeQueue'

// Installed by the trusted driver only after probing the endpoint.
export const desktopAvailable = (globalThis as {__BM_DESKTOP_OUTPUT__?: boolean}).__BM_DESKTOP_OUTPUT__ === true
export let desktopOutput = desktopAvailable
export function selectDesktopOutput(enabled: boolean) {
  if (!desktopAvailable || desktopOutput === enabled) return
  desktopOutput = enabled
  levels = []
  syncAudioFeatureProvider()
  window.dispatchEvent(new Event('bilimusic-desktop-owner'))
}
export const audioCommand = async <T = void>(request: object) => {
  const sender = await documentSession()
  if (!sender) throw new Error('播放窗口尚未就绪')
  return invoke<T>('desktop_audio', {request: {...request, sender}})
}
let levels: number[] = []
let meterRevision = 0
function meter(enabled: boolean) {
  meterRevision = Math.max(Date.now(), meterRevision + 1)
  void audioCommand({action: 'analysis', value: enabled ? 1 : 0, settingsRevision: meterRevision}).catch(() => undefined)
}
const coreAudioProvider: AudioFeatureProvider = {
  id: 'core-audio',
  taintCheck: false,
  open: (_el, count) => {
    if (!desktopOutput) return null
    let closed = false
    levels = []
    meter(true)
    return {
      sample: () => {
        if (closed || !desktopOutput) return null
        if (levels.length !== 18) return undefined
        return {energy: levels[16] ?? 0, peak: levels[17] ?? 0, bands: Array.from({length: count}, (_, i) => levels[Math.floor((i * 16) / count)] ?? 0)}
      },
      close() {
        if (closed) return
        closed = true
        levels = []
        meter(false)
      }
    }
  }
}
let registerFeatureProvider: ((provider: AudioFeatureProvider | null) => void) | undefined
let providerSyncGeneration = 0
function syncAudioFeatureProvider() {
  if (!desktopAvailable) return
  const target = desktopOutput ? coreAudioProvider : null
  if (registerFeatureProvider) {
    registerFeatureProvider(target)
    return
  }
  const generation = ++providerSyncGeneration
  void import('../visual/audio')
    .then(({registerAudioFeatureProvider}) => {
      registerFeatureProvider = registerAudioFeatureProvider
      if (generation === providerSyncGeneration) registerAudioFeatureProvider(desktopOutput ? coreAudioProvider : null)
    })
    .catch(() => undefined)
}
if (desktopOutput) syncAudioFeatureProvider()
const order = createSnapshotOrder()
const clock = createNativeClock()
let listener: Promise<() => void> | undefined
let consumer: ((state: NativeAudioState) => void) | undefined
export function desktopSession(id: string) {
  return order.latest?.id === id ? order.latest?.sessionId : undefined
}
export function receive(s: NativeAudioState) {
  if (!order.accept(s)) return
  const sample = (s as NativeAudioState & {meter?: number[]}).meter
  if (Array.isArray(sample)) levels = sample
  else if (!s.action) levels = []
  if (!s.action) clock.update(s, performance.now())
  consumer?.(s)
}
export function observeDesktopAudio(cb: (state: NativeAudioState) => void) {
  consumer = cb
  listener ??= import('../../shared/documentEvents')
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
  controlMobileAudio: (action: NativeControlAction, value = 0, settingsRevision?: number, playback?: {id: string; session?: string}) => audioCommand({action, expectedSession: order.latest?.sessionId, value, settingsRevision, ...playback}),
  setMobileCollection: (id: string, collectionRef?: string) => audioCommand({action: 'collection', id, collectionRef}),
  prepareMobileAudio: (track: Track, position = 0, renew = false, diagnosticId?: string) => audioCommand({diagnosticId, renew, action: 'prepare', id: track.id, value: position}),
  playMobileAudio: (track: Track, url: string, position: number, volume: number, playing = true, collectionRef?: string, rate = 1, seamless = false, upgradeUrl?: string, automaticResume?: AutomaticResumePolicy, loudnessGainDb = 0, diagnosticId?: string, accountSession?: string, source?: string) =>
    audioCommand({action: 'play', expectedSession: order.latest?.sessionId, track, url, position, volume, playing, collectionRef, rate, seamless, upgradeUrl, automaticResume, loudnessGainDb, diagnosticId, accountSession, source})
}

export function backgroundScope() {
  const s = order.latest
  const document = (window as Window & {__BM_DOCUMENT__?: string}).__BM_DOCUMENT__
  if (!desktopOutput || !document || s?.awaitingHandoff !== false || !s.id || !s.sessionId || !s.engineInstanceId || s.sourceRevision == null) return
  return {epoch: accountEpoch(), document, session: s.sessionId, revision: s.sourceRevision, engine: s.engineInstanceId, track: s.id}
}

type DesktopQueueTrack = Track & {bounds?: {introSeconds: number; endSeconds?: number}; checkpointBinding?: unknown; queueEntryId?: string}
type DesktopQueueSource = Parameters<typeof nativeQueueEnvelope>[4] & {playlistKey?: string; resolveBounds?: (track: Track) => {introSeconds: number; endSeconds?: number}}

function preserveDesktopPresentation(target: DesktopQueueTrack, source: Track) {
  target.title = source.title
  if (source.displayTitle !== undefined) target.displayTitle = source.displayTitle
  if (source.artist !== undefined) target.artist = source.artist
  if (source.album !== undefined) target.album = source.album
  if (source.coverUrl && !(isLocalTrack(source) && source.coverUrl.startsWith('data:'))) {
    target.coverUrl = source.coverUrl
  }
  if (source.titleOverridden !== undefined) target.titleOverridden = source.titleOverridden
  if (source.importedSourceMetadata !== undefined) target.importedSourceMetadata = source.importedSourceMetadata
  if (source.importedEntry !== undefined) target.importedEntry = source.importedEntry
}

function enrichOccurrenceTracks(mirroredTracks: DesktopQueueTrack[], source: DesktopQueueSource) {
  const occurrences = source.occurrences
  if (!occurrences) return
  const byEntry = new Map(occurrences.entries.map(row => [row.queueEntryId, row]))
  for (const mirrored of mirroredTracks) {
    const row = mirrored.queueEntryId ? byEntry.get(mirrored.queueEntryId) : undefined
    if (!row) continue
    const checkpointBinding = {queueId: occurrences.queueId, queueRevision: occurrences.revision, queueEntryId: row.queueEntryId, bindingVersion: row.bindingVersion}
    if (row.track) {
      preserveDesktopPresentation(mirrored, row.track)
      Object.assign(mirrored, {bounds: source.resolveBounds?.(row.track), checkpointBinding})
    } else {
      Object.assign(mirrored, {checkpointBinding})
    }
  }
}

function enrichStandardTracks(mirroredTracks: DesktopQueueTrack[], tracks: DesktopQueueTrack[]) {
  const extra = new Map(tracks.map(track => [track.id, track]))
  for (const mirrored of mirroredTracks) {
    const item = extra.get(mirrored.id)
    if (!item) continue
    preserveDesktopPresentation(mirrored, item)
    Object.assign(mirrored, {bounds: item.bounds, checkpointBinding: item.checkpointBinding})
  }
}

async function sendDesktopQueuePages(envelope: Awaited<ReturnType<typeof nativeQueueEnvelope>>, epoch: number, assignedVersion: number) {
  const pageSize = 512
  const total = envelope.tracks.length
  const {owner, accountSession, version: revision, repeatMode: mode, shuffled: isShuffled} = envelope
  for (let offset = 0; offset < Math.max(total, 1); offset += pageSize) {
    if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
    if (assignedVersion !== desktopQueueVersion) break
    const header = offset + pageSize >= total ? envelope : {owner, accountSession, version: revision, repeatMode: mode, shuffled: isShuffled}
    const page = total <= pageSize ? envelope : {...header, tracks: envelope.tracks.slice(offset, offset + pageSize), pageOffset: offset, pageTotal: total}
    await invoke('desktop_audio', {request: {action: 'queue', page}})
  }
}

let desktopQueueVersion = 0
let latestDesktopQueueWrite: {version: number; done: Promise<string>} | undefined

export function writeDesktopQueue(tracks: DesktopQueueTrack[], repeatMode: string, shuffled: boolean, threshold: Parameters<typeof nativeQueueEnvelope>[3], source?: DesktopQueueSource): Promise<string> {
  const epoch = accountEpoch()
  const assignedVersion = ++desktopQueueVersion
  const envelopeTask = nativeQueueEnvelope(tracks, repeatMode, shuffled, threshold, source)
  const task: Promise<string> = (async () => {
    try {
      const envelope = await envelopeTask
      if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
      envelope.owner = (await documentSession()) ?? envelope.owner
      Object.assign(envelope, {playlistKey: source?.playlistKey})

      const mirroredTracks = envelope.tracks as DesktopQueueTrack[]
      if (source?.occurrences) enrichOccurrenceTracks(mirroredTracks, source)
      else enrichStandardTracks(mirroredTracks, tracks)

      await sendDesktopQueuePages(envelope, epoch, assignedVersion)
      if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
      if (assignedVersion !== desktopQueueVersion && latestDesktopQueueWrite && latestDesktopQueueWrite.version > assignedVersion) {
        const result = await latestDesktopQueueWrite.done
        if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
        return result
      }
      return envelope.accountSession
    } finally {
      if (latestDesktopQueueWrite?.version === assignedVersion) latestDesktopQueueWrite = undefined
    }
  })()
  latestDesktopQueueWrite = {version: assignedVersion, done: task}
  return task
}
