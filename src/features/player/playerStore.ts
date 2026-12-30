import {firstHostDocument} from '../../shared/documentSession'
import {invoke as invokeNativePage} from '@tauri-apps/api/core'
import {NativeExpansions} from './nativeExpansions'
import {decideRoute} from './routeDecision'
import {beforeListeningSeek} from './listeningSeek'
import {claimCandidate, displaceCandidate} from './playbackCandidate'
import {requireRandomUuid} from '../../shared/randomUuid'
import {configureQueueIdGenerator, readyTracks, type EntryQueue, type PluginSourceBinding} from '../../domain/playbackQueue'
import {EntryPlayer, type QueueSourceAdapter} from './entryPlayer'
import type {CreatorVideoOrder} from '../../domain/bilibili'
import {nextRequestedId, type PlayNextEntry} from '../../domain/playNext'
import {audioDiagnosticEngine, startDiagnosticTrace, type DiagnosticDetails} from '../../services/diagnostics'
import {listVisibilityOrigins, entryAllowed, orderedQueueTarget, unpackQueueBase, type VisibilityOrigin} from '../../domain/contentVisibility'
import {ensureVisibility, useContentVisibility} from '../../services/contentVisibility'
import {ShuffleDeck, type ShuffleState} from '../../domain/shuffle'
import {indexOfflineTracks, isOfflineVideoRow, isPlaybackOffline, offlineEntries, useOfflinePlayback, waitForOfflineLibrary} from './offlinePlayback'
import {useAudioFocusSettings} from '../../services/audioFocus'
import {useLoudnessSettings} from '../../services/loudness'
import {createOutputGain, outputVolume, safeGainDb} from './outputGain'
import {withTrackTitle} from '../../domain/sourceTitle'
import {sourceTrack} from '../../domain/importedPresentation'
import {syncOHOSQueue} from './ohosAudio'
import {createOperationScope} from './operationScope'
import {alignAudioSource, prepareAudioSource} from './sourceSwitch'
import {accountEpoch, advanceAccountEpoch} from '../../services/accountScope'
import {isMobile, isIOS, isAndroid, isOHOS} from '../../services/platform'
import * as mobileTransport from './mobileAudio'
import {desktopAvailable, selectDesktopOutput, audioCommand, desktopOutput, desktopTransport, writeDesktopQueue} from './desktopOutput'
import {playbackIndex} from './queueJournal'
import {syncAndroidQueue} from './androidAudio'
import {iosListenerAge, restartIOSAudioObservation, syncIOSQueue, type IOSAudioState} from './iosAudio'
import {create} from 'zustand'
import {persist} from 'zustand/middleware'
import {canRestoreTrack, isLocalTrack, isLocalTrackId, type Track} from '../../domain/track'
import {configureLoudnessMode, getTrackPlaybackPlan, inDesktopShell, preparePlayedTrack, recordPlayedTrack} from '../../services/desktopApi'
import {videoDetailFromTrack} from '../../services/mediaSources'
import {getVideoPages} from '../../services/videoPages'
import {getVideoParts} from '../../services/desktopApi'
import {toTrack} from '../../services/collectionTrack'
import {createPlayerSnapshotStorage} from './playerSnapshot'
import {playbackPositionScope, readPlaybackCheckpoint, readPlaybackPosition, usablePlaybackPosition, writePlaybackPosition, type PlaybackCheckpoint} from './playbackPosition'
import {clearPlaylistProgress, recordPlaylistProgress} from '../../services/playlistProgress'
import {trackMetadataVersion} from '../../services/trackMetadataCommands'
import {effectiveTrackBounds, getTrackTrim, useTrackTrim} from '../../services/trackTrim'
import {automaticResumePolicy, automaticResumePosition, isCollectionPlayback, normalizeResumeThreshold, shouldResumeVideo, withIntroBound, type ResumeThreshold} from './resumePolicy'
import {preparePlaybackStart} from './playbackStart'
import {moveQueueTracks, reorderQueueTracks, type QueueReorderScope} from './queueGroups'
import {replaceSeasonEntry} from './seasonQueue'
import {buildListPlayback, trackListEntry, type BuiltListPlayback, type ListPlaybackInput, type ListPlaybackMode} from './listPlayback'
import {admitCatalogSnapshot, type CatalogSnapshotInput} from './catalogResolution'
import {isExpiredPlaybackSource, isConnectionError} from '../../services/userErrors'
import {playbackDiagnosticStep, playbackIssue, type PlaybackIssue} from './playbackIssue'
import {demoTracks} from '../library/demoTracks'
import {createDesktopSleepTimer, noSleep, type SleepState} from './desktopSleepTimer'
import {isDetachedServiceStopped} from './contracts'
import {createPlaybackHandoff, type PlaybackWatermark} from './playbackHandoff'
import {beginOperationTimeline, clearOperationTimelines, pluginTimelineCode, pluginTimelineOutcome, timelineNow, type TimelineHandle, type TimelineOutcome} from '../../services/operationTimeline'
import {registerPlaybackAudioElement} from '../visual/audio'

configureQueueIdGenerator(requireRandomUuid)

let nativeOutput = isMobile || desktopOutput
const {observeMobileAudio, setMobileCollection, prepareMobileAudio, playMobileAudio, controlMobileAudio, snapshotMobileAudio, mobilePlaybackClock} = desktopOutput ? desktopTransport : mobileTransport

export type PlaybackStatus = 'idle' | 'resolving' | 'buffering' | 'playing' | 'paused' | 'error'
export const playbackRates = [0.75, 1, 1.25, 1.5, 1.75, 2] as const
export type RepeatMode = 'off' | 'all' | 'one'
export type QueueSource = {
  shuffleState?: ShuffleState
  occurrences?: EntryQueue
  origin?: 'linked-favorite'
  offlineOnly?: boolean
  visibilityManaged?: boolean
  entryOrder?: string[]
  playNextEntries?: PlayNextEntry[]
  entryOrigins?: Record<string, VisibilityOrigin[]>
  creatorKeyword?: string
  creatorOrder?: CreatorVideoOrder
  creatorMid?: number
  creatorPage?: number
  creatorTotal?: number
  kind: 'video' | 'season' | 'recommendation' | 'playlist'
  title: string
  collectionRef?: string
  playlistKey?: string
}
export type AdmitEntryQueueInput = {
  queue: EntryQueue
  title?: string
  queueSource?: QueueSource
  sourceId: string
  adapter: QueueSourceAdapter
  mode?: ListPlaybackMode
  selectNow?: boolean
  start?: {startAt?: number; resumeCheckpoint?: boolean}
}
export type PlayerState = {
  queueId: string
  occurrences?: EntryQueue
  editOccurrences: EntryPlayer['change']
  queueBase?: Track[]
  queueOrigins?: Record<string, VisibilityOrigin[]>
  queueSourceBindings?: Record<string, PluginSourceBinding>
  shuffleState?: ShuffleState
  playNextEntries?: PlayNextEntry[]
  queueSource?: QueueSource
  queueFeedback?: {serial: number; title?: string}
  sleep: SleepState
  current: Track | null
  queue: Track[]
  status: PlaybackStatus
  error: PlaybackIssue | null
  queueOpen: boolean
  queueReversed: boolean
  reverseQueue: () => void
  progressSeconds: number
  durationSeconds: number
  volume: number
  muted: boolean
  lastAudibleVolume: number
  rate: number
  resumeThresholdSeconds: ResumeThreshold
  setResumeThreshold: (threshold: ResumeThreshold) => void
  setRate: (rate: number) => Promise<void>
  shuffled: boolean
  repeatMode: RepeatMode
  play: (track: Track, startAt?: number, refreshing?: boolean, checkpointAt?: number, originPlayback?: boolean, expired?: ReadonlySet<string>) => Promise<void>
  playAll: (tracks: Track[], source?: QueueSource) => Promise<void>
  playFromList: (tracks: Track[], trackId: string, source?: QueueSource, startAt?: number, resumeCheckpoint?: boolean) => Promise<void>
  applyListPlayback: (input: ListPlaybackInput) => Promise<BuiltListPlayback | null>
  admitCatalogPlayback: (input: CatalogSnapshotInput) => Promise<BuiltListPlayback | null>
  admitEntryQueue: (input: AdmitEntryQueueInput) => boolean
  replaceQueue: (input: Omit<ListPlaybackInput, 'mode'>) => Promise<BuiltListPlayback | null>
  enqueue: (tracks: Track[]) => void
  playNext: (tracks: Track[]) => void
  removeFromQueue: (id: string) => void
  removeQueueRows: (ids: string[]) => void
  moveQueueRows: (ids: string[], direction: -1 | 1, byVideo: boolean) => void
  reorderQueueRows: (sourceIds: string[], targetIds: string[], position: 'before' | 'after', scope: QueueReorderScope) => void
  clearQueue: () => void
  moveInQueue: (id: string, direction: -1 | 1) => void
  toggle: () => Promise<void>
  toggleQueue: () => void
  setQueueOpen: (open: boolean) => void
  dismissQueueFeedback: (serial?: number) => void
  clearError: () => void
  next: (fromEnded?: boolean) => Promise<void>
  previous: () => Promise<void>
  seek: (seconds: number) => void
  setVolume: (volume: number) => void
  toggleMute: () => void
  toggleShuffle: () => void
  cycleRepeat: () => void
  cyclePlaybackMode: () => void
  updateTrack: (track: Track, expectedVersion?: number) => void
}

// UI selection is speculative until the media owner reports a successful start.
// Retain only the last durable position, never an entire queue or media plan.
let opening: {proposal?: {id: string; request: number; deck: ShuffleDeck}; skipped?: Set<string>; queueId: PlayerState['queueId']; current: PlayerState['current']; entry?: string; progressSeconds: number; durationSeconds: number; shuffleState?: ShuffleState; epoch: number} | undefined
function beginSelection() {
  if (!inDesktopShell || opening) return
  const {queueId, current, occurrences, progressSeconds, durationSeconds, shuffleState} = usePlayerStore.getState()
  opening = {queueId, current, entry: occurrences?.current, progressSeconds, durationSeconds, shuffleState, epoch: accountEpoch()}
}
function confirmSelection() {
  const state = usePlayerStore.getState()
  const track = state.current
  if (!opening || !track || opening.epoch !== accountEpoch()) return
  if (state.shuffled && !state.occurrences && (!nativeOutput || !nativeAutonomousQueue)) {
    const draft = opening.proposal
    if (draft?.id === track.id && draft.request === playRequest) shuffleDeck = draft.deck
    shuffleDeck.observe(shuffleItems(state.queue), track.id)
    usePlayerStore.setState({shuffleState: shuffleDeck.snapshot()})
  }
  opening = undefined
  if (!desktopOutput && !isLocalTrack(track)) void recordPlayedTrack(track).catch(() => console.warn('BiliMusic: history commit failed'))
  syncPlaylistProgress(state, state, true)
  entryPlayer.confirmSelection()
  if (state.playNextEntries?.some(entry => entry.id === track.id)) usePlayerStore.setState({playNextEntries: state.playNextEntries.filter(entry => entry.id !== track.id)})
  else usePlayerStore.setState({current: track})
}
let pendingRoute: {url: string; id: string; request: number; diagnostic?: string} | undefined
let shuffleDeck = new ShuffleDeck()
const shuffleItems = (tracks: Track[]) => tracks.map(track => ({id: track.id, artist: track.artist ?? '', bvid: track.source.bvid}))
function shuffleTarget(queue: Track[], current: string | undefined, direction: number) {
  const confirmed = opening ? opening.current?.id : current
  // Bypass failed or superseded requests only until the next successful handoff.
  // They stay in the logical queue and never become played entries.
  if (opening && current && current !== confirmed) {
    opening.skipped ??= new Set()
    opening.skipped.add(current)
  }
  const skipped = opening?.skipped
  if (direction < 0 && current !== confirmed && queue.some(item => item.id === confirmed)) return confirmed
  if (direction > 0) {
    const requested = nextRequestedId(
      usePlayerStore.getState().playNextEntries?.filter(row => !skipped?.has(row.id)),
      queue,
      confirmed
    )
    if (requested) return requested
  }
  const deck = inDesktopShell ? shuffleDeck.fork() : shuffleDeck
  const id = deck.target(shuffleItems(queue), confirmed ?? '', direction, skipped)
  if (id && id !== current) {
    beginSelection()
    if (opening) opening.proposal = {id, request: playRequest + 1, deck}
    else usePlayerStore.setState({shuffleState: deck.snapshot()})
  }
  return id
}
let nativeAutonomousQueue = false
let nativeQueuePending: Promise<unknown> = Promise.resolve()
let mirrorRevision = 0
let desktopAttached = false
function mirrorQueue() {
  if (desktopOutput && !desktopAttached) return
  const revision = ++mirrorRevision,
    epoch = accountEpoch()
  nativeQueuePending = ensureNativeReady().then(() => {
    if (revision !== mirrorRevision || epoch !== accountEpoch()) return
    return syncNativeQueue()
  })
  void nativeQueuePending.catch(error => console.warn('BiliMusic: queue update failed', error))
}
let audio: HTMLAudioElement | null = null
let trackGainDb = 0
const desktopGain = createOutputGain()
let gainTimer: ReturnType<typeof setTimeout> | undefined
const effectiveVolume = (state: Pick<PlayerState, 'volume' | 'muted'>) => (state.muted ? 0 : state.volume)
function applyDesktopOutput(smooth = false) {
  clearTimeout(gainTimer)
  desktopGain.set(useLoudnessSettings.getState().enabled ? trackGainDb : 0, smooth)
  const element = audio
  const tick = () => {
    if (!element || element !== audio) return
    element.volume = outputVolume(effectiveVolume(usePlayerStore.getState()), desktopGain.current())
    if (desktopGain.active()) gainTimer = setTimeout(tick, 20)
  }
  tick()
}
export async function applyAudioFocusSetting() {
  if (!isAndroid && !isOHOS) return
  const {mixWithOthers, revision} = useAudioFocusSettings.getState()
  await controlMobileAudio('mix-with-others', mixWithOthers ? 1 : 0, revision)
}

let loudnessApplyRequest = 0

function playbackLoudness() {
  const {mode, revision} = useLoudnessSettings.getState()
  return {mode, revision}
}

export async function applyLoudnessSetting() {
  if (!inDesktopShell) return
  const setting = useLoudnessSettings.getState()
  const {current} = usePlayerStore.getState()
  const trackId = current && isLoadedTrack(current.id) ? current.id : undefined
  const identity = logicalPlaybackIdentity()
  const request = playRequest
  const epoch = accountEpoch()
  const operation = ++loudnessApplyRequest
  const valid = () => operation === loudnessApplyRequest && epoch === accountEpoch() && setting.revision === useLoudnessSettings.getState().revision
  const nativeTrackSession = trackId ? nativeLyricPlaybackSession(trackId) : undefined
  const result = await configureLoudnessMode(setting.mode, trackId, setting.revision)
  if (!valid()) return
  const activeTrack = trackId && request === playRequest && identity === logicalPlaybackIdentity() && isLoadedTrack(trackId)
  const gain = safeGainDb(result.gainDb)
  if (!nativeOutput) {
    if (activeTrack) trackGainDb = gain
    applyDesktopOutput(true)
    return
  }
  if (activeTrack && nativeTrackSession && setting.enabled) {
    await controlMobileAudio('loudness-gain', gain, setting.revision, {id: trackId, session: nativeTrackSession})
  }
  if (valid()) await controlMobileAudio('loudness', setting.enabled ? 1 : 0, setting.revision)
}

// The loudness mode may change while the source is resolving.
async function refreshPlanGain(trackId: string, initialGain: number | undefined, initialOptions: ReturnType<typeof playbackLoudness>, valid: () => boolean) {
  let gain = initialGain
  let options = initialOptions
  while (valid()) {
    const latest = playbackLoudness()
    if (options.revision === latest.revision) break
    try {
      gain = (await configureLoudnessMode(latest.mode, trackId, latest.revision)).gainDb
    } catch {
      gain = undefined
    }
    options = latest
  }
  return {gain, options}
}

const controlScope = createOperationScope()
const playbackHandoff = createPlaybackHandoff()
let entryPlayerRef: EntryPlayer | undefined = undefined
let playRequest = 0
let logicalPlaybackVersion = 0
let lastNativeState: IOSAudioState | undefined
let nativeAdvanceTask: Promise<void> | undefined
function playbackWatermark(): PlaybackWatermark {
  const state = usePlayerStore.getState()
  return {
    engineInstanceId: lastNativeState?.engineInstanceId,
    sessionId: lastNativeState?.sessionId,
    sourceRevision: lastNativeState?.sourceRevision ?? lastNativeState?.revision,
    revision: lastNativeState?.revision,
    sequence: lastNativeState?.sequence,
    trackId: state.current?.id ?? lastNativeState?.id,
    playRequest,
    logicalPlaybackVersion
  }
}
function markExplicitPauseNow() {
  entryPlayerRef?.notePause()
  return playbackHandoff.markExplicitPause(playbackWatermark())
}
function markPlayIntentNow() {
  entryPlayerRef?.notePlayIntent()
  return playbackHandoff.markPlayIntent()
}
function trackNativeAdvance(task: Promise<unknown>) {
  const pending = Promise.resolve(task)
    .then(
      () => undefined,
      () => undefined
    )
    .finally(() => {
      if (nativeAdvanceTask === pending) nativeAdvanceTask = undefined
      playbackHandoff.completeAdvance()
    })
  nativeAdvanceTask = pending
}
export const logicalPlaybackIdentity = () => `${logicalPlaybackVersion}:${nativeOutput ? nativeSession || '' : ''}`
const startPlaybackDiagnosticTrace = (details: DiagnosticDetails, id?: string) => startDiagnosticTrace('playback', details, id, isPlaybackOffline)
type PlayerTimelineSession = {
  timeline: TimelineHandle
  request: number
  diagnosticId: string | undefined
  trackId: string
  epoch: number
  nativeSession?: string
  succeeded: boolean
}
let playerTimelineSession: PlayerTimelineSession | undefined
let lastProgressRecordAt = Number.NEGATIVE_INFINITY
const retiredNativeSessions = new Set<string>()

