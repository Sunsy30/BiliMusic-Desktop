import {documentSession} from '../../shared/documentSession'
import {invoke} from '@tauri-apps/api/core'
import {requireRandomUuid} from '../../shared/randomUuid'
import type {ShuffleState} from '../../domain/shuffle'
import type {EntryQueue} from '../../domain/playbackQueue'
import {accountEpoch} from '../../services/accountScope'
import type {PlayNextEntry} from '../../domain/playNext'
import {isLocalTrack, type Track} from '../../domain/track'
import {effectiveTrackBounds, getTrackTrim, useTrackTrim} from '../../services/trackTrim'
import type {ResumeThreshold} from './resumePolicy'

export type NativePlaybackBounds = {
  startMs: number
  endMs?: number
  outroMs?: number
  introSeconds: number
  endSeconds?: number
}

type MirroredTrack = Track & {bounds?: NativePlaybackBounds}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function resolveNativePlaybackBounds(track: Track): NativePlaybackBounds | undefined {
  const trim = getTrackTrim(track.id)
  if (trim) {
    const {introSeconds, endSeconds} = effectiveTrackBounds(trim, track.durationSeconds)
    if (track.durationSeconds > 0) {
      if (introSeconds <= 0 && endSeconds === undefined) return undefined
      return {
        startMs: Math.round(introSeconds * 1000),
        ...(endSeconds !== undefined ? {endMs: Math.round(endSeconds * 1000)} : {}),
        introSeconds,
        ...(endSeconds !== undefined ? {endSeconds} : {})
      }
    }
    const outroMs = trim.outroSeconds > 0 ? Math.round(trim.outroSeconds * 1000) : undefined
    if (introSeconds <= 0 && outroMs === undefined) return undefined
    return {
      startMs: Math.round(introSeconds * 1000),
      ...(outroMs !== undefined ? {outroMs} : {}),
      introSeconds
    }
  }
  const existing = (track as Track & {bounds?: Partial<NativePlaybackBounds>}).bounds
  if (!existing) return undefined
  const rawStartMs = positiveFinite(existing.startMs) ?? (positiveFinite(existing.introSeconds) !== undefined ? Math.round(positiveFinite(existing.introSeconds)! * 1000) : 0)
  const rawEndMs = positiveFinite(existing.endMs) ?? (positiveFinite(existing.endSeconds) !== undefined ? Math.round(positiveFinite(existing.endSeconds)! * 1000) : undefined)
  const rawOutroMs = positiveFinite(existing.outroMs)
  if (rawStartMs <= 0 && rawEndMs === undefined && rawOutroMs === undefined) return undefined
  const startMs = Math.round(rawStartMs)
  const endMs = rawEndMs !== undefined ? Math.round(rawEndMs) : undefined
  const outroMs = rawOutroMs !== undefined ? Math.round(rawOutroMs) : undefined
  return {
    startMs,
    ...(endMs !== undefined ? {endMs} : {}),
    ...(outroMs !== undefined ? {outroMs} : {}),
    introSeconds: startMs / 1000,
    ...(endMs !== undefined ? {endSeconds: endMs / 1000} : {})
  }
}

// Preserve imported playlist catalog presentation (title/artist/album/cover +
// importedSourceMetadata + importedEntry) so native lock-screen cards and
// background transitions never revert to raw Bilibili video metadata (D-02),
// while attaching per-track trim bounds for background intro/outro skip (D-09).
export function mirrorTrack(track: Track): MirroredTrack {
  const bounds = resolveNativePlaybackBounds(track)
  if (isLocalTrack(track)) {
    const {id, source, title, artist, album, durationSeconds, liked, coverUrl} = track
    return {id, source, title, artist, album, durationSeconds, liked, ...(coverUrl && !coverUrl.startsWith('data:') ? {coverUrl} : {}), ...(bounds ? {bounds} : {})}
  }
  const mirrored: MirroredTrack = track.coverUrl?.startsWith('data:') ? {...track, coverUrl: undefined} : {...track}
  if (bounds) mirrored.bounds = bounds
  else delete mirrored.bounds
  return mirrored
}

function projectOccurrences(q: EntryQueue, origins: Record<string, string[]> = {}) {
  const rows = q.entries.filter(row => !row.hidden)
  const tracks = rows.map(row => {
    const track = row.track
      ? mirrorTrack(row.track)
      : {
          id: row.queueEntryId,
          title: row.content?.title ?? '',
          durationSeconds: 0,
          source: {provider: 'queue', bvid: '', cid: 0, page: 0}
        }
    return {...track, queueId: q.queueId, queueRevision: q.revision, queueEntryId: row.queueEntryId, bindingVersion: row.bindingVersion, bindingStatus: row.status}
  })
  return {
    tracks,
    currentQueueEntryId: q.current,
    entryOrder: rows.map(row => row.queueEntryId),
    entryOrigins: Object.fromEntries(rows.map(row => [row.queueEntryId, row.track ? (origins[row.track.id] ?? ['']) : ['']])),
    playNextEntries: q.requested?.map(id => ({id, ticket: q.revision}))
  }
}

