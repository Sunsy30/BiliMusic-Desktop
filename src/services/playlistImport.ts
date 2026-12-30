import {listen, type UnlistenFn} from '@tauri-apps/api/event'
import {create} from 'zustand'
import {accountEpoch} from './accountScope'
import {commands} from './bindings.gen'
import {getVideoParts, inDesktopShell, listPlaylistTracks, loadRecognitionUploaderAffinities, searchBilibili} from './desktopApi'
import type {MetadataPatch, Playlist} from '../domain/library'
import {toTrack} from './collectionTrack'
import {chooseImportMatch, confirmedImportLeader, importShortlist, importKeyword, type ImportChoice, type ImportPlaylist, type ImportSong} from './playlistImportModel'
import type {ImportRankingOptions} from './externalSongMatch'
import type {Track} from '../domain/track'
import type {BiliSearchPage} from '../domain/bilibili'
import type {ImportedEntry, ImportedEntriesSnapshot} from '../domain/importedEntry'
import {loadImportedEntries, seedImportedEntries, replaceImportedEntry, importTrackInput, importAccountSession} from './importedEntries'
import {ImportRequestPolicy, isImportRateLimit, isUnavailableImportCandidate, validImportBvid} from './playlistImportPolicy'
import {biliRequestPause, type BiliPause} from './biliRequestStatus'
import type {StructuredCommandError} from './userErrors'
import {requireRandomUuid} from '../shared/randomUuid'

class BiliInvalidCandidateError extends Error {
  readonly code = 'bili_invalid_candidate'
  constructor() {
    super('视频详情与请求不符')
    this.name = 'BiliInvalidCandidateError'
  }
}

export type ImportRowStatus = 'pending' | 'matched' | 'missing' | 'failed' | 'saved'
export type ImportRow = {
  entry?: ImportedEntry
  order?: number
  song: ImportSong
  status: ImportRowStatus
  candidates: ImportChoice[]
  chosen?: ImportChoice
  message?: string
  error?: StructuredCommandError
}
export type ImportJob = {
  session?: string
  id: string
  scope: string
  name: string
  source: string
  rows: ImportRow[]
  playlistId: string
  state: 'ready' | 'matching' | 'paused' | 'waiting' | 'saving' | 'done'
  message: string
  retries: number
  retryAt?: number
  biliPause?: BiliPause
  error?: StructuredCommandError
  persisted?: boolean
}

export type RustImportJobRowPayload = {
  order: number
  entryId?: string | null
  song: ImportSong
  status: string
  trackId?: string | null
  message?: string | null
  error?: StructuredCommandError | null
}

export type RustImportJobSnapshotPayload = {
  id: string
  scope: string
  session: string
  playlistId: string
  name: string
  source: string
  state: string
  message: string
  retries: number
  retryAt?: number | null
  error?: StructuredCommandError | null
  rows: RustImportJobRowPayload[]
  entries: ImportedEntry[]
}

export const usePlaylistImport = create<{job: ImportJob | null; scope: string}>(() => ({job: null, scope: ''}))

let booting: Promise<void> | undefined
let unlistenJob: UnlistenFn | null = null
let listenPending: Promise<void> | null = null
let lastSavedCount = 0
let lastJobId = ''
let runToken = 0
let activeWrites = 0
const pendingCommits = new Set<Promise<Playlist>>()
const requestPolicy = new ImportRequestPolicy()
const searchCache = new Map<string, {expires: number; page: BiliSearchPage}>()
const videoDetailCache = new Map<string, {expires: number; detail: Awaited<ReturnType<typeof getVideoParts>>}>()
let searchGate = Promise.resolve()
let detailGate = Promise.resolve()
let detailRequests = 0
const detailWaiters: (() => void)[] = []
const MATCH_CONCURRENCY = 2

const abortError = () => new DOMException('Stopped', 'AbortError')
const delay = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }
    const stop = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop)
      resolve()
    }, ms)
    signal.addEventListener('abort', stop, {once: true})
  })

function normalizeRowStatus(status: string): ImportRowStatus {
  if (status === 'saved' || status === 'matched' || status === 'missing' || status === 'failed') return status
  return 'pending'
}