function retireNativeSession(session: PlayerTimelineSession | undefined) {
  if (!session?.nativeSession) return
  retiredNativeSessions.add(session.nativeSession)
  if (retiredNativeSessions.size > 32) {
    const oldest = retiredNativeSessions.values().next().value
    if (oldest) retiredNativeSessions.delete(oldest)
  }
}

function playerFailureEvent(outcome: TimelineOutcome): 'state' | 'timeout' | 'cancel' {
  if (outcome === 'timeout') return 'timeout'
  if (outcome === 'cancelled') return 'cancel'
  return 'state'
}

function cancelPlayerTimeline(session: PlayerTimelineSession | undefined, event: 'cancel' | 'cleanup' = 'cancel') {
  if (!session) return
  session.timeline.recordLocal({event, subject: 'player', outcome: 'cancelled', code: 'cancelled', cancelled: true})
  session.timeline.finish('cancelled')
}

function settlePlayerTimeline(session: PlayerTimelineSession | undefined) {
  if (!session) return
  if (session.succeeded) session.timeline.finish('succeeded')
  else cancelPlayerTimeline(session)
}

function beginPlayerSession(timeline: TimelineHandle | undefined, request: number, diagnosticId: string | undefined, trackId: string) {
  retireNativeSession(playerTimelineSession)
  settlePlayerTimeline(playerTimelineSession)
  lastProgressRecordAt = Number.NEGATIVE_INFINITY
  playerTimelineSession = timeline ? {timeline, request, diagnosticId, trackId, epoch: accountEpoch(), succeeded: false} : undefined
  return playerTimelineSession
}

function recordPlayerProgress(session: PlayerTimelineSession | undefined, seconds: number) {
  if (!session || !session.timeline.active || session.epoch !== accountEpoch()) return
  if (!Number.isFinite(seconds) || seconds < 0) return
  const now = timelineNow()
  if (now - lastProgressRecordAt < 500) return
  lastProgressRecordAt = now
  session.timeline.recordLocal({event: 'playback-progress', subject: 'player', outcome: 'succeeded', value: Math.round(seconds * 1000), unit: 'ms'})
}

function recordPlayerEvent(session: PlayerTimelineSession | undefined, event: 'state' | 'progress' | 'cancel' | 'timeout' | 'cleanup' | 'late', outcome: TimelineOutcome, started?: number, code?: string, cancelled = false) {
  if (!session || !session.timeline.active || session.epoch !== accountEpoch()) return
  session.timeline.recordLocal({
    event,
    subject: 'player',
    outcome,
    ...(code && {code}),
    ...(cancelled && {cancelled: true}),
    ...(started !== undefined && {durationMs: Math.max(0, timelineNow() - started)})
  })
}

function currentDesktopSession() {
  const session = playerTimelineSession
  if (!session || session.epoch !== accountEpoch() || session.request !== playRequest || session.trackId !== loadedTrackId || !session.timeline.active) return undefined
  return session
}

function currentNativeSession(state: IOSAudioState) {
  const session = playerTimelineSession
  if (!session || session.epoch !== accountEpoch() || !session.timeline.active) return undefined
  if (state.id && state.id !== session.trackId) return undefined
  const nativeSession = state.engineInstanceId && state.sessionId ? `${state.engineInstanceId}:${state.sessionId}` : undefined
  if (nativeSession && retiredNativeSessions.has(nativeSession)) return undefined
  if (session.nativeSession) return nativeSession === session.nativeSession ? session : undefined
  if (!state.diagnosticId || state.diagnosticId !== session.diagnosticId) return undefined
  if (nativeSession) session.nativeSession = nativeSession
  return session
}
let playbackTrace: {id: string; trace: ReturnType<typeof startDiagnosticTrace>; firstData: boolean} | undefined
function trackDiagnosticDetails(track: Track, source?: QueueSource): DiagnosticDetails {
  return {
    ...(isLocalTrack(track) ? {} : {bvid: track.source.bvid, cid: track.source.cid}),
    engine: audioDiagnosticEngine(),
    origin: track.importedEntry ? 'imported' : source?.origin === 'linked-favorite' ? 'linked-favorite' : source?.kind === 'season' ? 'collection' : source ? 'playlist' : undefined
  }
}

function diagnosticTrace(track: Track, source?: QueueSource) {
  if (playbackTrace?.id !== track.id || !playbackTrace.trace.valid) {
    playbackTrace = {id: track.id, trace: startPlaybackDiagnosticTrace(trackDiagnosticDetails(track, source)), firstData: false}
  }
  return playbackTrace.trace
}

let sleepPauseRevision = 0
let requestedStartAt: number | undefined
let initialPositionPending = false
let sourceSwitchRequest = 0
let pendingDesktopUpgrade: {url: string; startAt: number; request: number; qualityIntent: number} | undefined
let desktopSeekRevision = 0
let unloadedDesktopSeek: {trackId: string; seconds: number} | undefined
let loadedTrackId: string | null = null
const isLoadedTrack = (id: string) => id === loadedTrackId
let androidDetachedPosition: {request: number; trackId: string; seconds: number; observedAt?: number} | undefined
let nativePositionObservedAt: number | undefined
let queueIntent = 0
let playNextTicket = 0
let loadedCollectionRef: string | undefined
let recoveryAttempted = false
let accountResetting = false
let accountReset: Promise<void> | undefined
let queueFeedbackSerial = 0
let outroTriggeredKey: string | undefined
let manualOutroBypassKey: string | undefined
export const playbackIntent = () => queueIntent

function trackOutroKey(trackId: string) {
  return `${playRequest}:${trackId}`
}
function resetOutroState() {
  outroTriggeredKey = undefined
  manualOutroBypassKey = undefined
}
function noteManualSeekForOutro(trackId: string, seconds: number, duration: number) {
  const {endSeconds} = effectiveTrackBounds(getTrackTrim(trackId), duration)
  const key = trackOutroKey(trackId)
  if (endSeconds !== undefined && seconds >= endSeconds) {
    manualOutroBypassKey = key
    return
  }
  if (manualOutroBypassKey === key) manualOutroBypassKey = undefined
  if (outroTriggeredKey === key) outroTriggeredKey = undefined
}
function maybeSkipTrackOutro(trackId: string, seconds: number, duration: number, playing: boolean) {
  if (desktopOutput || !playing || !trackId || duration <= 0) return false
  const {endSeconds} = effectiveTrackBounds(getTrackTrim(trackId), duration)
  if (endSeconds === undefined || seconds < endSeconds) return false
  const key = trackOutroKey(trackId)
  if (manualOutroBypassKey === key || outroTriggeredKey === key) return false
  outroTriggeredKey = key
  void usePlayerStore.getState().next(true)
  return true
}
function introBoundSeconds(trackId: string, durationSeconds: number, allowIntro: boolean) {
  if (!allowIntro) return 0
  return effectiveTrackBounds(getTrackTrim(trackId), durationSeconds).introSeconds
}
function applyIntroBound(position: number, trackId: string, durationSeconds: number, allowIntro: boolean) {
  return Math.max(position, introBoundSeconds(trackId, durationSeconds, allowIntro))
}

export function updatePlaybackQueue(expected: readonly string[], next: Track[]) {
  const state = usePlayerStore.getState()
  if (state.occurrences || expected.length !== state.queue.length || expected.some((id, index) => id !== state.queue[index].id)) return false
  ++queueIntent
  usePlayerStore.setState({queue: next, queueBase: reorderVisibleBase(state, next)})
  return true
}
let positionWrite = Promise.resolve()
let positionScope: Promise<string | undefined> = Promise.resolve(undefined)
let lastPositionWrite = 0
let desktopObservation: PlaybackCheckpoint | undefined
let desktopSeek: {revision: number; target: number} | undefined
let pendingDesktopResume: (() => boolean) | undefined

function observeDesktopPosition(element: HTMLAudioElement, explicit = false) {
  const seconds = element.currentTime
  if (!loadedTrackId || initialPositionPending || element.seeking || !Number.isFinite(seconds)) return
  if (explicit || desktopObservation?.seconds !== seconds) desktopObservation = {seconds, observedAt: Date.now()}
}

function commitDesktopSeek(element: HTMLAudioElement) {
  if (initialPositionPending || desktopSeek?.revision !== desktopSeekRevision || Math.abs(desktopSeek.target - element.currentTime) > 0.5 || element.seeking) return
  desktopSeek = undefined
  observeDesktopPosition(element, true)
  flushPosition(true)
}

function newerResumePosition(checkpoint: PlaybackCheckpoint | null, observedAt: number | undefined, duration: number) {
  if (!checkpoint || !observedAt || checkpoint.observedAt <= observedAt || !Number.isFinite(checkpoint.seconds) || checkpoint.seconds < 0) return
  if (!shouldResumeVideo(usePlayerStore.getState().resumeThresholdSeconds, duration)) return
  if (checkpoint.seconds === 0 || usablePlaybackPosition(checkpoint.seconds, duration) > 0) return checkpoint.seconds
}

function switchCollectionContext(reference?: string) {
  const state = usePlayerStore.getState()
  if (loadedCollectionRef === reference || !loadedTrackId || state.current?.id !== loadedTrackId) return
  if (nativeOutput) void setMobileCollection(loadedTrackId, reference).catch(() => undefined)
  else flushPosition(true)
  loadedCollectionRef = reference
  if (!nativeOutput && reference) flushPosition()
}

const transportFailurePatterns = [/timed?\s*out|timeout/i, /缓冲超时|缓冲停滞|音频准备超时|音源已更新|请联网/, /音频(?:加载|播放|流加载).*失败|音频无法播放/, /片段.*(?:变化|更新|中断|不完整)/, /\b(?:403|410)\b/]

function recoverPlayback(error: unknown) {
  const state = usePlayerStore.getState()
  const message = typeof error === 'string' ? error : String((error as {message?: string})?.message || '')
  const transportFailure = isConnectionError(error) || transportFailurePatterns.some(pattern => pattern.test(message))
  if (!transportFailure || recoveryAttempted || !state.current || state.current.source.provider !== 'bilibili') return false
  recoveryAttempted = true
  const issue = playbackIssue('audio-playback', error, '')
  diagnosticTrace(state.current, state.queueSource).emit('recovery', 'started', {initialCode: issue.code})
  const position = state.status === 'resolving' || initialPositionPending ? requestedStartAt : usablePlaybackPosition(state.progressSeconds, state.durationSeconds)
  void state.play(state.current, position, true)
  return true
}

export async function resolveSeasonEntry(entry: Track) {
  if (useOfflinePlayback.getState().offline) {
    const epoch = accountEpoch()
    await waitForOfflineLibrary()
    if (epoch !== accountEpoch()) return []
    if (useOfflinePlayback.getState().offline) return offlineEntries(entry)
  }
  const bvid = entry.source.bvid
  const video = entry.source.aid ? videoDetailFromTrack(entry, await getVideoPages(bvid)) : await getVideoParts(bvid)
  return video.parts.map(part => toTrack(video, part))
}

export async function prepareSeasonQueueEntry(entry: Track, current: () => boolean = () => true, project = true) {
  const intent = playbackIntent()
  const parts = await resolveSeasonEntry(entry)
  if (project && parts.length && intent === playbackIntent() && current()) {
    const state = usePlayerStore.getState(),
      origins = state.queueOrigins?.[entry.id] ?? ['']
    usePlayerStore.setState({queueBase: replaceSeasonEntry(state.queueBase ?? state.queue, entry.id, parts), queueOrigins: {...state.queueOrigins, ...Object.fromEntries(parts.map(part => [part.id, origins]))}})
    reprojectVisibility()
  }
  return parts[0]
}

export function seasonPlaybackQueue(tracks: Track[], selected: Track, parts: Track[]) {
  const index = tracks.findIndex(track => track.source.bvid === selected.source.bvid)
  if (index < 0 || !parts.length) return tracks
  if (tracks[index].resolveParts) return replaceSeasonEntry(tracks, tracks[index].id, parts)
  if (tracks.some(track => track.id === selected.id)) return tracks
  const end = tracks.findIndex((track, at) => at > index && track.source.bvid !== selected.source.bvid)
  return [...tracks.slice(0, index), ...parts, ...(end < 0 ? [] : tracks.slice(end))]
}

export function updatePlaybackFavorites(changes: ReadonlyMap<string, boolean>) {
  usePlayerStore.setState(({current, queue, queueBase}) => {
    const update = (track: Track) => {
      const liked = changes.get(track.id)
      return liked !== undefined && liked !== track.liked ? {...track, liked} : track
    }
    return {current: current && update(current), queue: queue.map(update), queueBase: queueBase?.map(update)}
  })
}

export function adoptSeasonQueue(intent: number, selectedId: string, tracks: Track[], title: string, collectionRef?: string, visibilityManaged?: boolean) {
  const state = usePlayerStore.getState()
  if (intent !== queueIntent || state.current?.id !== selectedId || !tracks.some(track => track.id === selectedId)) return
  usePlayerStore.setState({
    queueBase: tracks,
    queueOrigins: Object.fromEntries(tracks.map(track => [track.id, listVisibilityOrigins(track, {collectionRef, visibilityManaged})])),
    queue: tracks.map(track => (track.id === selectedId ? {...track, ...state.current!, partCount: track.partCount ?? state.current!.partCount} : track)),
    queueReversed: false,
    queueSource: {kind: 'season', title, collectionRef, visibilityManaged},
    ...(state.queueFeedback ? {queueFeedback: {...state.queueFeedback, title}} : {})
  })
  reprojectVisibility()
  switchCollectionContext(collectionRef)
}

async function restartDetachedAndroid(track: Track, valid: () => boolean, position: number | undefined, observedAt?: number) {
  if (observedAt !== undefined) {
    const seekRevision = desktopSeekRevision,
      request = playRequest,
      intent = queueIntent
    const checkpoint = await readPlaybackCheckpoint(track.id, await playbackPositionScope())
    if (!valid() || seekRevision !== desktopSeekRevision || request !== playRequest || intent !== queueIntent) return
    const duration = usePlayerStore.getState().durationSeconds || track.durationSeconds
    position = newerResumePosition(checkpoint, observedAt, duration) ?? position
  }
  if (!valid() || usePlayerStore.getState().current?.id !== track.id) return
  await usePlayerStore.getState().play(track, position, false, undefined, true)
}

async function resumeAndroidPlayback(track: Track, valid: () => boolean, position: number | undefined, explicit: boolean) {
  const trace = diagnosticTrace(track, usePlayerStore.getState().queueSource)
  trace.emit('control', 'started', {code: 'resume_ui'})
  usePlayerStore.setState({status: 'buffering', error: null})
  try {
    await controlMobileAudio(explicit ? 'resume-user' : 'resume')
    if (valid()) trace.emit('control', 'succeeded', {code: 'resume_delivered'})
  } catch (error) {
    if (!valid() || usePlayerStore.getState().status === 'playing') return
    const issue = playbackIssue('audio-control', error, '恢复播放失败')
    trace.emit('control', 'failed', {code: issue.code})
    if (issue.code === 'native_not_ready') {
      loadedTrackId = null
      await restartDetachedAndroid(track, valid, position, explicit && !initialPositionPending ? nativePositionObservedAt : undefined)
    } else {
      usePlayerStore.setState({status: 'paused', error: issue})
    }
  }
}

async function resumeDesktopPlayback(track: Track, valid: () => boolean, explicit: boolean) {
  const element = audio
  if (!element) return
  const request = playRequest,
    intent = queueIntent,
    seek = desktopSeekRevision,
    quality = sourceSwitchRequest,
    sleep = sleepPauseRevision
  const current = () => valid() && request === playRequest && intent === queueIntent && quality === sourceSwitchRequest && sleep === sleepPauseRevision && element === audio && loadedTrackId === track.id
  const paused = () => current() && usePlayerStore.getState().status === 'paused'
  try {
    if (explicit && desktopObservation && !initialPositionPending && !element.seeking) {
      pendingDesktopResume = paused
      await positionWrite
      const checkpoint = await readPlaybackCheckpoint(track.id, await positionScope)
      if (!paused()) return
      if (seek === desktopSeekRevision) {
        const position = newerResumePosition(checkpoint, desktopObservation.observedAt, element.duration || track.durationSeconds)
        if (position !== undefined && checkpoint) {
          const positioning = () => paused() && seek === desktopSeekRevision
          try {
            await preparePlaybackStart(element, () => position, positioning)
          } catch (error) {
            if (positioning()) throw error
          }
          if (positioning()) {
            desktopObservation = {seconds: element.currentTime, observedAt: checkpoint.observedAt}
            usePlayerStore.setState({progressSeconds: element.currentTime})
          }
        }
      }
    }
    if (pendingDesktopResume === paused) pendingDesktopResume = undefined
    if (paused()) await element.play()
  } catch (error) {
    if (current() && usePlayerStore.getState().status !== 'error') usePlayerStore.setState({status: 'error', error: playbackIssue('audio-control', error, '恢复播放失败')})
  } finally {
    if (pendingDesktopResume === paused) pendingDesktopResume = undefined
  }
}

async function ensurePlaying(explicit = true) {
  const state = usePlayerStore.getState()
  if (!state.current || state.status !== 'paused') return
  markPlayIntentNow()
  if (!nativeOutput) desktopSleep.dismiss()
  const valid = controlScope.begin('transport')
  if (isAndroid) {
    await resumeAndroidPlayback(state.current, valid, initialPositionPending ? requestedStartAt : state.progressSeconds, explicit)
    return
  }
  if (inDesktopShell && !nativeOutput) {
    await resumeDesktopPlayback(state.current, valid, explicit)
    return
  }
  usePlayerStore.setState({status: 'playing', error: null})
  try {
    if (nativeOutput) await controlMobileAudio(explicit ? 'resume-user' : 'resume')
  } catch (error) {
    if (!valid()) return
    const snapshot = nativeOutput ? await snapshotMobileAudio().catch(() => null) : null
    if (valid()) usePlayerStore.setState({status: snapshot?.id === state.current.id ? snapshot.status : 'paused', error: playbackIssue('audio-control', error, '恢复播放失败')})
  }
}

