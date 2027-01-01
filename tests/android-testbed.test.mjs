import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {HOST_API_VERSION, TESTBED_CONTRACT, patchApplicationId, patchLargeScreenMainActivity, patchMainActivity, sha256Hex, sidecarRecord, testbedApplicationId, writeSidecar} from '../scripts/android-testbed.mjs'

const PHONE_ACTIVITY = `package app.bilimusic.mobile

import android.content.Intent
import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
`

test('versioned applicationId uses the edition package and versionCode', () => {
  assert.equal(testbedApplicationId('app.bilimusic.mobile', 70000), 'app.bilimusic.mobile.testbed.v70000')
  assert.equal(testbedApplicationId('app.bilimusic.large', 70001), 'app.bilimusic.large.testbed.v70001')
  assert.throws(() => testbedApplicationId('bad package', 1))
  assert.throws(() => testbedApplicationId('app.bilimusic.mobile', 0))
})

test('applicationId patch is repeatable and rejects unexpected Gradle files', () => {
  const gradle = 'android {\n    namespace = "app.bilimusic.mobile"\n    applicationId = "app.bilimusic.mobile"\n}\n'
  const patched = patchApplicationId(gradle, 'app.bilimusic.mobile.testbed.v70000')
  assert.match(patched, /applicationId = "app\.bilimusic\.mobile\.testbed\.v70000"/)
  assert.match(patched, /namespace = "app\.bilimusic\.mobile"/)
  assert.equal(patchApplicationId(patched, 'app.bilimusic.mobile.testbed.v70000'), patched)
  assert.equal(patchApplicationId(patched, 'app.bilimusic.mobile'), gradle)
  assert.throws(() => patchApplicationId('plugins {}', 'app.bilimusic.mobile'))
  assert.throws(() => patchApplicationId(gradle, 'not a package'))
})

test('MainActivity forwards launchId before Tauri starts and stays idempotent', () => {
  const patched = patchMainActivity(PHONE_ACTIVITY)
  assert.match(patched, /import app\.bilimusic\.plugins\.TestbedLaunch/)
  assert.ok(patched.includes('override fun onCreate(savedInstanceState: Bundle?) {\n    TestbedLaunch.onCreate(this, intent)\n'))
  assert.ok(patched.includes('override fun onNewIntent(intent: Intent) {\n    TestbedLaunch.onNewIntent(this, intent)\n    super.onNewIntent(intent)\n  }'))
  assert.equal(patchMainActivity(patched), patched)
  assert.throws(() => patchMainActivity('package app.bilimusic.mobile\nclass Other'))
})

test('MainActivity patch adds the Intent import and rejects missing hooks', () => {
  const noIntent = PHONE_ACTIVITY.replace('import android.content.Intent\n', '')
  const patched = patchMainActivity(noIntent)
  assert.match(patched, /import android\.content\.Intent/)
  assert.match(patched, /TestbedLaunch\.onCreate\(this, intent\)/)
  assert.equal(patchMainActivity(patched), patched)
  assert.throws(() => patchMainActivity('package app.bilimusic.mobile\nimport android.os.Bundle\nclass MainActivity : TauriActivity() {}\n'))
  assert.throws(() => patchLargeScreenMainActivity('class MainActivity : AppCompatActivity()'))
})

test('large-screen launcher forwards the intent and hooks CarPlayerActivity', () => {
  const source = `package app.bilimusic.large

import android.content.Intent
import android.os.Bundle
import app.bilimusic.player.WebViewVersion

class MainActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        startActivity(Intent(this, CarPlayerActivity::class.java))
        finish()
    }
}

class CarPlayerActivity : TauriActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
    }
}
`
  const patched = patchLargeScreenMainActivity(source)
  assert.match(patched, /startActivity\(Intent\(intent\)\.setClass\(this, CarPlayerActivity::class\.java\)\)/)
  const car = patched.slice(patched.indexOf('class CarPlayerActivity'))
  assert.ok(car.includes('onCreate(savedInstanceState: Bundle?) {\n        TestbedLaunch.onCreate(this, intent)'))
  assert.match(patched, /class CarPlayerActivity[\s\S]*override fun onNewIntent\(intent: Intent\)/)
  assert.equal(patchLargeScreenMainActivity(patched), patched)
})

test('sidecar uses the canonical field set and the APK hash', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-sidecar-'))
  try {
    const apk = join(dir, 'app-debug.apk')
    const bytes = Buffer.from('fake apk bytes')
    await writeFile(apk, bytes)
    const record = await writeSidecar(apk, {
      applicationId: 'app.bilimusic.mobile.testbed.v70000',
      versionName: '0.7.0',
      versionCode: 70000
    })
    assert.deepEqual(record, {
      applicationId: 'app.bilimusic.mobile.testbed.v70000',
      versionName: '0.7.0',
      versionCode: 70000,
      hostVersion: '0.7.0',
      hostApiVersion: HOST_API_VERSION,
      contract: TESTBED_CONTRACT,
      sha256: sha256Hex(bytes)
    })
    assert.deepEqual(JSON.parse(await readFile(`${apk}.sidecar.json`, 'utf8')), record)
    assert.throws(() => sidecarRecord({applicationId: 'x', versionName: '1', versionCode: 1, sha256: 'short'}))
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
})

test('plugin renderer keeps the data-directory suffix before WebView debugging and creation', async () => {
  const service = await readFile(new URL('../src-tauri/android/plugin-host/PluginSurfaceService.kt', import.meta.url), 'utf8')
  const document = await readFile(new URL('../src-tauri/android/plugin-host/PluginDocument.kt', import.meta.url), 'utf8')
  const bridge = await readFile(new URL('../src-tauri/android/plugin-host/PluginSurfaceBridge.kt', import.meta.url), 'utf8')
  const container = await readFile(new URL('../src-tauri/android/plugin-host/PluginSurfaceContainer.kt', import.meta.url), 'utf8')
  const launch = await readFile(new URL('../src-tauri/android/plugin-host/TestbedLaunch.kt', import.meta.url), 'utf8')
  const onCreate = service.slice(service.indexOf('override fun onCreate()'), service.indexOf('override fun onBind('))
  const onBind = service.slice(service.indexOf('override fun onBind('), service.indexOf('override fun onUnbind('))
  assert.match(onCreate, /INVARIANT/)
  const suffix = onCreate.indexOf('setDataDirectorySuffix')
  assert.ok(suffix > 0, 'onCreate configures the data-directory suffix')
  assert.ok(!onCreate.includes('setWebContentsDebuggingEnabled'))
  assert.ok(onBind.indexOf('WebView.setWebContentsDebuggingEnabled(requested && debuggable)') > 0)
  assert.match(service, /FLAG_DEBUGGABLE/)
  assert.ok(!document.includes('setWebContentsDebuggingEnabled'))
  assert.match(bridge, /testbedDebugEnabled\(\)/)
  const bridgeInit = bridge.slice(bridge.indexOf('init {'), bridge.indexOf('override fun load('))
  assert.ok(bridgeInit.includes('setPrivateWebViewSupported(supportsPrivatePluginWebView(activity))'), 'capability resolves during plugin setup')
  assert.match(container, /EXTRA_DEBUG/)
  assert.match(launch, /bilimusic\.plugin\.testbed\.launchId/)
  assert.match(launch, /recordLaunch\(launchId/)
  assert.match(launch, /deliverLaunch\(launchId/)
})