function normalizeJobState(state: string): ImportJob['state'] {
  if (state === 'ready' || state === 'matching' || state === 'paused' || state === 'waiting' || state === 'saving' || state === 'done') return state
  return 'paused'
}

export function snapshotToImportJob(snapshot: RustImportJobSnapshotPayload): ImportJob {
  const entriesById = new Map(snapshot.entries.map(entry => [entry.entryId, entry]))
  const entriesByOrder = new Map(snapshot.entries.map(entry => [entry.order, entry]))
  const error = snapshot.error ?? undefined
  const biliPause = error ? biliRequestPause(error) : undefined
  const rows: ImportRow[] = snapshot.rows.map(row => {
    const entry = (row.entryId ? entriesById.get(row.entryId) : undefined) ?? entriesByOrder.get(row.order)
    const status = entry?.trackId ? 'saved' : normalizeRowStatus(row.status)
    return {
      entry,
      order: row.order,
      song: row.song,
      status,
      candidates: [],
      message: row.message ?? entry?.message ?? undefined,
      error: row.error ?? undefined
    }
  })
  return {
    id: snapshot.id,
    scope: snapshot.scope,
    session: snapshot.session,
    playlistId: snapshot.playlistId,
    name: snapshot.name,
    source: snapshot.source,
    state: normalizeJobState(snapshot.state),
    message: snapshot.message,
    retries: snapshot.retries,
    retryAt: snapshot.retryAt ?? error?.retryAt ?? undefined,
    biliPause,
    error,
    rows,
    persisted: true
  }
}

function applyRustSnapshot(snapshot: RustImportJobSnapshotPayload | null, epoch: number) {
  if (epoch !== accountEpoch()) return
  if (!snapshot) {
    lastSavedCount = 0
    lastJobId = ''
    usePlaylistImport.setState({job: null})
    return
  }
  const job = snapshotToImportJob(snapshot)
  const savedCount = job.rows.filter(row => row.status === 'saved').length
  const jobChanged = lastJobId !== job.id
  const savedIncreased = !jobChanged && savedCount > lastSavedCount
  const becameDone = job.state === 'done' && usePlaylistImport.getState().job?.state !== 'done'
  lastJobId = job.id
  lastSavedCount = savedCount
  usePlaylistImport.setState({scope: job.scope, job})
  if ((savedIncreased || becameDone) && typeof window !== 'undefined') {
    window.dispatchEvent(new Event('bilimusic-data-changed'))
    window.dispatchEvent(new Event('bilimusic-import-updated'))
  }
}

function ensureJobSubscription() {
  if (!inDesktopShell || unlistenJob || listenPending) return
  listenPending = listen<RustImportJobSnapshotPayload | null>('playlist-import-job-changed', event => {
    applyRustSnapshot(event.payload, accountEpoch())
  })
    .then(unlisten => {
      unlistenJob = unlisten
      return undefined
    })
    .catch(() => undefined)
    .finally(() => {
      listenPending = null
    })
}

export async function bootPlaylistImport() {
  ensureJobSubscription()
  if (booting) {
    await booting
    if (!usePlaylistImport.getState().scope) return bootPlaylistImport()
    return
  }
  const epoch = accountEpoch()
  booting = (async () => {
    const scope = inDesktopShell ? await commands.playlistImportScope() : 'browser-preview'
    if (epoch !== accountEpoch()) return
    const currentScope = usePlaylistImport.getState().scope
    if (currentScope && currentScope !== scope) {
      usePlaylistImport.setState({scope, job: null})
    } else if (!currentScope) {
      usePlaylistImport.setState({scope})
    }
    if (!inDesktopShell) return
    const snapshot = (await commands.playlistImportJobStatus()) as RustImportJobSnapshotPayload | null
    if (epoch !== accountEpoch()) return
    if (snapshot && snapshot.scope === scope) {
      applyRustSnapshot(snapshot, epoch)
    } else if (currentScope !== scope) {
      usePlaylistImport.setState({scope, job: null})
    }
  })().finally(() => {
    booting = undefined
  })
  return booting
}

