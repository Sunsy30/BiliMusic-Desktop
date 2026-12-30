import assert from 'node:assert/strict'
import test from 'node:test'
import {createStore} from 'zustand/vanilla'
import {loadComponent} from './helpers/component-bundle.mjs'

const track = {id: 'audiobook', title: '有声书', source: {provider: 'bilibili', bvid: 'BVtest', cid: 1}}
const captions = (count, text = '测试字幕') => Array.from({length: count}, (_, index) => ({timeMs: index * 1500, endTimeMs: index * 1500 + 1100, text: `${text} ${index}`}))
const endOfTurn = () => new Promise(resolve => setImmediate(resolve))
Object.assign(globalThis, {window: new EventTarget(), document: new EventTarget(), localStorage: {getItem: () => null}})
test.after(() => {
  delete globalThis.window
  delete globalThis.document
  delete globalThis.localStorage
})

async function startRuntime(t, {ios = false, lines, pauseFirstUpdate = false, floating, driver}) {
  const updates = []
  const player = createStore(() => ({current: track, rate: 1, status: 'playing', progressSeconds: 0}))
  const subtitle = createStore(() => ({scope: 'book-captions', active: true, lines}))
  const platform = {isMobile: !floating, isIOS: ios, isAndroid: !floating && !ios, isOHOS: false}
  const desktop = {inDesktopShell: true, getStoredLyrics: async () => null}
  let release
  const pending = new Promise(resolve => {
    release = resolve
  })
  const {startFloatingLyrics} = await loadComponent('src/features/lyrics/floatingLyricsRuntime.ts', {
    ...(driver ? {'../player/desktopOutput': {desktopOutput: true, desktopSession: driver}, '../../shared/documentSession': {documentSession: async () => 'window'}} : {}),
    ...(floating ? {'../../services/floatingLyrics': {useFloatingLyrics: floating}} : {}),
    '@tauri-apps/api/core': {
      isTauri: () => false,
      async invoke(command, args) {
        if (command === 'floating_lyrics_update') {
          updates.push(args.frame)
          return {}
        }
        if (command !== `plugin:${ios ? 'ios' : 'android'}-player|lyrics`) return {}
        const message = JSON.parse(args.data)
        if (message.action !== 'update' || !message.lines.length) return {}
        updates.push({message, bytes: Buffer.byteLength(args.data)})
        if (pauseFirstUpdate && updates.length === 1) await pending
        return {}
      }
    },
    '@tauri-apps/api/event': {listen: async () => () => {}},
    '../../services/platform': platform,
    './platform': platform,
    '../../services/desktopApi': desktop,
    './desktopApi': desktop,
    '../../services/accountScope': {accountEpoch: () => 0},
    './accountScope': {accountEpoch: () => 0},
    '../../services/subtitlePreference': {readSubtitleMode: () => 'off', readSubtitlePreference: () => undefined},
    '../../services/theme': {useThemeStore: createStore(() => ({theme: 'dark'}))},
    '../../services/floatingLyricsPreferences': {useFloatingPreferences: createStore(() => ({fontSize: 18}))},
    '../player/playerStore': {
      usePlayerStore: player,
      logicalPlaybackIdentity: () => 'session',
      playbackClock: () => player.getState().progressSeconds,
      nativeLyricPlaybackSession: () => 'native-session'
    },
    '../player/playerShell': {
      getPlayerReadonlyState: () => player.getState(),
      subscribePlayerReadonly: listener => player.subscribe((state, previous) => listener(state, previous)),
      usePlayerReadonly: selector => selector(player.getState())
    },
    './useBiliSubtitles': {subtitleScope: () => 'book-captions', useSubtitleState: subtitle}
  })
  t.after(startFloatingLyrics())
  await endOfTurn()
  return {
    updates,
    player,
    subtitle,
    release,
    async seek(index) {
      player.setState({progressSeconds: index * 1.5})
      await endOfTurn()
    }
  }
}

function assertWindow(update, lines, index, ios = false) {
  const {message, bytes} = update
  assert.ok(message.lines.length <= 300)
  assert.ok(bytes < 30_000, `native payload uses ${bytes} bytes`)
  assert.deepEqual(
    message.lines.find(line => line.timeMs === lines[index].timeMs),
    lines[index]
  )
  assert.equal(message.subtitles, true)
  if (ios) {
    assert.equal(message.lrc, undefined)
  } else {
    assert.equal(message.session, 'native-session')
    assert.equal(message.lrc.split('\n').length, message.lines.length)
    assert.equal((message.lines[0].timeMs / 1500) % 2, 0, 'the Android overlay preserves physical row parity')
  }
}