export function resetPlayerForAccount() {
  if (accountReset) return accountReset
  accountResetting = true
  opening = undefined
  pendingRoute = undefined
  cancelPlayerTimeline(playerTimelineSession, 'cleanup')
  playerTimelineSession = undefined
  retiredNativeSessions.clear()
  clearOperationTimelines()
  entryPlayer.reset()
  flushPlayerSnapshot()
  flushPosition()
  controlScope.invalidate()
  advanceAccountEpoch()
  playbackTrace = undefined
  playbackHandoff.reset()
  lastNativeState = undefined
  unconfirmedNativeEntry = undefined
  ++queueIntent
  ++playRequest
  loadedTrackId = null
  desktopObservation = undefined
  desktopSeek = undefined
  unloadedDesktopSeek = undefined
  initialPositionPending = false
  loadedCollectionRef = undefined
  nativeHistorySession = undefined
  nativePositionObservedAt = undefined
  recoveryAttempted = false
  if (!nativeOutput) desktopSleep.cancel()
  if (audio) {
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
  }
  usePlayerStore.setState({
    queueId: requireRandomUuid(),
    occurrences: undefined,
    shuffleState: undefined,
    playNextEntries: undefined,
    sleep: noSleep,
    current: null,
    queue: [],
    queueBase: [],
    queueOrigins: {},
    queueSourceBindings: undefined,
    queueSource: undefined,
    queueFeedback: undefined,
    queueOpen: false,
    queueReversed: false,
    status: 'paused',
    progressSeconds: 0,
    durationSeconds: 0,
    error: null
  })
  flushPlayerSnapshot()
  accountReset = (async () => {
    // Stop native playback immediately, even if saving the old position fails.
    await Promise.all([queueJournal?.settled(), positionWrite.catch(() => undefined), nativeOutput ? controlMobileAudio('stop').catch(() => undefined) : Promise.resolve()])
  })().finally(() => {
    accountResetting = false
    accountReset = undefined
  })
  return accountReset
}
export function playbackClock() {
  const state = usePlayerStore.getState()
  if (state.status === 'resolving' || (!nativeOutput && (initialPositionPending || audio?.seeking))) return state.progressSeconds
  if (nativeOutput) {
    return mobilePlaybackClock()
  }
  return audio && loadedTrackId !== null && loadedTrackId === state.current?.id ? audio.currentTime : state.progressSeconds
}

type PlayerSnapshotDraft = Pick<
  PlayerState,
  'queueId' | 'occurrences' | 'queueBase' | 'queueOrigins' | 'queueSourceBindings' | 'shuffleState' | 'current' | 'queue' | 'queueSource' | 'queueReversed' | 'progressSeconds' | 'durationSeconds' | 'volume' | 'muted' | 'lastAudibleVolume' | 'rate' | 'shuffled' | 'repeatMode' | 'resumeThresholdSeconds'
> & {offlineQueue?: boolean}

// A read-only paint hint. Never used as a queue by actions, persistence or mirroring.
export const useRestoringRows = create<Track[] | EntryQueue>(() => [])
const {storage: playerStorage, flush: flushPlayerSnapshot, journal: queueJournal, ready: queueReady} = createPlayerSnapshotStorage<PlayerSnapshotDraft>()
if (desktopOutput && queueJournal) queueJournal.preview = rows => useRestoringRows.setState(rows, true)
window.addEventListener('pagehide', () => {
  flushPosition()
  flushPlayerSnapshot()
})
window.addEventListener('blur', () => {
  flushPosition()
  flushPlayerSnapshot()
})
if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      flushPosition()
      flushPlayerSnapshot()
    }
  })
function bindAudioEvents(element: HTMLAudioElement) {
  const on = (event: string, handler: () => void) =>
    element.addEventListener(event, () => {
      if (audio === element && !nativeOutput) handler()
    })
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  const clearStall = () => {
    clearTimeout(stallTimer)
    stallTimer = undefined
  }
  on('waiting', () => {
    if (stallTimer) return
    const id = loadedTrackId,
      position = audio?.currentTime || 0
    stallTimer = setTimeout(() => {
      stallTimer = undefined
      if (nativeOutput) return
      if (id && id === loadedTrackId && usePlayerStore.getState().status === 'buffering' && (audio?.currentTime || 0) < position + 0.1) {
        if (!recoverPlayback('Network error')) usePlayerStore.setState({status: 'error', error: playbackIssue('audio-buffer', null, '音频缓冲停滞，请重新播放', 'audio_stalled')})
      }
    }, 12000)
  })
  for (const event of ['playing', 'pause', 'emptied', 'error', 'ended']) element.addEventListener(event, clearStall)
  on('waiting', () => usePlayerStore.setState({status: 'buffering'}))
  on('loadeddata', () => {
    const trace = playbackTrace
    if (trace && trace.id === loadedTrackId && !trace.firstData) {
      trace.firstData = true
      trace.trace.emit('media-ready', 'succeeded')
    }
  })
  on('playing', () => {
    observeDesktopPosition(element)
    usePlayerStore.setState({status: 'playing', error: null})
    const session = currentDesktopSession()
    recordPlayerProgress(session, element.currentTime)
    recordPlayerEvent(session, 'progress', 'succeeded')
  })
  on('pause', () => {
    const status = usePlayerStore.getState().status
    if (status === 'playing' || status === 'buffering') observeDesktopPosition(element)
    if (status !== 'resolving' && status !== 'error') usePlayerStore.setState({status: 'paused'})
  })
  on('timeupdate', () => {
    if (!loadedTrackId || initialPositionPending || element.seeking) return
    if (!element.paused) observeDesktopPosition(element)
    const duration = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : usePlayerStore.getState().durationSeconds
    if (element.currentTime !== usePlayerStore.getState().progressSeconds) {
      usePlayerStore.setState({progressSeconds: element.currentTime})
    }
    recordPlayerProgress(currentDesktopSession(), element.currentTime)
    if (maybeSkipTrackOutro(loadedTrackId, element.currentTime, duration, !element.paused)) return
    if (!desktopSleep.check()) maybeUpgradeDesktop()
  })
  on('seeked', () => commitDesktopSeek(element))
  on('durationchange', () => {
    if (Number.isFinite(audio?.duration)) usePlayerStore.setState({durationSeconds: audio?.duration || 0})
  })
  let endedRequest: number | undefined
  on('ended', () => {
    if (!loadedTrackId || element.ended === false || endedRequest === playRequest) return
    if (!playbackHandoff.shouldAcceptEnded({trackId: loadedTrackId, playRequest})) return
    endedRequest = playRequest
    void usePlayerStore.getState().next(true)
  })
  on('error', () => {
    if (loadedTrackId === null || loadedTrackId !== usePlayerStore.getState().current?.id) return
    if (audio?.error?.code === 2 && recoverPlayback({code: 'html_media:2', message: 'Network error'})) return
    const mediaCode = audio?.error?.code
    const session = currentDesktopSession()
    recordPlayerEvent(session, 'state', 'failed', undefined, 'failed')
    if (session) session.timeline.finish('failed')
    const decodeMessage = isLocalTrack(usePlayerStore.getState().current) ? '无法解码本地音频，请检查文件格式' : '音频解码失败，请尝试更换音质'
    usePlayerStore.setState({status: 'error', error: playbackIssue(mediaCode === 3 ? 'audio-decode' : 'audio-playback', null, mediaCode === 3 ? decodeMessage : '音频流加载失败，请重试', `html_media:${mediaCode}`)})
  })
}
function playerAudio() {
  if (!audio) {
    audio = new Audio()
    audio.crossOrigin = 'anonymous'
    registerPlaybackAudioElement(audio)
    audio.preload = 'metadata'
    const state = usePlayerStore.getState()
    audio.volume = outputVolume(effectiveVolume(state), useLoudnessSettings.getState().enabled ? trackGainDb : 0)
    bindAudioEvents(audio)
  }
  return audio
}

type ListPlaybackModeValue = NonNullable<ListPlaybackInput['mode']>
type VisibilityRules = ReturnType<typeof useContentVisibility.getState>['rules']
type PlayerStoreAccess = {
  set: (partial: Partial<PlayerState>) => void
  get: () => PlayerState
}

// Two selections can wait on the same library load before either installs a queue.
let selectionRevision = 0
type PlaybackIntentStamp = {selection: number; epoch: number; sleep: number; queue: number; play: number; pause: number}

function beginPlaybackSelection(): PlaybackIntentStamp {
  return {selection: ++selectionRevision, epoch: accountEpoch(), sleep: sleepPauseRevision, queue: queueIntent, play: playRequest, pause: entryPlayer.pauseCount}
}

function playbackIntentStillValid(initial: PlaybackIntentStamp, requirePlayRequest: boolean) {
  return !accountResetting && initial.selection === selectionRevision && initial.epoch === accountEpoch() && initial.sleep === sleepPauseRevision && initial.queue === queueIntent && (!requirePlayRequest || (initial.play === playRequest && initial.pause === entryPlayer.pauseCount))
}

async function listPlaybackReady(mode: ListPlaybackModeValue, initial: PlaybackIntentStamp): Promise<boolean> {
  if (accountResetting) return false
  if (mode === 'play' && !nativeOutput && desktopSleep.check()) return false
  const requirePlayRequest = mode === 'play'
  if (!useContentVisibility.getState().session) await ensureVisibility()
  if (!playbackIntentStillValid(initial, requirePlayRequest)) return false
  if (!useOfflinePlayback.getState().offline) return true
  await waitForOfflineLibrary()
  return playbackIntentStillValid(initial, requirePlayRequest)
}

function listPlaybackLocalParts(input: ListPlaybackInput, offline: boolean, origins: (track: Track) => VisibilityOrigin[], rules: VisibilityRules) {
  const source = input.localParts ?? (offline ? (track: Track) => offlineEntries(track) : undefined)
  if (!source) return undefined
  return (track: Track) => source(track).filter(part => canQueueTrack(part) && entryAllowed(part, origins(track), rules))
}

function listPlaybackVisibility(origins: (track: Track) => VisibilityOrigin[], rules: VisibilityRules, localParts?: (track: Track) => Track[]): NonNullable<ListPlaybackInput['allowed']> {
  return entry => {
    if (!entry.track) return true
    if (localParts) return localParts(entry.track).length > 0
    return canQueueTrack(entry.track) && entryAllowed(entry.track, origins(entry.track), rules)
  }
}

function listPlaybackNeedsOccurrences(built: BuiltListPlayback, input: ListPlaybackInput): boolean {
  if (built.queue.entries.some(row => !row.track || row.manual || row.sourceId !== undefined)) return true
  const readyIds = built.queue.entries.flatMap(row => (row.track ? [row.track.id] : []))
  if (new Set(readyIds).size !== readyIds.length) return true
  const selection = input.selection
  if (selection?.kind === 'occurrence' || selection?.kind === 'sourceEntry') return true
  return selection?.kind === 'track' && (selection.occurrenceIndex ?? 0) > 0
}

function listPlaybackTargetTrack(built: BuiltListPlayback, localParts?: (track: Track) => Track[]): Track | undefined {
  const track = built.selectedEntry?.track
  if (!track) return undefined
  if (!localParts || !built.selectedTrackId || built.selectedTrackId === track.id) return track
  return localParts(track).find(part => part.id === built.selectedTrackId) ?? track
}

function listPlaybackSelectedTrack(built: BuiltListPlayback, queue: Track[], localParts?: (track: Track) => Track[]): Track | undefined {
  if (!built.selectedTrackId) return undefined
  const visible = queue.find(track => track.id === built.selectedTrackId)
  if (visible) return visible
  const entryTrack = built.selectedEntry?.track
  if (entryTrack && localParts) {
    const part = localParts(entryTrack).find(track => track.id === built.selectedTrackId)
    if (part) return part
  }
  return entryTrack
}

function listPlaybackQueueChanged(oldSource: QueueSource | undefined, source: QueueSource | undefined, oldQueue: Track[], queue: Track[]) {
  return oldSource?.collectionRef !== source?.collectionRef || oldSource?.playlistKey !== source?.playlistKey || oldSource?.kind !== source?.kind || oldSource?.title !== source?.title || oldQueue.length !== queue.length || oldQueue.some((track, index) => track.id !== queue[index].id)
}

function listPlaybackKeepPlaying(mode: ListPlaybackModeValue, selected: Track | undefined, current: Track | null, status: PlaybackStatus) {
  if (mode !== 'play' || !selected || !current) return false
  return selected.id === current.id && status !== 'error' && (loadedTrackId === current.id || status === 'resolving')
}

async function continueListPlayback(selected: Track, built: BuiltListPlayback, keepPlaying: boolean, oldSource: QueueSource | undefined, status: PlaybackStatus, source: QueueSource | undefined) {
  if (!keepPlaying || built.resumeCheckpoint) {
    await usePlayerStore.getState().play(selected, built.resumeCheckpoint ? undefined : built.startAt, false, built.resumeCheckpoint ? built.startAt : undefined, true)
    return
  }
  switchCollectionContext(source?.collectionRef)
  if (built.startAt !== undefined && loadedTrackId === selected.id) {
    if (built.startAt === 0 || oldSource?.collectionRef !== source?.collectionRef) {
      const state = usePlayerStore.getState()
      state.seek(applyIntroBound(built.startAt, selected.id, state.durationSeconds || selected.durationSeconds, built.startAt === 0))
    }
  }
  if (status === 'paused') await ensurePlaying(built.startAt === undefined)
  if (selected.resolveParts) void prepareSeasonQueueEntry(selected).catch(() => undefined)
}

function replaceQueueCurrent(queue: EntryQueue, activeTrack: Track | null, activeEntryId?: string): string | undefined {
  if (!activeTrack) return undefined
  if (activeEntryId && queue.entries.some(row => row.queueEntryId === activeEntryId && row.track?.id === activeTrack.id && !row.hidden)) return activeEntryId
  return queue.entries.find(row => row.track?.id === activeTrack.id && !row.hidden)?.queueEntryId
}

function installCatalogQueue(queue: EntryQueue, mode: ListPlaybackModeValue, active: PlayerState, selecting: boolean): EntryQueue {
  if (mode !== 'replace-queue' && selecting) beginSelection()
  return mode === 'replace-queue' ? {...queue, current: replaceQueueCurrent(queue, active.current, active.occurrences?.current)} : queue
}

async function applyOccurrenceListPlayback(access: PlayerStoreAccess, built: BuiltListPlayback, input: ListPlaybackInput, mode: ListPlaybackModeValue, origins: (track: Track) => VisibilityOrigin[], localParts?: (track: Track) => Track[]) {
  const active = access.get()
  const readyAll = built.queue.entries.flatMap(row => (row.track ? [row.track] : []))
  const queueOrigins = Object.fromEntries(readyAll.map(track => [track.id, origins(track)]))
  const installedQueue = installCatalogQueue(built.queue, mode, active, !!built.selectedEntry)
  ++queueIntent
  entryPlayer.reset()
  access.set({
    playNextEntries: undefined,
    queueId: built.queue.queueId,
    occurrences: installedQueue,
    queue: built.visibleTracks,
    queueReversed: false,
    queueSource: input.source && {...input.source},
    queueBase: readyAll,
    queueOrigins,
    queueSourceBindings: undefined,
    shuffleState: undefined
  })
  if (mode === 'replace-queue') return
  const target = listPlaybackTargetTrack(built, localParts)
  if (!target) return
  await access.get().play(target, built.resumeCheckpoint ? undefined : built.startAt, false, built.resumeCheckpoint ? built.startAt : undefined, true)
}

async function applyStandardListPlayback(access: PlayerStoreAccess, built: BuiltListPlayback, input: ListPlaybackInput, mode: ListPlaybackModeValue, origins: (track: Track) => VisibilityOrigin[], rules: VisibilityRules, localParts?: (track: Track) => Track[]) {
  const allTracks = built.queue.entries.flatMap(row => (row.track && !row.sourceHidden ? [row.track] : []))
  const queueBase = uniqueTracks(allTracks)
  const queueOrigins = Object.fromEntries(queueBase.map(track => [track.id, origins(track)]))
  const queue = projectQueue(queueBase, queueOrigins, rules)
  ++queueIntent
  entryPlayer.reset()
  const {current, status, queue: oldQueue, queueSource: oldSource} = access.get()
  const selected = listPlaybackSelectedTrack(built, queue, localParts)
  const keepPlaying = listPlaybackKeepPlaying(mode, selected, current, status)
  const changed = listPlaybackQueueChanged(oldSource, input.source, oldQueue, queue)
  if (mode !== 'replace-queue' && selected && (!keepPlaying || built.resumeCheckpoint)) beginSelection()
  access.set({
    playNextEntries: undefined,
    queueId: built.queue.queueId,
    occurrences: undefined,
    queue: current ? queue.map(item => (item.id === current.id ? {...item, ...current, resolveParts: item.resolveParts} : item)) : queue,
    queueReversed: false,
    queueSource: input.source && {...input.source},
    queueBase,
    queueOrigins,
    queueSourceBindings: undefined,
    ...(keepPlaying && changed ? {queueFeedback: {serial: ++queueFeedbackSerial, title: input.source?.title}} : {})
  })
  if (mode === 'replace-queue' || !selected) return
  await continueListPlayback(selected, built, keepPlaying, oldSource, status, input.source)
}

