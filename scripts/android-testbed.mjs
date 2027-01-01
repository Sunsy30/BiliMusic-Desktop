// Repeatable steps for the Android testbed debug package: versioned
// applicationId, generated Activity hooks and the canonical APK sidecar.
import {createHash} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

export const TESTBED_CONTRACT = 'bilimusic.plugin-testbed/1'
export const HOST_API_VERSION = 2
export const TESTBED_ACTIVITY_IMPORT = 'import app.bilimusic.plugins.TestbedLaunch'
const GRADLE_PATH = 'app/build.gradle.kts'
const PROPERTIES_PATH = 'app/tauri.properties'

function isAsciiLetter(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isPackageSegment(segment) {
  if (segment.length === 0 || !isAsciiLetter(segment.charCodeAt(0))) return false
  for (let index = 1; index < segment.length; index += 1) {
    const code = segment.charCodeAt(index)
    if (!isAsciiLetter(code) && !(code >= 48 && code <= 57) && code !== 95) return false
  }
  return true
}

function isPackageName(value) {
  if (typeof value !== 'string') return false
  const segments = value.split('.')
  return segments.length >= 2 && segments.every(isPackageSegment)
}

function skipHorizontalSpace(line, cursor) {
  let index = cursor
  while (line[index] === ' ' || line[index] === '\t') index += 1
  return index
}

function parseApplicationIdLine(line) {
  let cursor = skipHorizontalSpace(line, 0)
  if (!line.startsWith('applicationId', cursor)) return null
  cursor = skipHorizontalSpace(line, cursor + 'applicationId'.length)
  if (line[cursor] !== '=') return null
  cursor = skipHorizontalSpace(line, cursor + 1)
  if (line[cursor] !== '"') return null
  const start = cursor + 1
  const end = line.indexOf('"', start)
  if (end < 0 || line.slice(end + 1).trim() !== '') return null
  return {start, end, value: line.slice(start, end)}
}

function findApplicationId(gradle) {
  const lines = gradle.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const parsed = parseApplicationIdLine(lines[index])
    if (parsed) return {index, ...parsed}
  }
  return null
}

export function testbedApplicationId(basePackage, versionCode) {
  if (!isPackageName(basePackage)) {
    throw new Error(`invalid Android applicationId: ${basePackage}`)
  }
  if (!Number.isInteger(versionCode) || versionCode <= 0) {
    throw new Error(`invalid Android versionCode: ${versionCode}`)
  }
  return `${basePackage}.testbed.v${versionCode}`
}

export function patchApplicationId(gradle, applicationId) {
  if (!isPackageName(applicationId)) {
    throw new Error(`invalid Android applicationId: ${applicationId}`)
  }
  const found = findApplicationId(gradle)
  if (!found) throw new Error('Android app/build.gradle.kts has no applicationId assignment')
  const lines = gradle.split('\n')
  const line = lines[found.index]
  lines[found.index] = `${line.slice(0, found.start)}${applicationId}${line.slice(found.end)}`
  const next = lines.join('\n')
  if (findApplicationId(next)?.value !== applicationId) throw new Error('Android applicationId patch failed')
  return next
}

export function patchMainActivity(source) {
  if (!/class\s+MainActivity\s*:\s*TauriActivity\(\)/u.test(source)) {
    throw new Error('Unexpected Android MainActivity template')
  }
  let next = source
  if (!next.includes('import android.content.Intent')) {
    next = next.replace(/(package [^\n]+\n)/u, '$1\nimport android.content.Intent\n')
  }
  if (!next.includes(TESTBED_ACTIVITY_IMPORT)) {
    next = next.replace(/(import android\.content\.Intent\n)/u, `$1${TESTBED_ACTIVITY_IMPORT}\n`)
    if (!next.includes(TESTBED_ACTIVITY_IMPORT)) {
      next = next.replace(/(package [^\n]+\n)/u, `$1\n${TESTBED_ACTIVITY_IMPORT}\n`)
    }
  }
  const create = /(override\s+fun\s+onCreate\s*\([^)]*\)\s*\{\n)/u
  if (!create.test(next)) throw new Error('Android MainActivity has no onCreate body')
  if (!next.includes('TestbedLaunch.onCreate(this, intent)')) {
    next = next.replace(create, '$1    TestbedLaunch.onCreate(this, intent)\n')
  }
  if (!next.includes('override fun onNewIntent(')) {
    const end = next.lastIndexOf('}')
    if (end < 0) throw new Error('Android MainActivity has no closing brace')
    next = `${next.slice(0, end).trimEnd()}\n\n` + '  override fun onNewIntent(intent: Intent) {\n' + '    TestbedLaunch.onNewIntent(this, intent)\n' + '    super.onNewIntent(intent)\n' + '  }\n' + next.slice(end)
  }
  return next
}