export function newPlaylistImport(playlist: ImportPlaylist, name: string) {
  const scope = usePlaylistImport.getState().scope
  if (!scope) throw new Error('导入页面尚未准备好，请重试')
  runToken++
  const id = requireRandomUuid()
  const job: ImportJob = {
    id,
    scope,
    name: name.trim().slice(0, 80) || playlist.name.slice(0, 80),
    source: playlist.source,
    playlistId: `import:${id}`,
    rows: playlist.songs.map((song, order) => ({song, order, status: 'pending', candidates: []})),
    state: 'ready',
    message: '',
    retries: 0,
    persisted: false
  }
  usePlaylistImport.setState({job})
}

export async function startNewPlaylistImport(playlist: ImportPlaylist, name: string) {
  ensureJobSubscription()
  const own = ++runToken
  const epoch = accountEpoch()
  if (!usePlaylistImport.getState().scope) await bootPlaylistImport()
  if (epoch !== accountEpoch() || own !== runToken) return
  const expectedAccountSession = await importAccountSession()
  if (epoch !== accountEpoch() || own !== runToken) return
  const trimmedName = name.trim().slice(0, 80) || playlist.name.slice(0, 80)
  if (!inDesktopShell) {
    newPlaylistImport(playlist, trimmedName)
    return
  }
  const snapshot = (await commands.playlistImportJobCreate({
    expectedAccountSession,
    name: trimmedName,
    source: playlist.source,
    songs: playlist.songs,
    autoStart: true
  })) as RustImportJobSnapshotPayload
  if (epoch !== accountEpoch() || own !== runToken) return
  applyRustSnapshot(snapshot, epoch)
}

export function pausePlaylistImport() {
  const own = ++runToken
  const current = usePlaylistImport.getState().job
  if (current && ['matching', 'waiting', 'saving'].includes(current.state)) {
    usePlaylistImport.setState({job: {...current, state: 'paused', message: '已暂停，进度已保留'}})
  }
  if (!inDesktopShell) return
  const epoch = accountEpoch()
  void importAccountSession()
    .then(session => (epoch === accountEpoch() ? commands.playlistImportJobPause(session) : null))
    .then(snapshot => {
      if (snapshot && epoch === accountEpoch() && own === runToken) applyRustSnapshot(snapshot as RustImportJobSnapshotPayload, epoch)
      return undefined
    })
    .catch(() => undefined)
}

export function clearPlaylistImport() {
  runToken++
  lastSavedCount = 0
  lastJobId = ''
  usePlaylistImport.setState({job: null})
  if (!inDesktopShell) return
  const epoch = accountEpoch()
  void importAccountSession()
    .then(session => (epoch === accountEpoch() ? commands.playlistImportJobClear(session) : null))
    .catch(() => undefined)
}

export async function runPlaylistImport(retryMissing = false) {
  ensureJobSubscription()
  const job = usePlaylistImport.getState().job
  if (!job || !inDesktopShell) return
  const own = ++runToken
  const epoch = accountEpoch()
  const expectedAccountSession = await importAccountSession()
  if (epoch !== accountEpoch() || own !== runToken || usePlaylistImport.getState().job?.id !== job.id) return
  let snapshot: RustImportJobSnapshotPayload
  if (!job.persisted) {
    snapshot = (await commands.playlistImportJobCreate({
      expectedAccountSession,
      name: job.name,
      source: job.source,
      songs: job.rows.map(row => row.song),
      autoStart: true
    })) as RustImportJobSnapshotPayload
  } else {
    snapshot = (await commands.playlistImportJobStart({
      expectedAccountSession,
      retryMissing,
      retryFailed: retryMissing,
      skipCurrent: false
    })) as RustImportJobSnapshotPayload
  }
  if (epoch !== accountEpoch() || own !== runToken) return
  applyRustSnapshot(snapshot, epoch)
}

export async function skipCurrentPlaylistImport() {
  ensureJobSubscription()
  const job = usePlaylistImport.getState().job
  if (!job || !inDesktopShell) return
  const own = ++runToken
  const epoch = accountEpoch()
  const expectedAccountSession = await importAccountSession()
  if (epoch !== accountEpoch() || own !== runToken) return
  const snapshot = (await commands.playlistImportJobStart({
    expectedAccountSession,
    retryMissing: false,
    retryFailed: false,
    skipCurrent: true
  })) as RustImportJobSnapshotPayload
  if (epoch !== accountEpoch() || own !== runToken) return
  applyRustSnapshot(snapshot, epoch)
}

