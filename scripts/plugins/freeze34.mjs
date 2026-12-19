#!/usr/bin/env node
// R34 freeze drill: freeze host/SDK/CLI/market summaries, build the eight
// external-author effects and six R33 preset packages with the real CLI into
// an explicit output or temporary directory, compare them with the checked-in
// sample packages, load the resulting archives through the production visual
// host, and run the replay, mixed-author, replacement, failure/rollback and
// opening checks. Nothing in the worktree is written unless --update-samples
// is passed explicitly.
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {createRequire} from 'node:module'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {isDeepStrictEqual} from 'node:util'
import {cleanEnvironment, createDefaultOutputDir, parseFlags, readJson, relativeLabel, sha256} from './freeze34-common.mjs'
import {rustTestArgs, rustTestEnv} from '../rust-test.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const parsed = parseFlags(process.argv.slice(2))
const repo = path.resolve(parsed.values['--repo'] ?? process.env.BILIMUSIC_REPO ?? path.resolve(scriptDir, '../..'))
const marketRoot = parsed.values['--market'] ?? process.env.BILIMUSIC_MARKET_REPO ?? null
const skipChrome = parsed.flags.has('--skip-chrome')
const updateSamples = parsed.flags.has('--update-samples')
const samplesDir = path.resolve(parsed.values['--samples-dir'] ?? path.join(repo, 'plugins/visual-r34/packages'))
const outDir = path.resolve(parsed.values['--out-dir'] ?? parsed.values['--out'] ?? (await createDefaultOutputDir('bilimusic-freeze34-')))
const outputFile = path.join(outDir, 'freeze34.json')
const outputPackagesDir = path.join(outDir, 'packages')
const repoRequire = createRequire(path.join(repo, 'package.json'))
const cli = path.join(repo, 'packages/plugin-tools/dist/cli.mjs')

const AUTHOR_PROJECTS = [
  {id: 'aurora.light', source: 'plugins/visual-r34/authors/aurora.light', role: 'external-author'},
  {id: 'tide.flight', source: 'plugins/visual-r34/authors/tide.flight', role: 'external-author'},
  {id: 'ridge.nav', source: 'plugins/visual-r34/authors/ridge.nav', role: 'external-author'}
]
const R33_PACKAGES = [
  {id: 'luna.type', source: 'plugins/visual/luna.type', role: 'r33-dependency'},
  {id: 'river.motion', source: 'plugins/visual/river.motion', role: 'r33-dependency'},
  {id: 'studio.split', source: 'plugins/visual/studio.split', role: 'r33-authoring'},
  {id: 'silver.classic', source: 'plugins/visual/silver.classic', role: 'r33-preset'},
  {id: 'eclipse.glow', source: 'plugins/visual/eclipse.glow', role: 'r33-preset'},
  {id: 'amber.glass', source: 'plugins/visual/amber.glass', role: 'r33-preset'},
  {id: 'vinyl.retro', source: 'plugins/visual/vinyl.retro', role: 'r33-preset'},
  {id: 'stardust.flow', source: 'plugins/visual/stardust.flow', role: 'r33-preset'},
  {id: 'clear.dream', source: 'plugins/visual/clear.dream', role: 'r33-preset'}
]
const ALL_PACKAGES = [...AUTHOR_PROJECTS, ...R33_PACKAGES]
const VISUAL_CATEGORIES = ['effects', 'layouts', 'widgets', 'presets']
const MARKET_RULE_FILES = [
  'README.md',
  'SUBMITTING.md',
  'plugins/plugin.schema.json',
  'scripts/plugins/check-submission.mjs',
  'scripts/plugins/schema.mjs',
  'scripts/plugins/scan-submission.mjs',
  'scripts/plugins/lib/archive.mjs',
  'scripts/plugins/lib/contract.mjs',
  'scripts/plugins/lib/limits.mjs',
  'scripts/plugins/lib/permissions.mjs',
  'scripts/plugins/lib/permissions.meta.json',
  'scripts/plugins/lib/submission-js.mjs',
  'scripts/plugins/lib/theme.mjs',
  'scripts/tests/protocols.json'
]
const EFFECT_TARGETS = [
  ['aurora.light/effects/arc-word', 'region:lyrics.path', 'text.word', 'lyrics.word'],
  ['aurora.light/effects/bilingual-stagger', 'region:lyrics.bilingual', 'text.word', 'lyrics.word'],
  ['aurora.light/effects/vinyl-stage', 'region:lyrics.vinyl', 'background', 'player.progress'],
  ['tide.flight/effects/bands-backdrop', 'region:lyrics.background', 'background', 'audio.bands'],
  ['ridge.nav/effects/page-depth', 'region:navigation.stack.back', 'navigation.stack', 'navigation.progress'],
  ['ridge.nav/effects/back-scrub', 'region:navigation.stack.back', 'navigation.stack', 'navigation.progress'],
  ['tide.flight/effects/cover-arc', 'region:artwork.back', 'artwork', 'navigation.progress'],
  ['tide.flight/effects/download-gleam', 'region:task.download', 'progress', 'task.progress']
]
const PRESET_REFS = ['silver.classic', 'eclipse.glow', 'amber.glass', 'vinyl.retro', 'stardust.flow', 'clear.dream'].map(id => `${id}/presets/player`)
const SAMPLE_SEQUENCE = [0, 0.25, 0.7, 0.25, 0, 1]

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {encoding: 'utf8', cwd: repo, maxBuffer: 64 * 1024 * 1024, ...options, env: options.env ?? cleanEnvironment()})
  if (result.status !== 0) {
    const detail = (result.error && result.error.message) || result.stderr || result.stdout
    throw new Error(`${command} ${commandArgs.join(' ')} failed (${result.status}): ${detail}`)
  }
  return result.stdout
}

function runNode(script, scriptArgs, options = {}) {
  return run(process.execPath, [script, ...scriptArgs], options)
}

async function walkFiles(root, relative, out) {
  const absolute = path.join(root, relative)
  let entries
  try {
    entries = await fsp.readdir(absolute, {withFileTypes: true})
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries.sort(compareNames)) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'target') continue
    const next = `${relative}/${entry.name}`
    if (entry.isDirectory()) await walkFiles(root, next, out)
    else if (entry.isFile()) out.push(next)
  }
}

function compareNames(left, right) {
  if (left.name < right.name) return -1
  if (left.name > right.name) return 1
  return 0
}

async function digestTree(root, spec) {
  const files = []
  for (const file of spec.files ?? []) if (fs.existsSync(path.join(root, file))) files.push(file)
  for (const dir of spec.dirs ?? []) await walkFiles(root, dir, files)
  const unique = [...new Set(files)].sort()
  const hash = createHash('sha256')
  let bytes = 0
  for (const file of unique) {
    const data = await fsp.readFile(path.join(root, file))
    bytes += data.length
    hash.update(file)
    hash.update('\0')
    hash.update(data)
  }
  return {sha256: hash.digest('hex'), files: unique.length, bytes}
}

function marketCommit(marketRootPath) {
  const result = spawnSync('git', ['-C', marketRootPath, 'rev-parse', 'HEAD'], {encoding: 'utf8', env: cleanEnvironment()})
  return result.status === 0 ? result.stdout.trim() : null
}

async function marketRuleFiles(marketRootPath) {
  if (!fs.existsSync(marketRootPath)) throw new Error(`Market repository is not accessible: ${marketRootPath}`)
  const files = []
  for (const file of MARKET_RULE_FILES) {
    const absolute = path.join(marketRootPath, file)
    if (!fs.existsSync(absolute)) throw new Error(`Market rule file is missing: ${file}`)
    const bytes = await fsp.readFile(absolute)
    files.push({file, sha256: sha256(bytes), bytes: bytes.length})
  }
  return files
}

function conventionLine(text, matcher, fallback = null) {
  const line = text.split(/\r?\n/u).find(entry => matcher.test(entry))
  return line ? line.trim() : fallback
}

