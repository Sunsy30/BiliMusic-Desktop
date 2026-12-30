// @vitest-environment jsdom
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {Track} from '../src/domain/track'

const bridge = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null),
  listen: vi.fn<(name: string, cb: (event: {payload: Record<string, unknown>}) => void) => Promise<() => void>>(async () => () => {})
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: bridge.invoke,
  isTauri: () => true
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: bridge.listen
}))

vi.mock('../src/services/desktopApi', () => ({
  inDesktopShell: true,
  preparePlayedTrack: async (track: Track) => track,
  recordPlayedTrack: async () => {},
  configureLoudnessMode: async () => ({gainDb: -3.5}),
  getTrackPlaybackPlan: async (track: Track) => ({
    url: `http://127.0.0.1:9999/tok/${track.id}`,
    source: track.source.provider === 'local' ? 'local' : 'bilibili',
    codec: 'aac',
    requestedQuality: 30280,
    actualQuality: 30280,
    loudnessGainDb: -3.5
  }),
  getVideoParts: async () => []
}))

vi.mock('../src/features/player/playbackPosition', () => ({
  playbackPositionScope: async () => 'acc-1',
  readPlaybackCheckpoint: async () => null,
  readPlaybackPosition: async () => 0,
  usablePlaybackPosition: (s: number) => s,
  writePlaybackPosition: async () => {}
}))