function resolvedReplacementStatus(trackId: string | undefined, previous: ImportRowStatus): ImportRowStatus {
  if (trackId) return 'saved'
  return previous === 'failed' ? 'failed' : 'missing'
}

export function applyImportedReplacementSnapshot(playlistId: string | undefined, snapshot: ImportedEntriesSnapshot): boolean {
  const current = usePlaylistImport.getState().job
  if (!current || !playlistId || current.playlistId !== playlistId) return false
  const entries = new Map(snapshot.entries.map(entry => [entry.entryId, entry]))
  usePlaylistImport.setState({
    job: {
      ...current,
      session: snapshot.session,
      rows: current.rows.map(row => {
        const entry = row.entry && entries.get(row.entry.entryId)
        if (!entry) return row
        return {...row, entry, status: resolvedReplacementStatus(entry.trackId, row.status), chosen: row.chosen?.track.id === entry.trackId ? row.chosen : undefined, candidates: [], error: entry.trackId ? undefined : row.error}
      })
    }
  })
  return true
}

export async function replaceImportedPlaylistEntry(playlist: Playlist, original: Track, choice: ImportChoice, _scope: string) {
  const snapshot = await loadImportedEntries(playlist.id)
  const entry = snapshot.entries.find(e => e.trackId === original.id)
  if (!entry) throw Error('这首歌不是外部歌单匹配条目')
  await replaceImportedEntry(entry, choice, snapshot.session)
}

const limited = isImportRateLimit
async function search(keyword: string, signal: AbortSignal, interactive = false, page = 1) {
  const epoch = accountEpoch(),
    key = `${epoch}:${page}:${keyword.trim()}`
  const cached = searchCache.get(key)
  if (cached && cached.expires > Date.now()) {
    if (signal.aborted) throw abortError()
    return cached.page
  }
  if (interactive && requestPolicy.blockedUntil > Date.now()) throw new Error('B 站暂时限制了搜索，请稍后再查找')
  const turn = searchGate
    .catch(() => undefined)
    .then(async () => {
      while (requestPolicy.searchWait() > 0) {
        if (interactive && requestPolicy.blockedUntil > Date.now()) throw new Error('B 站暂时限制了搜索，请稍后再查找')
        await delay(requestPolicy.searchWait(), signal)
      }
      if (signal.aborted || epoch !== accountEpoch()) throw abortError()
      requestPolicy.searched()
    })
  searchGate = turn.catch(() => undefined)
  await turn
  if (signal.aborted) throw abortError()
  const shared = searchCache.get(key)
  if (shared && shared.expires > Date.now()) return shared.page
  try {
    const raw = await searchBilibili(keyword, page)
    const result = {...raw, page: raw.page || page, pageSize: raw.pageSize || 20, total: raw.total ?? raw.items.length}
    if (signal.aborted || epoch !== accountEpoch()) throw abortError()
    searchCache.set(key, {expires: Date.now() + (result.items.length ? 600_000 : 60_000), page: result})
    while (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value!)
    return result
  } catch (error) {
    if (epoch === accountEpoch() && !biliRequestPause(error) && limited(error)) {
      requestPolicy.restricted()
    }
    throw error
  }
}

