import {execFileSync} from 'node:child_process'
import {appendFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

const installers = {
  macos: {os: 'macos-15', target: 'aarch64-apple-darwin', bundle: 'dmg', artifact: 'bilimusic-macos', path: 'src-tauri/target/release/bundle/dmg/*.dmg'},
  linux: {os: 'ubuntu-24.04', target: 'x86_64-unknown-linux-gnu', bundle: 'deb', artifact: 'bilimusic-linux', path: 'src-tauri/target/release/bundle/deb/*.deb'},
  windows: {os: 'windows-latest', target: 'x86_64-pc-windows-msvc', bundle: 'nsis', artifact: 'bilimusic-windows', path: 'src-tauri/target/release/bundle/nsis/*.exe'}
}
const desktop = Object.keys(installers)
const all = ['web', 'windowsTests', ...desktop, 'android', 'armv7', 'ios', ...desktop.map(os => 'bundle-' + os)]
// Add the union of all affected jobs. A new, unclassified input gets the full build.
const rules = [
  [/^(?:docs\/changes\/[\w.-]+\.json|docs\/.+\.md|README\.md|CHANGELOG\.md)$/, []],
  [/^scripts\/android-check-armv7\.sh$/, ['armv7']],
  [/^(?:native\/android-player\/.*(?:\.rs|Cargo\.toml)|src-tauri\/tauri\.large-screen\.conf\.json)$/, ['android', 'armv7']],
  [/^(?:native\/android-player\/|src-tauri\/(?:android\/|capabilities\/android\.|tauri\.(?:android|large-screen)\.)|scripts\/(?:tasks\/)?android[.-]|\.github\/workflows\/android\.yml$)/, ['android']],
  [/^(?:native\/ios-player\/|src-tauri\/(?:capabilities\/ios\.|.*\.ios\.)|scripts\/(?:tasks\/)?ios[.-]|\.github\/workflows\/ios\.yml$)/, ['ios']],
  [/^(?:src-tauri\/.*\.macos\.|scripts\/macos-)/, ['macos', 'bundle-macos']],
  [/^src-tauri\/(?:installer-hooks\.nsh|tests-windows\.manifest|tauri\.windows\.)/, ['windows', 'windowsTests', 'bundle-windows']],
  [/^src-tauri\/tauri\.linux\./, ['linux', 'bundle-linux']],
  [/^tests\/(?:native\/)?macos-/, ['macos']],

  [/^src-tauri\/src.*\/windows[_./]/, ['windows', 'windowsTests']],
  [/^src-tauri\/src.*\/macos[_./]/, ['macos']],
  [/^src-tauri\/src.*\/ios[_./]/, ['ios']],
  [/^src-tauri\/src.*\/android[_./]/, ['android', 'armv7']],
  [/^(?:src-tauri\/src.*\/ohos[_./]|native\/ohos-player\/|platforms\/ohos\/|scripts\/(?:tasks\/)?ohos[.-])/, ['linux']],
  [/^(?:src-tauri\/src\/testbed\/|src-tauri\/src\/infrastructure\/plugins\/testbed_overlay)/, ['linux', 'windows', 'armv7']],
  [/^src-tauri\/tests\/fixtures\/plugin-testbed\//, ['linux', 'windows']],
  [/^(?:src-tauri\/src|crates\/[^/]+\/src)\/.*\.rs$/, ['linux', 'armv7']],
  [/^(?:src-tauri\/(?:src|tests|migrations|migrations_recommendation|examples)\/|crates\/[^/]+\/(?:src|tests)\/|src-tauri\/(?:deny\.toml|unsafe-allowlist\.json)$)/, ['linux']],
  [/^(?:packages\/plugin-|plugins\/|scripts\/plugins\/|docs\/plugin-platform\/|src\/services\/(?:applicationServiceRoutes\.json|permissionLabels\.generated\.ts|bindings\.gen\.ts)$)/, ['linux', 'windowsTests']],
  [/^(?:src\/|public\/|tests\/|scripts\/ui\/|\.storybook\/|index\.html$|eslint\.config\.js$|scripts\/eslint-warning-budget\.json$)/, ['web']]
]

function jobsFor(files) {
  if (!files.length) return new Set(all)
  const jobs = new Set()
  for (const file of files) {
    const rule = rules.find(([pattern]) => pattern.test(file))
    if (!rule) return new Set(all)
    for (const job of rule[1]) jobs.add(job)
  }
  return jobs
}

export function buildScope({event, files = [], full = false, target = 'all', unchanged = false}) {
  const manual = event === 'workflow_dispatch'
  const nightly = event === 'schedule'
  let jobs = jobsFor(files)
  if (manual) {
    if (target !== 'all' && !desktop.includes(target)) throw Error('Invalid desktop target')
    jobs = new Set([target, 'bundle-' + target])
    // Run all desktop native suites and preview installers without mobile.
    if (target === 'all') jobs = new Set(all.filter(job => !['ios', 'android', 'armv7'].includes(job)))
    else if (target === 'windows') jobs.add('windowsTests')
  } else if (nightly) jobs = new Set(unchanged ? [] : all)
  else if (full) jobs = new Set(all)
  const native = desktop.filter(os => jobs.has(os)).map(os => installers[os].os)
  const bundles = desktop.filter(os => jobs.has('bundle-' + os)).map(os => installers[os])
  return {
    checks: jobs.size > 0,
    windowsTests: jobs.has('windowsTests'),
    android: jobs.has('android'),
    armv7: jobs.has('armv7'),
    ios: jobs.has('ios'),
    native,
    bundles
  }
}

export function changedFiles(base, cwd = process.cwd()) {
  if (!/^[a-f0-9]{40}$/.test(base)) return []
  try {
    return execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'], {cwd, encoding: 'utf8'}).split('\0').filter(Boolean)
  } catch {
    console.warn('Diff unavailable, running full validation')
    return []
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {BASE, GITHUB_EVENT_NAME: event, GITHUB_SHA, FULL, DESKTOP_TARGET, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY} = process.env
  const files = changedFiles(BASE)
  const scope = buildScope({event, files, full: FULL === 'true', target: DESKTOP_TARGET || 'all', unchanged: Boolean(BASE && BASE === GITHUB_SHA)})
  for (const [key, value] of Object.entries(scope)) appendFileSync(GITHUB_OUTPUT, key + '=' + JSON.stringify(value) + '\n')
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, ['### CI scope', 'Changed files: ' + files.length, '', '```json', JSON.stringify(scope, null, 2), '```', ''].join('\n'))
}