async function marketConventions(marketRootPath) {
  const readme = await fsp.readFile(path.join(marketRootPath, 'README.md'), 'utf8')
  const submitting = await fsp.readFile(path.join(marketRootPath, 'SUBMITTING.md'), 'utf8')
  const check = await fsp.readFile(path.join(marketRootPath, 'scripts/plugins/check-submission.mjs'), 'utf8')
  return {
    allowedPathRules: check
      .split(/\r?\n/u)
      .filter(line => /^const (?:authorPath|entryPath|assetPath) = /u.test(line))
      .map(line => line.trim()),
    immutableChanges: conventionLine(check, /Historical packages and protected configuration are immutable/u),
    l0AutoMerge: conventionLine(readme, /^- \*\*🟢 L0\*\*/u),
    l1ManualReview: conventionLine(readme, /^- \*\*🟡 L1\*\*/u),
    l2DeepReview: conventionLine(readme, /^- \*\*🔴 L2\*\*/u),
    visualContributions: conventionLine(readme, /^声明式视觉贡献/u),
    versionRecords: conventionLine(submitting, /`plugins\/packages\/<插件 ID>\/plugin\.json`/u),
    localSubmissionCheck: conventionLine(submitting, /^本机校验需先执行/u)
  }
}

function marketContractSummary(contract) {
  const visual = contract.VISUAL
  return {
    hostApiVersion: contract.HOST_API_VERSION,
    packageFormat: contract.PACKAGE_FORMAT,
    platforms: [...contract.PLUGIN_PLATFORMS],
    visual: {
      schema: visual.schema,
      platforms: [...visual.platforms],
      capabilities: Object.keys(visual.capabilities),
      unsupportedCapabilities: [...visual.unsupportedCapabilities],
      drawing: visual.drawing,
      limits: visual.limits
    }
  }
}

async function importMarketModule(marketRootPath, relative) {
  return import(pathToFileURL(path.join(marketRootPath, relative)).href)
}

async function freezeMarketSummary(marketRootPath) {
  if (!marketRootPath) return {status: 'not-configured', expected: 'Pass --market <path> to a read-only BiliMusic-Plugins checkout'}
  const root = path.resolve(marketRootPath)
  const files = await marketRuleFiles(root)
  const conventions = await marketConventions(root)
  const [limits, contract] = await Promise.all([importMarketModule(root, 'scripts/plugins/lib/limits.mjs'), importMarketModule(root, 'scripts/plugins/lib/contract.mjs')])
  const permissionsMeta = await readJson(path.join(root, 'scripts/plugins/lib/permissions.meta.json'))
  const commit = marketCommit(root)
  const marketProtocols = files.find(item => item.file === 'scripts/tests/protocols.json').sha256
  const marketPermissions = files.find(item => item.file === 'scripts/plugins/lib/permissions.mjs').sha256
  const hostProtocols = sha256(await fsp.readFile(path.join(repo, 'tests/fixtures/ui-plugin/protocols.json')))
  const hostPermissions = sha256(await fsp.readFile(path.join(repo, 'packages/plugin-sdk/permissions.mjs')))
  return {
    status: 'read-only',
    commit,
    rulesDigest: sha256(Buffer.from(JSON.stringify({commit, files, conventions}))),
    files,
    conventions,
    packageLimits: limits.PACKAGE_LIMITS,
    runtimeLimits: limits.RUNTIME_LIMITS,
    contract: marketContractSummary(contract),
    permissionsMeta,
    parityWithHost: {
      protocols: marketProtocols === hostProtocols,
      permissions: marketPermissions === hostPermissions
    }
  }
}

function requireHostToolchain() {
  const archivePath = path.join(repo, 'packages/plugin-tools/dist/archive.js')
  if (!fs.existsSync(cli) || !fs.existsSync(archivePath)) throw new Error('The real plugin CLI is not built. Run `pnpm run build:plugin-tools` before the freeze drill.')
}

async function freezeFingerprints(marketRootPath) {
  const host = await digestTree(repo, {
    files: ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'docs/plugin-platform/m5-compat-lock.json', 'tests/fixtures/ui-plugin/protocols.json'],
    dirs: ['src', 'src-tauri/src', 'scripts/plugins']
  })
  const sdk = await digestTree(repo, {files: ['packages/plugin-sdk/package.json'], dirs: ['packages/plugin-sdk']})
  const cliDigest = await digestTree(repo, {
    files: ['packages/plugin-tools/package.json'],
    dirs: ['packages/plugin-tools/dist', 'packages/plugin-tools/src', 'packages/plugin-tools/core']
  })
  const m5Check = runNode('scripts/plugins/m5-compat-matrix.mjs', ['--check']).trim()
  const m5Lock = await readJson(path.join(repo, 'docs/plugin-platform/m5-compat-lock.json'))
  const sdkPackage = await readJson(path.join(repo, 'packages/plugin-sdk/package.json'))
  const toolsPackage = await readJson(path.join(repo, 'packages/plugin-tools/package.json'))
  return {
    hostSource: host,
    sdk: {...sdk, version: sdkPackage.version, exports: sdkPackage.exports},
    cli: {...cliDigest, version: toolsPackage.version, bin: toolsPackage.bin},
    market: await freezeMarketSummary(marketRootPath),
    m5Lock: {
      sha256: sha256(await fsp.readFile(path.join(repo, 'docs/plugin-platform/m5-compat-lock.json'))),
      check: m5Check,
      apiVersion: m5Lock.host.hostApiVersion,
      packageVersions: Object.fromEntries(Object.entries(m5Lock.packages).map(([id, item]) => [id, item.version]))
    }
  }
}

function assertNoLocalPaths(archive, manifestId, repoRoot) {
  for (const [name, bytes] of archive.files) {
    const text = Buffer.from(bytes).toString('utf8')
    if (text.includes(repoRoot) || text.includes('/Users/') || text.includes('/home/') || text.includes('file://')) throw new Error(`Local path leaked in ${manifestId}:${name}`)
  }
}

function compareMarketArchive(mainArchive, marketArchiveResult, manifestId) {
  if (!isDeepStrictEqual(mainArchive.manifest, marketArchiveResult.manifest)) throw new Error(`Market manifest mismatch for ${manifestId}`)
  if (mainArchive.files.size !== marketArchiveResult.files.size) throw new Error(`Market archive file count mismatch for ${manifestId}`)
  for (const [name, bytes] of mainArchive.files) {
    const other = marketArchiveResult.files.get(name)
    if (!other || !Buffer.from(other).equals(Buffer.from(bytes))) throw new Error(`Market archive content mismatch for ${manifestId}:${name}`)
  }
  return {manifest: true, files: true, count: mainArchive.files.size}
}

async function collectContributions(context) {
  const {archive, manifest, item, sourceDir, digest} = context
  const contributions = {effects: [], layouts: [], widgets: [], presets: []}
  const documents = new Map()
  for (const category of VISUAL_CATEGORIES) {
    for (const entry of manifest.contributes?.[category] ?? []) {
      const bytes = archive.files.get(entry.entry)
      if (!bytes) throw new Error(`Missing archive resource ${entry.entry}`)
      const document = JSON.parse(Buffer.from(bytes).toString('utf8'))
      contributions[category].push({id: entry.id, title: entry.title, entry: entry.entry})
      documents.set(`${manifest.id}/${category}/${entry.id}`, {digest, document})
      if (item.role === 'r33-preset') {
        const sourceBytes = await fsp.readFile(path.join(sourceDir, entry.entry))
        if (!Buffer.from(bytes).equals(sourceBytes)) throw new Error(`R33 preset source changed during packaging: ${manifest.id}/${entry.entry}`)
      }
    }
  }
  return {contributions, documents}
}