export function patchLargeScreenMainActivity(source) {
  if (source.includes('TestbedLaunch.')) return source
  if (!/class\s+CarPlayerActivity\s*:\s*TauriActivity\(\)/u.test(source)) {
    throw new Error('Unexpected Android large-screen MainActivity template')
  }
  let next = source
  if (!next.includes(TESTBED_ACTIVITY_IMPORT)) {
    next = next.replace(/(import app\.bilimusic\.player\.WebViewVersion\n)/u, `$1${TESTBED_ACTIVITY_IMPORT}\n`)
  }
  // Forward the launchId extra from the native launcher to the Tauri activity.
  next = next.replace('startActivity(Intent(this, CarPlayerActivity::class.java))', 'startActivity(Intent(intent).setClass(this, CarPlayerActivity::class.java))')
  const create = /(class\s+CarPlayerActivity[\s\S]*?override\s+fun\s+onCreate\s*\([^)]*\)\s*\{\n)/u
  if (!create.test(next)) throw new Error('Android CarPlayerActivity has no onCreate body')
  next = next.replace(create, '$1        TestbedLaunch.onCreate(this, intent)\n')
  if (!next.includes('override fun onNewIntent(')) {
    const classStart = next.indexOf('class CarPlayerActivity')
    const end = next.lastIndexOf('}')
    if (classStart < 0 || end < 0) throw new Error('Android CarPlayerActivity has no closing brace')
    next = `${next.slice(0, end).trimEnd()}\n\n` + '    override fun onNewIntent(intent: Intent) {\n' + '        TestbedLaunch.onNewIntent(this, intent)\n' + '        super.onNewIntent(intent)\n' + '    }\n' + next.slice(end)
  }
  return next
}

export function sidecarRecord({applicationId, versionName, versionCode, hostApiVersion = HOST_API_VERSION, contract = TESTBED_CONTRACT, sha256}) {
  if (typeof applicationId !== 'string' || applicationId.length === 0) throw new Error('sidecar applicationId is required')
  if (typeof versionName !== 'string' || versionName.length === 0) throw new Error('sidecar versionName is required')
  if (!Number.isInteger(versionCode) || versionCode <= 0) throw new Error('sidecar versionCode is required')
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) throw new Error('sidecar sha256 is required')
  return {applicationId, versionName, versionCode, hostVersion: versionName, hostApiVersion, contract, sha256}
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function writeSidecar(apkPath, options) {
  const bytes = await readFile(apkPath)
  const record = sidecarRecord({...options, sha256: sha256Hex(bytes)})
  await writeFile(`${apkPath}.sidecar.json`, `${JSON.stringify(record, null, 2)}\n`)
  return record
}

function parseProperties(text) {
  return Object.fromEntries(
    text
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.startsWith('#'))
      .map(line => {
        const index = line.indexOf('=')
        return index < 0 ? [line, ''] : [line.slice(0, index).trim(), line.slice(index + 1).trim()]
      })
  )
}

function property(properties, name) {
  return properties[name] ?? properties[`tauri.android.${name}`] ?? ''
}

function parseApplicationId(gradle) {
  const found = findApplicationId(gradle)
  if (!found) throw new Error('Android app/build.gradle.kts has no applicationId assignment')
  return found.value
}

function generatedRoot() {
  return new URL('../src-tauri/gen/android/', import.meta.url)
}

