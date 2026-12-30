import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {webcrypto} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {mockIPC, clearMocks} from '@tauri-apps/api/mocks'

const require = createRequire(import.meta.url)
function evaluate(output) {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(require, module, module.exports)
  return module.exports
}

test('HarmonyOS system Back dismisses the top web surface and backgrounds the ability at the root', async () => {
  const ability = readFileSync(new URL('../platforms/ohos/EntryAbility.ets', import.meta.url), 'utf8')
  const configuration = ability.match(/WebHost\.configureBackNavigation\(\s*"([^"\n]+)",\s*\(\) => \{([^}]+\(\) => \{\}\);)\s*\}\s*\)/)
  assert.ok(configuration, 'EntryAbility must configure the WebHost back script and fallback')
  assert.match(ability, /async onDestroy\(\): Promise<void> \{\s*WebHost\.configureBackNavigation\(""\)/)

  const runBack = new Function('window', `return (${configuration[1]})`)
  const unhandled = new Function(configuration[2])
  const {installOverlayBack, registerOverlay} = evaluate(await build({entryPoints: ['src/shared/overlayStack.ts'], bundle: true, write: false, format: 'cjs', platform: 'node'}))
  const originalWindow = globalThis.window
  const appWindow = new EventTarget()
  const calls = []
  const context = {moveAbilityToBackground: async () => calls.push('background')}
  // WebHost treats only the serialized result "true" as handled.
  const systemBack = () => {
    const handled = String(runBack(appWindow)) === 'true'
    if (!handled) unhandled.call({context})
    return handled
  }
  globalThis.window = appWindow
  try {
    installOverlayBack()
    const closePage = registerOverlay({}, () => {
      calls.push('page')
      closePage()
    })
    const closeDialog = registerOverlay({}, () => {
      calls.push('dialog')
      closeDialog()
    })
    assert.equal(systemBack(), true)
    assert.deepEqual(calls, ['dialog'])
    assert.equal(systemBack(), true)
    assert.deepEqual(calls, ['dialog', 'page'])
    assert.equal(systemBack(), false)
    assert.deepEqual(calls, ['dialog', 'page', 'background'])
  } finally {
    globalThis.window = originalWindow
  }
})

test('OHOS build marker takes precedence over Android UA; ordinary four-platform builds keep their detection', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const originalTauri = globalThis.isTauri
  try {
    for (const [marker, ua, touches, shell, expected] of [
      ['ohos', 'Mozilla Android HarmonyOS', 5, true, 'ohos'],
      ['ohos', 'Linux; OpenHarmony', 5, true, 'ohos'],
      ['', 'Android', 5, true, 'android'],
      ['', 'iPhone', 5, true, 'ios'],
      ['', 'Macintosh', 5, true, 'ios'],
      ['', 'Macintosh', 0, true, 'desktop'],
      ['', 'Windows NT', 0, true, 'desktop'],
      ['ohos', 'Android', 5, false, 'desktop']
    ]) {
      globalThis.isTauri = shell
      Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {userAgent: ua, maxTouchPoints: touches}})
      const output = await build({entryPoints: ['src/services/platform.ts'], bundle: true, write: false, format: 'cjs', platform: 'node', define: {'import.meta.env': JSON.stringify({VITE_BILIMUSIC_PLATFORM: marker})}})
      const p = evaluate(output)
      assert.equal(p.isOHOS ? 'ohos' : p.isAndroid ? 'android' : p.isIOS ? 'ios' : 'desktop', expected)
      assert.equal(p.isMobile, expected !== 'desktop')
      assert.equal(p.supportsSafeAreaTweak, expected === 'android' || expected === 'ohos')
    }
  } finally {
    globalThis.isTauri = originalTauri
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  }
})