test('Android sends bounded native subtitle updates at the edge and after forward and backward seeks', async t => {
  const lines = captions(6000)
  const {updates, seek} = await startRuntime(t, {lines})
  assert.equal(updates.length, 1)
  assertWindow(updates[0], lines, 0)
  await seek(10)
  assert.equal(updates.length, 1)
  const edge = updates[0].message.lines.length - 30
  await seek(edge - 1)
  assert.equal(updates.length, 1)
  await seek(edge)
  assert.equal(updates.length, 2)
  assertWindow(updates[1], lines, edge)
  await seek(4000)
  assert.equal(updates.length, 3)
  assertWindow(updates[2], lines, 4000)
  const backwardEdge = updates[2].message.lines[0].timeMs / 1500 + 30
  await seek(backwardEdge)
  assert.equal(updates.length, 3)
  await seek(backwardEdge - 1)
  assert.equal(updates.length, 4)
  assertWindow(updates[3], lines, backwardEdge - 1)
  await seek(5999)
  assertWindow(updates.at(-1), lines, 5999)
  await seek(0)
  assertWindow(updates.at(-1), lines, 0)
})

test('iOS keeps full short timelines and budgets UTF-8 bytes for long captions', async t => {
  const short = captions(400)
  const {updates, seek, subtitle} = await startRuntime(t, {ios: true, lines: short})
  assert.deepEqual(updates[0].message.lines, short)
  await seek(200)
  assert.equal(updates.length, 1)
  const long = captions(6000, '较长的一段人工智能生成的字幕。'.repeat(10))
  subtitle.setState({lines: long})
  await endOfTurn()
  assertWindow(updates.at(-1), long, 200, true)
  await seek(4000)
  assertWindow(updates.at(-1), long, 4000, true)
  assert.ok(updates.at(-1).message.lines.length < 300)
})

test('an in-flight native publish coalesces seeks and sends the latest window', async t => {
  const lines = captions(6000)
  const {updates, seek, release} = await startRuntime(t, {lines, pauseFirstUpdate: true})
  await seek(3000)
  await seek(4000)
  assert.equal(updates.length, 1)
  release()
  await endOfTurn()
  assert.equal(updates.length, 2)
  assertWindow(updates[1], lines, 4000)
})

test('desktop suspends periodic messages without a playing subscriber and retains a paused seek', async t => {
  const timers = new Set()
  window.setInterval = fn => {
    timers.add(fn)
    return fn
  }
  window.clearInterval = fn => timers.delete(fn)
  const floating = createStore(() => ({enabled: false}))
  const {player, updates, seek} = await startRuntime(t, {lines: captions(3000), floating})
  assert.equal(timers.size, 0)
  floating.setState({enabled: true})
  await endOfTurn()
  assert.equal(timers.size, 1)
  for (const tick of timers) tick()
  await endOfTurn()
  assert.equal(updates.at(-1).clockOnly, true)
  player.setState({status: 'paused'})
  await endOfTurn()
  assert.equal(timers.size, 0)
  await seek(5)
  assert.equal(updates.at(-1).position, 7.5)
  assert.equal(updates.filter(f => f.lines).length, 1)
  floating.setState({enabled: false})
  player.setState({status: 'playing'})
  assert.equal(timers.size, 0)
})

test('desktop restart of the same song and reopening the overlay issue new timeline bindings', async t => {
  const floating = createStore(() => ({enabled: true}))
  let session = 'first'
  const {player, updates} = await startRuntime(t, {lines: captions(2), floating, driver: () => session})
  const initial = updates.at(-1)
  assert.equal(initial.driver, 'first')
  assert.equal(initial.document, 'window')
  session = 'second'
  player.setState({status: 'paused'})
  await endOfTurn()
  const second = updates.at(-1)
  assert.equal(second.driver, 'second')
  assert.equal(second.querying, false)
  assert.notEqual(second.binding, initial.binding)
  floating.setState({enabled: false})
  floating.setState({enabled: true})
  await endOfTurn()
  const reopened = updates.at(-1)
  assert.equal(reopened.driver, 'second')
  assert.ok(reopened.timelineRevision > second.timelineRevision)
  assert.notEqual(reopened.binding, second.binding)
})