async function videoDetail(bvid: string, signal: AbortSignal, song?: ImportSong) {
  const epoch = accountEpoch()
  const key = song && JSON.stringify([epoch, song.sourceId, song.title, song.artists, bvid])
  if (signal.aborted) throw abortError()
  const cached = key && videoDetailCache.get(key)
  if (cached && cached.expires > Date.now()) return cached.detail
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }
    const cancel = () => {
      const i = detailWaiters.indexOf(start)
      if (i >= 0) detailWaiters.splice(i, 1)
      reject(abortError())
    }
    const start = () => {
      signal.removeEventListener('abort', cancel)
      detailRequests++
      resolve()
    }
    if (detailRequests < MATCH_CONCURRENCY) start()
    else {
      detailWaiters.push(start)
      signal.addEventListener('abort', cancel, {once: true})
    }
  })
  try {
    const turn = detailGate
      .catch(() => undefined)
      .then(async () => {
        while (requestPolicy.detailWait() > 0) await delay(requestPolicy.detailWait(), signal)
        if (signal.aborted || epoch !== accountEpoch()) throw abortError()
        requestPolicy.detailed()
      })
    detailGate = turn.catch(() => undefined)
    await turn
    if (signal.aborted || epoch !== accountEpoch()) throw abortError()
    const detail = await getVideoParts(bvid)
    if (signal.aborted || epoch !== accountEpoch()) throw abortError()
    if (key && detail.bvid === bvid && detail.parts.length > 0 && detail.parts.length <= 50 && detail.parts.every(part => Number.isSafeInteger(part.cid) && part.cid > 0)) {
      videoDetailCache.set(key, {expires: Date.now() + 120000, detail})
      while (videoDetailCache.size > 80) videoDetailCache.delete(videoDetailCache.keys().next().value!)
    }
    return detail
  } catch (error) {
    if (epoch === accountEpoch() && !biliRequestPause(error) && limited(error)) {
      requestPolicy.restricted()
    }
    throw error
  } finally {
    detailRequests--
    detailWaiters.shift()?.()
  }
}