async function run(command, args, options = {}) {
  const result = spawnSync(command, args, {stdio: 'inherit', shell: process.platform === 'win32', ...options})
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

async function configure({largeScreen = false} = {}) {
  const root = generatedRoot()
  const gradleFile = new URL(GRADLE_PATH, root)
  const gradle = await readFile(gradleFile, 'utf8')
  const standard = largeScreen ? 'app.bilimusic.large' : 'app.bilimusic.mobile'
  const properties = parseProperties(await readFile(new URL(PROPERTIES_PATH, root), 'utf8'))
  const versionCode = Number(property(properties, 'versionCode'))
  if (!Number.isInteger(versionCode) || versionCode <= 0) {
    throw new Error('src-tauri/gen/android/app/tauri.properties has no valid versionCode')
  }
  const applicationId = testbedApplicationId(standard, versionCode)
  await writeFile(gradleFile, patchApplicationId(gradle, applicationId))
  console.log(`Android testbed: applicationId ${applicationId} (versionCode ${versionCode}).`)
  return {applicationId, versionCode, versionName: property(properties, 'versionName')}
}

async function reset({largeScreen = false} = {}) {
  const root = generatedRoot()
  const gradleFile = new URL(GRADLE_PATH, root)
  const gradle = await readFile(gradleFile, 'utf8')
  const standard = largeScreen ? 'app.bilimusic.large' : 'app.bilimusic.mobile'
  await writeFile(gradleFile, patchApplicationId(gradle, standard))
  console.log(`Android testbed: restored standard applicationId ${standard}.`)
  return {applicationId: standard}
}

async function sidecarCommand(apkPath, {largeScreen = false} = {}) {
  const root = generatedRoot()
  const gradle = await readFile(new URL(GRADLE_PATH, root), 'utf8')
  const properties = parseProperties(await readFile(new URL(PROPERTIES_PATH, root), 'utf8'))
  const applicationId = parseApplicationId(gradle)
  const versionCode = Number(property(properties, 'versionCode'))
  const versionName = property(properties, 'versionName')
  if (!Number.isInteger(versionCode) || versionCode <= 0 || versionName.length === 0) {
    throw new Error('src-tauri/gen/android/app/tauri.properties has no valid version information')
  }
  if (!largeScreen && applicationId === 'app.bilimusic.mobile') {
    console.warn('Android testbed: warning: applicationId is the standard package; run configure for a testbed build.')
  }
  const record = await writeSidecar(apkPath, {applicationId, versionName, versionCode})
  console.log(`Android testbed: wrote ${apkPath}.sidecar.json (${record.applicationId}, sha256 ${record.sha256}).`)
  return record
}

async function buildCommand({largeScreen = false, target = 'x86_64'} = {}) {
  await run('node', ['scripts/android-prepare.mjs', ...(largeScreen ? ['--large-screen'] : [])])
  await configure({largeScreen})
  await run('pnpm', ['run', 'tauri', 'android', 'build', '--apk', '--debug', '--target', target, '--features', 'plugin-testbed'])
  const outputs = new URL(`app/build/outputs/apk/${target}/debug/`, generatedRoot())
  const apkPath = new URL('app-debug.apk', outputs)
  try {
    await readFile(apkPath)
  } catch {
    console.log(`Android testbed: build finished; pass the produced APK to "node scripts/android-testbed.mjs sidecar <apk>".`)
    return
  }
  return sidecarCommand(fileURLToPath(apkPath), {largeScreen})
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2)
  const largeScreen = args.includes('--large-screen')
  if (command === 'configure') await configure({largeScreen})
  else if (command === 'reset') await reset({largeScreen})
  else if (command === 'sidecar') {
    const apk = args.find(arg => !arg.startsWith('--'))
    if (!apk) throw new Error('usage: node scripts/android-testbed.mjs sidecar <apk> [--large-screen]')
    await sidecarCommand(apk, {largeScreen})
  } else if (command === 'build') {
    const index = args.indexOf('--target')
    await buildCommand({largeScreen, target: index >= 0 ? args[index + 1] : 'x86_64'})
  } else {
    throw new Error('usage: node scripts/android-testbed.mjs <configure|reset|sidecar|build> [options]')
  }
}