test('OHOS reuses native audio transport with real Tauri Channel delivery and playback arguments', async () => {
  const originalWindow = globalThis.window
  globalThis.window = {crypto: webcrypto}
  const calls = []
  let channel
  mockIPC((command, args) => {
    assert.ok(command.startsWith('plugin:ohos-player|'), command)
    calls.push({command, args})
    if (command.endsWith('|observe')) channel = args.handler
    if (command.endsWith('|snapshot')) return {id: 'song', status: 'paused', position: 4, duration: 120}
  })
  try {
    const audio = evaluate(await build({entryPoints: ['src/features/player/ohosAudio.ts'], bundle: true, write: false, format: 'cjs', platform: 'node'}))
    const states = []
    await audio.observeOHOSAudio(s => states.push(s))
    assert.equal(states[0].position, 4)
    window.__TAURI_INTERNALS__.runCallback(channel.id, {index: 0, message: {id: 'song', status: 'playing', position: 10, rate: 1.5}})
    assert.equal(states.at(-1).position, 10)
    assert.ok(audio.ohosPlaybackClock() >= 10)
    await audio.playOHOSAudio({id: 'song', title: '歌曲', artist: '歌手', album: '专辑', durationSeconds: 120}, 'http://127.0.0.1:1234/media', 4, 0.7, true, 'collection', 1.5)
    assert.deepEqual(calls.at(-1).args, {
      mixWithOthersEnabled: false,
      mixWithOthersRevision: 0,
      loudnessEnabled: false,
      loudnessRevision: 0,
      loudnessGainDb: 0,
      url: 'http://127.0.0.1:1234/media',
      id: 'song',
      title: '歌曲',
      artist: '歌手',
      album: '专辑',
      coverUrl: undefined,
      durationSeconds: 120,
      liked: false,
      position: 4,
      volume: 0.7,
      playing: true,
      collectionRef: 'collection',
      rate: 1.5
    })
    await audio.controlOHOSAudio('mix-with-others', 1, 42)
    assert.deepEqual(calls.at(-1).args, {action: 'mix-with-others', value: 1, settingsRevision: 42})
    await audio.controlOHOSAudio('pause')
    assert.equal(calls.at(-1).args.action, 'pause')
  } finally {
    clearMocks()
    globalThis.window = originalWindow
  }
})