/** User searches are ordinary Bilibili searches, never filtered by the song. */
export async function searchReplacementVideos(query: string, page = 1, signal: AbortSignal): Promise<BiliSearchPage> {
  if (signal.aborted) throw abortError()
  const term = query.trim()
  if (!term) return {items: [], page, pageSize: 20, total: 0}
  const direct = /(?:^|\/)(BV[A-Za-z0-9]{10})(?:[/?#]|$)/.exec(term)?.[1]
  if (direct && page === 1) {
    const detail = await videoDetail(direct, signal)
    if (detail.bvid !== direct) throw new BiliInvalidCandidateError()
    return {
      page: 1,
      pageSize: 20,
      total: 1,
      items: [
        {
          bvid: direct,
          title: detail.title,
          uploaderName: detail.uploaderName,
          uploaderId: detail.uploaderId,
          coverUrl: detail.coverUrl,
          durationSeconds: detail.parts.reduce((n, p) => n + p.durationSeconds, 0),
          playCount: detail.playCount || 0,
          commentCount: detail.commentCount,
          description: '',
          publishedAt: detail.publishedAt
        }
      ]
    }
  }
  const result = await search(term, signal, true, page)
  return {...result, items: result.items.filter(item => validImportBvid(item.bvid))}
}

export async function resolveReplacementVideo(bvid: string, signal: AbortSignal, song?: ImportSong): Promise<ImportChoice[]> {
  if (!validImportBvid(bvid)) throw Error('无效的 BV 号')
  const detail = await videoDetail(bvid, signal, song)
  if (detail.bvid !== bvid) throw new BiliInvalidCandidateError()
  return detail.parts
    .filter(part => Number.isSafeInteger(part.cid) && part.cid > 0)
    .map(part => ({
      track: toTrack(detail, part),
      evidence: {
        bvid,
        cid: part.cid,
        title: detail.parts.length > 1 ? part.title : detail.title,
        videoTitle: detail.title,
        partTitle: part.title,
        uploaderName: detail.uploaderName,
        uploaderId: detail.uploaderId,
        durationSeconds: part.durationSeconds,
        partCount: detail.parts.length,
        detailsVerified: true,
        playCount: detail.playCount,
        commentCount: detail.commentCount
      }
    }))
}

export async function findImportCandidates(song: ImportSong, signal: AbortSignal, manualKeyword?: string, options?: ImportRankingOptions): Promise<ImportChoice[]> {
  if (manualKeyword) {
    const result = await searchReplacementVideos(manualKeyword, 1, signal),
      choices: ImportChoice[] = []
    for (const item of result.items.slice(0, 3)) choices.push(...(await resolveReplacementVideo(item.bvid, signal)))
    return choices
  }
  const epoch = accountEpoch()
  const rankingOptions = options ?? {uploaderAffinities: await loadRecognitionUploaderAffinities()}
  if (signal.aborted || epoch !== accountEpoch()) throw abortError()
  const choices: ImportChoice[] = [],
    seen = new Set<string>()
  for (const keyword of [...new Set([importKeyword(song), importKeyword(song, true)])]) {
    const {items} = await search(keyword, signal)
    const selected = importShortlist(
      song,
      items.filter(item => validImportBvid(item.bvid)).map(item => ({bvid: item.bvid, title: item.title, uploaderName: item.uploaderName, uploaderId: item.uploaderId, durationSeconds: item.durationSeconds, description: item.description, playCount: item.playCount, commentCount: item.commentCount})),
      rankingOptions
    )
    let inspected = 0
    for (const item of selected) {
      const bvid = item.bvid
      if (seen.has(bvid)) continue
      seen.add(bvid)
      inspected++
      try {
        const resolved = await resolveReplacementVideo(bvid, signal, song)
        const {description, playCount, commentCount, uploaderId} = item
        choices.push(...resolved.map(choice => ({...choice, evidence: {...choice.evidence, description, playCount: choice.evidence.playCount ?? playCount, commentCount: choice.evidence.commentCount ?? commentCount, uploaderId: choice.evidence.uploaderId || uploaderId}})))
        if (item.decisive && choices.length === 1 && confirmedImportLeader(song, choices[0], rankingOptions)) return choices
      } catch (error) {
        if (signal.aborted || limited(error) || !isUnavailableImportCandidate(error)) throw error
      }
      if (inspected >= 3 && chooseImportMatch(song, choices, rankingOptions)) break
    }
    const best = chooseImportMatch(song, choices, rankingOptions)
    if (best && (best.evidence.playCount || 0) >= 10_000) return [best]
  }
  const best = chooseImportMatch(song, choices, rankingOptions)
  return best ? [best] : []
}

function reviewFromEntries(playlist: Playlist, tracks: Track[], scope: string, snapshot: ImportedEntriesSnapshot): ImportJob {
  const available = new Map(tracks.map(t => [t.id, t]))
  return {
    id: `review:${playlist.id}`,
    scope,
    session: snapshot.session,
    name: playlist.name,
    source: 'text',
    playlistId: playlist.id,
    state: 'done',
    message: '',
    retries: 0,
    persisted: true,
    rows: [...snapshot.entries]
      .sort((a, b) => a.order - b.order || a.entryId.localeCompare(b.entryId))
      .map(entry => {
        const track = entry.trackId ? available.get(entry.trackId) : undefined
        return {
          entry,
          order: entry.order,
          song: entry.song,
          message: entry.message,
          status: entry.trackId ? 'saved' : 'missing',
          candidates: [],
          chosen: track ? {track, evidence: {bvid: track.source.bvid, cid: track.source.cid, title: track.title, detailsVerified: true, partCount: track.partCount, durationSeconds: track.durationSeconds}} : undefined
        }
      })
  }
}

export async function loadPlaylistReview(playlist: Playlist, tracks: Track[], scope: string): Promise<ImportJob> {
  const epoch = accountEpoch(),
    active = usePlaylistImport.getState().job
  if (active?.playlistId === playlist.id && active.scope === scope && ['matching', 'saving', 'waiting'].includes(active.state)) pausePlaylistImport()
  if (pendingCommits.size) {
    await Promise.allSettled([...pendingCommits])
    tracks = await listPlaylistTracks(playlist.id)
  }
  const snapshot = await loadImportedEntries(playlist.id)
  if (epoch !== accountEpoch()) throw abortError()
  return reviewFromEntries(playlist, tracks, scope, snapshot)
}

export async function acceptReviewCandidate(job: ImportJob, index: number, choice: ImportChoice) {
  const row = job.rows[index]
  if (!row?.entry || !job.session) throw Error('导入条目已变化，请重新打开')
  const epoch = accountEpoch()
  const snapshot = await replaceImportedEntry(row.entry, choice, job.session)
  if (epoch !== accountEpoch()) return job
  const entries = new Map(snapshot.entries.map(e => [e.entryId, e]))
  const next: ImportJob = {
    ...job,
    session: snapshot.session,
    rows: job.rows.map(value => {
      const entry = value.entry && entries.get(value.entry.entryId)
      if (!entry) return value
      return {...value, entry, status: resolvedReplacementStatus(entry.trackId, value.status), chosen: entry.trackId === choice.track.id ? choice : value.chosen, candidates: []}
    })
  }
  const active = usePlaylistImport.getState().job
  if (active?.playlistId === next.playlistId && active.scope === next.scope) {
    usePlaylistImport.setState({job: {...next, id: active.id, state: active.state === 'done' ? 'done' : 'paused'}})
  }
  return next
}

export async function retryMissingImportedPlaylist(playlist: Playlist, entryId?: string): Promise<void> {
  ensureJobSubscription()
  const own = ++runToken
  const epoch = accountEpoch()
  await bootPlaylistImport()
  if (epoch !== accountEpoch()) throw abortError()
  if (!inDesktopShell || own !== runToken) return
  const expectedAccountSession = await importAccountSession()
  if (epoch !== accountEpoch()) throw abortError()
  if (own !== runToken) return
  const snapshot = (await commands.playlistImportJobRetryPlaylist({
    expectedAccountSession,
    playlistId: playlist.id,
    name: playlist.name,
    entryId: entryId ?? null
  })) as RustImportJobSnapshotPayload | null
  if (epoch !== accountEpoch()) throw abortError()
  if (snapshot && own === runToken) applyRustSnapshot(snapshot, epoch)
}

export async function commitImportTracks(scope: string, playlistId: string, name: string, entries: {track: Track; metadata?: MetadataPatch; replaceTrackId?: string; originalPosition?: number}[]) {
  const epoch = accountEpoch(),
    expectedAccountSession = await importAccountSession()
  if (epoch !== accountEpoch()) throw abortError()
  activeWrites++
  let request: Promise<Playlist> | undefined
  try {
    request = commands.playlistImportCommit(
      scope,
      expectedAccountSession,
      playlistId,
      name,
      entries.map(entry => ({
        track: importTrackInput(entry.track),
        metadata: entry.metadata ? {title: entry.metadata.title, artist: entry.metadata.artist ?? null, album: entry.metadata.album ?? null, coverUrl: entry.metadata.coverUrl ?? null} : null,
        replaceTrackId: entry.replaceTrackId ?? null,
        originalPosition: entry.originalPosition ?? null
      }))
    ) as unknown as Promise<Playlist>
    pendingCommits.add(request)
    const playlist = await request
    if (epoch !== accountEpoch()) throw abortError()
    window.dispatchEvent(new Event('bilimusic-data-changed'))
    window.dispatchEvent(new Event('bilimusic-import-updated'))
    return playlist
  } finally {
    activeWrites--
    if (request) pendingCommits.delete(request)
  }
}

export async function acceptImportCandidate(index: number, choice: ImportChoice) {
  const job = usePlaylistImport.getState().job
  if (!job || ['matching', 'waiting', 'saving'].includes(job.state)) throw Error('请先暂停导入，再选择版本')
  if (activeWrites) throw Error('正在保存歌曲，请稍后重试')
  let prepared = job
  if (!prepared.rows[index]?.entry) {
    const snapshot = await seedImportedEntries(
      prepared.playlistId,
      prepared.name,
      prepared.source,
      prepared.rows.map((row, i) => ({order: row.order ?? i, song: row.song})),
      prepared.session
    )
    const byOrder = new Map(snapshot.entries.map(entry => [entry.order, entry]))
    prepared = {
      ...prepared,
      session: snapshot.session,
      rows: prepared.rows.map((row, i) => ({...row, entry: byOrder.get(row.order ?? i) ?? row.entry}))
    }
  }
  await acceptReviewCandidate(prepared, index, choice)
}

if (typeof window !== 'undefined') {
  window.addEventListener('bilimusic-account-changing', () => {
    runToken++
    lastSavedCount = 0
    lastJobId = ''
    searchCache.clear()
    videoDetailCache.clear()
    requestPolicy.reset()
    usePlaylistImport.setState({job: null, scope: ''})
  })
}
