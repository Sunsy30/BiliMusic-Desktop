import {documentSession} from '../../shared/documentSession'
import {invoke} from '@tauri-apps/api/core'
import {requireRandomUuid} from '../../shared/randomUuid'
import type {ShuffleState} from '../../domain/shuffle'
import type {EntryQueue} from '../../domain/playbackQueue'
import {accountEpoch} from '../../services/accountScope'
import type {PlayNextEntry} from '../../domain/playNext'
import {isLocalTrack, type Track} from '../../domain/track'
import type {ResumeThreshold} from './resumePolicy'
import {sourceTrack} from '../../domain/importedPresentation'

// Avoid mirrored display/video fields, transient artwork and other presentation
// state on the native IPC channel. Rust resolves the original by the opaque ID.
function mirrorTrack(track: Track): Track {
  if (!isLocalTrack(track)) return sourceTrack(track)
  const {id, source, title, artist, album, durationSeconds, liked, coverUrl} = track
  return {id, source, title, artist, album, durationSeconds, liked, ...(coverUrl && !coverUrl.startsWith('data:') ? {coverUrl} : {})}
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
          Object.assign(t, {bounds: item?.bounds, checkpointBinding: item?.checkpointBinding})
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
