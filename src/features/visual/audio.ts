export const AUDIO_BAND_COUNT = 16
export const AUDIO_ANALYSIS_WARMUP_MS = 1500
export const AUDIO_ANALYSIS_RETRY_MS = 4000

export type AudioFeatureSource = 'analysis' | 'time'

export type AudioFeatureSnapshot = {
  readonly bands: Float32Array
  readonly energy: number
  readonly peak: number
  readonly source: AudioFeatureSource
  readonly positionMs: number
  readonly playing: boolean
  readonly rate: number
}

export type AudioFeatureRequest = {
  readonly visible: boolean
  readonly playing: boolean
  readonly positionMs: number
  readonly rate?: number
  readonly needsBands?: boolean
  readonly needsEnergy?: boolean
  readonly needsPeak?: boolean
  readonly allowAnalysis?: boolean
}

export type AudioFeatureSample = {
  readonly bands: Float32Array | readonly number[]
  readonly energy: number
  readonly peak: number
}

export type AudioFeatureTap = {
  sample(nowMs: number): AudioFeatureSample | null | undefined
  close(): void
}

export type AudioFeatureProvider = {
  readonly id: string
  readonly taintCheck?: boolean
  open(element: HTMLMediaElement | null, bandCount: number): AudioFeatureTap | null
}

export type AudioFeatureHubStats = {
  readonly consumers: number
  readonly analysisActive: boolean
  readonly tapsOpened: number
  readonly tapsClosed: number
  readonly frames: number
  readonly analysisFrames: number
  readonly timeFrames: number
  readonly lastSource: AudioFeatureSource
  readonly lastError?: string
}

export type AudioFeatureConsumer = {
  readonly sample: (request: AudioFeatureRequest, nowMs?: number, frameKey?: string | number) => AudioFeatureSnapshot
  readonly dispose: () => void
  readonly disposed: boolean
}

type ConsumerState = {
  readonly id: number
  active: boolean
  visible: boolean
  allowsAnalysis: boolean
  disposed: boolean
}

type CaptureGraph = {
  readonly context: AudioContext
  readonly source: MediaStreamAudioSourceNode
  readonly analyser: AnalyserNode
  readonly frequency: Uint8Array<ArrayBuffer>
  readonly time: Uint8Array<ArrayBuffer>
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

function finiteRate(rate: number | undefined): number {
  if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) return rate
  return 1
}

function safePosition(positionMs: number): number {
  if (!Number.isFinite(positionMs)) return 0
  return Math.max(0, positionMs)
}

function nowMsOf(nowMs: number | undefined, fallback: () => number): number {
  if (typeof nowMs === 'number' && Number.isFinite(nowMs)) return nowMs
  return fallback()
}

/** Deterministic media-time fallback used when analysis is unavailable. */
export function timeAudioFeatures(positionMs: number, playing: boolean, rate = 1, bandCount = AUDIO_BAND_COUNT): AudioFeatureSnapshot {
  const count = Math.max(1, Math.floor(bandCount))
  const position = safePosition(positionMs)
  const safeRate = finiteRate(rate)
  const elapsed = (position / 1000) * safeRate
  let envelope = 0.35
  if (playing) envelope = 1
  const bands = new Float32Array(count)
  let max = 0
  let sum = 0
  for (let index = 0; index < count; index++) {
    const wave = 0.5 + 0.5 * Math.sin(elapsed * (0.9 + index * 0.37) + index * 1.3)
    const swell = 0.55 + 0.25 * Math.sin(elapsed * 0.35 + index * 0.41)
    const value = clamp01(wave * swell * envelope)
    bands[index] = value
    if (value > max) max = value
    sum += value
  }
  const average = sum / count
  const energy = clamp01(average * (0.9 + 0.1 * Math.sin(elapsed * 1.7)))
  const peak = clamp01(max * (0.8 + 0.2 * Math.sin(elapsed * 2.3)))
  return Object.freeze({
    bands,
    energy,
    peak,
    source: 'time' as const,
    positionMs: position,
    playing,
    rate: safeRate
  })
}

