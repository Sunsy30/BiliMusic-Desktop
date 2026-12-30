import {expect, test, vi} from 'vitest'
import type {Track} from '../src/domain/track'
import {installVitestBrowserGlobals} from './helpers/vitest-env'

type PartsDetail = {
  bvid: string
  aid: number
  title: string
  coverUrl: string
  uploaderName: string
  uploaderId: number
  parts: {cid: number; page: number; title: string; durationSeconds: number; coverUrl: string}[]
}
type Fixture = {
  control: (action: string, value?: unknown) => Promise<unknown>
  receive: ((snapshot: unknown) => void) | undefined
  starts: unknown[][] | undefined
  checkpoint: number | undefined
  plan: (() => Promise<void> | void) | undefined
  parts: (() => Promise<PartsDetail>) | undefined
}

const fixture = vi.hoisted((): Fixture => ({
  control: async () => {},
  receive: undefined,
  starts: undefined,
  checkpoint: undefined,
  plan: undefined,
  parts: undefined
}))

vi.mock('../src/services/platform', () => ({isMobile: true, isIOS: false, isAndroid: false, isOHOS: false}))
vi.mock('../src/features/player/mobileAudio', () => ({
  observeMobileAudio: async (callback: (snapshot: unknown) => void) => {
    fixture.receive = callback
  },
  snapshotMobileAudio: async () => ({}),
  mobilePlaybackClock: () => 0,
  setMobileCollection: async () => {},
  prepareMobileAudio: async () => {},
  playMobileAudio: async (...args: unknown[]) => {
    fixture.starts ??= []
    fixture.starts.push(args)
    fixture.receive?.({id: (args[0] as {id?: unknown} | undefined)?.id, status: 'playing', position: 0})
  },
  controlMobileAudio: (action: string, value?: unknown) => fixture.control(action, value)
}))
vi.mock('../src/features/player/iosAudio', () => ({
  iosListenerAge: () => 0,
  playIOSAudio: async () => {},
  restartIOSAudioObservation: async () => {},
  syncIOSQueue: async () => {}
}))
vi.mock('../src/features/player/androidAudio', () => ({syncAndroidQueue: async () => {}}))
vi.mock('../src/services/desktopApi', () => ({
  inDesktopShell: true,
  configureLoudnessMode: async () => ({gainDb: 0}),
  getTrackPlaybackUrl: async () => 'url',
  getTrackPlaybackPlan: async () => {
    await fixture.plan?.()
    return {url: 'url'}
  },
  preparePlayedTrack: async (track: Track) => track,
  recordPlayedTrack: async (track: unknown) => track,
  getVideoParts: async () => (fixture.parts ? fixture.parts() : {parts: []})
}))
vi.mock('../src/features/player/playbackPosition', () => ({
  playbackPositionScope: async () => undefined,
  readPlaybackPosition: async () => fixture.checkpoint ?? 0,
  readPlaybackCheckpoint: async () => null,
  writePlaybackPosition: async () => {},
  usablePlaybackPosition: (position: number) => position
}))
vi.mock('../src/services/mediaSources', () => ({videoDetailFromTrack: () => ({parts: []})}))
vi.mock('../src/services/videoPages', () => ({getVideoPages: async () => []}))
vi.mock('../src/features/library/demoTracks', () => ({demoTracks: []}))

installVitestBrowserGlobals({
  content_visibility: () => ({session: 'preview', rules: []})
})
const {usePlayerStore: store} = await import('../src/features/player/playerStore')
await new Promise(setImmediate)
const a: Track = {id: 'a', title: 'A', durationSeconds: 100, source: {provider: 'bilibili', bvid: 'BV1', cid: 1, page: 1}, liked: false}
const b: Track = {...a, id: 'b', title: 'B', source: {...a.source, cid: 2}}

test('old playback failure cannot roll back a newer play; clicking a paused current row resumes', async () => {
  await store.getState().play(a)
  store.setState({status: 'paused'})
  let rejectResume: (reason?: unknown) => void = () => {}
  fixture.control = action =>
    action === 'resume-user'
      ? new Promise((_resolve, reject) => {
          rejectResume = reject
        })
      : Promise.resolve()
  const resume = store.getState().toggle()
  await store.getState().play(b)
  expect(store.getState().current?.id).toBe('b')
  expect(store.getState().status).toBe('playing')
  rejectResume('old A resume failed')
  await resume
  console.log(JSON.stringify({current: store.getState().current?.id, status: store.getState().status, error: store.getState().error}, null, 2))
  expect(store.getState().current?.id).toBe('b')
  expect(store.getState().status).toBe('playing')

  fixture.control = async () => {}
  store.setState({status: 'paused'})
  await store.getState().playFromList([b], b.id)
  console.log(JSON.stringify({clickPausedCurrent: {current: store.getState().current?.id, status: store.getState().status}}, null, 2))
  expect(store.getState().status).toBe('playing')
})

test('A to B to A rejects a failed transport from the first A', async () => {
  fixture.control = async () => {}
  await store.getState().play(a)
  store.setState({status: 'paused'})
  let reject: (reason?: unknown) => void = () => {}
  fixture.control = action =>
    action === 'resume-user'
      ? new Promise((_resolve, _reject) => {
          reject = _reject
        })
      : Promise.resolve()
  const pending = store.getState().toggle()
  await store.getState().play(b)
  await store.getState().play(a)
  reject(new Error('first A failed'))
  await pending
  expect(store.getState().current?.id).toBe('a')
  expect(store.getState().status).toBe('playing')
  expect(store.getState().error).toBeNull()
})

