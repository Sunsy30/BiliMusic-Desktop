import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {cp, mkdir, mkdtemp, readFile, symlink, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {basename, dirname, join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {buildDesktopV4, createDesktopTrust} from '../catalog.mjs'
import {generateKeys, prepareRegistry, prepareSource, repository} from './source.mjs'
import {artworkResponses} from './artwork.mjs'
import {servePlayback} from './playback.mjs'

const [target] = process.argv.slice(2)
const checkArtwork = process.env.BILIMUSIC_QA_ARTWORK === '1'
const fixtureFileInput = process.env.BILIMUSIC_QA_FILE_INPUT_FIXTURE === '1'
const checkPlayback = process.env.BILIMUSIC_QA_PLAYBACK === '1'
const checkFault = checkPlayback || process.env.BILIMUSIC_QA_FAULT === '1'
const checkBusiness = process.env.BILIMUSIC_QA_BUSINESS === '1'
const artwork = artworkResponses()
assert.match(target ?? '', /^127\.0\.0\.1:\d+$/, 'Pass the local HarmonyOS emulator target')
const studio = process.env.DEVECO_HOME ?? '/Applications/DevEco-Studio.app/Contents'
const sdk = process.env.OHOS_HOME ?? join(studio, 'sdk/default/openharmony')
const hdc = (...args) =>
  execFileSync(join(sdk, 'toolchains/hdc'), ['-t', target, ...args], {
    encoding: 'utf8',
    timeout: args[0] === 'install' ? 120_000 : 45_000
  }).trim()
const simulator = hdc('shell', 'param get const.product.software.version')
assert.match(simulator, /^emulator\s/i, 'The target must be a local emulator')

const base = join(repository, 'artifacts/plugin-framework-optimization/acceptance-fixes')
const run = await mkdtemp(join(base, 'harmony-emulator-'))
console.log('HarmonyOS emulator evidence: ' + run)
const session = randomBytes(24).toString('hex')
const bundlePrefix = 'app.bilimusic.pluginqa.p'
const identifier = bundlePrefix + session
const keysDir = join(run, 'keys')
await mkdir(keysDir, {mode: 0o700})
const [source, {registry, packageSha256}, keys] = await Promise.all([prepareSource(run, {mobile: true, probe: 'ios-probe.mjs', checkArtwork, checkBusiness}), prepareRegistry(run, {checkArtwork, checkFault, checkBusiness, checkFilePicker: fixtureFileInput}), generateKeys(keysDir)])
const stage = join(source, 'artifacts/ohos')
const shared = join(repository, 'artifacts/ohos')
const project = join(stage, 'workspace/src-tauri/gen/ohos')
await mkdir(dirname(project), {recursive: true})
for (const name of ['sources', 'tools', 'target']) await symlink(join(shared, name), join(stage, name), 'dir')
await cp(join(shared, 'workspace/src-tauri/gen/ohos'), project, {
  recursive: true,
  filter: path => !['.hvigor', 'build', 'oh_modules', 'libs'].includes(basename(path))
})
const registrySource = join(source, 'src-tauri/src/infrastructure/plugins/mod.rs')
const original = await readFile(registrySource, 'utf8')
assert.ok(original.includes('if !cfg!(debug_assertions)'))
// Reuse optimized dependencies on the space-constrained build machine.
// Only this isolated copy allows the local test session in an optimized build.
await writeFile(registrySource, original.replace('if !cfg!(debug_assertions)\n        || session.len() != 48', 'if session.len() != 48').replaceAll('app.resonance.plugin-dev-', bundlePrefix))

const market = join(run, 'market')
const trust = join(run, 'trust.json')
const now = Math.floor(Date.now() / 1000)
await createDesktopTrust({output: trust, recoveryPrivateKey: keys.root.privatePath, publicKey: keys.old.publicPath, epoch: 1, notBefore: now - 15, expiresAt: now + 3600})
await buildDesktopV4({source: registry, output: market, trust, recoveryPublicKey: keys.root.publicPath, privateKey: keys.old.privatePath, revision: 1, expiresAt: now + 3600, firstRelease: true})
const prefix = '/session-' + session + '/plugin-registry/'
let boundaryHits = 0
let complete
const report = new Promise(resolve => {
  complete = resolve
})
const screen = join(run, 'plugin-page.jpeg')
const server = createServer(async (request, response) => {
  response.setHeader('access-control-allow-origin', '*')
  try {
    const path = new URL(request.url, 'http://localhost').pathname
    if (checkPlayback && path === '/__qa/audio.wav') return servePlayback(request, response)
    if ((checkArtwork || checkBusiness) && path.startsWith('/__qa/art/')) return artwork.serve(path, response)
    if (path === '/__qa/forbidden') {
      boundaryHits++
      return response.writeHead(200).end('The plugin left its own origin')
    }
    if (request.method === 'POST' && path.startsWith('/__qa/')) {
      let body = ''
      for await (const chunk of request) body += chunk
      const data = body ? JSON.parse(body) : {}
      const shot = /^\/__qa\/screenshot\/(daily|feed|replacement|artwork)$/.exec(path)
      if (shot) {
        const remoteScreen = '/data/local/tmp/bilimusic-' + shot[1] + '-' + session + '.jpeg'
        assert.match(hdc('shell', 'snapshot_display', '-f', remoteScreen), /success/i)
        hdc('file', 'recv', remoteScreen, join(run, shot[1] + '-page.jpeg'))
        hdc('shell', 'rm', remoteScreen)
      }
      response.writeHead(204).end()
      if (path === '/__qa/report') complete(data)
      if (path === '/__qa/view-open') {
        await delay(1500)
        const remoteScreen = '/data/local/tmp/bilimusic-extension-' + session + '.jpeg'
        assert.match(hdc('shell', 'snapshot_display', '-f', remoteScreen), /success/i)
        hdc('file', 'recv', remoteScreen, screen)
        hdc('shell', 'rm', remoteScreen)
        const {click} = data
        hdc('shell', 'uitest', 'uiInput', 'click', String(Math.round(click.x)), String(Math.round(click.y)))
      }
      return
    }
    const file = path.slice(prefix.length)
    if (!path.startsWith(prefix) || !/^[a-zA-Z0-9_./-]+$/.test(file) || file.split('/').some(part => !part || part.startsWith('.'))) return response.writeHead(404).end()
    response.writeHead(200, {'cache-control': 'no-store'}).end(await readFile(join(market, file)))
  } catch (error) {
    console.error(error.message)
    if (!response.headersSent) response.writeHead(500).end()
  }
})
await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
const port = server.address().port
const origin = 'http://127.0.0.1:' + port
const endpoint = 'tcp:' + port
const env = {
  ...process.env,
  DEVECO_HOME: studio,
  OHOS_HOME: sdk,
  CARGO_NET_OFFLINE: 'true',
  VITE_BILIMUSIC_PLATFORM: 'ohos',
  VITE_BILIMUSIC_PLUGIN_QA_REPORT: origin,
  VITE_BILIMUSIC_EXTERNAL_PLUGINS: '1',
  TAURI_BILIMUSIC_PLUGIN_QA_ORIGIN: origin,
  VITE_BILIMUSIC_QA_FILE_INPUT_FIXTURE: fixtureFileInput ? '1' : '0',
  VITE_BILIMUSIC_QA_PLAYBACK: checkPlayback ? '1' : '0',
  VITE_BILIMUSIC_QA_BUSINESS: checkBusiness ? '1' : '0',
  TAURI_BILIMUSIC_PLUGIN_DEV_SESSION: session,
  TAURI_BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY: keys.root.raw,
  TAURI_BILIMUSIC_PLUGIN_REGISTRY_URL: origin + prefix,
  BILIMUSIC_OHOS_BUNDLE_NAME: identifier
}
function command(program, args) {
  const child = spawn(program, args, {cwd: source, env, stdio: 'inherit'})
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => (code === 0 ? resolve() : reject(Error(program + ' exited with ' + (code ?? signal)))))
  })
}
let installed = false
let forwarded = false
try {
  await command('node', ['node_modules/vite/bin/vite.js', 'build', '--config', 'vite-native-probe.mts', '--outDir', join(stage, 'frontend')])
  await command(process.env.PYTHON ?? '/opt/homebrew/bin/python3', [
    '-c',
    `
import runpy
m = runpy.run_path('scripts/ohos.py')
m['overlay']()
m['prepare_hap']()
env, _ = m['sdk_env']('aarch64')
m['run'](['cargo', 'tauri', 'ohos', 'build', '--ci', '--target', 'aarch64', '--', '--locked'], cwd=m['APP'], env=env)
`
  ])
  forwarded = true
  assert.match(hdc('rport', endpoint, endpoint), /(?:success|result:\s*ok)/i)
  const hap = join(project, 'entry/build/default/outputs/default/entry-default-unsigned.hap')
  console.log('Installing the HarmonyOS acceptance fixture')
  assert.match(hdc('install', hap), /success/i)
  installed = true
  assert.match(hdc('shell', 'aa', 'start', '-a', 'EntryAbility', '-b', identifier), /success/i)
  const result = await Promise.race([report, delay(checkArtwork ? 180_000 : 50_000, {error: 'Timed out waiting for the HarmonyOS native report'}, {ref: false})])
  await writeFile(join(run, 'native-report.json'), JSON.stringify({simulator, packageSha256, boundaryHits, screen, ...result, artworkRequests: checkArtwork || checkBusiness ? artwork.report() : undefined}, null, 2) + '\n')
  assert.equal(result.error, undefined, JSON.stringify(result))
  assert.equal(boundaryHits, 0)
  if (checkBusiness) assert.ok(result.business.daily && result.business.feed)
  if (checkArtwork) {
    assert.equal(result.artwork.cycles, 50)
    assert.ok(artwork.report().cancelled > 0, 'Artwork request was not cancelled')
  }
  assert.ok(result.policy.bridgeIsolated && result.trustedClick && result.resized && result.returnedToHost)
  console.log(JSON.stringify(result))
} finally {
  if (installed) {
    try {
      hdc('uninstall', identifier)
    } catch (error) {
      console.error(error.message)
    }
  }
  if (forwarded) {
    try {
      hdc('fport', 'rm', endpoint, endpoint)
    } catch (error) {
      console.error(error.message)
    }
  }
  server.close()
}