let version = 0
let queueOwner: string | undefined
export async function nativeQueueEnvelope(
  tracks: Track[],
  repeatMode: string,
  shuffled: boolean,
  threshold: ResumeThreshold,
  source?: {shuffleState?: ShuffleState; occurrences?: EntryQueue; offlineOnly?: boolean; collectionRef?: string; kind: string; entryOrigins?: Record<string, string[]>; entryOrder?: string[]; playNextEntries?: PlayNextEntry[]}
) {
  const owner = (queueOwner ??= requireRandomUuid())
  const epoch = accountEpoch(),
    currentVersion = ++version
  const accountSession = await invoke<string>('account_session')
  if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
  // Each native player can infer the order from the mirrored rows. In a local
  // queue there are no hidden videos or expanded pages to send a second time.
  const implicitOrder = !source?.entryOrder && tracks.length > 0 && tracks.every(isLocalTrack)
  return {
    tracks: tracks.map(mirrorTrack),
    entryOrder: implicitOrder ? undefined : (source?.entryOrder ?? tracks.map(t => t.id)),
    entryOrigins: source?.entryOrigins ?? {},
    ...(source?.playNextEntries?.length ? {playNextEntries: source.playNextEntries} : {}),
    ...(source?.occurrences ? projectOccurrences(source.occurrences, source.entryOrigins) : {}),
    repeatMode,
    shuffled,
    ...(shuffled && source?.shuffleState ? {shuffleState: source.shuffleState} : {}),
    autoResume: threshold !== null,
    resumeThresholdSeconds: threshold,
    collectionPlayback: Boolean(source?.collectionRef) || source?.kind === 'season',
    collectionRef: source?.collectionRef,
    ...(source?.offlineOnly ? {offlineOnly: true} : {}),
    accountSession,
    expansionProtocol: 1,
    version: currentVersion,
    owner
  }
}

let latestWrite: {version: number; done: Promise<string>} | undefined
let lastMobileMirror: {plugin: 'android-player' | 'ios-player' | 'ohos-player'; epoch: number; args: Parameters<typeof nativeQueueEnvelope>} | undefined
let trimSubscribed = false

function ensureTrimSubscription() {
  if (trimSubscribed) return
  trimSubscribed = true
  try {
    useTrackTrim.subscribe((state, previous) => {
      if (state.entries === previous.entries || !lastMobileMirror) return
      if (lastMobileMirror.epoch !== accountEpoch()) {
        lastMobileMirror = undefined
        return
      }
      const {plugin, args} = lastMobileMirror
      void writeNativeQueue(plugin, ...args).catch(() => undefined)
    })
  } catch {
    // Partial test mocks of trackTrim may omit useTrackTrim.
  }
}

async function sendQueuePages(plugin: 'desktop-output' | 'android-player' | 'ios-player' | 'ohos-player', envelope: Awaited<ReturnType<typeof nativeQueueEnvelope>>, epoch: number) {
  // Keep the complete native queue for background playback. Send track payloads
  // in order, and publish order, visibility and play-next metadata only at commit.
  const pageSize = 512
  const total = envelope.tracks.length
  const {owner, accountSession, version: revision, repeatMode, shuffled} = envelope
  for (let offset = 0; offset < Math.max(total, 1); offset += pageSize) {
    if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
    if (revision !== version) break
    const header = offset + pageSize >= total ? envelope : {owner, accountSession, version: revision, repeatMode, shuffled}
    const page = total <= pageSize ? envelope : {...header, tracks: envelope.tracks.slice(offset, offset + pageSize), pageOffset: offset, pageTotal: total}
    if (plugin === 'desktop-output') await invoke('desktop_audio', {request: {action: 'queue', page}})
    else await invoke(`plugin:${plugin}|queue`, plugin === 'android-player' ? {data: JSON.stringify(page)} : page)
  }
}

export function writeNativeQueue(plugin: 'desktop-output' | 'android-player' | 'ios-player' | 'ohos-player', ...args: Parameters<typeof nativeQueueEnvelope>): Promise<string> {
  const epoch = accountEpoch()
  if (plugin !== 'desktop-output') {
    lastMobileMirror = {plugin, epoch, args}
    ensureTrimSubscription()
  }
  const envelopeTask = nativeQueueEnvelope(...args)
  const assignedVersion = version
  const task: Promise<string> = (async () => {
    try {
      const envelope = await envelopeTask
      if (plugin === 'desktop-output') {
        envelope.owner = (await documentSession()) ?? envelope.owner
        Object.assign(envelope, {playlistKey: (args[4] as {playlistKey?: string} | undefined)?.playlistKey})
        const extra = new Map(args[0].map(t => [t.id, t as Track & {bounds?: unknown; checkpointBinding?: unknown}]))
        for (const t of envelope.tracks) {
          const item = extra.get(t.id)
          const bounds = item?.bounds ?? (t as Track & {bounds?: unknown}).bounds
          Object.assign(t, {...(bounds !== undefined ? {bounds} : {}), checkpointBinding: item?.checkpointBinding})
        }
      }
      await sendQueuePages(plugin, envelope, epoch)
      if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
      if (envelope.version !== version && latestWrite && latestWrite.version > envelope.version) {
        const result = await latestWrite.done
        if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
        return result
      }
      return envelope.accountSession
    } finally {
      if (latestWrite?.version === assignedVersion) latestWrite = undefined
    }
  })()
  latestWrite = {version: assignedVersion, done: task}
  return task
}