test('repeated native snapshots preserve the first diagnostic and allow dismissal until a new failure', async () => {
  fixture.control = async () => {}
  await store.getState().play(a)
  const failed = {id: a.id, engineInstanceId: 'harmony', sessionId: 'failed-a', sourceRevision: 1, status: 'error', recoveryAttempted: true, error: '音频加载失败', errorCode: 'ohos_media:5400106'}
  fixture.receive?.(failed)
  const issue = store.getState().error
  expect(issue?.code).toBe(failed.errorCode)
  fixture.receive?.({...failed, sequence: 2})
  expect(store.getState().error).toBe(issue)
  store.setState({error: null})
  fixture.receive?.({...failed, sequence: 3})
  expect(store.getState().error).toBeNull()
  fixture.receive?.({...failed, sourceRevision: 2})
  expect(store.getState().error?.code).toBe(failed.errorCode)
})

test('new pause supersedes pending resume without progress or queue updates cancelling controls', async () => {
  fixture.control = async () => {}
  await store.getState().play(b)
  store.setState({status: 'paused'})
  let reject: (reason?: unknown) => void = () => {}
  fixture.control = action =>
    action === 'resume-user'
      ? new Promise((_resolve, _reject) => {
          reject = _reject
        })
      : Promise.resolve()
  const pending = store.getState().toggle()
  store.setState({progressSeconds: 5})
  store.getState().reverseQueue()
  await store.getState().toggle()
  reject(new Error('late resume'))
  await pending
  expect(store.getState().status).toBe('paused')
  expect(store.getState().error).toBeNull()
})

test('disabled resume survives persistence and reaches native playback for multipart queues; explicit continue remains allowed', async () => {
  fixture.control = async () => {}
  fixture.checkpoint = 85
  const restored = store.persist.getOptions().merge?.({resumeThresholdSeconds: null}, store.getState())
  expect(restored?.resumeThresholdSeconds).toBeNull()
  store.getState().setResumeThreshold(null)
  const first = {...a, id: 'multi:1', partCount: 2},
    second = {...b, id: 'multi:2', partCount: 2}
  await store.getState().playFromList([first, second], first.id, {kind: 'video', title: 'BV1', collectionRef: 'BV1'})
  const automatic = fixture.starts!.at(-1)!
  expect(automatic[2]).toBe(85)
  expect(automatic[9]).toEqual({enabled: false, thresholdSeconds: 0, collection: true, durationSeconds: 100})
  await store.getState().play(second, 42)
  expect(fixture.starts!.at(-1)![2]).toBe(42)
  expect(fixture.starts!.at(-1)![9]).toBeUndefined()
  fixture.checkpoint = 0
})

test('disabling resume during URL resolution uses the latest setting at native handoff', async () => {
  fixture.checkpoint = 85
  store.getState().setResumeThreshold(0)
  let resolvePlan: () => void = () => {}
  let entered: () => void = () => {}
  const waiting = new Promise<void>(_resolve => {
    entered = _resolve
  })
  fixture.plan = () => {
    entered()
    return new Promise<void>(_resolve => {
      resolvePlan = _resolve
    })
  }
  const pending = store.getState().play({...a, id: 'resolving-policy'})
  await waiting
  store.getState().setResumeThreshold(null)
  resolvePlan()
  await pending
  expect((fixture.starts!.at(-1)![9] as {enabled?: unknown}).enabled).toBe(false)
  fixture.plan = undefined
  fixture.checkpoint = 0
})

test('system pause reported for the previous native track stops combo part resolution from autoplaying', async () => {
  fixture.control = async () => {}
  fixture.starts = []
  await store.getState().play(a)
  fixture.receive?.({
    id: a.id,
    engineInstanceId: 'phone',
    sessionId: 'one',
    sourceRevision: 1,
    sequence: 1,
    status: 'playing',
    position: 12,
    duration: 100,
    stopped: false
  })
  let requested = () => {}
  const started = new Promise<void>(resolve => {
    requested = resolve
  })
  let releaseParts = () => {}
  const parts = new Promise<void>(resolve => {
    releaseParts = resolve
  })
  fixture.parts = async () => {
    requested()
    await parts
    return {
      bvid: 'BV2',
      aid: 0,
      title: '合集',
      coverUrl: '',
      uploaderName: '',
      uploaderId: 0,
      parts: [{cid: 2, page: 1, title: '第一 P', durationSeconds: 100, coverUrl: ''}]
    }
  }
  const collection: Track = {...a, id: 'collection', title: '合集', source: {...a.source, bvid: 'BV2', cid: 0, page: 0}, resolveParts: true}
  const playing = store.getState().play(collection)
  await started
  expect(store.getState().status).toBe('resolving')
  const playsBeforePause = fixture.starts!.length
  fixture.receive?.({
    id: a.id,
    engineInstanceId: 'phone',
    sessionId: 'one',
    sourceRevision: 1,
    sequence: 2,
    status: 'paused',
    action: 'pause',
    position: 12,
    duration: 100,
    stopped: false
  })
  releaseParts()
  await playing
  expect(store.getState().status).toBe('paused')
  expect(fixture.starts!).toHaveLength(playsBeforePause)
  fixture.parts = undefined
})
