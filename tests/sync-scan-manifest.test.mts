import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {editionManifest} from '../scripts/android-manifest.mjs'

const template = '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application><activity android:name=".MainActivity"></activity></application></manifest>'

test('Android phone edition requests camera permission without requiring the hardware, once', () => {
  const once = editionManifest(template)
  assert.equal((once.match(/<uses-permission android:name="android\.permission\.CAMERA"/g) ?? []).length, 1)
  assert.equal((once.match(/<uses-feature android:name="android\.hardware\.camera" android:required="false"/g) ?? []).length, 1)
  assert.equal(editionManifest(once), once)
})

test('Android large-screen edition keeps no camera permission for the scan feature', () => {
  const large = editionManifest(template, true)
  assert.doesNotMatch(large, /android\.permission\.CAMERA/)
  assert.doesNotMatch(large, /android\.hardware\.camera/)
})

test('iOS provides a localized camera usage description for sync-config scanning', async () => {
  const plist = await readFile(new URL('../src-tauri/Info.ios.plist', import.meta.url), 'utf8')
  assert.match(plist, /<key>NSCameraUsageDescription<\/key>\s*<string>[^<]*扫描[^<]*<\/string>/)
})