test('HarmonyOS uses the default network for playback and rechecks when returning to the app', async () => {
  const originals = Object.fromEntries(['window', 'document', 'navigator', 'isTauri'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const appWindow = Object.assign(new EventTarget(), {crypto: webcrypto})
  const appDocument = Object.assign(new EventTarget(), {hidden: false})
  let online = true
  let requests = 0
  let cacheReads = 0
  const cached = {id: 'cached', source: {bvid: 'BVCached', cid: 1, page: 1}}
  const streaming = {id: 'streaming', source: {bvid: 'BVStreaming', cid: 2, page: 1}}
  const settle = () => new Promise(resolve => setImmediate(resolve))
  try {
    for (const [key, value] of Object.entries({
      window: appWindow,
      document: appDocument,
      isTauri: true,
      navigator: {userAgent: 'HarmonyOS Android', maxTouchPoints: 5, onLine: false}
    }))
      Object.defineProperty(globalThis, key, {configurable: true, value})
    mockIPC((command, args) => {
      assert.equal(command, 'plugin:ohos-player|control')
      assert.deepEqual(args, {action: 'networkOnline'})
      requests++
      return online
    })
    const {offlineUnavailable, startOfflinePlayback, useOfflinePlayback, waitForOfflineLibrary} = evaluate(
      await build({
        entryPoints: ['src/features/player/offlinePlayback.ts'],
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'node',
        define: {'import.meta.env': JSON.stringify({VITE_BILIMUSIC_PLATFORM: 'ohos'})}
      })
    )
    startOfflinePlayback(async () => {
      cacheReads++
      return [cached]
    })
    await settle()
    assert.equal(requests, 1)
    assert.equal(cacheReads, 0)
    assert.equal(offlineUnavailable(streaming), false)

    online = false
    appWindow.dispatchEvent(new Event('offline'))
    await settle()
    assert.equal(useOfflinePlayback.getState().offline, true)
    assert.equal(cacheReads, 1)
    assert.equal(offlineUnavailable(streaming), true)
    assert.equal(offlineUnavailable(cached), false)

    const probe = Promise.withResolvers()
    online = probe.promise
    appDocument.dispatchEvent(new Event('visibilitychange'))
    const waiting = waitForOfflineLibrary().then(() => true)
    assert.equal(await Promise.race([waiting, settle().then(() => false)]), false)
    probe.resolve(true)
    await waiting
    await settle()
    assert.equal(useOfflinePlayback.getState().offline, false)
    assert.equal(offlineUnavailable(streaming), false)
    assert.equal(cacheReads, 1)
  } finally {
    clearMocks()
    for (const [key, descriptor] of Object.entries(originals)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('OHOS playback and theme channels are registered and granted to the main window', () => {
  const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
  const handler = source('native/ohos-player/src/lib.rs').match(/generate_handler!\[([^\]]+)\]/)?.[1]
  const commands = source('native/ohos-player/build.rs').match(/Builder::new\(&\[([^\]]+)\]/)?.[1]
  const grants = source('native/ohos-player/permissions/default.toml').match(/^permissions\s*=\s*\[([^\]]+)\]/m)?.[1]
  assert.match(source('scripts/ohos.py'), /['"]ohos-player:default['"]/)
  for (const name of ['observe', 'observe_system_theme']) {
    assert.ok(
      handler?.split(',').some(item => item.trim() === name),
      'missing handler: ' + name
    )
    assert.ok(commands?.includes('"' + name + '"'), 'missing permission generation: ' + name)
    const permission = 'allow-' + name.replaceAll('_', '-')
    assert.ok(grants?.includes('"' + permission + '"'), 'missing default permission: ' + permission)
  }
})

test('OHOS Cargo manifest overlay strips target-only feature dependencies such as endpoint-lab', t => {
  const candidates = process.env.BILIMUSIC_PYTHON ? [process.env.BILIMUSIC_PYTHON] : ['python3', 'python3.14', 'python3.13', 'python3.12', 'python']
  const python = candidates.find(command => spawnSync(command, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3,12) else 1)']).status === 0)
  if (!python) {
    t.skip('Python 3.12+ is not installed in this environment')
    return
  }
  const scriptsDir = fileURLToPath(new URL('../scripts', import.meta.url))
  const cargoTomlPath = fileURLToPath(new URL('../src-tauri/Cargo.toml', import.meta.url))
  const probe = `
import json, pathlib, sys, tomllib
sys.path.insert(0, sys.argv[1])
import ohos
manifest = pathlib.Path(sys.argv[2]).read_text(encoding='utf-8')
rendered = ohos.render_overlay_manifest(manifest, root=pathlib.Path('/repo'), sources=pathlib.Path('/sources'))
data = tomllib.loads(rendered)
print(json.dumps({
  'features': data.get('features', {}),
  'deps': sorted(set(data.get('dependencies', {})) | set(data.get('build-dependencies', {})) | {
    name for target in data.get('target', {}).values() for name in target.get('dependencies', {})
  }),
  'optionalDeps': sorted({
    name
    for table in [data.get('dependencies', {}), data.get('build-dependencies', {}), *(target.get('dependencies', {}) for target in data.get('target', {}).values())]
    for name, spec in table.items()
    if isinstance(spec, dict) and spec.get('optional')
  }),
}))
`
  const result = spawnSync(python, ['-c', probe, scriptsDir, cargoTomlPath], {encoding: 'utf8'})
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const parsed = JSON.parse(result.stdout)
  assert.deepEqual(parsed.features['endpoint-lab'], [])
  assert.deepEqual(parsed.features['plugin-testbed'], ['axum/ws'])
  const deps = new Set(parsed.deps)
  const optionalDeps = new Set(parsed.optionalDeps)
  const features = new Set(Object.keys(parsed.features))
  for (const [feature, entries] of Object.entries(parsed.features)) {
    for (const entry of entries) {
      if (entry.startsWith('dep:')) {
        assert.ok(optionalDeps.has(entry.slice(4)), `OHOS overlay feature ${feature} references missing optional dep ${entry}`)
      } else if (entry.includes('/')) {
        const prefix = entry.split('/')[0]
        if (prefix.endsWith('?')) {
          const base = prefix.slice(0, -1)
          assert.ok(optionalDeps.has(base) || features.has(base), `OHOS overlay feature ${feature} references missing optional dep/feature ${entry}`)
        } else {
          assert.ok(deps.has(prefix) || features.has(prefix), `OHOS overlay feature ${feature} references missing dep/feature ${entry}`)
        }
      } else {
        assert.ok(features.has(entry) || optionalDeps.has(entry), `OHOS overlay feature ${feature} references unknown feature ${entry}`)
      }
    }
  }
})