async function syncSamplePackage(bytes, manifest, context) {
  const filename = `${manifest.id}-${manifest.version}.bmplugin`
  const sampleFile = path.join(context.samplesDir, filename)
  let existing = null
  try {
    existing = await fsp.readFile(sampleFile)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (existing && bytes.equals(existing)) return {file: relativeLabel(context.repo, sampleFile), matched: true, updated: false}
  if (!context.updateSamples) {
    throw new Error(`Sample package ${relativeLabel(context.repo, sampleFile)} is missing or differs from the real CLI rebuild; run with --update-samples to regenerate samples explicitly`)
  }
  await fsp.mkdir(context.samplesDir, {recursive: true})
  await fsp.writeFile(sampleFile, bytes)
  return {file: relativeLabel(context.repo, sampleFile), matched: false, updated: true}
}

async function buildOnePackage(item, context) {
  const sourceDir = path.join(context.repo, item.source)
  const manifest = await readJson(path.join(sourceDir, 'manifest.json'))
  const validate = runNode(context.cli, ['validate', sourceDir]).trim()
  if (!validate.includes(`${manifest.id} ${manifest.version} valid`)) throw new Error(`Unexpected validate output for ${manifest.id}: ${validate}`)
  const budget = JSON.parse(runNode(context.cli, ['budget', sourceDir, '--json']))
  const target = path.join(context.outputPackagesDir, `${manifest.id}-${manifest.version}.bmplugin`)
  const second = path.join(context.tempDir, `${manifest.id}-${manifest.version}-second.bmplugin`)
  const firstBuild = JSON.parse(runNode(context.cli, ['build', sourceDir, '--output', target]))
  const secondBuild = JSON.parse(runNode(context.cli, ['build', sourceDir, '--output', second]))
  const firstBytes = await fsp.readFile(target)
  const secondBytes = await fsp.readFile(second)
  await fsp.rm(second, {force: true})
  if (!firstBytes.equals(secondBytes)) throw new Error(`Non-deterministic build for ${manifest.id}`)
  if (firstBuild.sha256 !== secondBuild.sha256 || sha256(firstBytes) !== firstBuild.sha256) throw new Error(`SHA mismatch for ${manifest.id}`)
  const archive = context.archiveModule.readPluginArchive(firstBytes)
  if (archive.manifest.id !== manifest.id || archive.manifest.version !== manifest.version) throw new Error(`Archive manifest mismatch for ${manifest.id}`)
  assertNoLocalPaths(archive, manifest.id, context.repo)
  const marketParity = context.marketArchive ? compareMarketArchive(archive, context.marketArchive.readPluginArchive(firstBytes), manifest.id) : null
  const {contributions, documents} = await collectContributions({archive, manifest, item, sourceDir, digest: firstBuild.sha256})
  const sample = await syncSamplePackage(firstBytes, manifest, context)
  const report = {
    id: manifest.id,
    version: manifest.version,
    role: item.role,
    source: item.source,
    package: relativeLabel(context.outDir, target),
    sha256: firstBuild.sha256,
    bytes: firstBytes.length,
    files: [...archive.files.keys()].sort(),
    contributions,
    budgetHints: budget.hints ?? [],
    r33PresetSourceBytesIdentical: item.role === 'r33-preset',
    sample,
    marketArchiveParity: marketParity
  }
  const payload = {
    manifest,
    digest: firstBuild.sha256,
    grants: (manifest.permissions ?? []).map(permission => ({name: permission.name, ...(permission.scope !== undefined ? {scope: permission.scope} : {})})),
    documents: [...documents.entries()]
  }
  return {report, payload}
}

async function buildPackages(context) {
  await fsp.mkdir(context.outputPackagesDir, {recursive: true})
  const report = []
  const payloads = new Map()
  for (const item of ALL_PACKAGES) {
    const built = await buildOnePackage(item, context)
    report.push(built.report)
    payloads.set(built.report.id, built.payload)
  }
  return {report, payloads}
}

function createWorld(payloads, only) {
  const extensions = []
  const documents = new Map()
  for (const [id, payload] of payloads) {
    if (only && !only.includes(id)) continue
    extensions.push({manifest: structuredClone(payload.manifest), grants: structuredClone(payload.grants), digest: payload.digest})
    for (const [reference, data] of payload.documents) documents.set(reference, {digest: data.digest, document: structuredClone(data.document)})
  }
  return {extensions, documents}
}

function memoryStorage() {
  const values = new Map()
  return {
    values,
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key)
  }
}

async function buildVisualBundle(tempDir) {
  const esbuild = repoRequire('esbuild')
  const result = await esbuild.build({
    stdin: {
      contents: `
        export * as visual from './src/features/visual/index'
        export * as compiler from './src/features/visual/compiler'
        export * as sampler from './src/features/visual/sampler'
        export * as motion from './src/features/visual/motion'
        export * as navigation from './src/features/motion/navigationRuntime'
        export * as shared from './src/features/motion/sharedElements'
        export * as volume from './src/features/player/visualVolumeModel'
        export * as arbiter from './src/features/motion/visualGestureArbiter'
      `,
      resolveDir: repo
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    logLevel: 'silent',
    plugins: [
      {
        name: 'freeze34-visual-stubs',
        setup(builder) {
          builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri-core', namespace: 'freeze34'}))
          builder.onLoad({filter: /.*/, namespace: 'freeze34'}, () => ({contents: 'export const isTauri=()=>false;export const invoke=async()=>null;', loader: 'js'}))
        }
      }
    ]
  })
  const file = path.join(tempDir, 'visual-bundle.mjs')
  await fsp.writeFile(file, result.outputFiles[0].text)
  return import(pathToFileURL(file).href)
}

function manualScope() {
  let now = 0
  let next = 1
  const frames = new Map()
  return {
    now: () => now,
    requestAnimationFrame(callback) {
      const id = next++
      frames.set(id, callback)
      return id
    },
    cancelAnimationFrame(id) {
      frames.delete(id)
    },
    runFrame(time = now) {
      now = time
      const entries = [...frames.values()]
      frames.clear()
      for (const callback of entries) callback(time)
    },
    pendingFrames: () => frames.size
  }
}

async function installDomFromRepo() {
  const {JSDOM} = repoRequire('jsdom')
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {url: 'https://tauri.localhost/', pretendToBeVisual: true})
  const globals = ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'HTMLInputElement', 'HTMLDetailsElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'PointerEvent']
  for (const name of globals) {
    const value = name === 'getComputedStyle' ? dom.window.getComputedStyle.bind(dom.window) : dom.window[name]
    Object.defineProperty(globalThis, name, {value, configurable: true, writable: true})
  }
  globalThis.window.matchMedia = query => ({matches: false, media: query, addEventListener() {}, removeEventListener() {}})
  dom.window.matchMedia = globalThis.window.matchMedia
  dom.window.HTMLCanvasElement.prototype.getContext = () => ({drawImage() {}})
  return {
    dom,
    cleanup() {
      dom.window.close()
      for (const name of globals) delete globalThis[name]
    }
  }
}

async function installArchiveHost(api, world, options = {}) {
  const storage = options.storage ?? memoryStorage()
  const stop = api.visual.installVisualHost({
    storage,
    loadDocument: async request => {
      const found = world.documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(found.document)}
    }
  })
  try {
    await api.visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
    await api.visual.whenVisualSelectionSettled()
  } catch (error) {
    stop()
    throw error
  }
  return stop
}

async function checkVisualEffect(api, payloads, spec) {
  const [reference, target, role, driver] = spec
  const plugin = reference.split('/')[0]
  await api.visual.setVisualPreference({scope: 'region', target, choice: reference})
  await api.visual.whenVisualSelectionSettled()
  const snapshot = api.visual.getVisualSelection()
  const entry = snapshot.byTarget[target]
  if (!entry || entry.reference !== reference || entry.kind !== 'plugin') throw new Error(`Selection failed for ${reference} at ${target}`)
  const payload = payloads.get(plugin)
  const compiled = api.compiler.compileVisualEffect(entry.document, {manifest: payload.manifest, params: snapshot.preset?.params})
  if (compiled.match.role !== role || compiled.driver !== driver) throw new Error(`Unexpected compile for ${reference}`)
  const samples = SAMPLE_SEQUENCE.map(progress => api.sampler.sampleCompiledEffect(compiled, progress))
  if (JSON.stringify(samples[1]) !== JSON.stringify(samples[3]) || JSON.stringify(samples[0]) !== JSON.stringify(samples[4])) throw new Error(`Non-deterministic sampling for ${reference}`)
  const result = {
    reference,
    target,
    package: `${plugin}.bmplugin`,
    digest: entry.digest,
    role,
    driver,
    tracks: compiled.summary.tracks,
    keyframes: compiled.summary.keyframes,
    paths: compiled.summary.paths,
    layers: compiled.drawing?.layers.length ?? 0,
    sampleTargets: Object.keys(samples[2].values),
    repeatable: true
  }
  await api.visual.clearVisualPreference({scope: 'region', target})
  await api.visual.whenVisualSelectionSettled()
  return result
}

