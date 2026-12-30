import {documentSession} from '../../shared/documentSession'
import {audioCommand, desktopAvailable, desktopOutput, desktopSession} from '../player/desktopOutput'
import {floatingPublisher} from './floatingTransport'
import {playingChapter, subscribePlayingChapter} from '../chapters/playingChapter'
import {invoke} from '@tauri-apps/api/core'
import {listen} from '../../shared/documentEvents'
import {lyricDisplayText} from '../../domain/lyricDisplay'
import {storedLyricLines, systemLrc, lyricAt} from '../../domain/lyricTimeline'
import {parseLrc} from '../../domain/lrc'
import {lyricsWereCleared, type LyricLine, type StoredLyrics} from '../../domain/lyrics'
import {accountEpoch} from '../../services/accountScope'
import {getStoredLyrics, enrichStoredLyricLines, inDesktopShell} from '../../services/desktopApi'
import {syncFloatingLyricsEnabled, nativeLyrics, setFloatingLyrics, setSystemTitleLyrics, useFloatingLyrics, type FloatingFrame} from '../../services/floatingLyrics'
import {readFloatingPreferences, useFloatingPreferences, type FloatingPreferences} from '../../services/floatingLyricsPreferences'
import {isAndroid, isMobile, isIOS, isOHOS} from '../../services/platform'
import {readSubtitleMode, readSubtitlePreference} from '../../services/subtitlePreference'
import {useThemeStore} from '../../services/theme'
import {usePlayerStore, logicalPlaybackIdentity, playbackClock, nativeLyricPlaybackSession} from '../player/playerStore'
import {getPlayerReadonlyState, subscribePlayerReadonly} from '../player/playerShell'
import {createLyricPlaybackSnapshot, resolveLyricTimeline} from './lyricPresentation'
import {subtitleScope, useSubtitleState} from './useBiliSubtitles'

const NATIVE_WINDOW_THRESHOLD = 400
const NATIVE_WINDOW_SIZE = 300
const NATIVE_WINDOW_EDGE = 30
const NATIVE_PAYLOAD_BYTES = 28_000
type NativeWindow = {start: number; end: number; anchor: number}

const displayLine = (line: LyricLine) => ({...line, text: lyricDisplayText(line.text), words: line.words?.map(word => ({...word, text: lyricDisplayText(word.text)}))})

function nativeWindowNeedsRefresh(range: NativeWindow | undefined, index: number, count: number) {
  if (!range) return true
  const {start, end, anchor} = range
  const left = start > 0 ? Math.min(NATIVE_WINDOW_EDGE, anchor - start) : 0
  const right = end < count ? Math.min(NATIVE_WINDOW_EDGE, Math.floor((end - 1 - anchor) / 2)) : 0
  return index < start + left || index >= end - right
}

function nativeUpdate(frame: FloatingFrame, lines: LyricLine[], session: string | undefined, cleared: boolean) {
  if (isIOS) return {action: 'update', id: frame.id, lines: lines.map(({timeMs, endTimeMs, text}) => ({timeMs, endTimeMs, text})), biasMs: frame.biasMs, subtitles: frame.subtitles}
  return {action: 'update', session, ...frame, lines, cleared, lrc: systemLrc(lines, frame.biasMs)}
}

function windowedNativeUpdate(frame: FloatingFrame, anchor: number, session: string | undefined, cleared: boolean) {
  const encoder = new TextEncoder()
  for (let size = NATIVE_WINDOW_SIZE; ; size = Math.floor(size / 2)) {
    const first = Math.max(0, Math.min(anchor - Math.min(60, Math.floor(size / 4)), frame.lines.length - size))
    // Android alternates the two overlay slots by index parity.
    let start = first - (first % 2)
    if (size === 1) start = anchor
    else if (anchor >= start + size) start += 2
    const end = Math.min(frame.lines.length, start + size)
    const message = nativeUpdate(frame, frame.lines.slice(start, end).map(displayLine), session, cleared)
    // Budget UTF-8 bytes, including Android's second copy in LRC form. Keep
    // an individual oversized cue intact if it cannot fit by itself.
    if (size === 1 || encoder.encode(JSON.stringify(message)).byteLength <= NATIVE_PAYLOAD_BYTES) return {message, range: {start, end, anchor}}
  }
}