export function audioInputValues(snapshot: AudioFeatureSnapshot | null | undefined): {readonly 'audio.bands': number; readonly 'audio.energy': number; readonly 'audio.peak': number} {
  if (!snapshot) return Object.freeze({'audio.bands': 0, 'audio.energy': 0, 'audio.peak': 0})
  let sum = 0
  for (let index = 0; index < snapshot.bands.length; index++) sum += snapshot.bands[index]
  let average = 0
  if (snapshot.bands.length) average = clamp01(sum / snapshot.bands.length)
  return Object.freeze({'audio.bands': average, 'audio.energy': clamp01(snapshot.energy), 'audio.peak': clamp01(snapshot.peak)})
}

function audioContextConstructor(): (new () => AudioContext) | undefined {
  if (typeof globalThis === 'undefined') return undefined
  const scope = globalThis as unknown as {AudioContext?: new () => AudioContext; webkitAudioContext?: new () => AudioContext}
  if (scope.AudioContext) return scope.AudioContext
  return scope.webkitAudioContext
}

function captureStreamOf(element: HTMLMediaElement | null): MediaStream | null {
  if (!element) return null
  const source = element as unknown as {captureStream?: () => MediaStream}
  if (typeof source.captureStream !== 'function') return null
  try {
    return source.captureStream()
  } catch {
    return null
  }
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    try {
      track.stop()
    } catch {
      // Capture tracks may already be stopped.
    }
  }
}

function disconnectCaptureGraph(graph: CaptureGraph): void {
  try {
    graph.source.disconnect()
    graph.analyser.disconnect()
  } catch {
    // A closed context may already drop graph links.
  }
}

function openCaptureGraph(stream: MediaStream, AudioContextCtor: new () => AudioContext): CaptureGraph | null {
  let context: AudioContext | undefined
  let source: MediaStreamAudioSourceNode | undefined
  let analyser: AnalyserNode | undefined
  try {
    context = new AudioContextCtor()
    if (context.state === 'suspended' && typeof context.resume === 'function') void context.resume().catch(() => undefined)
    source = context.createMediaStreamSource(stream)
    analyser = context.createAnalyser()
    analyser.fftSize = 256
    analyser.smoothingTimeConstant = 0.35
    // Analysis only. Do not connect to context.destination or replace the playback output.
    source.connect(analyser)
    const bins = Math.max(1, analyser.frequencyBinCount)
    const frequency = new Uint8Array(new ArrayBuffer(bins))
    const time = new Uint8Array(new ArrayBuffer(Math.max(1, analyser.fftSize)))
    return {context, source, analyser, frequency, time}
  } catch {
    try {
      source?.disconnect()
      analyser?.disconnect()
    } catch {
      // Ignore partial graph teardown.
    }
    if (context) void context.close().catch(() => undefined)
    return null
  }
}

function sampleEnergy(time: Uint8Array<ArrayBuffer>): {readonly energy: number; readonly peak: number} {
  let sum = 0
  let peak = 0
  for (let index = 0; index < time.length; index++) {
    const centered = (time[index] - 128) / 128
    const magnitude = Math.abs(centered)
    sum += centered * centered
    if (magnitude > peak) peak = magnitude
  }
  return {energy: clamp01(Math.sqrt(sum / time.length)), peak: clamp01(peak)}
}

function sampleBands(frequency: Uint8Array<ArrayBuffer>, bands: Float32Array): void {
  const binCount = frequency.length
  for (let index = 0; index < bands.length; index++) {
    const start = Math.min(binCount - 1, Math.floor((index / bands.length) * binCount))
    const end = Math.max(start + 1, Math.min(binCount, Math.floor(((index + 1) / bands.length) * binCount)))
    let total = 0
    for (let bin = start; bin < end; bin++) total += frequency[bin]
    bands[index] = clamp01(total / (end - start) / 255)
  }
}

/** Browser capture adapter. It never routes the playback element and never connects to an output destination. */
export function createCaptureAudioTap(element: HTMLMediaElement | null, bandCount: number): AudioFeatureTap | null {
  const AudioContextCtor = audioContextConstructor()
  if (!AudioContextCtor) return null
  const stream = captureStreamOf(element)
  if (!stream) return null
  if (!stream.getAudioTracks().length) {
    stopTracks(stream)
    return null
  }
  const graph = openCaptureGraph(stream, AudioContextCtor)
  if (!graph) {
    stopTracks(stream)
    return null
  }
  let closed = false
  const bands = new Float32Array(Math.max(1, Math.floor(bandCount)))
  return {
    sample() {
      if (closed) return null
      try {
        graph.analyser.getByteFrequencyData(graph.frequency)
        graph.analyser.getByteTimeDomainData(graph.time)
      } catch {
        return null
      }
      const levels = sampleEnergy(graph.time)
      sampleBands(graph.frequency, bands)
      return {bands, energy: levels.energy, peak: levels.peak}
    },
    close() {
      if (closed) return
      closed = true
      disconnectCaptureGraph(graph)
      stopTracks(stream)
      void graph.context.close().catch(() => undefined)
    }
  }
}