async function checkPresets(api) {
  const playbackFixture = {session: 'session-freeze34', queue: ['track-A', 'track-B'], sourceEntryId: 'manual-A', positionSeconds: 42.5, liked: true}
  const playbackBefore = JSON.stringify(playbackFixture)
  const presets = []
  for (const preset of PRESET_REFS) {
    await api.visual.setVisualPreference({scope: 'global', target: 'preset', choice: preset})
    await api.visual.whenVisualSelectionSettled()
    const snapshot = api.visual.getVisualSelection()
    const layout = snapshot.byTarget['layout:player']
    const widget = snapshot.byTarget['region:player.accessory']
    if (snapshot.preset?.reference !== preset || !layout || layout.kind !== 'plugin' || !widget || widget.kind !== 'plugin') throw new Error(`Preset ${preset} did not resolve`)
    presets.push({preset, plugin: snapshot.preset.plugin, layout: layout.reference, widget: widget.reference, lyrics: snapshot.byTarget['region:player.lyrics']?.reference ?? null, paramsCount: Object.keys(snapshot.preset.params).length})
  }
  if (JSON.stringify(playbackFixture) !== playbackBefore) throw new Error('Preset switch mutated playback fixture')
  return presets
}

async function checkThreeAuthorMix(api) {
  await api.visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'clear.dream/presets/player'})
  await api.visual.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'studio.split/widgets/dial'})
  await api.visual.whenVisualSelectionSettled()
  const snapshot = api.visual.getVisualSelection()
  const mixPlugins = [snapshot.byTarget['layout:player'].plugin, snapshot.byTarget['region:player.lyrics'].plugin, snapshot.byTarget['region:player.accessory'].plugin]
  if (new Set(mixPlugins).size !== 3) throw new Error(`Three-author mix failed: ${mixPlugins.join(',')}`)
  const mixed = {plugins: mixPlugins, layout: snapshot.byTarget['layout:player'].reference, lyrics: snapshot.byTarget['region:player.lyrics'].reference, widget: snapshot.byTarget['region:player.accessory'].reference}
  await api.visual.setVisualPreference({scope: 'region', target: 'region:player.lyrics', choice: 'aurora.light/effects/arc-word'})
  await api.visual.whenVisualSelectionSettled()
  const swapped = api.visual.getVisualSelection()
  if (swapped.byTarget['layout:player'].reference !== 'clear.dream/layouts/player' || swapped.byTarget['region:player.accessory'].reference !== 'studio.split/widgets/dial') throw new Error('Lyrics swap changed layout or widget')
  const swap = {lyrics: swapped.byTarget['region:player.lyrics'].reference, layout: swapped.byTarget['layout:player'].reference, widget: swapped.byTarget['region:player.accessory'].reference}
  await api.visual.clearVisualPreference({scope: 'region', target: 'region:player.lyrics'})
  await api.visual.whenVisualSelectionSettled()
  return {threeAuthorMix: mixed, lyricsSwapPreservesLayoutAndWidget: swap}
}

async function checkDisabledWidget(api, payloads) {
  const withoutStudio = createWorld(
    payloads,
    [...payloads.keys()].filter(id => id !== 'studio.split')
  )
  await api.visual.refreshVisualExtensions(withoutStudio.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
  await api.visual.whenVisualSelectionSettled()
  const snapshot = api.visual.getVisualSelection()
  if (snapshot.byTarget['layout:player'].plugin !== 'clear.dream' || snapshot.byTarget['region:player.lyrics'].plugin !== 'luna.type') throw new Error('Disabling widget changed other regions')
  if (snapshot.byTarget['region:player.accessory'].reference === 'studio.split/widgets/dial') throw new Error('Disabled widget still active')
  const result = {
    fallbackWidget: snapshot.byTarget['region:player.accessory'].reference ?? snapshot.byTarget['region:player.accessory'].reason,
    keptLayout: snapshot.byTarget['layout:player'].reference,
    keptLyrics: snapshot.byTarget['region:player.lyrics'].reference
  }
  await api.visual.refreshVisualExtensions(createWorld(payloads).extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
  await api.visual.whenVisualSelectionSettled()
  return result
}

async function checkMissingDependency(api, payloads) {
  const missingDeps = createWorld(
    payloads,
    [...payloads.keys()].filter(id => !['luna.type', 'river.motion'].includes(id))
  )
  await api.visual.refreshVisualExtensions(missingDeps.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
  await api.visual.whenVisualSelectionSettled()
  const snapshot = api.visual.getVisualSelection()
  if (snapshot.byTarget['layout:player']?.reference !== 'clear.dream/layouts/player' || snapshot.byTarget['region:player.accessory']?.reference !== 'studio.split/widgets/dial') throw new Error('Missing dependency removed unrelated layout/widget')
  const result = {
    layout: snapshot.byTarget['layout:player'].reference,
    widget: snapshot.byTarget['region:player.accessory'].reference,
    lyrics: snapshot.byTarget['region:player.lyrics'].kind,
    lyricsReason: snapshot.byTarget['region:player.lyrics'].reason
  }
  await api.visual.refreshVisualExtensions(createWorld(payloads).extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
  await api.visual.whenVisualSelectionSettled()
  return result
}

async function verifyHostVisualCombination(api, host) {
  const digests = new Map(host.reopen.extensions.map(extension => [extension.manifest.id, extension.digest]))
  const world = {
    extensions: host.reopen.extensions.map(extension => structuredClone(extension)),
    documents: new Map(Object.entries(host.reopen.visualDocuments).map(([reference, item]) => [reference, {digest: item.digest, document: structuredClone(item.document)}]))
  }
  const stop = await installArchiveHost(api, world)
  try {
    await api.visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'clear.dream/presets/player'})
    await api.visual.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'studio.split/widgets/dial'})
    await api.visual.whenVisualSelectionSettled()
    const combined = api.visual.getVisualSelection()
    const layout = combined.byTarget['layout:player']
    const lyrics = combined.byTarget['region:player.lyrics']
    const accessory = combined.byTarget['region:player.accessory']
    if (combined.preset?.reference !== 'clear.dream/presets/player' || combined.preset?.digest !== digests.get('clear.dream')) throw new Error('Host reopen preset resolution failed')
    if (layout?.reference !== 'clear.dream/layouts/player' || layout.digest !== digests.get('clear.dream')) throw new Error('Host reopen layout resolution failed')
    if (lyrics?.plugin !== 'luna.type' || lyrics.digest !== digests.get('luna.type')) throw new Error('Host reopen lyrics resolution failed')
    if (accessory?.reference !== 'studio.split/widgets/dial' || accessory.digest !== digests.get('studio.split')) throw new Error('Host reopen widget resolution failed')
    const plugins = [layout.plugin, lyrics.plugin, accessory.plugin]
    if (new Set(plugins).size !== 3) throw new Error(`Host reopen combination did not resolve three plugins: ${plugins.join(',')}`)
    await api.visual.setVisualPreference({scope: 'region', target: 'region:player.lyrics', choice: 'aurora.light/effects/arc-word'})
    await api.visual.whenVisualSelectionSettled()
    const swapped = api.visual.getVisualSelection()
    const nextLyrics = swapped.byTarget['region:player.lyrics']
    const nextLayout = swapped.byTarget['layout:player']
    const nextAccessory = swapped.byTarget['region:player.accessory']
    if (nextLyrics?.reference !== 'aurora.light/effects/arc-word' || nextLyrics.digest !== digests.get('aurora.light')) throw new Error('Host reopen effect override failed')
    if (nextLayout?.reference !== 'clear.dream/layouts/player' || nextLayout.digest !== digests.get('clear.dream')) throw new Error('Host reopen effect override changed layout')
    if (nextAccessory?.reference !== 'studio.split/widgets/dial' || nextAccessory.digest !== digests.get('studio.split')) throw new Error('Host reopen effect override changed widget')
    return {
      resolvedFromHostState: true,
      preset: combined.preset.reference,
      layout: {reference: layout.reference, digest: layout.digest},
      lyrics: {reference: lyrics.reference, digest: lyrics.digest},
      accessory: {reference: accessory.reference, digest: accessory.digest},
      threeAuthorPlugins: plugins,
      lyricsSwap: {
        lyrics: {reference: nextLyrics.reference, digest: nextLyrics.digest},
        keptLayout: {reference: nextLayout.reference, digest: nextLayout.digest},
        keptAccessory: {reference: nextAccessory.reference, digest: nextAccessory.digest}
      }
    }
  } finally {
    stop()
  }
}