function createFakeAudio() {
  const listeners = new Map<string, Set<() => void>>()
  let src = ''
  return {
    crossOrigin: '',
    preload: '',
    volume: 1,
    muted: false,
    playbackRate: 1,
    currentTime: 0,
    duration: 180,
    paused: true,
    ended: false,
    seeking: false,
    error: null as {code: number} | null,
    get src() {
      return src
    },
    set src(value: string) {
      src = value
    },
    addEventListener(type: string, cb: () => void) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(cb)
    },
    removeEventListener(type: string, cb: () => void) {
      listeners.get(type)?.delete(cb)
    },
    dispatch(type: string) {
      for (const cb of listeners.get(type) ?? []) cb()
    },
    removeAttribute(name: string) {
      if (name === 'src') src = ''
    },
    load() {},
    pause() {
      this.paused = true
      this.dispatch('pause')
    },
    async play() {
      this.paused = false
      this.dispatch('playing')
    }
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('L-09, L-10, L-08 real playerStore desktop A <-> B driver handoff', () => {
  test('migrates sleep timer across .ogg web handoff, resyncs loudness on return, guards HTMLAudio pause race, and mirrors trackTrim & metadata', async () => {
    vi.resetModules()
    const fakeAudio = createFakeAudio()
    vi.stubGlobal('__BM_DESKTOP_OUTPUT__', true)
    vi.stubGlobal('__BM_DOCUMENT__', 'main-doc')
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    vi.stubGlobal(
      'Audio',
      vi.fn(function () {
        return fakeAudio
      })
    )

    let stateListener: ((event: {payload: Record<string, unknown>}) => void) | undefined
    bridge.listen.mockImplementation(async (name: string, cb: (event: {payload: Record<string, unknown>}) => void) => {
      if (name === 'desktop-audio-state') stateListener = cb
      return () => {}
    })

    const desktopRequests: Array<Record<string, unknown>> = []
    let supportsNative = true

    bridge.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'account_session') return 'acc-1'
      if (command === 'listening_scope') return 'acc-1'
      if (command === 'content_visibility') return {session: 'acc-1', rules: []}
      if (command === 'playback_queue_read') return {session: 'acc-1', document: null, checkpoint: null}
      if (command === 'playback_queue_write') return {ok: true}
      if (command === 'desktop_audio') {
        const req = (args?.request ?? {}) as Record<string, unknown>
        desktopRequests.push(req)
        if (req.action === 'supports') return supportsNative
        if (req.action === 'snapshot') return {stopped: true}
        if (req.action === 'queuePage') return {session: 'acc-1', structure: 's0', length: 0, offset: 0, document: null}
        return null
      }
      return null
    })

    const {useLoudnessSettings} = await import('../src/services/loudness')
    const {saveTrackTrim, setTrackTrimScope} = await import('../src/services/trackTrim')
    const {usePlayerStore} = await import('../src/features/player/playerStore')
    const desktopMod = await import('../src/features/player/desktopOutput')

    setTrackTrimScope('acc-1')
    expect(desktopMod.desktopOutput).toBe(true)

    const nativeTrack: Track = {
      id: 'bilibili:BV1native0001:1',
      source: {provider: 'bilibili', bvid: 'BV1native0001', cid: 1, page: 1},
      title: 'Native Track',
      artist: 'Artist A',
      durationSeconds: 180,
      liked: false
    }
    const oggTrack: Track = {
      id: 'local:ogg-1',
      source: {provider: 'local', bvid: '', cid: 0, page: 1},
      title: 'Local Ogg',
      artist: 'Artist B',
      durationSeconds: 200,
      liked: false
    }

    // Start playing a native track on desktop_output (B).
    await usePlayerStore.getState().play(nativeTrack)
    expect(desktopMod.desktopOutput).toBe(true)
    stateListener?.({
      payload: {
        engineInstanceId: 'eng-1',
        sessionId: 'sess-1',
        id: nativeTrack.id,
        sequence: 1,
        sourceRevision: 1,
        position: 5,
        duration: 180,
        status: 'playing',
        advancing: true,
        confirmed: true,
        awaitingHandoff: false
      }
    })
    expect(usePlayerStore.getState().status).toBe('playing')

    // 1) L-10: Changing trackTrim while on desktop_output triggers queue mirror with new bounds.
    desktopRequests.length = 0
    saveTrackTrim(nativeTrack.id, 10, 15)
    await new Promise(resolve => setTimeout(resolve, 30))
    const trimQueue = desktopRequests.find(req => req.action === 'queue')
    expect(trimQueue).toBeDefined()
    const mirroredNative = ((trimQueue?.page as {tracks: Array<{id: string; bounds?: {introSeconds: number; endSeconds?: number}}>}).tracks ?? []).find(t => t.id === nativeTrack.id)
    expect(mirroredNative?.bounds).toEqual({introSeconds: 10, endSeconds: 165})

    // 2) L-08: Editing metadata while playing dispatches `metadata` action to desktop_output immediately.
    desktopRequests.length = 0
    usePlayerStore.getState().updateTrack({...nativeTrack, title: 'Edited Native Title', artist: 'Edited Artist', titleOverridden: true})
    await new Promise(resolve => setTimeout(resolve, 20))
    const metaReq = desktopRequests.find(req => req.action === 'metadata')
    expect(metaReq).toMatchObject({
      action: 'metadata',
      id: nativeTrack.id,
      title: 'Edited Native Title',
      artist: 'Edited Artist',
      titleOverridden: true
    })

    // 3) L-09: Activate sleep timer on native, then play an `.ogg` track -> MUST hand off to Web `<audio>` and migrate sleep timer!
    const deadline = Date.now() + 300_000
    usePlayerStore.setState({sleep: {deadline, duration: 600, expired: false}})
    desktopRequests.length = 0
    supportsNative = false
    await usePlayerStore.getState().play(oggTrack)

    expect(desktopMod.desktopOutput).toBe(false)
    expect(desktopRequests.some(req => req.action === 'stop' && req.handoffToWeb === true)).toBe(true)
    expect(usePlayerStore.getState().sleep).toEqual({deadline, duration: 600, expired: false})
    expect(usePlayerStore.getState().status).toBe('playing')

    // Toggle loudness while on Web `<audio>` (A).
    useLoudnessSettings.setState(prev => ({...prev, enabled: true, mode: 'global', revision: prev.revision + 1}))
    const expectedLoudnessRevision = useLoudnessSettings.getState().revision

    // 4) L-09: Switch back to native track (`supports: true`) -> must re-send loudness config AND migrate active sleep timer to Rust!
    desktopRequests.length = 0
    supportsNative = true
    await usePlayerStore.getState().play(nativeTrack)

    expect(desktopMod.desktopOutput).toBe(true)
    expect(desktopRequests.some(req => req.action === 'loudness' && req.value === 1 && req.settingsRevision === expectedLoudnessRevision)).toBe(true)
    expect(desktopRequests.some(req => req.action === 'sleepStart' && req.value === 600 && req.deadline === deadline)).toBe(true)

    // 5) L-09: Late async HTMLAudio `'pause'` event while native output is active must NEVER flip status to `'paused'`.
    stateListener?.({
      payload: {
        engineInstanceId: 'eng-1',
        sessionId: 'sess-2',
        id: nativeTrack.id,
        sequence: 2,
        sourceRevision: 2,
        position: 1,
        duration: 180,
        status: 'playing',
        advancing: true,
        confirmed: true,
        awaitingHandoff: false
      }
    })
    expect(usePlayerStore.getState().status).toBe('playing')
    fakeAudio.dispatch('pause')
    expect(usePlayerStore.getState().status).toBe('playing')
  }, 15_000)
})
