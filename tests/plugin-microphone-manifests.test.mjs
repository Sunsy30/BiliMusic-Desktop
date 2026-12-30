import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {editionManifest} from '../scripts/android-manifest.mjs'

test('iOS provides a localized system microphone usage description', async () => {
  const plist = await readFile(new URL('../src-tauri/Info.ios.plist', import.meta.url), 'utf8')
  assert.match(plist, /<key>NSMicrophoneUsageDescription<\/key>\s*<string>[^<]*听歌识曲[^<]*<\/string>/)
})

test('both Android editions request microphone permission without requiring the hardware', () => {
  const template = '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application><activity android:name=".MainActivity"></activity></application></manifest>'
  for (const large of [false, true]) {
    const xml = editionManifest(editionManifest(template, large), large)
    assert.equal((xml.match(/<uses-permission android:name="android\.permission\.RECORD_AUDIO"/g) ?? []).length, 1)
    assert.equal((xml.match(/<uses-feature android:name="android\.hardware\.microphone" android:required="false"/g) ?? []).length, 1)
  }
})

test('HarmonyOS generates microphone permission with a foreground ability and a localized reason', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bilimusic-microphone-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const fixtures = {
    'build-profile.json5': {app: {products: [{}]}},
    'AppScope/app.json5': {app: {}},
    'entry/src/main/module.json5': {module: {abilities: [{name: 'TestAbility'}]}},
    'entry/src/main/resources/base/element/string.json': {string: [{name: 'EntryAbility_label', value: 'old'}]}
  }
  for (const [name, value] of Object.entries(fixtures)) {
    const file = join(root, name)
    await mkdir(dirname(file), {recursive: true})
    await writeFile(file, JSON.stringify(value))
  }
  const parser = join(root, 'parser.cjs')
  await writeFile(parser, 'module.exports = JSON')
  const script = fileURLToPath(new URL('../scripts/ohos-manifest.mjs', import.meta.url))
  for (let i = 0; i < 2; i++) execFileSync(process.execPath, [script, parser, root, '{"version":"0.4.8","code":40800,"target":"26.0.0"}', 'com.example.bilimusic'])
  const read = async name => JSON.parse(await readFile(join(root, name), 'utf8'))
  const {app} = await read('AppScope/app.json5')
  assert.equal(app.bundleName, 'com.example.bilimusic')
  const {module} = await read('entry/src/main/module.json5')
  assert.deepEqual(
    module.requestPermissions.filter(item => item.name === 'ohos.permission.MICROPHONE'),
    [{name: 'ohos.permission.MICROPHONE', reason: '$string:plugin_microphone_reason', usedScene: {abilities: ['TestAbility'], when: 'inuse'}}]
  )
  const {string} = await read('entry/src/main/resources/base/element/string.json')
  const reasons = string.filter(item => item.name === 'plugin_microphone_reason')
  assert.equal(reasons.length, 1)
  assert.match(reasons[0].value, /听歌识曲/)
})