async function checkCliUpgradeRejection(context, tempUpgrade) {
  const {repo: repoRoot, cli: cliPath} = context
  const brokenSource = path.join(repoRoot, 'plugins/visual-r34/authors/aurora.light')
  const brokenDir = path.join(tempUpgrade, 'aurora.light-broken')
  await fsp.cp(brokenSource, brokenDir, {recursive: true})
  const brokenManifest = await readJson(path.join(brokenDir, 'manifest.json'))
  brokenManifest.version = '1.0.2'
  await fsp.writeFile(path.join(brokenDir, 'manifest.json'), `${JSON.stringify(brokenManifest, null, 2)}\n`)
  const brokenEffect = await readJson(path.join(brokenDir, 'effects/arc-word.json'))
  brokenEffect.schema = 2
  await fsp.writeFile(path.join(brokenDir, 'effects/arc-word.json'), `${JSON.stringify(brokenEffect, null, 2)}\n`)
  const broken = spawnSync(process.execPath, [cliPath, 'validate', brokenDir], {encoding: 'utf8', cwd: repoRoot, env: cleanEnvironment()})
  if (broken.status === 0) throw new Error('Broken upgrade was not rejected')
  return {
    scope: 'cli-only',
    package: 'aurora.light',
    version: '1.0.2',
    rejectedByCli: true,
    exitStatus: broken.status,
    error: (broken.stderr || broken.stdout).trim().split('\n')[0],
    failure: 'invalid visual document schema',
    hostUpgradeEntered: false
  }
}

async function buildHostUpgradeInput(context, tempUpgrade) {
  const {repo: repoRoot, cli: cliPath, packagesReport, payloads, outDir} = context
  const upgradeId = 'clear.dream'
  const v1Report = packagesReport.find(item => item.id === upgradeId)
  if (!v1Report) throw new Error(`Missing built package report for ${upgradeId}`)
  const v2Dir = path.join(tempUpgrade, `${upgradeId}-1.0.1`)
  await fsp.cp(path.join(repoRoot, 'plugins/visual', upgradeId), v2Dir, {recursive: true})
  const v2Manifest = await readJson(path.join(v2Dir, 'manifest.json'))
  v2Manifest.version = '1.0.1'
  await fsp.writeFile(path.join(v2Dir, 'manifest.json'), `${JSON.stringify(v2Manifest, null, 2)}\n`)
  const v2Validate = runNode(cliPath, ['validate', v2Dir]).trim()
  if (!v2Validate.includes(`${upgradeId} 1.0.1 valid`)) throw new Error(`Unexpected v2 validate output for ${upgradeId}: ${v2Validate}`)
  const v2File = path.join(tempUpgrade, `${upgradeId}-1.0.1.bmplugin`)
  const v2Build = JSON.parse(runNode(cliPath, ['build', v2Dir, '--output', v2File]))
  if (v2Build.sha256 === v1Report.sha256) throw new Error('Upgrade package unexpectedly identical')
  if (sha256(await fsp.readFile(v2File)) !== v2Build.sha256) throw new Error('Upgrade package digest mismatch')
  const installedIds = ['luna.type', 'river.motion', 'studio.split', upgradeId, 'aurora.light']
  const hostPackages = []
  for (const id of installedIds) {
    const report = packagesReport.find(item => item.id === id)
    const payload = payloads.get(id)
    if (!report || !payload) throw new Error(`Missing built package payload for ${id}`)
    hostPackages.push({file: path.resolve(outDir, report.package), grants: payload.grants, install: true})
  }
  hostPackages.push({file: v2File, grants: payloads.get(upgradeId).grants, install: false})
  const hostRoot = path.join(tempUpgrade, 'host-data')
  const hostInput = path.join(tempUpgrade, 'host-input.json')
  const hostOutput = path.join(tempUpgrade, 'host-result.json')
  await fsp.writeFile(hostInput, `${JSON.stringify({packages: hostPackages, upgradeId}, null, 2)}\n`)
  return {upgradeId, v1Report, v2Build, installedIds, hostRoot, hostInput, hostOutput}
}

function runHostUpgradeTest(repoRoot, input) {
  const hostTestCommand = rustTestArgs(['r34_freeze_host_upgrade_drill', '--', '--nocapture'])
  const cargo = spawnSync('cargo', hostTestCommand, {
    encoding: 'utf8',
    cwd: repoRoot,
    maxBuffer: 64 * 1024 * 1024,
    env: rustTestEnv({
      ...cleanEnvironment(),
      BILIMUSIC_R34_HOST_DRILL_INPUT: input.hostInput,
      BILIMUSIC_R34_HOST_DRILL_OUTPUT: input.hostOutput,
      BILIMUSIC_R34_HOST_ROOT: input.hostRoot
    })
  })
  const outputText = `${cargo.stdout ?? ''}\n${cargo.stderr ?? ''}`
  if (cargo.status !== 0) throw new Error(`Production host upgrade drill failed (${cargo.status}): ${outputText.trim().split('\n').slice(-40).join('\n')}`)
  if (!/test result: ok\. 1 passed; 0 failed/u.test(outputText)) throw new Error(`Production host upgrade drill did not execute exactly one passing test: ${outputText.trim().split('\n').slice(-20).join('\n')}`)
  return {hostTestCommand, source: 'cli'}
}

function assertHostUpgradeInputs(host, input, context) {
  const {payloads, packagesReport} = context
  const {upgradeId, v1Report, v2Build, installedIds} = input
  const expectedGrants = JSON.stringify(payloads.get(upgradeId).grants)
  if (host.schema !== 1 || host.packageId !== upgradeId || host.source !== 'cli' || host.isolatedDirectory !== true) throw new Error('Host upgrade drill metadata mismatch')
  if (host.before?.activeDigest !== v1Report.sha256 || host.before?.enabled !== true || host.before?.trusted !== true) throw new Error('Host v1 installation state mismatch')
  if (JSON.stringify(host.before?.activeGrants) !== expectedGrants) throw new Error('Host v1 grants mismatch')
  if (host.failure?.version !== '1.0.1' || host.failure?.digest !== v2Build.sha256 || host.failure?.error !== 'Storage' || host.failure?.candidateDownloaded !== true || host.failure?.stateUnchanged !== true) throw new Error('Host failed upgrade evidence mismatch')
  if (host.reopen?.registryReopened !== true || host.reopen?.otherPluginsUnchanged !== true) throw new Error('Host reopen evidence mismatch')
  const reopenedRecord = host.reopen.active
  if (reopenedRecord?.activeDigest !== v1Report.sha256 || reopenedRecord?.version !== '1.0.0' || reopenedRecord?.enabled !== true || reopenedRecord?.trusted !== true) throw new Error('Host reopened v1 state mismatch')
  if (JSON.stringify(reopenedRecord?.activeGrants) !== expectedGrants) throw new Error('Host reopened v1 grants mismatch')
  for (const id of installedIds) {
    const report = packagesReport.find(item => item.id === id)
    const record = host.reopen.installed?.[id]
    if (!report || !record || record.activeDigest !== report.sha256 || record.enabled !== true || record.trusted !== true) throw new Error(`Host reopened state mismatch for ${id}`)
  }
  if (host.success?.version !== '1.0.1' || host.success?.digest !== v2Build.sha256 || host.success?.activeSwitched !== true || host.success?.previousVersion !== '1.0.0' || host.success?.otherPluginsUnchanged !== true) throw new Error('Host successful upgrade evidence mismatch')
  if (host.success?.record?.activeDigest !== v2Build.sha256 || host.success?.record?.enabled !== true || host.success?.record?.version !== '1.0.1' || JSON.stringify(host.success?.record?.grants) !== expectedGrants) throw new Error('Host successful upgrade record mismatch')
}

async function checkUpgradeFailure(context) {
  const {api, tempRoot, repo: repoRoot} = context
  const tempUpgrade = await fsp.mkdtemp(path.join(tempRoot, 'upgrade-'))
  try {
    const cliRejection = await checkCliUpgradeRejection(context, tempUpgrade)
    const input = await buildHostUpgradeInput(context, tempUpgrade)
    const execution = runHostUpgradeTest(repoRoot, input)
    const host = await readJson(input.hostOutput)
    assertHostUpgradeInputs(host, input, context)
    const visualCombination = await verifyHostVisualCombination(api, host)
    return {
      cliRejection,
      hostUpgradeRollback: {
        isolatedDirectory: true,
        package: input.upgradeId,
        before: host.before,
        failure: host.failure,
        reopen: {
          registryReopened: true,
          active: host.reopen.active,
          installed: host.reopen.installed,
          otherPluginsUnchanged: host.reopen.otherPluginsUnchanged,
          extensionDigests: host.reopen.extensions.map(extension => ({id: extension.manifest.id, version: extension.manifest.version, digest: extension.digest, grants: extension.grants})),
          visualDocumentCount: Object.keys(host.reopen.visualDocuments).length
        },
        success: host.success,
        visualCombination,
        execution: {
          command: `cargo ${execution.hostTestCommand.join(' ')}`,
          matchedTests: 1,
          passed: true,
          source: execution.source
        }
      },
      independentAuthorPackageSwap: {
        status: 'pending-manual',
        evidence: null,
        boundary: 'Automated R34 packages come from repository author projects and are not an independent external author swap sign-off; keep separate from CLI rejection and host rollback evidence.'
      }
    }
  } finally {
    await fsp.rm(tempUpgrade, {recursive: true, force: true})
  }
}