const defaultProvider: AudioFeatureProvider = {
  id: 'media-capture',
  open(element, bandCount) {
    return createCaptureAudioTap(element, bandCount)
  }
}

function snapshotFromRaw(raw: AudioFeatureSample, positionMs: number, playing: boolean, rate: number): AudioFeatureSnapshot {
  const bands = new Float32Array(Math.max(1, raw.bands.length))
  for (let index = 0; index < bands.length; index++) bands[index] = clamp01(Number(raw.bands[index]))
  return Object.freeze({
    bands,
    energy: clamp01(raw.energy),
    peak: clamp01(raw.peak),
    source: 'analysis' as const,
    positionMs,
    playing,
    rate
  })
}

function elementSourceKey(element: HTMLMediaElement | null): string {
  if (!element) return ''
  const source = element as unknown as {currentSrc?: string; src?: string}
  if (typeof source.src === 'string' && source.src) return source.src
  if (typeof source.currentSrc === 'string') return source.currentSrc
  return ''
}

type NormalizedRequest = {
  readonly positionMs: number
  readonly playing: boolean
  readonly rate: number
  readonly visible: boolean
  readonly needed: boolean
  readonly allowsAnalysis: boolean
}

function normalizeRequest(request: AudioFeatureRequest): NormalizedRequest {
  return {
    positionMs: safePosition(request.positionMs),
    playing: Boolean(request.playing),
    rate: finiteRate(request.rate),
    visible: Boolean(request.visible),
    needed: Boolean(request.needsBands || request.needsEnergy || request.needsPeak),
    allowsAnalysis: Boolean(request.allowAnalysis)
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export class AudioFeatureHub {
  private readonly bandCount: number
  private readonly now: () => number
  private readonly consumers = new Map<number, ConsumerState>()
  private nextConsumer = 1
  private element: HTMLMediaElement | null = null
  private provider: AudioFeatureProvider = defaultProvider
  private tap: AudioFeatureTap | null = null
  private tapOwner: HTMLMediaElement | null = null
  private tapDisabledFor: HTMLMediaElement | null | undefined
  private sourceKey = ''
  private generation = 0
  private tapStartedAt = 0
  private tapSawSignal = false
  private tapRetryAfter = Number.NEGATIVE_INFINITY
  private silentRetries = 0
  private lastError: string | undefined
  private countTapsOpened = 0
  private countTapsClosed = 0
  private countFrames = 0
  private countAnalysisFrames = 0
  private countTimeFrames = 0
  private lastSource: AudioFeatureSource = 'time'
  private cachedKey = ''
  private cachedSnapshot: AudioFeatureSnapshot | undefined

  constructor(options: {readonly bandCount?: number; readonly now?: () => number; readonly provider?: AudioFeatureProvider} = {}) {
    this.bandCount = Math.max(1, Math.floor(options.bandCount ?? AUDIO_BAND_COUNT))
    if (options.now) this.now = options.now
    else {
      this.now = () => {
        if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now()
        return Date.now()
      }
    }
    if (options.provider) this.provider = options.provider
  }

  get playbackElement(): HTMLMediaElement | null {
    return this.element
  }

  setPlaybackElement(element: HTMLMediaElement | null): void {
    if (element === this.element) {
      this.syncElementSource()
      return
    }
    this.closeTap()
    this.clearFrameCache()
    this.generation++
    this.element = element
    this.sourceKey = elementSourceKey(element)
    this.tapDisabledFor = undefined
    this.resetSilenceRetry()
  }

  setProvider(provider: AudioFeatureProvider | null): void {
    this.closeTap()
    this.clearFrameCache()
    this.generation++
    if (provider) this.provider = provider
    else this.provider = defaultProvider
    this.tapDisabledFor = undefined
    this.resetSilenceRetry()
  }

  createConsumer(): AudioFeatureConsumer {
    const id = this.nextConsumer++
    const state: ConsumerState = {id, active: false, visible: false, allowsAnalysis: false, disposed: false}
    this.consumers.set(id, state)
    return {
      sample: (request, nowMs, frameKey) => this.sampleFor(state, request, nowMs, frameKey),
      dispose: () => {
        if (state.disposed) return
        state.disposed = true
        state.active = false
        state.visible = false
        state.allowsAnalysis = false
        this.consumers.delete(id)
        if (!this.anyAnalysisConsumer()) {
          this.closeTap()
          this.clearFrameCache()
        }
      },
      get disposed() {
        return state.disposed
      }
    }
  }

  sample(request: AudioFeatureRequest, nowMs?: number, frameKey?: string | number): AudioFeatureSnapshot {
    const state: ConsumerState = {id: 0, active: false, visible: false, allowsAnalysis: false, disposed: false}
    return this.sampleFor(state, request, nowMs, frameKey)
  }

  private clearFrameCache(): void {
    this.cachedKey = ''
    this.cachedSnapshot = undefined
  }

  private resetSilenceRetry(): void {
    this.tapRetryAfter = Number.NEGATIVE_INFINITY
    this.silentRetries = 0
  }

  private syncElementSource(): void {
    const next = elementSourceKey(this.element)
    if (next === this.sourceKey) return
    this.sourceKey = next
    this.generation++
    this.closeTap()
    this.clearFrameCache()
    this.tapDisabledFor = undefined
    this.resetSilenceRetry()
  }

  private frameKey(request: NormalizedRequest, state: ConsumerState, nowMs: number, externalKey?: string | number): string {
    const visible = state.visible ? 1 : 0
    const active = state.active ? 1 : 0
    const analysis = state.allowsAnalysis ? 1 : 0
    const playing = request.playing ? 1 : 0
    const position = Math.round(request.positionMs * 1000)
    const rate = Math.round(request.rate * 1000)
    const hasStringKey = typeof externalKey === 'string' && externalKey.length > 0
    const hasNumberKey = typeof externalKey === 'number' && Number.isFinite(externalKey)
    const frame = hasStringKey || hasNumberKey ? `k:${externalKey}` : `t:${nowMs}`
    return `${this.generation}:${frame}:${visible}:${active}:${analysis}:${playing}:${position}:${rate}`
  }

  private applyRequestState(state: ConsumerState, request: NormalizedRequest): void {
    state.visible = request.visible
    state.allowsAnalysis = request.allowsAnalysis && request.playing
    state.active = request.visible && request.needed
  }

  private snapshotForRequest(request: NormalizedRequest, state: ConsumerState, nowMs: number): AudioFeatureSnapshot {
    const analysis = this.sampleAnalysis(state, request, nowMs)
    if (analysis) {
      this.countAnalysisFrames++
      return analysis
    }
    this.countTimeFrames++
    this.lastSource = 'time'
    return timeAudioFeatures(request.positionMs, request.playing, request.rate, this.bandCount)
  }

  private sampleFor(state: ConsumerState, apiRequest: AudioFeatureRequest, nowMs?: number, externalKey?: string | number): AudioFeatureSnapshot {
    const request = normalizeRequest(apiRequest)
    if (state.disposed) return timeAudioFeatures(request.positionMs, request.playing, request.rate, this.bandCount)
    this.syncElementSource()
    const nowMsSafe = nowMsOf(nowMs, this.now)
    this.applyRequestState(state, request)
    if (!state.active) {
      if (!this.anyAnalysisConsumer()) {
        this.closeTap()
        this.clearFrameCache()
      }
      this.lastSource = 'time'
      return timeAudioFeatures(request.positionMs, request.playing, request.rate, this.bandCount)
    }
    const key = this.frameKey(request, state, nowMsSafe, externalKey)
    if (this.cachedSnapshot && this.cachedKey === key) return this.cachedSnapshot
    this.countFrames++
    const snapshot = this.snapshotForRequest(request, state, nowMsSafe)
    this.cachedKey = key
    this.cachedSnapshot = snapshot
    return snapshot
  }

  private ensureTap(nowMs: number): void {
    if (this.tap) return
    if (this.tapDisabledFor === this.element) return
    if (nowMs < this.tapRetryAfter) return
    try {
      const tap = this.provider.open(this.element, this.bandCount)
      if (!tap) {
        this.tapDisabledFor = this.element
        return
      }
      this.tap = tap
      this.tapOwner = this.element
      this.tapStartedAt = nowMs
      this.tapSawSignal = false
      this.countTapsOpened++
    } catch (error) {
      this.lastError = errorMessage(error)
      this.tapDisabledFor = this.element
    }
  }

  private disableTap(): void {
    this.closeTap()
    this.tapDisabledFor = this.element
  }

  private suspendTapForSilence(nowMs: number): void {
    this.closeTap()
    const backoff = AUDIO_ANALYSIS_RETRY_MS * Math.pow(2, Math.min(this.silentRetries, 3))
    this.silentRetries++
    this.tapRetryAfter = nowMs + backoff
  }

  private readTapSample(request: NormalizedRequest, nowMs: number): AudioFeatureSnapshot | null {
    const tap = this.tap
    if (!tap) return null
    if (this.element !== this.tapOwner) {
      this.closeTap()
      return null
    }
    let raw: AudioFeatureSample | null | undefined
    try {
      raw = tap.sample(nowMs)
    } catch (error) {
      this.lastError = errorMessage(error)
      raw = null
    }
    // Async providers (such as desktop core-audio metering) may warm up before their
    // first IPC sample arrives; keep the tap alive and use time fallback for this frame.
    if (raw === undefined) return null
    if (!raw) {
      this.disableTap()
      return null
    }
    if (raw.energy > 0.002 || raw.peak > 0.002) {
      this.tapSawSignal = true
      this.resetSilenceRetry()
    } else if (this.provider.taintCheck !== false && !this.tapSawSignal && nowMs - this.tapStartedAt > AUDIO_ANALYSIS_WARMUP_MS) {
      // Cross-origin or tainted capture (or a quiet intro) can yield silence.
      // Fall back to time features and retry later instead of permanently blacklisting the track.
      this.suspendTapForSilence(nowMs)
      return null
    }
    this.lastSource = 'analysis'
    return snapshotFromRaw(raw, request.positionMs, request.playing, request.rate)
  }

  private sampleAnalysis(state: ConsumerState, request: NormalizedRequest, nowMs: number): AudioFeatureSnapshot | null {
    if (!state.visible || !state.allowsAnalysis) {
      if (!this.anyAnalysisConsumer()) this.closeTap()
      return null
    }
    this.ensureTap(nowMs)
    return this.readTapSample(request, nowMs)
  }

  private anyAnalysisConsumer(): boolean {
    for (const consumer of this.consumers.values()) {
      if (consumer.disposed) continue
      if (consumer.active && consumer.visible && consumer.allowsAnalysis) return true
    }
    return false
  }

  closeTap(): void {
    if (!this.tap) return
    const tap = this.tap
    this.tap = null
    this.tapOwner = null
    this.tapSawSignal = false
    this.countTapsClosed++
    try {
      tap.close()
    } catch {
      // Releasing a broken context must not break stage cleanup.
    }
  }

  reset(): void {
    this.closeTap()
    this.clearFrameCache()
    this.generation++
    this.consumers.clear()
    this.tapDisabledFor = undefined
    this.resetSilenceRetry()
    this.lastError = undefined
    this.sourceKey = elementSourceKey(this.element)
  }

  stats(): AudioFeatureHubStats {
    const result: {
      consumers: number
      analysisActive: boolean
      tapsOpened: number
      tapsClosed: number
      frames: number
      analysisFrames: number
      timeFrames: number
      lastSource: AudioFeatureSource
      lastError?: string
    } = {
      consumers: this.consumers.size,
      analysisActive: Boolean(this.tap),
      tapsOpened: this.countTapsOpened,
      tapsClosed: this.countTapsClosed,
      frames: this.countFrames,
      analysisFrames: this.countAnalysisFrames,
      timeFrames: this.countTimeFrames,
      lastSource: this.lastSource
    }
    if (this.lastError) result.lastError = this.lastError
    return Object.freeze(result)
  }
}

const sharedAudioFeatures = new AudioFeatureHub()

export function getSharedAudioFeatures(): AudioFeatureHub {
  return sharedAudioFeatures
}

export function registerPlaybackAudioElement(element: HTMLMediaElement | null): void {
  sharedAudioFeatures.setPlaybackElement(element)
}

export function registerAudioFeatureProvider(provider: AudioFeatureProvider | null): void {
  sharedAudioFeatures.setProvider(provider)
}