export const usePlayerStore = create<PlayerState>()(
  persist(
    (set, get) => ({
      queueId: requireRandomUuid(),
      editOccurrences: edit => entryPlayer.change(edit),
      sleep: noSleep,
      current: inDesktopShell ? null : demoTracks[1],
      queue: inDesktopShell ? [] : demoTracks,
      status: 'paused',
      error: null,
      queueOpen: false,
      queueReversed: false,
      progressSeconds: 0,
      durationSeconds: inDesktopShell ? 0 : demoTracks[1].durationSeconds,
      volume: isMobile ? 1 : 0.7,
      muted: false,
      lastAudibleVolume: isMobile ? 1 : 0.7,
      rate: 1,
      resumeThresholdSeconds: 10 * 60,
      setResumeThreshold: value => set({resumeThresholdSeconds: normalizeResumeThreshold(value)}),
      shuffled: false,
      repeatMode: 'all',
      play: async (track, startAt, refreshing = false, checkpointAt, originPlayback = false, expired) => {
        if (!isLocalTrack(track)) track = withTrackTitle(track)
        if (accountResetting) return
        const selection = !originPlayback && !refreshing ? ++selectionRevision : undefined
        if (!originPlayback && !refreshing && get().occurrences) {
          entryPlayer.reset()
          set({occurrences: undefined, queueId: requireRandomUuid(), queue: [], queueBase: [], queueSource: undefined, queueSourceBindings: undefined, queueOrigins: {}})
        }
        if (!nativeOutput && desktopSleep.check()) return
        const visibilityEpoch = accountEpoch(),
          sleepRevision = sleepPauseRevision,
          pause = entryPlayer.pauseCount
        if (!useContentVisibility.getState().session) await ensureVisibility()
        if (accountResetting || pause !== entryPlayer.pauseCount || visibilityEpoch !== accountEpoch() || sleepRevision !== sleepPauseRevision || (selection !== undefined && selection !== selectionRevision)) return
        const offlineRequest = playRequest
        if (useOfflinePlayback.getState().offline) {
          await waitForOfflineLibrary()
          if (pause !== entryPlayer.pauseCount || visibilityEpoch !== accountEpoch() || offlineRequest !== playRequest || sleepRevision !== sleepPauseRevision || (selection !== undefined && selection !== selectionRevision)) return
          const local = offlineEntries(track).find(part => entryAllowed(part, queueTrackOrigins(get(), track), useContentVisibility.getState().rules))
          if (!local) return
          track = local
        }
        if (!originPlayback && !refreshing) set(state => ({queueOrigins: {...state.queueOrigins, [track.id]: ['']}}))
        const eligible = (candidate: Track) => entryAllowed(candidate, queueTrackOrigins(get(), candidate), useContentVisibility.getState().rules)
        if (!refreshing && !eligible(track)) {
          await get().next()
          return
        }
        const previous = get()
        if (!nativeOutput && previous.sleep.expired) desktopSleep.dismiss()
        if (!nativeOutput && !refreshing && startAt === undefined && checkpointAt === undefined && unloadedDesktopSeek?.trackId === track.id) {
          startAt = unloadedDesktopSeek.seconds
        }
        unloadedDesktopSeek = undefined
        if (!refreshing && startAt === undefined && checkpointAt === undefined && track.id === previous.current?.id && loadedTrackId === track.id && previous.status !== 'error') {
          await ensurePlaying()
          return
        }
        if (!refreshing) {
          if (previous.current?.id !== track.id) flushPosition()
          beginSelection()
          recoveryAttempted = false
          controlScope.invalidate()
          ++logicalPlaybackVersion
        }
        const request = ++playRequest,
          previousRequest = request - 1,
          qualityIntent = sourceSwitchRequest,
          seekRevision = desktopSeekRevision
        decideRoute(pendingRoute?.url, false)
        pendingRoute = undefined
        markPlayIntentNow()
        const openingPosition = previous.current?.id === track.id && startAt !== undefined && Number.isFinite(startAt) ? Math.max(0, startAt) : 0
        requestedStartAt = startAt
        pendingDesktopUpgrade = undefined
        ++queueIntent
        loadedTrackId = null
        desktopObservation = undefined
        desktopSeek = undefined
        nativePositionObservedAt = undefined
        initialPositionPending = false
        if (!nativeOutput) positionScope = playbackPositionScope()
        if (audio) {
          audio.pause()
          audio.removeAttribute('src')
          audio.load()
        }
        if (!refreshing) playbackTrace = undefined
        const trace = diagnosticTrace(track, previous.queueSource)
        const existing = playerTimelineSession
        const continuing = refreshing && existing && existing.timeline.active && existing.epoch === accountEpoch() && existing.request === previousRequest && existing.trackId === track.id && existing.diagnosticId === trace.operation ? existing : undefined
        const session = continuing ?? beginPlayerSession(beginOperationTimeline('player'), request, trace.operation, track.id)
        if (continuing) {
          retireNativeSession(continuing)
          continuing.request = request
          continuing.nativeSession = undefined
        }
        const timeline = session?.timeline
        const playStarted = timelineNow()
        timeline?.recordLocal({event: 'dispatch', subject: 'player', outcome: 'started'})
        trace.update({source: undefined, codec: undefined, requestedQuality: undefined, actualQuality: undefined})
        trace.emit('resolve', 'started')
        set({current: track, status: 'resolving', progressSeconds: openingPosition, durationSeconds: track.durationSeconds, error: null, queueFeedback: undefined})
        if (!inDesktopShell) {
          set({status: 'playing'})
          return
        }
        let stage: 'audio-source' | 'audio-start' = 'audio-source'
        let recordingTrack = false
        try {
          if (track.resolveParts && !isLocalTrack(track)) {
            if (nativeOutput && previous.current) await controlMobileAudio('pause').catch(() => undefined)
            const parts = await resolveSeasonEntry(track)
            if (request !== playRequest) return
            if (parts.length) {
              const origins = get().queueOrigins?.[track.id] ?? ['']
              const queueOrigins = {...get().queueOrigins, ...Object.fromEntries(parts.map(part => [part.id, origins]))}
              const queueBase = replaceSeasonEntry(get().queueBase ?? get().queue, track.id, parts)
              const visible = parts.filter(part => entryAllowed(part, origins, useContentVisibility.getState().rules))
              set({queueOrigins, queueBase, queue: replaceSeasonEntry(get().queue, track.id, visible, true)})
              if (!visible.length) {
                trace.emit('resolve', 'skipped')
                await get().next()
                return
              }
              track = visible[0]
              if (session) session.trackId = track.id
              trace.update(trackDiagnosticDetails(track, previous.queueSource))
              if (playbackTrace?.trace === trace) playbackTrace.id = track.id
              set({current: track, durationSeconds: track.durationSeconds, progressSeconds: 0})
            } else if (track.source.cid <= 0) {
              throw new Error('无法读取合集中的这个视频')
            }
          }
          if (desktopAvailable && !refreshing) {
            // A queue containing unsupported files stays on the legacy driver.
            // Switch at explicit session boundaries only. Stop the former owner first
            // and migrate active sleep timer & loudness settings across the handoff (`L-09`).
            const locals = get()
              .queue.filter(isLocalTrack)
              .map(t => t.id)
            if (isLocalTrack(track)) locals.push(track.id)
            const supported = await audioCommand<boolean>({action: 'supports', locals})
            if (request !== playRequest || visibilityEpoch !== accountEpoch()) return
            if (supported !== desktopOutput) {
              const activeSleep = get().sleep
              if (!supported) {
                await audioCommand({action: 'stop', handoffToWeb: true})
                if (request !== playRequest || visibilityEpoch !== accountEpoch()) return
                nativeOutput = false
                nativeAutonomousQueue = false
                nativeSession = undefined
                selectDesktopOutput(false)
                queueJournal?.handoffToWeb()
                positionScope = playbackPositionScope()
                if (desktopSleep.restore(activeSleep)) return
              } else {
                if (desktopSleep.check()) return
                desktopSleep.detach()
                nativeOutput = true
                nativeAutonomousQueue = false
                nativeSession = undefined
                selectDesktopOutput(true)
                const loudnessSetting = useLoudnessSettings.getState()
                await audioCommand({action: 'loudness', value: loudnessSetting.enabled ? 1 : 0, settingsRevision: loudnessSetting.revision}).catch(() => undefined)
                if (activeSleep.afterTrack) {
                  await audioCommand({action: 'sleepAfterTrack'}).catch(() => undefined)
                } else if (activeSleep.deadline > 0) {
                  const durationSeconds = activeSleep.duration || Math.max(1, Math.ceil((activeSleep.deadline - Date.now()) / 1000))
                  await audioCommand({action: 'sleepStart', value: durationSeconds, deadline: activeSleep.deadline}).catch(() => undefined)
                }
                if (request !== playRequest || visibilityEpoch !== accountEpoch()) return
              }
            }
          }
          trace.emit('resolve', 'succeeded')
          recordingTrack = true
          trace.emit('track-record', 'started')
          const [recordedTrack, , resumeAt] = await Promise.all([
            preparePlayedTrack(track),
            desktopOutput ? desktopTransport.prepareMobileAudio(track, get().progressSeconds, refreshing, trace.operation) : nativeOutput ? prepareMobileAudio(track, get().progressSeconds) : Promise.resolve(),
            startAt ?? checkpointAt ?? positionWrite.then(() => readPlaybackPosition(track.id))
          ])
          if (request !== playRequest) return
          recordingTrack = false
          trace.emit('track-record', 'succeeded')
          trace.emit('source', 'started')
          const currentLiked = get().current?.liked
          const local = isLocalTrack(track)
          const storedTrack = local ? track : {...track, ...recordedTrack, ...(currentLiked !== undefined && currentLiked !== track.liked ? {liked: currentLiked} : {})}
          const managed = get().occurrences
          let queue = get().queue
          if (!managed && !(local && queue.includes(storedTrack))) queue = queue.some(item => item.id === storedTrack.id) ? queue.map(item => (item.id === storedTrack.id ? storedTrack : item)) : [...queue, storedTrack]
          const allowIntro = checkpointAt === undefined && (startAt === undefined || startAt <= 0)
          const introSeconds = introBoundSeconds(storedTrack.id, storedTrack.durationSeconds, allowIntro)
          let resumePolicy = startAt === undefined ? withIntroBound(automaticResumePolicy(get().resumeThresholdSeconds, storedTrack.durationSeconds, isCollectionPlayback(track, get().queue, get().queueSource)), introSeconds) : undefined
          let position = Math.max(Number.isFinite(resumeAt) ? Math.max(0, resumeAt) : 0, introSeconds)
          resetOutroState()
          const base = get().queueBase ?? queue
          const offline = useOfflinePlayback.getState().offline
          // Local rows already contain the complete record. Keep the shared
          // queue immutable on a simple skip so the journal and native mirror
          // don't reserialize thousands of untouched entries.
          let queueBase = base
          if (!managed && !(local && base.includes(storedTrack))) {
            const representedByVideo = offline && base.some(item => isOfflineVideoRow(item) && item.source.bvid === storedTrack.source.bvid)
            const updatedBase = base.map(item => (item.id === storedTrack.id && !(offline && isOfflineVideoRow(item)) ? storedTrack : item))
            queueBase = uniqueTracks(representedByVideo ? updatedBase : [...updatedBase, storedTrack])
          }
          set({current: storedTrack, queue, queueBase, durationSeconds: storedTrack.durationSeconds})
          const loudness = playbackLoudness()
          const [plan, accountSession] = await Promise.all([
            getTrackPlaybackPlan(storedTrack, refreshing || previous.status === 'error', false, useOfflinePlayback.getState().offline, loudness),
            nativeOutput
              ? ensureNativeReady().then(async () => {
                  if (request !== playRequest) return undefined
                  return syncNativeQueue()
                })
              : undefined
          ])
          if (request !== playRequest) return
          if (!refreshing && !eligible(storedTrack)) {
            reprojectVisibility()
            await get().next()
            return
          }
          const {gain} = await refreshPlanGain(storedTrack.id, plan.loudnessGainDb, loudness, () => request === playRequest)
          if (request !== playRequest) return
          // Settings may change while the playback URL is resolving.
          if (resumePolicy) resumePolicy = withIntroBound(automaticResumePolicy(get().resumeThresholdSeconds, storedTrack.durationSeconds, resumePolicy.collection), resumePolicy.introSeconds ?? 0)
          if (desktopSeekRevision !== seekRevision) {
            position = get().progressSeconds
            resumePolicy = undefined
          }
          pendingRoute = {url: plan.url, id: storedTrack.id, request, diagnostic: trace.operation}
          loadedCollectionRef = get().queueSource?.collectionRef
          stage = 'audio-start'
          trace.update({source: plan.source, codec: plan.codec, requestedQuality: plan.requestedQuality, actualQuality: plan.actualQuality})
          trace.emit('source', 'succeeded')
          trace.emit('start', 'started')
          if (nativeOutput) {
            loadedTrackId = storedTrack.id
            initialPositionPending = position > 0
            const nativeTrack = isAndroid ? {...storedTrack, liked: get().current?.liked ?? storedTrack.liked} : storedTrack
            await playMobileAudio(nativeTrack, plan.url, position, effectiveVolume(get()), true, loadedCollectionRef, get().rate, false, plan.upgradeUrl, resumePolicy, gain, trace.operation, accountSession, plan.source)
            if (session) {
              recordPlayerEvent(session, 'state', 'succeeded', playStarted)
              session.succeeded = true
            }
            return
          }
          const element = playerAudio()
          initialPositionPending = position > 0
          trackGainDb = safeGainDb(gain)
          applyDesktopOutput()
          element.src = plan.url
          element.playbackRate = get().rate
          loadedTrackId = storedTrack.id
          if (position > 0)
            position = await preparePlaybackStart(
              element,
              duration => {
                if (desktopSeekRevision !== seekRevision) return get().progressSeconds
                const resumed = resumePolicy ? automaticResumePosition(position, duration, automaticResumePolicy(get().resumeThresholdSeconds, resumePolicy.durationSeconds, resumePolicy.collection)) : position
                return applyIntroBound(resumed, storedTrack.id, duration, allowIntro)
              },
              () => request === playRequest,
              Boolean(resumePolicy?.enabled && resumePolicy.thresholdSeconds > 0 && resumePolicy.durationSeconds <= 0),
              () => (desktopSeekRevision !== seekRevision ? get().progressSeconds : undefined)
            )
          else element.currentTime = 0
          if (request !== playRequest) return
          initialPositionPending = false
          set({progressSeconds: position, ...(Number.isFinite(element.duration) && element.duration > 0 ? {durationSeconds: element.duration} : {})})
          commitDesktopSeek(element)
          if (plan.upgradeUrl) pendingDesktopUpgrade = {url: plan.upgradeUrl, startAt: position + 0.75, request, qualityIntent}
          await element.play()
          if (request === playRequest) {
            decideRoute(plan.url, true)
            pendingRoute = undefined
            confirmSelection()
          }
          if (session) {
            recordPlayerEvent(session, 'state', 'succeeded', playStarted)
            session.succeeded = true
          }
        } catch (error) {
          if (request !== playRequest) return
          decideRoute(pendingRoute?.url, false)
          pendingRoute = undefined
          // The media error event may already have reported the specific failure before play() rejected.
          if (!nativeOutput && stage === 'audio-start' && get().status === 'error') return
          if (session) {
            const outcome = pluginTimelineOutcome(error)
            recordPlayerEvent(session, playerFailureEvent(outcome), outcome, playStarted, pluginTimelineCode(error), outcome === 'cancelled')
            session.timeline.finish(outcome)
          }
          const issue = playbackIssue(stage, error, '暂时无法播放这首歌，请重试')
          if (recordingTrack) trace.emit('track-record', 'failed', {code: issue.code})
          if (isExpiredPlaybackSource(error) && !get().occurrences) {
            trace.emit('source', 'skipped', {code: 'source_expired'})
            const rejected = new Set(expired)
            rejected.add(track.id)
            rejected.add(track.source.bvid)
            const {queue, shuffled, repeatMode, queueBase} = get()
            const remaining = queue.filter(item => !rejected.has(item.id) && !rejected.has(item.source.bvid))
            const order = queueEntryOrder(queueBase ?? queue)
            const id = shuffled
              ? shuffleTarget(remaining, track.id, 1)
              : orderedQueueTarget(
                  order,
                  remaining.map(item => item.id),
                  track.id,
                  1,
                  repeatMode !== 'off'
                )
            const next = remaining.find(item => item.id === id)
            if (next) {
              await get().play(next, undefined, false, undefined, true, rejected)
              return
            }
            if (nativeOutput) await controlMobileAudio('pause').catch(() => undefined)
            if (request === playRequest) set({status: 'error', error: playbackIssue('audio-source', error, 'B 站视频已失效')})
            return
          }
          // Local files stay in the offline projection. Advancing as if playback
          // ended would immediately reselect a missing file in repeat mode.
          if (!isLocalTrack(track) && useOfflinePlayback.getState().offline && typeof error === 'object' && error !== null && 'code' in error && error.code === 'offline_unavailable') {
            useOfflinePlayback.setState(state => ({
              library: state.library ? indexOfflineTracks([...state.library.byId.values()].filter(item => item.id !== track.id)) : null
            }))
            await get().next(true)
            return
          }
          if (nativeOutput) {
            const action = get().sleep.deadline || get().sleep.afterTrack ? 'pause' : 'stop'
            await controlMobileAudio(action).catch(() => undefined)
            if (request !== playRequest) return
          }
          if (!recoverPlayback(error)) set({status: 'error', error: issue})
        }
      },
      playFromList: async (tracks, trackId, queueSource, startAt, resumeCheckpoint = false) => {
        await get().applyListPlayback({
          entries: uniqueTracks(tracks).map(track => trackListEntry(track)),
          selection: {kind: 'track', trackId},
          source: queueSource,
          startAt,
          resumeCheckpoint,
          mode: 'play'
        })
      },
      applyListPlayback: async input => {
        const mode = input.mode ?? 'play'
        const initial = beginPlaybackSelection()
        if (!(await listPlaybackReady(mode, initial))) return null
        if (!playbackIntentStillValid(initial, mode === 'play')) return null
        const origins = (track: Track) => listVisibilityOrigins(track, input.source)
        const rules = useContentVisibility.getState().rules
        const localParts = listPlaybackLocalParts(input, useOfflinePlayback.getState().offline, origins, rules)
        const built = buildListPlayback({...input, mode, localParts}, listPlaybackVisibility(origins, rules, localParts))
        if (!built) return null
        if (listPlaybackNeedsOccurrences(built, input)) {
          await applyOccurrenceListPlayback({set, get}, built, input, mode, origins, localParts)
          return built
        }
        await applyStandardListPlayback({set, get}, built, input, mode, origins, rules, localParts)
        return built
      },
      admitCatalogPlayback: async input => {
        const mode = input.mode ?? 'play'
        const initial = beginPlaybackSelection()
        if (!(await listPlaybackReady(mode, initial))) return null
        if (!playbackIntentStillValid(initial, mode === 'play')) return null
        const origins = (track: Track) => listVisibilityOrigins(track, input.source)
        const rules = useContentVisibility.getState().rules
        const localParts = listPlaybackLocalParts(input, useOfflinePlayback.getState().offline, origins, rules)
        const built = admitCatalogSnapshot({...input, mode, localParts}, listPlaybackVisibility(origins, rules, localParts))
        if (!built) return null
        const active = get()
        const readyAll = built.queue.entries.flatMap(row => (row.track ? [row.track] : []))
        const queueOrigins = Object.fromEntries(readyAll.map(track => [track.id, origins(track)]))
        const installedQueue = installCatalogQueue(built.queue, mode, active, !!built.selectedEntry)
        entryPlayer.admit(installedQueue, {
          queueSource: input.source && {...input.source},
          sourceId: input.sourceId,
          source: input.adapter
        })
        set({queueOrigins})
        if (mode === 'replace-queue') return built
        const selected = built.selectedEntry
        if (!selected) return built
        if (selected.track) {
          const target = listPlaybackTargetTrack(built, localParts)
          if (target) await get().play(target, built.resumeCheckpoint ? undefined : built.startAt, false, built.resumeCheckpoint ? built.startAt : undefined, true)
          entryPlayer.schedule()
          return built
        }
        await entryPlayer.select(selected.queueEntryId, {start: {startAt: built.startAt, resumeCheckpoint: built.resumeCheckpoint}})
        return built
      },
      admitEntryQueue: input => {
        if (accountResetting) return false
        const mode = input.mode ?? 'play'
        if (mode === 'play' && !nativeOutput && desktopSleep.check()) return false
        beginPlaybackSelection()
        const rules = useContentVisibility.getState().rules
        const origins = (track: Track) => listVisibilityOrigins(track, input.queueSource)
        const entries = input.queue.entries.map(row => {
          if (!row.track) return row
          const hidden = Boolean(row.hidden) || Boolean(row.sourceHidden) || !entryAllowed(row.track, origins(row.track), rules)
          return Boolean(row.hidden) === hidden ? row : {...row, hidden}
        })
        const filteredQueue = entries.some((row, i) => row !== input.queue.entries[i]) ? {...input.queue, entries} : input.queue
        const installedQueue = installCatalogQueue(filteredQueue, mode, get(), input.selectNow !== false && !!filteredQueue.current)
        entryPlayer.admit(installedQueue, {
          title: input.title,
          queueSource: input.queueSource,
          sourceId: input.sourceId,
          source: input.adapter
        })
        const readyAll = installedQueue.entries.flatMap(row => (row.track ? [row.track] : []))
        set({queueOrigins: Object.fromEntries(readyAll.map(track => [track.id, origins(track)]))})
        if (input.selectNow !== false && mode !== 'replace-queue' && installedQueue.current) {
          void entryPlayer.select(installedQueue.current, input.start ? {start: {startAt: input.start.startAt, resumeCheckpoint: Boolean(input.start.resumeCheckpoint)}} : {})
        }
        return true
      },
      replaceQueue: input => get().applyListPlayback({...input, mode: 'replace-queue'}),
      playAll: async (tracks, source) => {
        if (tracks[0]) await get().playFromList(tracks, tracks[0].id, source)
      },
      enqueue: tracks => {
        if (get().occurrences) {
          entryPlayer.append(tracks, 'last')
          return
        }
        ++queueIntent
        set(state => {
          const queueBase = uniqueTracks([...(state.queueBase ?? state.queue), ...tracks])
          const queueOrigins = {...state.queueOrigins, ...Object.fromEntries(tracks.map(track => [track.id, [''] as VisibilityOrigin[]]))}
          return {queue: projectQueue(queueBase, queueOrigins, useContentVisibility.getState().rules), queueBase, queueOrigins}
        })
      },
      playNext: tracks => {
        if (accountResetting || !tracks.length) return
        if (get().occurrences) {
          entryPlayer.append(tracks, 'next')
          return
        }
        const state = get()
        const currentId = state.current?.id
        const candidates = uniqueTracks(tracks.filter(track => track.id !== currentId))
        if (!candidates.length) return
        const base = state.queueBase ?? state.queue
        const currentVisible = state.queue.some(track => track.id === currentId)
        const queueOrigins = {...state.queueOrigins}
        const baseById = new Map(base.map(track => [track.id, track]))
        const inserted = candidates.map(track => {
          const existing = baseById.get(track.id)
          queueOrigins[track.id] ??= existing ? [''] : queueTrackOrigins(state, track)
          return existing ?? track
        })
        const incoming = new Set(inserted.map(track => track.id))
        const retained = currentVisible ? base.filter(track => !incoming.has(track.id)) : base
        const anchor = currentVisible ? retained.find(track => track.id === currentId || offlineEntries(track).some(part => part.id === currentId)) : undefined
        const queueBase = insertAfterTrack(retained, anchor?.id, inserted)
        const rules = useContentVisibility.getState().rules
        const projected = projectQueue(queueBase, queueOrigins, rules)
        const selected = inserted.flatMap(track => visibleQueueParts(track, queueOrigins, rules)).filter(track => track.id !== currentId)
        const ticket = ++playNextTicket
        const selectedIds = new Set(selected.map(track => track.id))
        const visible = new Set(projected.map(track => track.id))
        const playNextEntries = currentVisible ? [...Array.from(selectedIds, id => ({id, ticket})), ...(state.playNextEntries ?? []).filter(entry => !selectedIds.has(entry.id) && visible.has(entry.id))] : []
        const queue = currentVisible && useOfflinePlayback.getState().offline ? insertAfterTrack(projected, currentId, uniqueTracks(selected)) : projected
        ++queueIntent
        set({queue, queueBase, queueOrigins, playNextEntries})
      },
      removeFromQueue: id => get().removeQueueRows([id]),
      removeQueueRows: ids => {
        if (get().occurrences) {
          entryPlayer.change({kind: 'remove', ids})
          return
        }
        ++queueIntent
        const removing = new Set(ids)
        set(state => ({queue: state.queue.filter(track => !removing.has(track.id)), queueBase: (state.queueBase ?? state.queue).filter(track => !removing.has(track.id))}))
      },
      moveQueueRows: (ids, direction, byVideo) => {
        ++queueIntent
        set(state => {
          const queue = moveQueueTracks(state.queue, ids, direction, byVideo)
          return {queue, queueBase: reorderVisibleBase(state, queue), playNextEntries: undefined}
        })
      },
      reorderQueueRows: (sourceIds, targetIds, position, scope) => {
        const state = get()
        const queue = reorderQueueTracks(state.queue, sourceIds, targetIds, position, scope, state.queueSource?.kind)
        if (queue === state.queue) return
        ++queueIntent
        set({queue, queueBase: reorderVisibleBase(state, queue), playNextEntries: undefined})
      },
      clearQueue: () => {
        if (entryPlayer.resolving) set({status: 'paused'})
        entryPlayer.reset()
        ++queueIntent
        switchCollectionContext()
        set({queueId: requireRandomUuid(), occurrences: undefined, queue: [], queueBase: [], queueOrigins: {}, queueSourceBindings: undefined, playNextEntries: undefined, queueReversed: false, queueSource: undefined})
      },
      reverseQueue: () => {
        if (get().occurrences) {
          entryPlayer.change({kind: 'reverse'})
          return
        }
        ++queueIntent
        set(state => ({queue: [...state.queue].reverse(), queueBase: [...(state.queueBase ?? state.queue)].reverse(), queueReversed: !state.queueReversed, playNextEntries: undefined}))
      },
      moveInQueue: (id, direction) => {
        ++queueIntent
        set(state => {
          const next = [...state.queue]
          const index = next.findIndex(track => track.id === id)
          const target = index + direction
          if (index < 0 || target < 0 || target >= next.length) {
            return {}
          }
          ;[next[index], next[target]] = [next[target], next[index]]
          return {queue: next, queueBase: reorderVisibleBase(state, next), playNextEntries: undefined}
        })
      },
      toggle: async () => {
        if (entryPlayer.resolving) {
          entryPlayer.pause()
          return
        }
        const active = get().occurrences
        const binding = active?.entries.find(r => r.queueEntryId === active.current)?.track
        if (active?.current && get().status !== 'playing' && (!binding || binding.id !== get().current?.id)) {
          await entryPlayer.select(active.current)
          return
        }
        if (!nativeOutput && desktopSleep.check()) return
        const {current, status} = get()
        if (!current) return
        if (!nativeOutput && (status === 'paused' || status === 'error')) desktopSleep.dismiss()
        const cancelDesktopResume = status === 'paused' && pendingDesktopResume?.()
        const valid = controlScope.begin('transport')
        if (cancelDesktopResume) {
          markExplicitPauseNow()
          return
        }
        const failed = (error: unknown) => {
          if (valid()) set({error: playbackIssue('audio-control', error, '无法控制播放，请重试')})
        }
        // A newly opened player reads the same database checkpoint as selecting a
        // song. Only recovery of an interrupted attempt uses the live position.
        const resumeAt = () => (status === 'error' ? (initialPositionPending || loadedTrackId !== current.id ? requestedStartAt : Math.max(0, get().progressSeconds)) : undefined)
        if (!inDesktopShell) {
          if (status === 'playing') markExplicitPauseNow()
          else markPlayIntentNow()
          set({status: status === 'playing' ? 'paused' : 'playing'})
          return
        }
        if (nativeOutput) {
          if (status === 'resolving') {
            markExplicitPauseNow()
            ++playRequest
            loadedTrackId = null
            initialPositionPending = false
            set({status: 'paused'})
            await controlMobileAudio('pause').catch(failed)
            return
          }
          if (unconfirmedNativeEntry?.request === playRequest && status === 'paused') {
            // The visible checkpoint still belongs to the previous track.
            markPlayIntentNow()
            await controlMobileAudio('resume-user').catch(failed)
            return
          }
          if (loadedTrackId === current.id && status !== 'error') {
            const pausing = status === 'playing' || status === 'buffering'
            if (isAndroid && !pausing) {
              markPlayIntentNow()
              await resumeAndroidPlayback(current, valid, initialPositionPending ? requestedStartAt : get().progressSeconds, true)
              return
            }
            if (pausing) markExplicitPauseNow()
            else markPlayIntentNow()
            set({status: pausing ? 'paused' : 'playing'})
            try {
              await controlMobileAudio(pausing ? 'pause' : 'resume-user')
              if (valid() && pausing && !isLocalTrack(current)) window.dispatchEvent(new Event('bilimusic-data-changed'))
            } catch (error) {
              if (!valid()) return
              const snapshot = await snapshotMobileAudio().catch(() => null)
              if (!valid()) return
              set({status: snapshot?.id === current.id ? snapshot.status : status, error: playbackIssue('audio-control', error, '无法控制播放，请重试')})
            }
            return
          }
          const nativeState = await snapshotMobileAudio().catch((): IOSAudioState => ({}))
          if (!valid()) return
          if (!nativeState.id || nativeState.stopped) loadedTrackId = null
          if (nativeState.id === current.id && !nativeState.stopped && status !== 'error') {
            const pausing = nativeState.status === 'playing' || nativeState.status === 'buffering'
            if (isAndroid && !pausing) {
              markPlayIntentNow()
              await resumeAndroidPlayback(current, valid, nativeState.position, true)
              return
            }
            if (pausing) markExplicitPauseNow()
            else markPlayIntentNow()
            set({status: pausing ? 'paused' : 'playing'})
            await controlMobileAudio(pausing ? 'pause' : 'resume-user').catch(failed)
          } else if (isAndroid && androidDetachedPosition?.request === playRequest && androidDetachedPosition.trackId === current.id) {
            markPlayIntentNow()
            await restartDetachedAndroid(current, valid, androidDetachedPosition.seconds, androidDetachedPosition.observedAt)
          } else await get().play(current, resumeAt(), false, undefined, !!active)
          return
        }
        const element = playerAudio()
        if (status === 'resolving') {
          markExplicitPauseNow()
          ++playRequest
          loadedTrackId = null
          initialPositionPending = false
          element.pause()
          set({status: 'paused'})
          return
        }
        if (status === 'playing' || status === 'buffering') {
          markExplicitPauseNow()
          element.pause()
        } else if (loadedTrackId === current.id && element.src && status !== 'error') {
          markPlayIntentNow()
          await resumeDesktopPlayback(current, valid, true)
        } else await get().play(current, resumeAt(), false, undefined, !!active)
      },
      toggleQueue: () => set(({queueOpen}) => ({queueOpen: !queueOpen})),
      setQueueOpen: open => set(state => (state.queueOpen === open ? state : {queueOpen: open})),
      dismissQueueFeedback: serial =>
        set(state => {
          if (!state.queueFeedback) return state
          if (serial !== undefined && state.queueFeedback.serial !== serial) return state
          return {queueFeedback: undefined}
        }),
      clearError: () => set(state => (state.error === null ? state : {error: null})),
      next: async (fromEnded = false) => {
        if (accountResetting) return
        if (!nativeOutput && (desktopSleep.check() || (fromEnded && get().sleep.expired))) return
        if (fromEnded && get().sleep.afterTrack) {
          if (nativeOutput) {
            // Native engines own natural completion. A foreground outro trim can arrive first.
            const id = get().current?.id
            const session = id && nativeLyricPlaybackSession(id)
            if (id && session) {
              await controlMobileAudio('sleepTrackEnded', 0, undefined, {id, session}).catch(error => {
                if (nativeLyricPlaybackSession(id) === session) set({error: playbackIssue('audio-control', error, '无法暂停播放')})
              })
            }
          } else {
            flushPosition(false, true)
            loadedTrackId = null
            desktopSleep.finishTrack()
            set({status: 'paused', progressSeconds: 0})
          }
          return
        }
        if (!fromEnded) markPlayIntentNow()
        if (nativeOutput && nativeAutonomousQueue && !fromEnded && !entryPlayer.resolving) return nativeTransport('next')
        if (get().occurrences) {
          if (fromEnded) {
            flushPosition(false, true)
            loadedTrackId = null
          }
          return entryPlayer.advance(1, fromEnded)
        }
        const {current, queue, shuffled, repeatMode} = get()
        if (fromEnded) {
          flushPosition(false, true)
          loadedTrackId = null
        }
        if (fromEnded && repeatMode === 'one' && current && queue.some(t => t.id === current.id)) {
          const intro = applyIntroBound(0, current.id, current.durationSeconds || get().durationSeconds, true)
          await get().play(current, intro, false, undefined, true)
          return
        }
        if (!queue.length) {
          set({status: 'paused'})
          return
        }
        if (fromEnded && !shuffled && repeatMode === 'off' && current?.id === queue[queue.length - 1]?.id) {
          clearPlaylistProgress(get().queueSource?.playlistKey)
          if (nativeOutput) void controlMobileAudio('pause').catch(() => undefined)
          else audio?.pause()
          set({status: 'paused'})
          return
        }
        const id = shuffled
          ? shuffleTarget(queue, current?.id, 1)
          : orderedQueueTarget(
              queueEntryOrder(get().queueBase ?? queue),
              queue.map(t => t.id),
              current?.id ?? '',
              1,
              !fromEnded || repeatMode === 'all'
            )
        const track = queue.find(item => item.id === id)
        if (track) await get().play(track, fromEnded && track.id === current?.id ? 0 : undefined, false, undefined, true)
        else if (fromEnded) set({status: 'paused'})
      },
      previous: async () => {
        if (accountResetting) return
        markPlayIntentNow()
        if (nativeOutput && nativeAutonomousQueue && !entryPlayer.resolving) return nativeTransport('previous')
        if (get().occurrences) return entryPlayer.advance(-1)
        const {current, queue, progressSeconds, shuffled} = get()
        const id = shuffled
          ? shuffleTarget(queue, current?.id, -1)
          : orderedQueueTarget(
              queueEntryOrder(get().queueBase ?? queue),
              queue.map(t => t.id),
              current?.id ?? '',
              -1,
              true
            )
        const track = queue.find(item => item.id === id)
        if (track && track.id !== current?.id) await get().play(track, undefined, false, undefined, true)
        else if (current && progressSeconds > 0) get().seek(0)
      },
      seek: seconds => {
        const valid = controlScope.begin('seek')
        const state = get()
        displaceCandidate()
        desktopSeekRevision += 1
        const target = Math.max(0, Math.min(seconds, state.durationSeconds || seconds))
        if (state.current) noteManualSeekForOutro(state.current.id, target, state.durationSeconds || state.current.durationSeconds)
        if (nativeOutput)
          void controlMobileAudio('seek', target).catch(error => {
            if (valid()) nativeError(error)
          })
        else if (audio && loadedTrackId !== null && loadedTrackId === state.current?.id) {
          beforeListeningSeek(target)
          desktopSeek = {revision: desktopSeekRevision, target}
          audio.currentTime = target
        } else if (state.current && state.status !== 'resolving') unloadedDesktopSeek = {trackId: state.current.id, seconds: target}
        set({progressSeconds: target})
      },
      setVolume: volume => {
        const valid = controlScope.begin('volume')
        const normalized = Math.max(0, Math.min(1, volume))
        set({volume: normalized, muted: false, ...(normalized > 0 ? {lastAudibleVolume: normalized} : {})})
        if (nativeOutput)
          void controlMobileAudio('volume', normalized).catch(error => {
            if (valid()) nativeError(error)
          })
        else {
          playerAudio()
          applyDesktopOutput()
        }
      },
      toggleMute: () => {
        const state = get()
        const valid = controlScope.begin('volume')
        if (!state.muted) {
          set({muted: true})
          if (nativeOutput)
            void controlMobileAudio('volume', 0).catch(error => {
              if (valid()) nativeError(error)
            })
          else applyDesktopOutput()
          return
        }
        const restored = state.volume > 0 ? state.volume : state.lastAudibleVolume
        set({muted: false, ...(state.volume > 0 ? {} : {volume: restored})})
        if (nativeOutput)
          void controlMobileAudio('volume', restored).catch(error => {
            if (valid()) nativeError(error)
          })
        else {
          playerAudio()
          applyDesktopOutput()
        }
      },
      setRate: async rate => {
        if (!playbackRates.some(option => option === rate) || rate === get().rate) return
        const valid = controlScope.begin('rate')
        const previous = get().rate
        set({rate})
        try {
          if (nativeOutput && loadedTrackId) await controlMobileAudio('rate', rate)
          else if (audio) audio.playbackRate = rate
        } catch {
          if (valid()) set({rate: previous, error: playbackIssue('audio-control', null, '当前无法调整播放速度，请重试')})
        } finally {
          if (valid()) flushPlayerSnapshot()
        }
      },
      toggleShuffle: () => set(({shuffled}) => ({shuffled: !shuffled, repeatMode: 'all'})),
      cycleRepeat: () => set(({repeatMode}) => ({shuffled: false, repeatMode: repeatMode === 'off' ? 'all' : repeatMode === 'all' ? 'one' : 'off'})),
      cyclePlaybackMode: () => set(({shuffled, repeatMode}) => (shuffled ? {shuffled: false, repeatMode: 'off'} : repeatMode === 'off' ? {shuffled: false, repeatMode: 'all'} : repeatMode === 'all' ? {shuffled: false, repeatMode: 'one'} : {shuffled: true, repeatMode: 'all'})),
      updateTrack: (track, expectedVersion) =>
        set(state => {
          if (expectedVersion !== undefined && trackMetadataVersion(track.id) !== expectedVersion) return state
          const {current, queue, queueBase, occurrences} = state
          const update = (item: Track) => (item.id === track.id ? withTrackTitle({...sourceTrack(item), ...sourceTrack(track), importedEntry: item.importedEntry, resolveParts: item.resolveParts}) : item)
          return {occurrences: occurrences && {...occurrences, entries: occurrences.entries.map(row => (row.track?.id === track.id ? {...row, track: update(row.track)} : row))}, queueBase: queueBase?.map(update), current: current ? update(current) : null, queue: queue.map(update)}
        })
    }),
    {
      name: 'resonance-player-v1',
      storage: playerStorage,
      version: 2,
      migrate: (persisted, version) => {
        const saved = persisted as PlayerState
        const oldDefault = isAndroid ? version < 1 : isMobile && version < 2
        return oldDefault && Math.abs(saved.volume - 0.7) < 1e-6 ? {...saved, volume: 1} : saved
      },
      merge: (persisted, initial) => {
        if (!persisted || typeof persisted !== 'object') return initial
        const saved = persisted as Partial<PlayerState> & {autoResume?: boolean; queueOrder?: string[]; hiddenQueueTracks?: Track[]}
        shuffleDeck = new ShuffleDeck(Math.random, saved.shuffleState)
        const normalize = (track: Track) => withTrackTitle({...track, coverUrl: track.coverUrl?.replace(/^http:\/\//, 'https://')})
        const retiredCurrent = saved.current && !canRestoreTrack(saved.current)
        const {autoResume: legacyAutoResume, queueOrder, hiddenQueueTracks, ...restored} = saved
        const queue = Array.isArray(saved.queue) ? saved.queue.filter(canRestoreTrack).map(normalize) : initial.queue
        const queueBase = Array.isArray(saved.queueBase) ? saved.queueBase.filter(canRestoreTrack).map(normalize) : unpackQueueBase(queue, queueOrder, hiddenQueueTracks?.map(normalize))
        return {
          ...initial,
          ...restored,
          muted: saved.muted ?? initial.muted,
          lastAudibleVolume: saved.lastAudibleVolume ?? (saved.volume !== undefined && saved.volume > 0 ? saved.volume : initial.lastAudibleVolume),
          rate: playbackRates.find(option => option === saved.rate) ?? initial.rate,
          // Existing snapshots predate the slider if no threshold was stored. Keep their original resume-all default.
          resumeThresholdSeconds: saved.resumeThresholdSeconds !== undefined ? normalizeResumeThreshold(saved.resumeThresholdSeconds) : legacyAutoResume === false ? null : 0,
          repeatMode: saved.shuffled ? 'all' : saved.repeatMode || initial.repeatMode,
          current: saved.current && !retiredCurrent ? normalize(saved.current) : initial.current,
          queue,
          queueBase,
          queueOrigins: saved.queueOrigins ?? Object.fromEntries(queueBase.map(track => [track.id, listVisibilityOrigins(track, saved.queueSource)])),
          ...(retiredCurrent ? {progressSeconds: 0, durationSeconds: 0} : {})
        }
      },
      partialize: ({queueId, occurrences, queueBase, queueOrigins, queueSourceBindings, shuffleState, current, queue, queueSource, queueReversed, progressSeconds, durationSeconds, volume, muted, lastAudibleVolume, rate, shuffled, repeatMode, resumeThresholdSeconds}) => ({
        queueId,
        occurrences,
        queueBase,
        queueOrigins,
        queueSourceBindings,
        shuffleState: nativeOutput ? undefined : shuffleState,
        current,
        queue,
        queueSource,
        queueReversed,
        progressSeconds,
        durationSeconds,
        volume,
        muted,
        lastAudibleVolume,
        rate,
        shuffled,
        repeatMode,
        resumeThresholdSeconds,
        offlineQueue: useOfflinePlayback.getState().offline,
        ...(opening && opening.epoch === accountEpoch()
          ? {
              current: opening.current,
              progressSeconds: opening.progressSeconds,
              durationSeconds: opening.durationSeconds,
              shuffleState: opening.queueId === queueId ? opening.shuffleState : undefined,
              occurrences: occurrences && {...occurrences, current: opening.queueId === queueId && occurrences.entries.some(row => row.queueEntryId === opening?.entry) ? opening.entry : undefined}
            }
          : {})
      })
    }
  )
)

if (queueJournal)
  window.addEventListener('bilimusic-account-changed', () => {
    void usePlayerStore.persist.rehydrate()
  })

function commitBindings(queue: EntryQueue, reset: boolean, inherited: Record<string, PluginSourceBinding> | undefined, attached: Record<string, PluginSourceBinding>) {
  const bindings: Record<string, PluginSourceBinding> = {}
  if (!queue.entries.length) return bindings
  for (const [id, origin] of Object.entries(queue.sources)) {
    if (origin.kind !== 'plugin') continue
    const binding = attached[id] ?? (reset ? undefined : inherited?.[id])
    if (binding) bindings[id] = binding
  }
  return bindings
}

export const entryPlayer: EntryPlayer = new EntryPlayer({
  read: usePlayerStore.getState,
  ahead: () => !!queueJournal && usePlayerStore.getState().status === 'playing',
  allowed: track => (!useOfflinePlayback.getState().offline || !!offlineEntries(track).length) && entryAllowed(track, queueTrackOrigins(usePlayerStore.getState(), track), useContentVisibility.getState().rules),
  resolve: queueJournal
    ? async (...args) => {
        flushPlayerSnapshot()
        return queueJournal.resolve(...args)
      }
    : undefined,
  commit(q, options) {
    const previous = usePlayerStore.getState()
    if (previous.occurrences?.revision !== q.revision || previous.queueId !== q.queueId) ++queueIntent
    const tracks = readyTracks(q)
    const base = q.entries.flatMap(r => (r.track ? [r.track] : []))
    const unchanged = (items: Track[], old?: Track[]) => old && old.length === items.length && !items.some((track, i) => old[i] !== track)
    const queueSource = options.queueSource ?? (options.title ? {kind: 'recommendation' as const, title: options.title} : undefined)
    const bindings = commitBindings(q, Boolean(options.reset), previous.queueSourceBindings, entryPlayer.sourceBindings(q.sources))
    usePlayerStore.setState({
      occurrences: q.entries.length ? q : undefined,
      queueId: q.entries.length ? q.queueId : requireRandomUuid(),
      queue: unchanged(tracks, previous.queue) ? previous.queue : tracks,
      queueBase: unchanged(base, previous.queueBase) ? previous.queueBase : base,
      queueSourceBindings: Object.keys(bindings).length ? bindings : undefined,
      ...(options.reset || !q.entries.length ? {queueOrigins: {}, queueReversed: false, queueSource, playNextEntries: undefined, shuffleState: undefined} : {}),
      ...(options.reversed ? {queueReversed: !previous.queueReversed} : {}),
      ...(options.shuffle ? {shuffleState: options.shuffle} : {})
    })
  },
  selecting: beginSelection,
  waiting() {
    ++playRequest
    ++queueIntent
    flushPosition()
    controlScope.invalidate()
    if (audio) audio.pause()
    if (nativeOutput) void controlMobileAudio('pause').catch(() => undefined)
    usePlayerStore.setState({status: 'resolving', error: null})
  },
  paused() {
    controlScope.invalidate()
    playbackHandoff.markExplicitPause(playbackWatermark())
  },
  play: (track, start = {startAt: 0, resumeCheckpoint: false}) => usePlayerStore.getState().play(track, start.resumeCheckpoint ? undefined : start.startAt, false, start.resumeCheckpoint ? start.startAt : undefined, true),
  stopped(error) {
    usePlayerStore.setState({status: error ? 'error' : 'paused', error: error ? playbackIssue('audio-source', error, '未找到可播放的视频') : null})
  },
  offline: () => useOfflinePlayback.getState().offline
})
entryPlayerRef = entryPlayer

const desktopSleep = createDesktopSleepTimer(
  () => usePlayerStore.getState().sleep,
  sleep => usePlayerStore.setState({sleep}),
  () => {
    ++sleepPauseRevision
    if (entryPlayer.resolving) entryPlayer.pause()
    else {
      const active = usePlayerStore.getState().status
      if (active === 'playing' || active === 'buffering' || active === 'resolving') markExplicitPauseNow()
    }
    ++playRequest
    pendingDesktopUpgrade = undefined
    const state = usePlayerStore.getState()
    if (state.status === 'resolving' || initialPositionPending) {
      loadedTrackId = null
      initialPositionPending = false
    }
    if (state.status === 'playing' || state.status === 'buffering' || state.status === 'resolving') {
      controlScope.invalidate()
      audio?.pause()
      usePlayerStore.setState({status: 'paused'})
    }
  }
)

if (!isMobile) {
  window.addEventListener('focus', () => {
    if (!nativeOutput) desktopSleep.check()
  })
  if (typeof document !== 'undefined')
    document.addEventListener('visibilitychange', () => {
      if (!nativeOutput) desktopSleep.check()
    })
}
export async function controlDesktopSleep(action: 'sleepAfterTrack' | 'sleepStart' | 'sleepCancel' | 'sleepDismiss' | 'sleepRepeat', seconds = 0) {
  if (desktopOutput) return controlMobileAudio(action, seconds)
  if (action === 'sleepCancel') desktopSleep.cancel()
  else if (action === 'sleepAfterTrack') desktopSleep.afterTrack()
  else if (action === 'sleepDismiss') desktopSleep.dismiss()
  else if (action === 'sleepStart') desktopSleep.start(seconds)
  else {
    const state = usePlayerStore.getState()
    if (!state.sleep.expired || !state.sleep.duration) return
    desktopSleep.start(state.sleep.duration)
    if (state.current && state.status === 'paused') await state.toggle()
  }
}

function flushPosition(notify = false, completed = false) {
  if (opening || nativeOutput || !audio || initialPositionPending) return
  const state = usePlayerStore.getState()
  if (!state.current || loadedTrackId !== state.current.id || isLocalTrack(state.current)) return
  // A lifecycle flush of a paused clock must keep the original observation time.
  if (completed) desktopObservation = {seconds: 0, observedAt: Date.now()}
  else if (!audio.paused) observeDesktopPosition(audio)
  const observation = desktopObservation
  if (!observation) return
  const scope = positionScope,
    trackId = state.current.id,
    duration = state.durationSeconds,
    reference = loadedCollectionRef
  lastPositionWrite = Date.now()
  positionWrite = positionWrite.then(async () => {
    const account = await scope
    if (account === undefined) return
    await writePlaybackPosition(trackId, usablePlaybackPosition(observation.seconds, duration), observation.observedAt, account, reference)
    if (notify) window.dispatchEvent(new Event('bilimusic-data-changed'))
  })
}
function syncPlaylistProgress(state: PlayerState, previous: PlayerState, confirmed = false) {
  if (desktopOutput || accountResetting || opening) return
  const playlistKey = state.queueSource?.playlistKey
  const current = state.current
  if (!playlistKey || !current || isLocalTrack(current)) return
  if (!confirmed && current.id === previous.current?.id && playlistKey === previous.queueSource?.playlistKey) return
  const fromPlayNext = previous.playNextEntries?.some(entry => entry.id === current.id) || state.playNextEntries?.some(entry => entry.id === current.id)
  if (fromPlayNext) return
  const bvid = current.source.provider === 'bilibili' ? current.source.bvid : undefined
  recordPlaylistProgress(playlistKey, current.id, bvid)
}
usePlayerStore.subscribe((state, previous) => {
  syncPlaylistProgress(state, previous)
  if (state.current?.id !== previous.current?.id && typeof sessionStorage !== 'undefined') sessionStorage.removeItem('lyrics-subtitles-override')
  if (state.occurrences && (state.shuffled !== previous.shuffled || state.repeatMode !== previous.repeatMode || state.status !== previous.status)) entryPlayer.schedule()
  if (state.shuffled !== previous.shuffled || !state.queue.length) {
    shuffleDeck.reset()
    if (opening) opening.proposal = undefined
  }
  if (!opening && !state.occurrences && (!nativeOutput || !nativeAutonomousQueue) && state.shuffled && (state.queue !== previous.queue || state.current?.id !== previous.current?.id || !previous.shuffled)) {
    shuffleDeck.observe(shuffleItems(state.queue), state.current?.id ?? '')
    usePlayerStore.setState({shuffleState: shuffleDeck.snapshot()})
  }
  if (inDesktopShell && state.current && (state.status !== previous.status || state.error !== previous.error)) {
    const trace = diagnosticTrace(state.current, state.queueSource)
    if (state.error && state.error !== previous.error) {
      state.error.diagnostic = {...trace.context, operation: trace.operation}
      trace.emit(playbackDiagnosticStep(state.error), 'failed', {code: state.error.code, initialCode: state.error.initialCode})
      if (recoveryAttempted) trace.emit('recovery', 'failed', {code: state.error.code, initialCode: state.error.initialCode})
    } else if (state.status === 'buffering' && previous.status === 'playing') {
      trace.emit('buffer', 'started')
    } else if (state.status === 'playing' && previous.status !== 'playing') {
      trace.emit(previous.status === 'buffering' ? 'buffer' : 'start', 'succeeded')
      if (recoveryAttempted && previous.status !== 'paused') trace.emit('recovery', 'succeeded')
    }
  }
  if (!opening && state.playNextEntries?.length && (state.queue !== previous.queue || state.current?.id !== previous.current?.id)) {
    const ids = new Set(state.queue.map(track => track.id))
    const remaining = state.playNextEntries.filter(entry => ids.has(entry.id) && entry.id !== state.current?.id)
    if (remaining.length !== state.playNextEntries.length) usePlayerStore.setState({playNextEntries: remaining})
  }
  if (nativeOutput) return
  if (state.status === 'paused' && previous.status !== 'paused' && state.current?.id === previous.current?.id) flushPosition(true)
  else if (state.status === 'playing' && (previous.status !== 'playing' || (state.progressSeconds !== previous.progressSeconds && Date.now() - lastPositionWrite >= 15_000))) flushPosition()
})

function insertAfterTrack(tracks: Track[], anchor: string | undefined, incoming: Track[]) {
  const at = anchor ? tracks.findIndex(track => track.id === anchor) : -1
  if (at < 0) return uniqueTracks([...tracks, ...incoming])
  const ids = new Set(incoming.map(track => track.id))
  return [...tracks.slice(0, at + 1).filter(track => !ids.has(track.id)), ...incoming, ...tracks.slice(at + 1).filter(track => !ids.has(track.id))]
}

function uniqueTracks(tracks: Track[]) {
  return [...new Map(tracks.map(track => [track.id, track])).values()]
}

async function nativeTransport(action: 'next' | 'previous') {
  const valid = controlScope.begin('transport')
  try {
    // Mode/queue mirrors must settle before native chooses from its shuffle deck.
    let pending: Promise<unknown>
    do {
      pending = nativeQueuePending
      await pending
    } while (valid() && pending !== nativeQueuePending)
    if (valid()) await controlMobileAudio(action)
  } catch (error) {
    if (valid()) nativeError(error)
  }
}
function nativeError(error: unknown) {
  usePlayerStore.setState({status: 'error', error: playbackIssue('audio-control', error, '播放器暂时不可用，请重试')})
}
let nativeHistorySession: string | undefined
let nativeSession: string | undefined
// Older engines may omit the handoff flag until the resolver returns a ticket.
// Only a matching in-flight selection can make a paused snapshot provisional.
let unconfirmedNativeEntry: {key: string; request: number} | undefined
function waitingForNativeStart(state: IOSAudioState, foreign: boolean) {
  const entry = state.track?.queueEntryId
  const pending = state.awaitingHandoff || (foreign && entry && pendingRoute?.id !== state.id && (state.status === 'buffering' || state.status === 'error'))
  if (!pending && !unconfirmedNativeEntry) return false
  const key = state.sessionId && JSON.stringify([accountEpoch(), state.engineInstanceId, state.sessionId, entry ?? state.id])
  if (pending) {
    unconfirmedNativeEntry = key ? {key, request: playRequest} : undefined
    return true
  }
  if (key && key === unconfirmedNativeEntry?.key && unconfirmedNativeEntry.request === playRequest && state.status === 'paused' && state.stopped) return true
  unconfirmedNativeEntry = undefined
  return false
}
let nativeFailureKey: string | undefined
let nativeLyricsScope: {id: string; session: string} | undefined
export const nativeLyricPlaybackSession = (id: string) => (nativeLyricsScope?.id === id ? nativeLyricsScope.session : undefined)
let floatingStyleRevision = 0
const nativePlayerPlugin = isOHOS ? 'ohos-player' : mobilePlayerPlugin()
function mobilePlayerPlugin() {
  return isIOS ? 'ios-player' : 'android-player'
}
const nativeExpansions = new NativeExpansions(
  expansionOffset => (desktopAvailable ? audioCommand<IOSAudioState>({action: 'expansions', expansionOffset}) : invokeNativePage<IOSAudioState>(`plugin:${nativePlayerPlugin}|snapshot`, {expansionOffset})),
  accountEpoch,
  applyNativeState,
  snapshotMobileAudio,
  () => playRequest
)
function onNativeState(state: IOSAudioState) {
  if (nativeOutput && !accountResetting) nativeExpansions.receive(state)
}
function applyNativeGroups(groups: NonNullable<IOSAudioState['expandedEntries']>) {
  const current = usePlayerStore.getState()
  let queueBase = current.queueBase ?? current.queue
  if (queueBase.some(t => t.resolveParts && Object.hasOwn(groups, t.id))) {
    const queueOrigins = {...current.queueOrigins}
    const rows = new Map<string, Track>()
    for (const track of queueBase) {
      if (!track.resolveParts || !Object.hasOwn(groups, track.id)) {
        rows.set(track.id, track)
        continue
      }
      const origins = queueOrigins[track.id] ?? ['']
      for (const part of groups[track.id]) {
        queueOrigins[part.id] = origins
        rows.set(part.id, withTrackTitle(part))
      }
    }
    queueBase = [...rows.values()]
    usePlayerStore.setState({queueBase, queueOrigins})
    reprojectVisibility()
  }
}
function applyNativeState(state: IOSAudioState): void | false {
  if (accountResetting) return false
  const playerBefore = usePlayerStore.getState()
  if (state.action) {
    if (state.action === 'ended') {
      const endedTrackId = state.id ?? state.track?.id ?? lastNativeState?.id
      if (endedTrackId && playerBefore.current && endedTrackId !== playerBefore.current.id) return
    }
    if (
      !playbackHandoff.shouldAcceptNativeAction(state, {
        playRequest,
        trackId: playerBefore.current?.id,
        autonomousQueue: nativeAutonomousQueue,
        advancing: Boolean(nativeAdvanceTask),
        source: 'native'
      })
    )
      return
    if (nativeAutonomousQueue && ['next', 'previous', 'ended'].includes(state.action)) return
    // A system pause can carry the still-loaded native track while the UI has
    // already selected the next one for resolution. Honor it there too.
    const resolvingSelection = playerBefore.status === 'resolving' || entryPlayer.resolving
    if (state.id && state.id !== usePlayerStore.getState().current?.id && !(state.action === 'pause' && resolvingSelection)) return
    // Only system controls signal intent. A paused snapshot can also be a
    // source change, interruption, or our own pause before resolving an entry.
    if (state.action === 'pause') {
      if (entryPlayer.resolving) entryPlayer.pause()
      else {
        controlScope.invalidate()
        markExplicitPauseNow()
        if (playerBefore.status === 'resolving') {
          ++playRequest
          loadedTrackId = null
          initialPositionPending = false
          usePlayerStore.setState({status: 'paused'})
        }
      }
      return
    }
    if (state.action === 'favorite') {
      if (state.id && !isLocalTrackId(state.id)) window.dispatchEvent(new CustomEvent('bilimusic-favorite-toggle', {detail: state.id}))
      return
    }
    if (state.action === 'cyclemode') {
      // Widget mode button: cycle in-app and let the queue write-back repaint the native widget.
      usePlayerStore.getState().cyclePlaybackMode()
      return
    }
    if (state.action === 'resume') {
      const player = usePlayerStore.getState()
      if (!isAndroid || player.status === 'paused' || player.status === 'error') void player.toggle()
      return
    }
    if (state.action === 'next') {
      trackNativeAdvance(usePlayerStore.getState().next())
      return
    }
    if (state.action === 'previous') {
      trackNativeAdvance(usePlayerStore.getState().previous())
      return
    }
    if (state.action === 'ended') {
      trackNativeAdvance(usePlayerStore.getState().next(true))
      return
    }
    return
  }
  // Reject stale queue entries before the handoff retires the live session.
  const snapshot = state.track?.queueEntryId ? entryPlayer.prepareNativeSnapshot(state.track) : undefined
  if (state.track?.queueEntryId) {
    if (!snapshot || (snapshot.ready && state.id !== state.track.id)) return false
    const player = usePlayerStore.getState()
    if (player.status === 'resolving' && (!player.current || !isLoadedTrack(player.current.id)) && player.occurrences?.current !== state.track.queueEntryId) return false
  }
  if (!playbackHandoff.shouldAcceptNativeSnapshot(state, {playRequest})) return false
  const foreign = state.id && (state.id !== playerBefore.current?.id || (state.track?.queueEntryId && state.track.queueEntryId !== playerBefore.occurrences?.current) || (state.sessionId && nativeSession !== state.engineInstanceId + ':' + state.sessionId))
  if (state.id && pendingRoute?.id === state.id && pendingRoute.diagnostic && state.diagnosticId && pendingRoute.diagnostic !== state.diagnosticId && !state.awaitingHandoff && !state.recoveryAttempted) return false
  // Queue structure is authoritative even while the decoder has not taken over.
  if (nativeOutput && state.expandedEntries) applyNativeGroups(state.expandedEntries)
  if (waitingForNativeStart(state, Boolean(foreign))) {
    if (state.status === 'error') nativeError(state.error)
    else if (state.status === 'buffering' || state.status === 'paused') usePlayerStore.setState({status: state.status})
    return
  }
  if (opening && state.status === 'playing' && state.id !== pendingRoute?.id && state.id === playerBefore.current?.id && state.track) {
    opening = undefined
    syncPlaylistProgress(playerBefore, playerBefore, true)
  } else if (foreign && state.status === 'playing' && state.id !== pendingRoute?.id && state.track) opening = undefined
  playbackHandoff.completeAdvance()
  if (desktopOutput && state.playlistProgress && state.playlistProgress.session !== lastNativeState?.playlistProgress?.session) {
    const {key, id, bvid} = state.playlistProgress
    recordPlaylistProgress(key, id, bvid)
  }
  lastNativeState = state
  if (desktopOutput && state.shuffleState) usePlayerStore.setState({shuffleState: state.shuffleState})
  if (isDetachedServiceStopped(state)) {
    nativeAutonomousQueue = false
  } else if (state.capabilities !== undefined || state.autonomousQueue !== undefined) {
    nativeAutonomousQueue = state.capabilities?.autonomousQueue ?? state.autonomousQueue ?? nativeAutonomousQueue
  }
  const session = state.id && state.engineInstanceId && state.sessionId ? `${state.engineInstanceId}:${state.sessionId}` : undefined
  const newSession = session !== undefined && session !== nativeSession
  if (session) queueJournal?.observeNative(session)
  if (state.track?.queueEntryId) {
    const player = usePlayerStore.getState()
    if (!snapshot?.ready) {
      if (state.status === 'buffering') usePlayerStore.setState({status: 'buffering'})
      if (state.status === 'error') nativeError(state.error)
      if (state.status === 'paused') usePlayerStore.setState({status: 'paused'})
      return
    }
    const track = snapshot.apply()
    if (!track) return
    if (player.occurrences?.current !== state.track.queueEntryId || player.current?.id !== state.id) {
      ++queueIntent
      requestedStartAt = undefined
      recoveryAttempted = false
      initialPositionPending = state.status === 'buffering'
      usePlayerStore.setState({current: track, progressSeconds: state.position ?? 0, durationSeconds: track.durationSeconds})
    }
  }
  nativeLyricsScope = session && state.id ? {id: state.id, session} : undefined
  if (newSession) {
    controlScope.invalidate()
    nativeSession = session
    nativePositionObservedAt = undefined
  }
  if (state.floatingLyricsEnabled !== undefined) window.dispatchEvent(new CustomEvent('bilimusic-native-floating', {detail: state.floatingLyricsEnabled}))
  if (state.floatingLyricsStyleRevision && state.floatingLyricsStyleRevision > floatingStyleRevision) {
    floatingStyleRevision = state.floatingLyricsStyleRevision
    window.dispatchEvent(
      new CustomEvent('bilimusic-floating-style', {
        detail: {
          fontSize: state.floatingLyricsFontSize,
          locked: state.floatingLyricsLocked,
          language: state.floatingLyricsLanguage
        }
      })
    )
  }
  if (state.sleepDeadline !== undefined) {
    const sleep = usePlayerStore.getState().sleep
    const next = {deadline: state.sleepDeadline, duration: state.sleepDuration ?? 0, expired: Boolean(state.sleepExpired), afterTrack: state.sleepAfterTrack || undefined}
    if (sleep.deadline !== next.deadline || sleep.duration !== next.duration || sleep.expired !== next.expired || sleep.afterTrack !== next.afterTrack) usePlayerStore.setState({sleep: next})
  }
  if (nativeOutput && state.track?.resolveParts && state.track.source.cid <= 0 && state.status !== 'error') return
  if (nativeOutput && state.track && !usePlayerStore.getState().occurrences && state.id !== usePlayerStore.getState().current?.id) {
    const current = usePlayerStore.getState()
    if (current.current && (current.status !== 'resolving' || loadedTrackId === current.current.id) && current.queue.some(track => track.id === state.id)) {
      ++queueIntent
      controlScope.invalidate()
      recoveryAttempted = false
      if (state.status === 'buffering') beginSelection()
      const queued = current.queue.find(item => item.id === state.id)
      const local = isLocalTrack(queued)
      const track = queued && local ? queued : withTrackTitle({...state.track, ...(queued?.titleOverridden ? queued : {}), importedEntry: queued?.importedEntry, ...(isAndroid && queued ? {liked: queued.liked} : {})})
      requestedStartAt = undefined
      resetOutroState()
      initialPositionPending = state.status === 'buffering'
      // A same-version confirmation often repeats the row just projected by the page.
      // Compare only that row on track changes, never the queue on clock ticks.
      const unchanged = local || JSON.stringify(queued) === JSON.stringify(track)
      usePlayerStore.setState({current: track, queue: unchanged ? current.queue : current.queue.map(item => (item.id === track.id ? track : item)), progressSeconds: 0})
      const intro = applyIntroBound(0, track.id, state.duration || track.durationSeconds, true)
      if (intro > 0 && (state.position ?? 0) < intro - 0.5) void controlMobileAudio('seek', intro).catch(() => undefined)
      if (!local) window.dispatchEvent(new Event('bilimusic-data-changed'))
    }
  }
  if (!state.id) {
    const player = usePlayerStore.getState()
    if (isAndroid && state.stopped && player.current && loadedTrackId === player.current.id && !initialPositionPending && player.status !== 'error') {
      androidDetachedPosition = {request: playRequest, trackId: player.current.id, seconds: player.progressSeconds, observedAt: state.positionObservedAt || nativePositionObservedAt}
    }
    nativeFailureKey = undefined
    loadedTrackId = null
    if (player.status !== 'resolving') usePlayerStore.setState({status: 'paused'})
    return
  }
  const current = usePlayerStore.getState().current
  if (state.id !== current?.id) return
  if (isAndroid) nativePositionObservedAt = state.positionObservedAt
  if (state.diagnosticId && playbackTrace?.trace.operation !== state.diagnosticId && (!state.stopped || state.status === 'error')) {
    playbackTrace = {id: current.id, trace: startPlaybackDiagnosticTrace(trackDiagnosticDetails(current, usePlayerStore.getState().queueSource), state.diagnosticId), firstData: false}
  }
  if (pendingRoute?.id === current.id && pendingRoute.request === playRequest && (state.status === 'playing' || state.status === 'error')) {
    if (!desktopOutput) decideRoute(pendingRoute.url, state.status === 'playing')
    if (state.status === 'playing') confirmSelection()
    pendingRoute = undefined
  }
  if (state.status === 'playing') initialPositionPending = false
  if (state.status === 'paused' && usePlayerStore.getState().status === 'resolving') ++playRequest
  loadedTrackId = state.stopped ? null : state.id
  if (isAndroid && loadedTrackId) androidDetachedPosition = undefined
  if (!desktopOutput && state.status === 'error' && state.error && !state.recoveryAttempted && !document.hidden && recoverPlayback({code: state.errorCode, message: state.error})) return
  if (!state.stopped && state.status === 'paused' && usePlayerStore.getState().status !== 'paused' && !isLocalTrack(current)) {
    window.dispatchEvent(new Event('bilimusic-data-changed'))
  }
  if (!state.stopped && state.status === 'playing' && nativeHistorySession !== (session ?? state.id) && !isLocalTrack(current)) {
    nativeHistorySession = session ?? state.id
    window.dispatchEvent(new Event('bilimusic-recent-changed'))
  }
  let error: PlaybackIssue | null | undefined = null
  if (state.error) {
    const key = JSON.stringify([accountEpoch(), session, state.id, state.sourceRevision, state.errorCode, state.initialErrorCode, state.error])
    error = key === nativeFailureKey ? undefined : playbackIssue('audio-playback', state.error, '音频流加载失败，请重试', state.errorCode, state.initialErrorCode)
    nativeFailureKey = key
  } else nativeFailureKey = undefined
  const fallbackPosition = newSession ? 0 : undefined
  const position = state.position !== undefined && Number.isFinite(state.position) ? state.position : fallbackPosition
  const resolvedDuration = state.duration || usePlayerStore.getState().durationSeconds || current.durationSeconds
  if (position !== undefined && !state.stopped) recordPlayerProgress(currentNativeSession(state), position)
  usePlayerStore.setState({
    status: state.stopped && state.status === 'buffering' ? 'resolving' : state.status || 'paused',
    ...(position === undefined ? {} : {progressSeconds: position}),
    ...(state.duration ? {durationSeconds: state.duration} : {}),
    ...(error === undefined ? {} : {error})
  })
  if (position !== undefined && !state.stopped && state.status === 'playing' && !initialPositionPending) {
    maybeSkipTrackOutro(current.id, position, resolvedDuration, true)
  }
}
let nativeReady: Promise<void> | undefined
function ensureNativeReady(rebind = false) {
  if (!nativeOutput) return Promise.resolve()
  if (nativeReady && !rebind) return nativeReady
  const epoch = accountEpoch()
  const observe = () => (rebind ? restartIOSAudioObservation() : observeMobileAudio(onNativeState))
  const readiness = (desktopOutput ? Promise.all([observe(), queueReady()]) : queueJournal ? queueReady().then(observe) : observe())
    .then(async () => {
      const intent = playRequest
      const snapshot = await snapshotMobileAudio()
      if (nativeReady === readiness && accountEpoch() === epoch && intent === playRequest) {
        onNativeState(snapshot)
        await nativeExpansions.settled()
      }
      if (desktopOutput && nativeReady === readiness && accountEpoch() === epoch) desktopAttached = true
    })
    .catch(error => {
      if (nativeReady === readiness) nativeReady = undefined
      throw error
    })
  nativeReady = readiness
  return readiness
}

let failedObservationEpoch: number | undefined
function reportNativeObservationFailure(epoch: number) {
  if (epoch !== accountEpoch() || failedObservationEpoch === epoch) return
  failedObservationEpoch = epoch
  startPlaybackDiagnosticTrace({engine: audioDiagnosticEngine()}).emit('control', 'failed', {code: 'native_observation_failed'})
}

if (nativeOutput) {
  const epoch = accountEpoch()
  void ensureNativeReady().then(
    async () => {
      if (epoch !== accountEpoch()) return undefined
      try {
        await applyLoudnessSetting()
      } catch {
        if (epoch === accountEpoch()) startPlaybackDiagnosticTrace({engine: audioDiagnosticEngine()}).emit('control', 'failed', {code: 'native_loudness_unavailable'})
      }
      return undefined
    },
    () => reportNativeObservationFailure(epoch)
  )
}

async function refreshNativePlayback(epoch: number, rebind: boolean) {
  const refreshesSnapshot = !nativeReady || rebind
  await ensureNativeReady(rebind)
  if (!refreshesSnapshot) {
    const intent = playRequest
    const snapshot = await snapshotMobileAudio()
    if (epoch === accountEpoch() && intent === playRequest) {
      onNativeState(snapshot)
      await nativeExpansions.settled()
    }
  }
  const managed = entryPlayer.queue
  if (queueJournal && managed && epoch === accountEpoch() && !accountResetting) {
    const saved = await queueJournal.backgroundBindings(managed)
    if (saved && epoch === accountEpoch() && !accountResetting) entryPlayer.restoreNative(saved)
  }
  return epoch === accountEpoch() && !accountResetting
}

let reconciling = false
let rebinding = false
let rebindPending = false
let foregroundPending: number | undefined
async function reconcileMobilePlayback(rebind = false, foreground = false) {
  if (!nativeOutput) return
  if (foreground) foregroundPending = accountEpoch()
  if (rebind && !rebinding) rebindPending = true
  if (reconciling) return
  reconciling = true
  try {
    let epoch: number
    do {
      epoch = accountEpoch()
      rebinding = rebindPending
      rebindPending = false
      let applied = false
      try {
        applied = await refreshNativePlayback(epoch, rebinding).catch(error => {
          if (!isIOS || rebinding || epoch !== accountEpoch()) throw error
          rebinding = true
          rebindPending = false
          return refreshNativePlayback(epoch, true)
        })
      } catch {
        reportNativeObservationFailure(epoch)
      }
      if (applied) {
        failedObservationEpoch = undefined
        if (foregroundPending === epoch && !rebindPending && !document.hidden) {
          foregroundPending = undefined
          window.dispatchEvent(new Event('bilimusic-playback-reconciled'))
        }
      }
    } while (rebindPending || (foregroundPending === accountEpoch() && foregroundPending !== epoch))
  } finally {
    reconciling = false
    rebinding = false
  }
}
if (nativeOutput) {
  const resume = () => {
    if (desktopOutput || !document.hidden) void reconcileMobilePlayback(isIOS && iosListenerAge() > 2_000, true)
  }
  document.addEventListener('visibilitychange', resume)
  window.addEventListener('pageshow', resume)
  window.addEventListener('focus', resume)
}
let lastNativePollAt = 0
if (nativeOutput)
  window.setInterval(() => {
    if (!nativeOutput || document.hidden) return
    const state = usePlayerStore.getState()
    if (state.status === 'playing') {
      const position = playbackClock()
      if (Number.isFinite(position) && Math.abs(position - state.progressSeconds) > 0.08) usePlayerStore.setState({progressSeconds: position})
    }
    // Events may stop while the UI says paused/buffering too. Snapshot first;
    // repeated listener teardown can itself starve the channel of events.
    if (state.current && (state.status !== 'resolving' || loadedTrackId === state.current.id) && performance.now() - lastNativePollAt > 2_000) {
      lastNativePollAt = performance.now()
      void reconcileMobilePlayback()
    }
  }, 250)

const nativeQueueWriter: typeof syncAndroidQueue = desktopAvailable
  ? (tracks, mode, shuffled, threshold = 0, source) => {
      const model = playbackIndex.read(usePlayerStore.getState())
      const rows = new Map(model.entries.map(row => [row.track?.id, row]))
      const resolveBounds = (track: Track) => effectiveTrackBounds(getTrackTrim(track.id), track.durationSeconds)
      const mirror = tracks.map(t => {
        const row = rows.get(t.id)
        const bounds = resolveBounds(t)
        return {...t, bounds, checkpointBinding: row && {queueId: model.queueId, queueRevision: model.revision, queueEntryId: row.queueEntryId, bindingVersion: row.bindingVersion}}
      })
      return writeDesktopQueue(mirror, mode, shuffled, threshold, source ? {...source, resolveBounds} : undefined)
    }
  : isOHOS
    ? syncOHOSQueue
    : isIOS
      ? syncIOSQueue
      : syncAndroidQueue
function queueTrackOrigins(state: PlayerState, track: Track): VisibilityOrigin[] {
  if (state.queueOrigins?.[track.id]) return state.queueOrigins[track.id]
  if (useOfflinePlayback.getState().offline) {
    const parent = state.queueBase?.find(entry => isOfflineVideoRow(entry) && entry.source.bvid === track.source.bvid)
    if (parent) return state.queueOrigins?.[parent.id] ?? ['']
  }
  return ['']
}
const queueEntryOrder = (base: Track[]) => [...new Set(base.flatMap(track => [track.id, ...offlineEntries(track).map(part => part.id)]))]
const canQueueTrack = (track: Track) => !track.sourceExpired || useOfflinePlayback.getState().offline
function visibleQueueParts(track: Track, origins: PlayerState['queueOrigins'], rules: ReturnType<typeof useContentVisibility.getState>['rules']) {
  return offlineEntries(track).filter(part => canQueueTrack(part) && entryAllowed(part, origins?.[track.id] ?? [''], rules))
}
function projectQueue(base: Track[], origins: PlayerState['queueOrigins'], rules: ReturnType<typeof useContentVisibility.getState>['rules']) {
  return uniqueTracks(base.flatMap(track => visibleQueueParts(track, origins, rules)))
}

export function appendCreatorQueuePage(expected: {source: QueueSource; page: number; epoch: number}, tracks: Track[], total: number) {
  const state = usePlayerStore.getState()
  const source = state.queueSource
  if (accountResetting || accountEpoch() !== expected.epoch || source !== expected.source || (source.creatorPage ?? 1) !== expected.page) return false

  const base = state.queueBase ?? state.queue
  const known = new Set(base.map(track => track.source.bvid))
  const added = tracks.filter(track => {
    if (known.has(track.source.bvid)) return false
    known.add(track.source.bvid)
    return true
  })
  const queueBase = added.length ? [...base, ...added] : base
  const queueOrigins = added.length ? {...state.queueOrigins, ...Object.fromEntries(added.map(track => [track.id, listVisibilityOrigins(track, source)]))} : state.queueOrigins
  const queue = added.length ? projectQueue(queueBase, queueOrigins, useContentVisibility.getState().rules) : state.queue
  usePlayerStore.setState({
    queueBase,
    queueOrigins,
    queue,
    queueSource: {...source, creatorPage: expected.page + 1, creatorTotal: tracks.length ? total : known.size}
  })
  return true
}

async function syncNativeQueue() {
  const scope = accountEpoch()
  if (nativeExpansions.restoring) await nativeExpansions.settled()
  if (scope !== accountEpoch() || accountResetting) throw new Error('账号已更新')
  const state = usePlayerStore.getState()
  const {queue: tracks, repeatMode: mode, shuffled, resumeThresholdSeconds: threshold, queueSource: source} = state
  if ((desktopOutput || state.occurrences) && queueJournal) {
    const epoch = accountEpoch()
    flushPlayerSnapshot()
    await queueJournal.settled()
    if (epoch !== accountEpoch() || accountResetting || usePlayerStore.getState().occurrences?.queueId !== state.occurrences?.queueId || usePlayerStore.getState().occurrences?.revision !== state.occurrences?.revision || usePlayerStore.getState().occurrences?.current !== state.occurrences?.current)
      throw new Error('队列或账号已更新')
  }
  const base = state.queueBase ?? tracks
  if (!state.occurrences && tracks.length && base.length === tracks.length && tracks.every((track, index) => isLocalTrack(track) && track.id === base[index].id)) {
    return nativeQueueWriter(tracks, mode, shuffled, threshold, {...source, shuffleState: state.shuffleState, kind: 'playlist', title: source?.title ?? '', entryOrder: undefined, entryOrigins: undefined, playNextEntries: state.playNextEntries, offlineOnly: useOfflinePlayback.getState().offline})
  }
  const entryOrigins = {...state.queueOrigins}
  for (const track of base)
    for (const part of offlineEntries(track)) {
      entryOrigins[part.id] ??= entryOrigins[track.id] ?? ['']
    }
  return nativeQueueWriter(tracks, mode, shuffled, threshold, {
    ...source,
    shuffleState: state.shuffleState,
    kind: source?.kind ?? 'video',
    title: source?.title ?? '',
    occurrences: state.occurrences,
    entryOrigins,
    playNextEntries: state.playNextEntries,
    entryOrder: queueEntryOrder(base),
    offlineOnly: useOfflinePlayback.getState().offline
  })
}
function reorderVisibleBase(state: PlayerState, queue: Track[]) {
  const base = state.queueBase ?? state.queue
  const owners = new Map<string, Track>()
  const rules = useContentVisibility.getState().rules
  // Offline parts can come from a single unresolved base row. Its first
  // occurrence determines its position in the projection, and its original
  // row must remain available for a later online expansion.
  for (const track of base) {
    for (const part of visibleQueueParts(track, state.queueOrigins, rules)) {
      if (!owners.has(part.id)) owners.set(part.id, track)
    }
  }
  const ordered = new Set(
    queue.flatMap(track => {
      const owner = owners.get(track.id)
      return owner ? [owner] : []
    })
  )
  const visibleSlots = ordered.values()
  return base.map(track => (ordered.has(track) ? visibleSlots.next().value! : track))
}
function reprojectVisibility(offlineChanged = false) {
  const state = usePlayerStore.getState(),
    rules = useContentVisibility.getState().rules
  if (state.occurrences) {
    entryPlayer.filter(track => visibleQueueParts(track, state.queueOrigins, rules).length > 0)
    return
  }
  const base = state.queueBase ?? state.queue
  const projected = projectQueue(base, state.queueOrigins, rules)
  const next = useOfflinePlayback.getState().offline && state.current && state.playNextEntries?.length ? state.playNextEntries.flatMap(entry => projected.filter(track => track.id === entry.id)) : []
  const queue = next.length && projected.some(track => track.id === state.current?.id) ? insertAfterTrack(projected, state.current?.id, next) : projected
  if (offlineChanged || queue.length !== state.queue.length || queue.some((track, i) => track.id !== state.queue[i]?.id)) usePlayerStore.setState({queue})
}
useOfflinePlayback.subscribe((state, previous) => {
  if (state.offline !== previous.offline) {
    if (state.offline && entryPlayer.resolving) entryPlayer.pause()
    entryPlayer.schedule()
  }
  if (state.offline !== previous.offline || state.library !== previous.library) reprojectVisibility(state.offline !== previous.offline)
})
useContentVisibility.subscribe((state, previous) => {
  if (state.rules !== previous.rules && state.session) reprojectVisibility()
})
if (desktopAvailable) {
  useTrackTrim.subscribe((state, previous) => {
    if (!desktopOutput || state.entries === previous.entries) return
    mirrorQueue()
  })
}
if (nativeOutput)
  usePlayerStore.subscribe((state, previous) => {
    if (!nativeOutput) return
    const track = state.current
    // The queue mirrors favorites for both the current and upcoming tracks. A track
    // removed from the visible queue can still be playing.
    if (isAndroid && track && track.id === previous.current?.id && track.liked !== previous.current.liked && !state.queue.some(item => item.id === track.id)) {
      const session = nativeLyricPlaybackSession(track.id)
      if (session) void controlMobileAudio('liked', track.liked ? 1 : 0, undefined, {id: track.id, session}).catch(() => undefined)
    }
    if (
      desktopOutput &&
      track &&
      track.id === previous.current?.id &&
      (track.title !== previous.current.title || track.displayTitle !== previous.current.displayTitle || track.artist !== previous.current.artist || track.album !== previous.current.album || track.coverUrl !== previous.current.coverUrl || track.titleOverridden !== previous.current.titleOverridden)
    ) {
      void audioCommand({
        action: 'metadata',
        id: track.id,
        title: track.title,
        displayTitle: track.displayTitle,
        artist: track.artist,
        album: track.album,
        coverUrl: track.coverUrl,
        titleOverridden: track.titleOverridden,
        importedSourceMetadata: track.importedSourceMetadata
      }).catch(() => undefined)
    }
    if (
      state.occurrences?.current !== previous.occurrences?.current ||
      state.occurrences?.revision !== previous.occurrences?.revision ||
      state.queue !== previous.queue ||
      state.repeatMode !== previous.repeatMode ||
      state.shuffled !== previous.shuffled ||
      state.resumeThresholdSeconds !== previous.resumeThresholdSeconds ||
      state.queueSource !== previous.queueSource ||
      state.playNextEntries !== previous.playNextEntries
    ) {
      mirrorQueue()
    }
  })

// A recreated WebView must mirror its restored/adopted queue even before the
// user edits it. Read the native snapshot first to retain background advances.
if (nativeOutput && !desktopOutput) {
  mirrorQueue()
}

// Start once per app launch, after the system player reports its existing session.
export const launchPlaybackPreference = 'bilimusic-play-on-launch'
let launchPlaybackChecked = false
export async function startPlaybackOnLaunch() {
  if (!inDesktopShell || launchPlaybackChecked) return
  launchPlaybackChecked = true
  if (localStorage.getItem(launchPlaybackPreference) !== 'true') return
  const epoch = accountEpoch(),
    request = playRequest,
    intent = queueIntent
  if ((isIOS || desktopAvailable) && !(await firstHostDocument())) return
  await Promise.all([queueReady(), ensureVisibility(), ensureNativeReady(), waitForOfflineLibrary()])
  if (epoch !== accountEpoch() || request !== playRequest || intent !== queueIntent || accountResetting) return
  const state = usePlayerStore.getState()
  if (desktopOutput && lastNativeState?.sessionId && !lastNativeState.stopped) return
  if (!state.current || state.status !== 'paused' || state.sleep.expired || state.sleep.deadline || state.sleep.afterTrack) return
  const queue = state.queueBase ?? state.queue
  const currentId = state.current.id
  if (state.occurrences) {
    if (state.occurrences.entries.find(r => r.queueEntryId === state.occurrences?.current)?.track?.id !== currentId) return
    await state.play(state.current, undefined, false, state.progressSeconds, true)
    return
  }
  if (loadedTrackId === currentId) await ensurePlaying(false)
  else if (queue.some(track => track.id === currentId)) {
    await state.playFromList(queue, currentId, state.queueSource)
  } else if (!queue.length) {
    await state.play(state.current, undefined, false, undefined, true)
  }
}

// Resolve first; leave the current audio playing if a new quality is unavailable.
export async function reloadCurrentAudioSource() {
  displaceCandidate()
  const switchRequest = ++sourceSwitchRequest
  pendingDesktopUpgrade = undefined
  let candidateUrl: string | undefined
  const track = usePlayerStore.getState().current
  if (!track || isLocalTrack(track) || loadedTrackId !== track.id) return
  const request = playRequest,
    seekRevision = desktopSeekRevision
  const valid = () => request === playRequest && seekRevision === desktopSeekRevision && switchRequest === sourceSwitchRequest && usePlayerStore.getState().current?.id === track.id
  const trace = startPlaybackDiagnosticTrace(trackDiagnosticDetails(track, usePlayerStore.getState().queueSource))
  trace.emit('quality-switch', 'started')
  try {
    const loudness = playbackLoudness()
    const plan = await getTrackPlaybackPlan(track, true, true, useOfflinePlayback.getState().offline, loudness)
    candidateUrl = plan.url
    const {gain, options} = await refreshPlanGain(track.id, plan.loudnessGainDb, loudness, valid)
    trace.update({source: plan.source, codec: plan.codec, requestedQuality: plan.requestedQuality, actualQuality: plan.actualQuality})
    if (!valid()) {
      decideRoute(candidateUrl, false)
      trace.emit('quality-switch', 'cancelled')
      return
    }
    if (nativeOutput) {
      const state = usePlayerStore.getState()
      await playMobileAudio(track, plan.url, playbackClock(), effectiveVolume(state), state.status === 'playing' || state.status === 'buffering', loadedCollectionRef, state.rate, true, undefined, undefined, gain, undefined, undefined, plan.source)
    } else {
      await switchDesktopSource(plan.url, valid, gain, options)
    }
    if (!desktopOutput) decideRoute(plan.url, valid())
    trace.emit('quality-switch', valid() ? 'succeeded' : 'cancelled')
  } catch (error) {
    decideRoute(candidateUrl, false)
    const issue = playbackIssue('audio-source', error, '')
    trace.emit('quality-switch', valid() ? 'failed' : 'cancelled', {code: issue.code})
    throw error
  }
}

function maybeUpgradeDesktop() {
  const pending = pendingDesktopUpgrade
  if (!pending || !audio || usePlayerStore.getState().status !== 'playing' || audio.currentTime < pending.startAt) return
  pendingDesktopUpgrade = undefined
  const seekRevision = desktopSeekRevision
  const valid = () => pending.request === playRequest && pending.qualityIntent === sourceSwitchRequest && seekRevision === desktopSeekRevision
  if (valid()) void switchDesktopSource(pending.url, valid).catch(() => undefined)
}

async function switchDesktopSource(url: string, valid: () => boolean, gainDb?: number, context?: ReturnType<typeof playbackLoudness>) {
  const slot = claimCandidate('quality')!
  try {
    await adoptDesktopSource(url, () => slot.current() && valid(), gainDb, context)
  } finally {
    slot.release()
  }
}

async function adoptDesktopSource(url: string, valid: () => boolean, gainDb?: number, context?: ReturnType<typeof playbackLoudness>) {
  const candidate = await prepareAudioSource(url, playbackClock, valid, usePlayerStore.getState().rate)
  try {
    if (!valid()) return
    const shouldPlay = () => ['playing', 'buffering'].includes(usePlayerStore.getState().status)
    const deadline = performance.now() + 5000
    do {
      candidate.playbackRate = usePlayerStore.getState().rate
      if (shouldPlay() && candidate.paused) await candidate.play()
      if (!valid()) return
      await alignAudioSource(candidate, playbackClock, valid, deadline)
      if (!valid()) return
      if (!shouldPlay()) candidate.pause()
    } while (shouldPlay() && candidate.paused && performance.now() < deadline)
    if (shouldPlay() && candidate.paused) throw new Error('新音源暂时无法播放，已保留原音质')
    const previous = audio
    bindAudioEvents(candidate)
    audio = candidate
    previous?.pause()
    previous?.removeAttribute('src')
    previous?.load()
    if (context?.revision === playbackLoudness().revision) trackGainDb = safeGainDb(gainDb)
    applyDesktopOutput(desktopGain.active())
    candidate.muted = false
    usePlayerStore.setState({status: candidate.paused ? 'paused' : 'playing', progressSeconds: candidate.currentTime, error: null})
  } finally {
    if (audio !== candidate) {
      candidate.pause()
      candidate.removeAttribute('src')
      candidate.load()
    }
  }
}

export async function prepareForApplicationUpdate() {
  flushPosition()
  flushPlayerSnapshot()
  await positionWrite.catch(() => undefined)
}