async function runFailureChecks(context) {
  const {api, payloads} = context
  const failures = {}
  Object.assign(failures, await checkThreeAuthorMix(api))
  failures.disableSingleWidget = await checkDisabledWidget(api, payloads)
  failures.missingDependency = await checkMissingDependency(api, payloads)
  return failures
}

async function runVisualDrill(context) {
  const {api, payloads} = context
  const world = createWorld(payloads)
  const stop = await installArchiveHost(api, world)
  const result = {effects: [], presets: [], failures: {}, opening: {}, replay: {}}
  try {
    for (const spec of EFFECT_TARGETS) result.effects.push(await checkVisualEffect(api, payloads, spec))
    result.presets = await checkPresets(api)
    result.failures = await runFailureChecks(context)
  } finally {
    stop()
  }
  result.failures.upgradeFailureRollback = await checkUpgradeFailure(context)
  return result
}

function runNavigationChecks(controller, registry, scope) {
  const destination = document.createElement('div')
  destination.getBoundingClientRect = () => ({x: 0, y: 0, width: 320, height: 640, left: 0, top: 0, right: 320, bottom: 640, toJSON() {}})
  const scrim = document.createElement('div')
  const sourceDecoration = document.createElement('div')
  const targets = {'destination.content': destination, 'destination.scrim': scrim, 'source.decoration': sourceDecoration}
  const session = controller.begin({kind: 'route', intent: 'back', role: 'navigation.stack', interactive: true, targets, durationMs: 300, reducedMotion: false})
  session.pushProgress(0.25)
  session.pushProgress(0.7)
  scope.runFrame(16)
  const samples = [0, 0.25, 0.7, 0.25, 0, 1].map(value => {
    session.seek(value)
    return {progress: value, transform: destination.style.getPropertyValue('transform'), scrim: scrim.style.opacity, source: sourceDecoration.style.getPropertyValue('transform')}
  })
  if (samples[1].transform !== samples[3].transform || samples[0].transform !== samples[4].transform) throw new Error('Navigation samples not repeatable')
  session.cancel({durationMs: 0, restoreFocus: true, restoreScroll: true})
  if (session.commitCount !== 0 || session.cancelCount !== 1 || registry.activeLeases !== 0) throw new Error('Navigation cancel did not restore state')
  const confirmed = controller.begin({kind: 'portal', intent: 'back', role: 'navigation.stack', interactive: true, targets, durationMs: 0, reducedMotion: false})
  confirmed.seek(0.4)
  confirmed.markCommitted()
  confirmed.confirm({durationMs: 0, release: true})
  if (confirmed.commitCount !== 1 || !confirmed.released) throw new Error('Navigation confirm did not commit once')
  return {samples, cancelCommitCount: session.commitCount, confirmCommitCount: confirmed.commitCount, leasesAfterRelease: registry.activeLeases}
}

function replayPointForStep(step, pointAt, geometry) {
  if (step.point) return step.point
  if (step.angle !== undefined) return pointAt(step.angle)
  return {x: step.x ?? 0, y: geometry.bar.top + 18, time: 0}
}

function replayBegin(context) {
  const {item, step, sweep, model} = context
  if (!model.begin(step.kind ?? item.kind, sweep(step))) throw new Error(`Replay begin failed: ${item.id}`)
}

function replayMove(context) {
  const {item, step, sweep, model} = context
  const preview = model.move(step.kind ?? item.kind, sweep(step))
  const runtime = model.stats().runtime
  if (step.expect?.delta !== undefined && runtime.delta !== step.expect.delta) throw new Error(`Replay delta mismatch: ${item.id}`)
  if (step.expect?.angle !== undefined && runtime.angle !== step.expect.angle) throw new Error(`Replay angle mismatch: ${item.id}`)
  if (step.expect?.inDeadzone !== undefined && runtime.inDeadzone !== step.expect.inDeadzone) throw new Error(`Replay deadzone mismatch: ${item.id}`)
  if (step.expect?.preview !== undefined && Math.abs(preview - step.expect.preview) > 1e-9) throw new Error(`Replay preview mismatch: ${item.id}`)
}

function replayEnd(context) {
  const {item, step, state, sweep, model} = context
  model.end(step.kind ?? item.kind, sweep(step))
  if (step.expect?.actions && JSON.stringify(state.calls.map(call => call.action)) !== JSON.stringify(step.expect.actions)) throw new Error(`Replay actions mismatch: ${item.id}`)
  if (step.expect?.dispatched !== undefined && model.gateway.stats().dispatched !== step.expect.dispatched) throw new Error(`Replay dispatch mismatch: ${item.id}`)
}

function replayCancel(context) {
  const {api, item, step, state, model} = context
  if (step.reason === 'system-back') api.arbiter.cancelLocalVisualGestures(step.reason)
  else model.cancel(step.kind ?? item.kind, step.reason)
  if (state.calls.length !== 0) throw new Error(`Replay cancel committed: ${item.id}`)
}

function replayKeyboard(context) {
  const {item, step, model} = context
  const dispatched = model.step(step.kind, step.direction)
  if (dispatched?.action !== step.expect.action || dispatched?.value !== step.expect.value) throw new Error(`Replay keyboard mismatch: ${item.id}`)
}

function applyReplayStep(context) {
  const handlers = {begin: replayBegin, move: replayMove, end: replayEnd, cancel: replayCancel, step: replayKeyboard}
  const handler = handlers[context.step.op]
  if (!handler) throw new Error(`Unknown replay operation: ${context.step.op}`)
  handler(context)
}

function runReplayCase(context) {
  const {api, fixture, manifest, widget, geometry, item} = context
  const state = {volume: item.initialVolume ?? fixture.initialVolume, calls: []}
  const replayScope = manualScope()
  const replayScheduler = new api.sampler.VisualFrameScheduler(replayScope)
  const model = api.volume.createVisualVolumeModel({
    widget,
    manifest,
    platforms: manifest.platforms,
    getVolume: () => state.volume,
    onVolume: value => {
      state.volume = value
      state.calls.push({action: 'player.setVolume', value})
    },
    onAction: (action, value) => state.calls.push({action, value}),
    scheduler: replayScheduler,
    scope: replayScope,
    now: () => replayScope.now(),
    dialGeometry: () => ({left: 0, top: 0, width: 200, height: 200, center: geometry.center, radius: geometry.radius}),
    barGeometry: () => geometry.bar
  })
  const pointAt = angle => ({x: geometry.center.x + Math.cos((angle * Math.PI) / 180) * geometry.radius, y: geometry.center.y + Math.sin((angle * Math.PI) / 180) * geometry.radius, time: 0})
  const sweep = step => replayPointForStep(step, pointAt, geometry)
  try {
    for (const step of item.steps) applyReplayStep({api, item, step, state, sweep, model})
  } finally {
    model.destroy(true)
  }
  return {id: item.id, steps: item.steps.length, passed: true}
}

async function runOpeningScenario(api, payloads, replayFixture) {
  const result = {replay: {}, opening: {}, navigation: {}}
  const world = createWorld(payloads)
  const stop = await installArchiveHost(api, world)
  try {
    await api.visual.setVisualPreference({scope: 'region', target: 'region:navigation.stack.back', choice: 'ridge.nav/effects/back-scrub'})
    await api.visual.whenVisualSelectionSettled()
    const scope = manualScope()
    const scheduler = new api.sampler.VisualFrameScheduler(scope)
    const registry = new api.motion.VisualWriterRegistry()
    const controller = api.navigation.createNavigationVisualController({scope, scheduler, writerRegistry: registry, document, now: () => scheduler.now()})
    result.navigation = runNavigationChecks(controller, registry, scope)
    controller.dispose()
    const manifest = payloads.get('studio.split').manifest
    const widgetDoc = payloads.get('studio.split').documents.find(([reference]) => reference === 'studio.split/widgets/dial')[1].document
    const widget = api.compiler.compileVisualWidget(widgetDoc, {manifest, platforms: manifest.platforms})
    const cases = replayFixture.cases.map(item => runReplayCase({api, fixture: replayFixture, manifest, widget, geometry: replayFixture.geometry, item}))
    result.replay = {fixture: 'plugins/visual-r34/replay/turntable-input.json', cases, passed: cases.length}
  } finally {
    stop()
  }
  return result
}