export function startFloatingLyrics() {
  if (!inDesktopShell) return
  let disposed = false
  let hostCancelled = false
  let stopPluginWindowHost: (() => void) | undefined
  const stop: (() => void)[] = []
  const onWindow = (type: string, callback: EventListener) => {
    window.addEventListener(type, callback)
    stop.push(() => window.removeEventListener(type, callback))
  }
  const onDesktop = <T>(type: string, callback: (payload: T) => void) => {
    const subscription = listen<T>(type, ({payload}) => {
      if (!disposed) callback(payload)
    }).catch(() => undefined)
    stop.push(() => {
      void subscription.then(unlisten => unlisten?.()).catch(() => undefined)
    })
  }
  let revision = 0,
    trackKey = '',
    sessionKey = '',
    stored: StoredLyrics | null = null,
    lines: LyricLine[] = [],
    lastNative = ''
  const desktop = floatingPublisher()
  let pending = false,
    dirty = false
  let displaySource: readonly LyricLine[] | undefined,
    displayLines: LyricLine[] = [],
    timelineRevision = 0
  let nativeWindow: NativeWindow | undefined,
    nativeBiasMs = 0
  let querying = false
  const currentKey = () => {
    const id = getPlayerReadonlyState().current?.id || ''
    return `${accountEpoch()}:${id}`
  }
  const currentSession = () => {
    const id = getPlayerReadonlyState().current?.id || ''
    const session = isAndroid ? nativeLyricPlaybackSession(id) : undefined
    return (desktopOutput ? desktopSession(id) : session) ?? ''
  }
  const publish = async () => {
    if (disposed) return
    if (pending) {
      dirty = true
      return
    }
    const state = getPlayerReadonlyState(),
      current = state.current,
      style = useFloatingPreferences.getState()
    const captions = useSubtitleState.getState()
    const chapter = playingChapter()
    const playback = createLyricPlaybackSnapshot(state, logicalPlaybackIdentity(), playbackClock)
    const expectedScope = subtitleScope(current?.source)
    const sourceTimeline = resolveLyricTimeline({
      playback,
      storedLines: lines,
      storedBiasMs: stored?.biasMs || 0,
      syncedLyrics: lines.length > 0,
      chapter: chapter ? {index: chapter.index, title: chapter.title, artist: chapter.artist, lines: chapter.lines, timed: chapter.timed, biasDeltaMs: 0} : undefined,
      subtitles: {active: captions.active && Boolean(expectedScope), scope: captions.scope, expectedScope, lines: captions.lines}
    })
    const windowed = isMobile && sourceTimeline.lines.length > NATIVE_WINDOW_THRESHOLD
    if (sourceTimeline.lines !== displaySource) {
      displaySource = sourceTimeline.lines
      timelineRevision++
      nativeWindow = undefined
      displayLines = windowed ? [...displaySource] : displaySource.map(displayLine)
    }
    const frame: FloatingFrame = {
      id: current?.id || '',
      title: sourceTimeline.title || 'BiliMusic',
      artist: chapter?.artist ?? current?.artist ?? '',
      position: playback.clockSeconds(),
      rate: playback.rate,
      playing: playback.playing,
      theme: useThemeStore.getState().theme,
      lines: displayLines,
      biasMs: sourceTimeline.biasMs,
      subtitles: sourceTimeline.source === 'subtitles',
      fontSize: style.fontSize,
      locked: style.locked,
      activeColor: style.activeColor,
      inactiveColor: style.inactiveColor,
      alignment: style.alignment,
      language: style.language,
      background: style.background,
      backgroundTone: style.backgroundTone,
      backgroundOpacity: style.backgroundOpacity,
      capturedAt: Date.now()
    }
    if (isMobile) {
      // Native renderers read their own player's clock, even with JS suspended.
      const session = isAndroid ? nativeLyricPlaybackSession(frame.id) : undefined
      // Android can already hold lyrics from its native background lookup. Only
      // publish a resolved timeline for the same playing session from the WebView.
      const cleared = lyricsWereCleared(stored) && !frame.lines.length
      if (isAndroid && (!session || (!frame.lines.length && !cleared))) return
      nativeBiasMs = frame.biasMs
      const signature = JSON.stringify([session, frame.id, frame.title, timelineRevision, frame.biasMs, frame.subtitles, cleared, style.fontSize])
      const index = windowed ? Math.max(0, lyricAt(frame.lines, frame.position * 1000 - frame.biasMs)) : 0
      const refreshWindow = windowed && nativeWindowNeedsRefresh(nativeWindow, index, frame.lines.length)
      if (signature === lastNative && !refreshWindow) return
      lastNative = signature
      pending = true
      try {
        if (windowed) {
          const update = windowedNativeUpdate(frame, refreshWindow ? index : nativeWindow!.anchor, session, cleared)
          nativeWindow = update.range
          await nativeLyrics(update.message)
        } else {
          await nativeLyrics(nativeUpdate(frame, frame.lines, session, cleared))
        }
      } catch {
        if (signature === lastNative) lastNative = ''
      } finally {
        pending = false
        if (dirty) {
          dirty = false
          void publish()
        }
      }
    } else if (useFloatingLyrics.getState().enabled) {
      pending = true
      try {
        const driver = desktopOutput ? desktopSession(frame.id) : undefined
        const packet = desktop.packet(frame, timelineRevision, driver ?? logicalPlaybackIdentity())
        const payload = driver ? {...packet, driver, querying, timelineRevision, document: await documentSession()} : packet
        await invoke('floating_lyrics_update', {frame: payload})
      } catch {
        if (desktopOutput) timelineRevision++
        desktop.reset()
      } finally {
        pending = false
        if (dirty) {
          dirty = false
          void publish()
        }
      }
    }
  }
  let timer: number | undefined
  function syncClock() {
    const live = !desktopOutput && !disposed && useFloatingLyrics.getState().enabled && getPlayerReadonlyState().status === 'playing'
    if (live && timer === undefined) timer = window.setInterval(() => void publish(), 250)
    if (!live && timer !== undefined) {
      window.clearInterval(timer)
      timer = undefined
    }
  }
  const shouldEnrichLines = (saved: StoredLyrics | null, loadedLines: LyricLine[]) => {
    if (!saved || !loadedLines.length) return false
    if (!loadedLines.some(line => line.words?.length)) return true
    const wantsReading = isAndroid || !isMobile
    const missingRomanization = !loadedLines.some(line => line.romanization?.trim())
    const prefersReading = useFloatingPreferences.getState().language === 'romanization' || !loadedLines.some(line => line.translation)
    return wantsReading && missingRomanization && prefersReading
  }
  const isLoadCurrent = (request: number, key: string) => request === revision && key === currentKey()
  const finishQuery = (request: number, key: string, published: boolean) => {
    if (!isLoadCurrent(request, key) || !querying) return
    querying = false
    if (desktopOutput) timelineRevision++
    if (!published) void publish()
  }
  const load = async () => {
    if (disposed) return
    const key = currentKey(),
      request = ++revision
    trackKey = key
    sessionKey = currentSession()
    stored = null
    lines = []
    const id = getPlayerReadonlyState().current?.id
    if (!id) {
      querying = false
      void publish()
      return
    }
    querying = true
    void publish()
    let published = false
    try {
      const saved = await getStoredLyrics(id)
      if (!isLoadCurrent(request, key)) return
      querying = false
      if (desktopOutput) timelineRevision++
      stored = saved
      lines = saved && parseLrc(saved.rawText).length ? storedLyricLines(saved) : []
      published = true
      void publish()
      if (!shouldEnrichLines(saved, lines)) return
      const enriched = await enrichStoredLyricLines(saved!)
      if (isLoadCurrent(request, key) && enriched) {
        lines = enriched
        void publish()
      }
    } catch {
      /* A lyric lookup must never interrupt music. */
    } finally {
      finishQuery(request, key, published)
    }
  }
  const updated = (event: Event) => {
    const saved = (event as CustomEvent<StoredLyrics>).detail
    if (saved.trackId !== getPlayerReadonlyState().current?.id) return
    ++revision
    querying = false
    stored = saved
    lines = parseLrc(saved.rawText).length ? storedLyricLines(saved) : []
    void publish()
  }
  const refreshNativeWindow = () => {
    if (!isMobile || !displaySource || displaySource.length <= NATIVE_WINDOW_THRESHOLD) return
    const index = Math.max(0, lyricAt(displaySource, playbackClock() * 1000 - nativeBiasMs))
    if (!lastNative || nativeWindowNeedsRefresh(nativeWindow, index, displaySource.length)) void publish()
  }
  stop.push(
    subscribePlayerReadonly((state, previous) => {
      if (currentKey() !== trackKey) void load()
      else if (currentSession() !== sessionKey) {
        sessionKey = currentSession()
        if (desktopOutput) timelineRevision++
        void publish()
      } else if (state.current?.title !== previous.current?.title || state.current?.artist !== previous.current?.artist || (isIOS && state.status === 'playing' && previous.status !== 'playing') || (!isMobile && (state.status !== previous.status || state.rate !== previous.rate))) void publish()
      else if (state.progressSeconds !== previous.progressSeconds) {
        if (!isMobile && (state.status !== 'playing' || Math.abs(state.progressSeconds - previous.progressSeconds) > 1.2)) void publish()
        else refreshNativeWindow()
      }
      if (!isMobile && state.status !== previous.status) syncClock()
    })
  )
  type NativeStyle = Partial<Pick<FloatingPreferences, 'fontSize' | 'locked' | 'language'>>
  let preferenceRequest = 0
  let applyingNativeStyle = false
  const applyNativeStyle = ({fontSize, locked, language}: NativeStyle) => {
    const current = useFloatingPreferences.getState()
    const patch: NativeStyle = {}
    if (fontSize !== undefined && current.fontSize !== fontSize) patch.fontSize = fontSize
    if (locked !== undefined && current.locked !== locked) patch.locked = locked
    if (language !== undefined && current.language !== language) patch.language = language
    if (!Object.keys(patch).length) return
    applyingNativeStyle = true
    try {
      current.update(patch)
    } finally {
      applyingNativeStyle = false
    }
  }
  const readNativeLanguage = (command: object) => {
    const request = ++preferenceRequest
    void nativeLyrics<NativeStyle>(command)
      .then(({language}) => {
        if (!disposed && request === preferenceRequest) applyNativeStyle({language})
      })
      .catch(() => undefined)
  }
  const configure = (languageChanged = false) => {
    if (isIOS || isOHOS) return
    const {fontSize, locked, showUnlockButton, activeColor, inactiveColor, alignment, language, background, backgroundTone, backgroundOpacity} = useFloatingPreferences.getState()
    if (isAndroid) {
      readNativeLanguage({
        action: 'configure',
        fontSize,
        locked,
        showUnlockButton,
        activeColor,
        inactiveColor,
        alignment,
        background,
        backgroundTone,
        backgroundOpacity,
        ...(languageChanged ? {language} : {initialLanguage: language})
      })
    } else void invoke('floating_lyrics_configure', {locked}).catch(() => undefined)
  }
  stop.push(
    useFloatingPreferences.subscribe((value, previous) => {
      if (!applyingNativeStyle) configure(value.language !== previous.language)
      lastNative = ''
      void publish()
    })
  )
  onWindow('bilimusic-floating-lyrics-change', () => configure())
  configure()
  if (isAndroid) {
    const restoreNativeLanguage = () => {
      if (document.visibilityState === 'visible') readNativeLanguage({action: 'status'})
    }
    document.addEventListener('visibilitychange', restoreNativeLanguage)
    stop.push(() => document.removeEventListener('visibilitychange', restoreNativeLanguage))
  }
  stop.push(
    useThemeStore.subscribe(() => {
      void publish()
    })
  )
  stop.push(
    useSubtitleState.subscribe(() => {
      void publish()
    })
  )
  stop.push(
    subscribePlayingChapter(() => {
      void publish()
    })
  )
  onWindow('bilimusic-lyrics-updated', updated)
  onWindow('bilimusic-lyric-bias', updated)
  if (isMobile) onWindow('bilimusic-playback-reconciled', refreshNativeWindow)
  onWindow('bilimusic-floating-style', event => {
    preferenceRequest++
    applyNativeStyle((event as CustomEvent<NativeStyle>).detail)
  })
  onWindow('bilimusic-native-floating', event => syncFloatingLyricsEnabled((event as CustomEvent<boolean>).detail))
  onWindow('bilimusic-floating-lyrics-change', () => {
    lastNative = ''
    void publish()
  })
  onWindow('bilimusic-account-changing', () => {
    ++revision
    querying = false
    stored = null
    lines = []
    lastNative = ''
    void setFloatingLyrics(false)
    void publish()
  })
  if (!isMobile) {
    onDesktop<FloatingPreferences>('floating-lyrics-preferences', payload => {
      const current = useFloatingPreferences.getState(),
        value = readFloatingPreferences(JSON.stringify(payload))
      if (Object.entries(value).some(([key, next]) => current[key as keyof FloatingPreferences] !== next)) current.update(value)
    })
    onDesktop<string>('floating-lyrics-control', action => {
      const player = usePlayerStore.getState()
      if (action === 'toggle') void player.toggle()
      else if (action === 'next') void player.next()
      else if (action === 'previous') void player.previous()
    })
    onDesktop('floating-lyrics-unlock', () => useFloatingPreferences.getState().update({locked: false}))
    onDesktop('floating-lyrics-closed', () => syncFloatingLyricsEnabled(false))
    stop.push(
      useFloatingLyrics.subscribe((next, old) => {
        if (next.enabled === old.enabled) return
        if (desktopOutput) timelineRevision++
        desktop.reset()
        syncClock()
        if (next.enabled) void publish()
      })
    )
    onWindow('bilimusic-desktop-owner', () => {
      sessionKey = currentSession()
      if (desktopOutput) timelineRevision++
      desktop.reset()
      syncClock()
      if (useFloatingLyrics.getState().enabled) void publish()
    })
    syncClock()
    stop.push(() => {
      if (timer !== undefined) window.clearInterval(timer)
    })
  }
  if (isMobile && !isIOS) void setSystemTitleLyrics(localStorage.getItem('system-title-lyrics') === 'true').catch(() => undefined)
  let pendingSubtitles = Promise.resolve<unknown>(undefined)
  const syncSubtitles = () => {
    const enabled = readSubtitleMode() !== 'off'
    const language = readSubtitlePreference()?.language ?? ''
    pendingSubtitles = pendingSubtitles
      .then(() => {
        if (disposed) return
        const tasks: Promise<unknown>[] = [invoke('media_set_subtitle_preference', {language})]
        if (isMobile) tasks.push(nativeLyrics({action: 'subtitle-preference', enabled, language}))
        else if (desktopAvailable && typeof audioCommand === 'function') tasks.push(audioCommand({action: 'subtitle-preference', enabled, language}))
        return Promise.allSettled(tasks)
      })
      .catch(() => undefined)
  }
  onWindow('bilimusic-subtitle-preference', syncSubtitles)
  syncSubtitles()
  onDesktop<string>('offline-media-lyrics-saved', id => {
    if (id !== getPlayerReadonlyState().current?.id) return
    const key = currentKey()
    const request = revision
    void getStoredLyrics(id, true)
      .then(saved => {
        if (saved && !disposed && key === currentKey() && request === revision) window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: saved}))
      })
      .catch(() => undefined)
  })
  void load()
  if (!isMobile && typeof window !== 'undefined') {
    void import('./pluginWindowHost')
      .then(module => {
        if (disposed || hostCancelled) return undefined
        stopPluginWindowHost = module.startPluginWindowHost()
        return undefined
      })
      .catch(() => undefined)
  }
  return () => {
    if (disposed) return
    disposed = true
    hostCancelled = true
    stopPluginWindowHost?.()
    stopPluginWindowHost = undefined
    ++revision
    for (const unsubscribe of stop) unsubscribe()
  }
}
