import {strict as assert} from 'node:assert'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {buildScope, changedFiles} from '../scripts/ci-build-scope.mjs'

const route = (...files) => buildScope({event: 'pull_request', files})
const idle = {checks: false, native: [], windowsTests: false, bundles: [], android: false, armv7: false, ios: false}
const web = {...idle, checks: true}
const full = route('pnpm-lock.yaml')

test('documentation stays cheap and product UI keeps both web checks without installers', () => {
  assert.deepEqual(route('docs/changes/236.json', 'docs/CI.md', 'README.md'), idle)
  assert.deepEqual(route('src/app.ts', 'src/theme.css', 'tests/app.test.ts', 'docs/changes/a.json'), web)
  assert.deepEqual(buildScope({event: 'push', files: ['scripts/ui/virtual.mjs']}), web)
})

test('shared Rust checks the 32-bit car host without requiring an APK', () => {
  for (const path of ['src-tauri/src/plugin_runtime/worker/logging.rs', 'crates/plugin-platform-codec/src/lib.rs']) {
    assert.deepEqual(route(path), {...web, native: ['ubuntu-24.04'], armv7: true})
  }
  assert.deepEqual(route('scripts/android-check-armv7.sh'), {...web, armv7: true})
  for (const path of ['native/android-player/src/lib.rs', 'native/android-player/Cargo.toml', 'src-tauri/src/android_playback.rs', 'src-tauri/tauri.large-screen.conf.json']) {
    assert.deepEqual(route(path), {...web, android: true, armv7: true})
  }
  assert.deepEqual(route('native/android-player/android/src/main/Player.kt'), {...web, android: true})
})

test('union across platforms and contracts never drops an affected job', () => {
  assert.deepEqual(route('native/ios-player/a.swift'), {...web, ios: true})
  assert.deepEqual(route('scripts/android-target.mjs'), {...web, android: true})
  assert.deepEqual(route('src-tauri/src/ios_playback.rs', 'native/android-player/src/lib.rs', 'src-tauri/src/app.rs'), {...web, ios: true, android: true, armv7: true, native: ['ubuntu-24.04']})
  for (const path of ['packages/plugin-platform/platform.js', 'docs/plugin-platform/m5-compat-lock.json', 'packages/plugin-sdk/src/index.ts']) {
    assert.deepEqual(route(path), {...web, native: ['ubuntu-24.04'], windowsTests: true})
  }
  assert.deepEqual(route('src-tauri/src/ohos_playback.rs'), {...web, native: ['ubuntu-24.04']})
  assert.deepEqual(route('src-tauri/src/windows_taskbar.rs'), {...web, native: ['windows-latest'], windowsTests: true})
  assert.deepEqual(route('src-tauri/src/global_shortcuts/macos.rs'), {...web, native: ['macos-15']})
  for (const path of ['src-tauri/src/testbed/host.rs', 'src-tauri/src/testbed/control.rs', 'src-tauri/src/infrastructure/plugins/testbed_overlay.rs']) {
    assert.deepEqual(route(path), {...web, native: ['ubuntu-24.04', 'windows-latest'], armv7: true})
  }
  assert.deepEqual(route('src-tauri/tests/fixtures/plugin-testbed/v1/contract.json'), {...web, native: ['ubuntu-24.04', 'windows-latest']})
  assert.deepEqual(
    route('src-tauri/tauri.windows.conf.json').bundles.map(x => x.bundle),
    ['nsis']
  )
})

test('critical inputs, missing diffs, explicit label and changed nightly run full validation', () => {
  assert.deepEqual(
    full.bundles.map(x => x.bundle),
    ['dmg', 'deb', 'nsis']
  )
  assert.deepEqual(full.native, ['macos-15', 'ubuntu-24.04', 'windows-latest'])
  assert.ok(full.checks && full.android && full.armv7 && full.ios && full.windowsTests)
  for (const path of ['src-tauri/Cargo.lock', 'scripts/tasks/frontend.mjs', '.github/workflows/build.yml', 'unknown']) {
    assert.deepEqual(route('src/app.ts', path), full)
  }
  assert.deepEqual(route(), full)
  assert.deepEqual(buildScope({event: 'pull_request', files: ['README.md'], full: true}), full)
  assert.deepEqual(buildScope({event: 'schedule', files: ['src/app.ts']}), full)
  assert.deepEqual(buildScope({event: 'schedule', unchanged: true}), idle)
})

test('manual desktop defaults to the existing three installers and never builds mobile', () => {
  const manual = target => buildScope({event: 'workflow_dispatch', target})
  assert.deepEqual(manual(), {...full, android: false, armv7: false, ios: false})
  for (const [i, target] of ['macos', 'linux', 'windows'].entries()) {
    const selected = manual(target)
    assert.deepEqual(selected.bundles, [full.bundles[i]])
    assert.deepEqual(selected.native, [full.bundles[i].os])
    assert.ok(!selected.android && !selected.armv7 && !selected.ios)
  }
  assert.throws(() => manual('android'))
})

test('git comparison includes both sides of renames across cancelled pushes', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-diff-'))
  t.after(() => rmSync(cwd, {recursive: true, force: true}))
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- use the same Git installation as the CI runner across all platforms
  const git = (...args) => execFileSync('git', args, {cwd, encoding: 'utf8'}).trim()
  const commit = () => {
    git('add', '-A')
    git('-c', 'user.name=CI', '-c', 'user.email=ci@example.org', 'commit', '--no-gpg-sign', '-qm', 'test')
  }
  git('init', '-q')
  writeFileSync(join(cwd, 'important input'), 'one')
  commit()
  const base = git('rev-parse', 'HEAD')
  renameSync(join(cwd, 'important input'), join(cwd, 'README.md'))
  commit()
  writeFileSync(join(cwd, 'CHANGELOG.md'), 'two')
  commit()
  const files = changedFiles(base, cwd)
  assert.deepEqual(files.sort(), ['CHANGELOG.md', 'README.md', 'important input'])
  assert.deepEqual(route(...files), full)
  assert.deepEqual(changedFiles('--bad', cwd), [])
})

test('desktop build workflow compiles optional endpoint-lab and plugin-testbed feature gates', () => {
  const workflow = readFileSync(new URL('../.github/workflows/build.yml', import.meta.url), 'utf8')
  assert.match(workflow, /cargo check --locked --manifest-path src-tauri\/Cargo\.toml --features endpoint-lab/)
  assert.match(workflow, /cargo check --locked --manifest-path src-tauri\/Cargo\.toml --features plugin-testbed/)
})