async function buildPlayerBundle(tempDir) {
  const esbuild = repoRequire('esbuild')
  const result = await esbuild.build({
    stdin: {
      contents:
        "export * from './src/features/player/playerStore'; export {useContentVisibility} from './src/services/contentVisibility'; export {indexOfflineTracks,useOfflinePlayback} from './src/features/player/offlinePlayback'; export {setLoudnessMode,setLoudnessPreference,useLoudnessSettings} from './src/services/loudness'",
      resolveDir: repo
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    plugins: [
      {
        name: 'freeze34-player-boundary',
        setup(builder) {
          builder.onResolve({filter: /services\/contentVisibility$/}, () => ({path: 'visibility', namespace: 'freeze34-player'}))
          builder.onLoad({filter: /.*/, namespace: 'freeze34-player'}, args => {
            if (args.path === 'visibility') return {contents: "import {create} from 'zustand'; export const useContentVisibility=create(()=>({session:'test-session',rules:[]})); export const ensureVisibility=async()=>{};", loader: 'js', resolveDir: repo}
            if (args.path === 'desktop-api') {
              return {
                contents: `
                  export const inDesktopShell = true;
                  export const recordPlayedTrack = track => globalThis.__freeze34PlayerApi.record(track);
                  export const getVideoParts = async () => ({parts: []});
                  export const getTrackPlaybackUrl = (track, refresh) => globalThis.__freeze34PlayerApi.resolve(track, refresh);
                  export const configureLoudnessMode = async (...args) => globalThis.__freeze34PlayerApi.configureLoudness?.(...args) ?? {gainDb: 0};
                  export const getTrackPlaybackPlan = async (t,r,p,o,l) => globalThis.__freeze34PlayerApi.plan ? globalThis.__freeze34PlayerApi.plan(t,r,p,o,l) : ({url:await getTrackPlaybackUrl(t,r)});
                `,
                loader: 'js',
                resolveDir: repo
              }
            }
            if (args.path === 'position-api') {
              return {
                contents: `
                  export const isTauri = () => true;
                  export const invoke = async (command,args) => command === 'account_session' ? 'scope'
                    : command === 'playback_checkpoint' ? globalThis.__freeze34PlayerApi.readCheckpoint?.(args) ?? null
                    : args.seconds === undefined ? globalThis.__freeze34PlayerApi.readPosition ? globalThis.__freeze34PlayerApi.readPosition(args.trackId) : globalThis.__freeze34PlayerApi.positions.get(args.trackId) || 0 : globalThis.__freeze34PlayerApi.writes.push(args);
                `,
                loader: 'js',
                resolveDir: repo
              }
            }
            return undefined
          })
          builder.onResolve({filter: /services\/desktopApi$/}, () => ({path: 'desktop-api', namespace: 'freeze34-player'}))
          builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, args => (/(?:^|[\\/])playbackPosition\.ts$/.test(args.importer) ? {path: 'position-api', namespace: 'freeze34-player'} : undefined))
        }
      }
    ]
  })
  const file = path.join(tempDir, 'player-bundle.mjs')
  await fsp.writeFile(file, result.outputFiles[0].text)
  return file
}

function installPlayerGlobals() {
  const listeners = {}
  const audio = []
  const storage = new Map()
  globalThis.Event = class {
    constructor(type, init = {}) {
      this.type = type
      this.detail = init.detail
    }
  }
  globalThis.CustomEvent = globalThis.Event
  globalThis.window = {
    addEventListener: (name, callback) => {
      listeners[name] = callback
    },
    dispatchEvent() {}
  }
  globalThis.localStorage = {getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key)}
  globalThis.Audio = class {
    src = ''
    currentTime = 0
    volume = 1
    callbacks = {}
    plays = 0
    readyState = 3
    seeking = false
    paused = true
    handlers = new Map()
    get duration() {
      return 120
    }
    constructor() {
      audio.push(this)
    }
    addEventListener(name, callback) {
      if (!this.handlers.has(name)) this.handlers.set(name, new Set())
      this.handlers.get(name).add(callback)
      this.callbacks[name] = () => {
        for (const fn of [...this.handlers.get(name)]) fn()
      }
    }
    removeEventListener(name, callback) {
      this.handlers.get(name)?.delete(callback)
    }
    pause() {
      this.paused = true
      this.callbacks.pause?.()
    }
    load() {}
    removeAttribute() {
      this.src = ''
    }
    async play() {
      this.paused = false
      this.plays++
      this.callbacks.playing?.()
    }
  }
  globalThis.__freeze34PlayerApi = {writes: [], positions: new Map(), record: async track => track, resolve: async track => `local://${track.id}`}
  return audio
}

async function setupFreezePlayer(bundlePath) {
  const audio = installPlayerGlobals()
  const loaded = await import(pathToFileURL(bundlePath).href)
  return {module: loaded, store: loaded.usePlayerStore, audio}
}

function createChartEngineFixture(module) {
  const track = ({id, title, cid, bvid = 'BVCHART0001'}) => ({id, source: {provider: 'bilibili', bvid, cid, page: cid}, title, artist: '音乐榜歌手', durationSeconds: 180, liked: false})
  const chart = [track({id: 'bilibili:BVCHART0001:1', title: '榜单第一首', cid: 1}), track({id: 'bilibili:BVCHART0001:2', title: '榜单第二首', cid: 2})]
  const controller = new AbortController()
  const origin = {plugin: 'test.music', digest: 'a'.repeat(64), query: {directory: 'chart'}, listRevision: '1', orderDigest: 'b'.repeat(64)}
  const source = {
    signal: controller.signal,
    origin,
    details: async () => [],
    resolve: async item => {
      if (item.sourceEntryId === 'chart-1') return chart[0]
      if (item.sourceEntryId === 'chart-2') return chart[1]
      return undefined
    }
  }
  const engine = module.entryPlayer
  engine.install(
    {
      queueId: 'freeze-chart',
      revision: 1,
      entries: [
        {sourceId: 'chart', sourceEntryId: 'chart-1', queueEntryId: 'q1', bindingVersion: 0, status: 'pending', content: {sourceEntryId: 'chart-1', title: '榜单第一首'}},
        {sourceId: 'chart', sourceEntryId: 'chart-2', queueEntryId: 'q2', bindingVersion: 0, status: 'pending', content: {sourceEntryId: 'chart-2', title: '榜单第二首'}}
      ],
      sources: {chart: origin}
    },
    '音乐榜',
    'chart',
    source
  )
  return {engine, chart}
}

async function performVisualSwitches(visualApi, payloads) {
  const visualWorld = createWorld(payloads)
  const stopVisual = await installArchiveHost(visualApi, visualWorld)
  let presetSwitches = 0
  try {
    await visualApi.visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'clear.dream/presets/player'})
    await visualApi.visual.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'studio.split/widgets/dial'})
    await visualApi.visual.whenVisualSelectionSettled()
    for (const preset of ['silver.classic', 'eclipse.glow', 'amber.glass', 'vinyl.retro', 'stardust.flow', 'clear.dream']) {
      await visualApi.visual.clearVisualPreference({scope: 'region', target: 'region:player.accessory'})
      await visualApi.visual.setVisualPreference({scope: 'global', target: 'preset', choice: `${preset}/presets/player`})
      await visualApi.visual.whenVisualSelectionSettled()
      presetSwitches++
    }
    await visualApi.visual.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'studio.split/widgets/dial'})
    await visualApi.visual.whenVisualSelectionSettled()
    return presetSwitches
  } finally {
    stopVisual()
  }
}