test('desktop late sessionId avoids double load and bilimusic-desktop-owner toggles clock and forwards subtitles', async t => {
  const timers = new Set()
  const prevSetInterval = window.setInterval
  const prevClearInterval = window.clearInterval
  window.setInterval = fn => {
    timers.add(fn)
    return fn
  }
  window.clearInterval = fn => timers.delete(fn)
  t.after(() => {
    window.setInterval = prevSetInterval
    window.clearInterval = prevClearInterval
  })

  const updates = []
  const audioCommands = []
  const player = createStore(() => ({current: track, rate: 1, status: 'playing', progressSeconds: 0}))
  const subtitle = createStore(() => ({scope: 'book-captions', active: false, lines: []}))
  const floating = createStore(() => ({enabled: true}))
  let desktopOutput = true
  let session
  let loadCalls = 0
  let releaseLyrics
  const pendingLyrics = new Promise(resolve => {
    releaseLyrics = resolve
  })
  let subtitleMode = 'auto'
  let subtitleLang = 'ai-zh'

  const {startFloatingLyrics} = await loadComponent('src/features/lyrics/floatingLyricsRuntime.ts', {
    '../player/desktopOutput': {
      desktopAvailable: true,
      get desktopOutput() {
        return desktopOutput
      },
      desktopSession: () => session,
      audioCommand: async request => {
        audioCommands.push(request)
      }
    },
    '../../shared/documentSession': {documentSession: async () => 'window'},
    '../../services/floatingLyrics': {useFloatingLyrics: floating},
    '@tauri-apps/api/core': {
      isTauri: () => false,
      async invoke(command, args) {
        if (command === 'floating_lyrics_update') {
          updates.push(args.frame)
          return {}
        }
        return {}
      }
    },
    '@tauri-apps/api/event': {listen: async () => () => {}},
    '../../services/platform': {isMobile: false, isIOS: false, isAndroid: false, isOHOS: false},
    './platform': {isMobile: false, isIOS: false, isAndroid: false, isOHOS: false},
    '../../services/desktopApi': {
      inDesktopShell: true,
      getStoredLyrics: async () => {
        loadCalls++
        return pendingLyrics
      },
      enrichStoredLyricLines: async () => null
    },
    './desktopApi': {inDesktopShell: true, getStoredLyrics: async () => null},
    '../../services/accountScope': {accountEpoch: () => 0},
    './accountScope': {accountEpoch: () => 0},
    '../../services/subtitlePreference': {
      readSubtitleMode: () => subtitleMode,
      readSubtitlePreference: () => (subtitleLang ? {language: subtitleLang} : undefined)
    },
    '../../services/theme': {useThemeStore: createStore(() => ({theme: 'dark'}))},
    '../../services/floatingLyricsPreferences': {useFloatingPreferences: createStore(() => ({fontSize: 18}))},
    '../player/playerStore': {
      usePlayerStore: player,
      logicalPlaybackIdentity: () => 'web-session',
      playbackClock: () => player.getState().progressSeconds,
      nativeLyricPlaybackSession: () => undefined
    },
    '../player/playerShell': {
      getPlayerReadonlyState: () => player.getState(),
      subscribePlayerReadonly: listener => player.subscribe((state, previous) => listener(state, previous)),
      usePlayerReadonly: selector => selector(player.getState())
    },
    './useBiliSubtitles': {subtitleScope: () => 'book-captions', useSubtitleState: subtitle}
  })
  t.after(startFloatingLyrics())
  await endOfTurn()
  assert.equal(loadCalls, 1)
  assert.equal(timers.size, 0, 'native desktop owner does not run the web polling timer')
  assert.deepEqual(audioCommands, [{action: 'subtitle-preference', enabled: true, language: 'ai-zh'}])

  // Late sessionId arrives while getStoredLyrics is still in flight -> must NOT double-load or drop the first lookup.
  session = 'late-session'
  player.setState({progressSeconds: 0.2})
  await endOfTurn()
  assert.equal(loadCalls, 1)

  releaseLyrics({trackId: track.id, rawText: '[00:00.00]第一句歌词', parsedJson: JSON.stringify([{timeMs: 0, text: '第一句歌词'}]), biasMs: 0})
  await endOfTurn()
  assert.equal(loadCalls, 1)
  assert.equal(updates.at(-1).driver, 'late-session')
  assert.equal(updates.at(-1).querying, false)
  assert.equal(updates.at(-1).lines?.[0]?.text, '第一句歌词')

  // Subtitle preference update forwards to desktop audio driver.
  subtitleMode = 'off'
  subtitleLang = ''
  window.dispatchEvent(new Event('bilimusic-subtitle-preference'))
  await endOfTurn()
  assert.deepEqual(audioCommands.at(-1), {action: 'subtitle-preference', enabled: false, language: ''})

  // Switching owner from native desktop output -> web audio starts clock interval and republishes non-driver packet.
  desktopOutput = false
  window.dispatchEvent(new Event('bilimusic-desktop-owner'))
  await endOfTurn()
  assert.equal(timers.size, 1)
  assert.equal(updates.at(-1).driver, undefined)

  // Switching back to native desktop output stops the web polling timer.
  desktopOutput = true
  window.dispatchEvent(new Event('bilimusic-desktop-owner'))
  await endOfTurn()
  assert.equal(timers.size, 0)
  assert.equal(updates.at(-1).driver, 'late-session')
})