async function runPlayerOpeningScenario(bundlePath, visualApi, payloads) {
  const {module, store, audio} = await setupFreezePlayer(bundlePath)
  const {engine, chart} = createChartEngineFixture(module)
  await engine.select('q1')
  const picked = store.getState()
  if (!picked.current || picked.current.id !== chart[0].id || engine.queue.entries.length !== 2) throw new Error('Opening chart pick failed')
  const queue = engine.queue
  const manualTrack = {...chart[0], id: 'bilibili:BVMANUAL0001:9', title: '手选音源', source: {provider: 'bilibili', bvid: 'BVMANUAL0001', cid: 9, page: 1}}
  engine.rebind(queue.queueId, queue.current, manualTrack, true)
  await engine.select(queue.current)
  const row = engine.queue.entries.find(item => item.queueEntryId === queue.current)
  if (!row || !row.manual || row.track.id !== manualTrack.id) throw new Error('Manual source rebind was not retained')
  const playbackStamp = () =>
    JSON.stringify({
      session: module.logicalPlaybackIdentity(),
      queueId: engine.queue.queueId,
      current: engine.queue.current,
      entries: engine.queue.entries.map(item => ({id: item.queueEntryId, track: item.track?.id, manual: Boolean(item.manual)})),
      source: store.getState().queueSource,
      progress: store.getState().progressSeconds
    })
  const beforeVisualSwitch = playbackStamp()
  const presetSwitches = await performVisualSwitches(visualApi, payloads)
  const afterVisualSwitch = playbackStamp()
  if (beforeVisualSwitch !== afterVisualSwitch) throw new Error(`Visual selection/preset switches changed playback state: ${beforeVisualSwitch} vs ${afterVisualSwitch}`)
  const currentRow = engine.queue.current
  await store.getState().next()
  const advanced = engine.queue
  const manualAfterNext = advanced.entries.find(item => item.queueEntryId === currentRow)
  if (!manualAfterNext?.manual || manualAfterNext.track.id !== manualTrack.id) throw new Error('Manual choice lost after lock-screen advance')
  const byId = new Map(advanced.entries.map(item => [item.queueEntryId, item]))
  const manualRetained = byId.get(currentRow)?.manual === true
  const nextCount = advanced.entries.findIndex(item => item.queueEntryId === advanced.current)
  return {
    chartPick: {trackId: chart[0].id, queueLength: engine.queue.entries.length, plays: audio[0]?.plays ?? 0},
    manualSource: {trackId: manualTrack.id, manual: true, queueSource: store.getState().queueSource},
    visualSwitchKeptPlayback: true,
    presetSwitchesChecked: presetSwitches,
    singleAdvance: {previous: currentRow, current: advanced.current, index: nextCount, manualRetained},
    lockScreenDevice: 'pending-real-device'
  }
}

function createReport() {
  return {
    schema: 1,
    task: 'R34/freeze34',
    startedAt: new Date().toISOString(),
    packageManager: 'pnpm@12.25.1',
    freeze: null,
    packages: [],
    effects: [],
    presets: [],
    failures: {},
    evidence: {},
    opening: {},
    replay: {},
    chrome: null,
    pending: {
      independentAuthor: 'pending-independent-author-package-swap',
      lockScreenRealDevice: 'pending-real-device-lock-screen-track-switch',
      otherPlatformsRealDevice: 'pending-macos-windows-linux-ios-android-harmony-car-device-check'
    },
    errors: []
  }
}

async function runChromeVerification() {
  const chromeOut = path.join(outDir, 'freeze34-chrome.json')
  const chrome = spawnSync(process.execPath, [path.join(scriptDir, 'freeze34-chrome.mjs'), '--repo', repo, '--out-dir', outDir, '--packages', outputPackagesDir], {
    encoding: 'utf8',
    cwd: repo,
    maxBuffer: 64 * 1024 * 1024,
    env: cleanEnvironment()
  })
  if (chrome.status !== 0) throw new Error(`Chrome verification failed (${chrome.status}): ${chrome.stderr || chrome.stdout}`)
  return readJson(chromeOut)
}

async function writeReport(report) {
  await fsp.mkdir(path.dirname(outputFile), {recursive: true})
  await fsp.writeFile(outputFile, `${JSON.stringify(report, null, 2)}\n`)
}

async function main() {
  requireHostToolchain()
  await fsp.mkdir(outDir, {recursive: true})
  const workTemp = await fsp.mkdtemp(path.join(os.tmpdir(), 'bilimusic-freeze34-work-'))
  const report = createReport()
  if (!marketRoot) report.pending.marketRules = 'not-configured: pass --market <path> to a read-only market checkout'
  try {
    const freezeBefore = await freezeFingerprints(marketRoot)
    const freezeBeforeJson = JSON.stringify(freezeBefore)
    report.freeze = freezeBefore
    const archiveModule = await import(pathToFileURL(path.join(repo, 'packages/plugin-tools/dist/archive.js')).href)
    const marketArchive = marketRoot ? await importMarketModule(path.resolve(marketRoot), 'scripts/plugins/lib/archive.mjs') : null
    const packages = await buildPackages({
      repo,
      cli,
      outDir,
      outputPackagesDir,
      samplesDir,
      updateSamples,
      tempDir: workTemp,
      archiveModule,
      marketArchive
    })
    report.packages = packages.report
    const visualApi = await buildVisualBundle(workTemp)
    const visualResult = await runVisualDrill({api: visualApi, payloads: packages.payloads, packagesReport: packages.report, repo, cli, tempRoot: workTemp, outDir})
    report.effects = visualResult.effects
    report.presets = visualResult.presets
    report.failures = visualResult.failures
    const upgradeEvidence = visualResult.failures.upgradeFailureRollback ?? {}
    report.evidence = {
      cliUpgradeRejection: upgradeEvidence.cliRejection ?? null,
      hostUpgradeRollback: upgradeEvidence.hostUpgradeRollback ?? null,
      independentAuthorPackageSwap: upgradeEvidence.independentAuthorPackageSwap ?? null
    }
    const dom = await installDomFromRepo()
    try {
      const replayFixture = await readJson(path.join(repo, 'plugins/visual-r34/replay/turntable-input.json'))
      const opening = await runOpeningScenario(visualApi, packages.payloads, replayFixture)
      report.navigation = opening.navigation
      report.replay = opening.replay
      report.opening.navigationAndReplay = opening
    } finally {
      dom.cleanup()
    }
    const playerBundle = await buildPlayerBundle(workTemp)
    report.opening.player = await runPlayerOpeningScenario(playerBundle, visualApi, packages.payloads)
    report.opening.scenario = {
      steps: ['chart pick', 'manual source rebind', 'three-author visual mix', 'back drag 0.25/0.7 cancel', 'next track after lock-screen-like state change and return'],
      visualChain: 'production visual host, navigation runtime, shared flight, lyric stage and task progress',
      playbackChain: 'production usePlayerStore + entryPlayer',
      realDeviceLockScreen: 'pending'
    }
    if (!skipChrome) report.chrome = await runChromeVerification()
    const freezeAfter = await freezeFingerprints(marketRoot)
    report.freeze.after = freezeAfter
    report.freeze.unchanged = freezeBeforeJson === JSON.stringify(freezeAfter)
    if (!report.freeze.unchanged) {
      const changedSections = Object.keys(freezeAfter).filter(key => JSON.stringify(freezeBefore[key]) !== JSON.stringify(freezeAfter[key]))
      report.freeze.changedSections = changedSections
      throw new Error(`Frozen host/SDK/CLI/market/m5 summary changed during drill: ${changedSections.join(', ')}`)
    }
    report.completedAt = new Date().toISOString()
    report.ok = report.errors.length === 0 && report.freeze.unchanged
    await writeReport(report)
  } catch (error) {
    report.errors.push(error && error.stack ? error.stack : String(error))
    report.completedAt = new Date().toISOString()
    report.ok = false
    await writeReport(report)
    throw error
  } finally {
    await fsp.rm(workTemp, {recursive: true, force: true})
  }
  console.log(
    JSON.stringify(
      {
        ok: report.ok,
        out: outputFile,
        packages: report.packages.length,
        effects: report.effects.length,
        presets: report.presets.length,
        market: report.freeze.market.status,
        chrome: report.chrome?.summary ?? null,
        pending: Object.keys(report.pending)
      },
      null,
      2
    )
  )
  if (!report.ok) process.exitCode = 1
}

try {
  await main()
} catch (error) {
  console.error(error && error.stack ? error.stack : String(error))
  process.exitCode = 1
}
