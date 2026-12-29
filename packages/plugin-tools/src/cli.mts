#!/usr/bin/env node
import {cp, mkdir, readdir, readFile, realpath, writeFile} from 'node:fs/promises'
import {dirname, join, relative, resolve} from 'node:path'
import {readPluginArchive} from '../dist/archive.js'
import {analyzePluginBudget, formatBudgetHints} from '../dist/budget.js'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import type {Platform, PluginManifest, VisualProperty} from '@bilimusic/plugin-sdk'
import {authoring, contract} from '../dist/sdk-source.js'
import {buildPlayerLayoutManifest, createPlayerLayoutDocument, createPlayerPresetDocument, formatComponentCatalog, listComponents, validatePlayerLayoutOptions} from './components-cli.mjs'
import type {PlayerLayoutSurface} from './components-cli.mjs'
import {runDevice, deviceHelp} from './device.mjs'
import {startDevelopment} from './dev.mjs'
import {buildProject, sdkRoot, testProject} from './project.mjs'

const templates = fileURLToPath(new URL('../templates', import.meta.url))
const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const {HOST_API_VERSION, PLUGIN_PLATFORMS, validateManifest, VISUAL} = contract
const distribution = [
  'LICENSE',
  'contract.mjs',
  'contract.d.mts',
  'dist',
  'limits.mjs',
  'limits.d.mts',
  'package.json',
  'permissions.mjs',
  'permissions.d.mts',
  'sdk.mjs',
  'sdk.d.mts',
  'view.mjs',
  'view.d.mts',
  'theme.mjs',
  'materials.mjs',
  'material-render.mjs',
  'material-render.d.mts',
  'theme.d.mts',
  'theme-styles.mjs',
  'theme-styles.d.mts',
  'webview.mjs',
  'webview.d.mts',
  'visual.mjs',
  'visual.d.mts',
  'authoring.mjs',
  'authoring.d.mts'
]
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
const publishHelp = `publish [project] [--release-url https://…/plugin.bmplugin] [--repo owner/name]
  [--author-name name] [--repository https://…] [--support-url https://…]
  [--dry-run] [--registry-dir path/to/local/submission/repo]
`
const help = `bilimusic-plugin <init|components|validate|test|build|dev|device|preview|publish|import-icons|curve|atlas|budget> [project]

init [project] --id author.name [--platforms ${PLUGIN_PLATFORMS.join(',')}] [--min-app-version 0.4.8] [--template ${['chapter-editor', 'visual-vite', 'player-layout', 'compact-player-layout'].join('|')}]
components [text] [--surface surface] [--json]
validate [project]
test [project]
build [project] [--output filename.bmplugin]
budget [project] [--json]
dev [project] [--port 0] [--catalog path/to/scripts/plugins/catalog.mjs]
preview [project] [--port 0]
import-icons --from svg-dir|iconify <input> [--map mapping.json] --output theme.json
curve <input.json> [--easing name | --cubic-bezier x1,y1,x2,y2] [--property opacity] [--target self.content] [--from 0] [--to 1] [--max-keyframes 64] [--output track.json]
atlas <input.svg|input.json> [--kind svg|json] [--name prefix] [--image texture.png] [--output atlas.json]
${deviceHelp}
${publishHelp}`

export function desktopDevelopmentCommands(env: Record<string, string>): {identifier: string; sh: string; powershell: string} {
  const entries = Object.entries(env)
  const launch = 'pnpm run tauri dev'
  const sh = entries.map(([name, value]) => name + "='" + value.replaceAll("'", "'\\''") + "'")
  const powershell = entries.map(([name, value]) => '$env:' + name + " = '" + value.replaceAll("'", "''") + "'")
  return {
    identifier: `app.resonance.plugin-dev-${env.BILIMUSIC_PLUGIN_DEV_SESSION}`,
    sh: `env ${sh.join(' ')} ${launch}`,
    powershell: `${powershell.join('; ')}; ${launch}`
  }
}

export type ProjectTemplate = 'chapter-editor' | 'visual-vite' | 'player-layout' | 'compact-player-layout'

const isPlayerLayoutTemplate = (template: ProjectTemplate): template is 'player-layout' | 'compact-player-layout' => template === 'player-layout' || template === 'compact-player-layout'

const playerLayoutSurface = (template: 'player-layout' | 'compact-player-layout'): PlayerLayoutSurface => (template === 'compact-player-layout' ? 'compact-player' : 'player')

export interface InitializeOptions {
  id: string
  platforms?: Platform[]
  minAppVersion?: string
  template?: ProjectTemplate
}

function buildPackageJson(manifest: PluginManifest, template: ProjectTemplate): Record<string, unknown> {
  if (template === 'visual-vite') {
    return {
      name: manifest.id,
      version: manifest.version,
      type: 'module',
      private: true,
      scripts: {
        dev: 'vite',
        generate: 'vite build',
        build: 'vite build && bilimusic-plugin build .',
        validate: 'bilimusic-plugin validate .',
        preview: 'bilimusic-plugin preview .'
      },
      dependencies: {
        '@bilimusic/plugin-sdk': 'file:vendor/plugin-sdk',
        '@bilimusic/plugin-tools': 'file:vendor/plugin-tools'
      },
      devDependencies: {esbuild: '0.28.2', vite: '^7.1.7'}
    }
  }
  if (isPlayerLayoutTemplate(template)) {
    return {
      name: manifest.id,
      version: manifest.version,
      type: 'module',
      private: true,
      scripts: {
        validate: 'bilimusic-plugin validate .',
        build: 'bilimusic-plugin build .',
        preview: 'bilimusic-plugin preview .'
      },
      dependencies: {'@bilimusic/plugin-sdk': 'file:vendor/plugin-sdk'}
    }
  }
  return {
    name: manifest.id,
    version: manifest.version,
    type: 'module',
    private: true,
    dependencies: {'@bilimusic/plugin-sdk': 'file:vendor/plugin-sdk'}
  }
}

async function writePackageJson(directory: string, manifest: PluginManifest, template: ProjectTemplate): Promise<void> {
  const contents = buildPackageJson(manifest, template)
  await writeFile(join(directory, 'package.json'), json(contents), {flag: 'wx'})
}

async function writePlayerLayoutTemplate(directory: string, manifest: PluginManifest, template: 'player-layout' | 'compact-player-layout' = 'player-layout'): Promise<void> {
  const surface = playerLayoutSurface(template)
  const readmeTitle = surface === 'compact-player' ? '# 紧凑播放页派生布局模板' : '# 播放页派生布局模板'
  await mkdir(join(directory, 'layouts'), {recursive: true})
  await mkdir(join(directory, 'presets'), {recursive: true})
  await writeFile(join(directory, 'layouts', 'player.json'), json(createPlayerLayoutDocument(manifest.platforms, surface)), {flag: 'wx'})
  await writeFile(join(directory, 'presets', 'player.json'), json(createPlayerPresetDocument(manifest.id, manifest.platforms, surface)), {flag: 'wx'})
  await writePackageJson(directory, manifest, template)
  await writeFile(join(directory, '.gitignore'), 'node_modules/\n.bilimusic/\n', {flag: 'wx'})
  await writeFile(
    join(directory, 'README.md'),
    `${readmeTitle}\n\n\`layouts/player.json\` 基于 \`builtin/${surface}@1\` 派生，\`presets/player.json\` 绑定最小预设选项。\n运行 \`bilimusic-plugin validate .\`、\`bilimusic-plugin build .\`、\`bilimusic-plugin preview .\` 校验、打包和预览。\n查询可用宿主控件与区域请运行 \`bilimusic-plugin components --surface ${surface}\`。\n`,
    {flag: 'wx'}
  )
}

function buildManifestForTemplate(options: InitializeOptions, template: ProjectTemplate): PluginManifest {
  const {id, platforms = [...PLUGIN_PLATFORMS], minAppVersion} = options
  if (isPlayerLayoutTemplate(template)) {
    const validated = validatePlayerLayoutOptions(options.platforms, minAppVersion, playerLayoutSurface(template))
    return buildPlayerLayoutManifest(id, validated.platforms, validated.minAppVersion)
  }
  const minimum = minAppVersion ?? (template === 'visual-vite' ? VISUAL.minimumApp : '0.4.8')
  if (template === 'visual-vite') {
    return validateManifest({
      id,
      platforms,
      minAppVersion: minimum,
      format: 'bmplugin/1',
      hostApiVersion: HOST_API_VERSION,
      version: '1.0.0',
      entry: null,
      permissions: [],
      contributes: {effects: [{id: 'focus', title: '焦点浮光', entry: 'effects/focus.json'}]}
    })
  }
  return validateManifest({
    id,
    platforms,
    minAppVersion: minimum,
    format: 'bmplugin/1',
    hostApiVersion: HOST_API_VERSION,
    version: '1.0.0',
    entry: 'code/main.js',
    permissions: [{name: 'views.open'}, {name: 'chapters.read'}, {name: 'chapters.write'}],
    contributes: {
      commands: [{id: 'edit', title: '编辑当前章节', placements: ['plugin.tools', 'commandPalette']}],
      views: [{id: 'editor', title: '章节编辑器', entry: 'views/editor/index.html', presentation: 'page'}]
    }
  })
}

async function writeVisualViteTemplate(directory: string, manifest: PluginManifest): Promise<void> {
  for (const name of ['src', 'vite.config.ts', 'index.html']) {
    await cp(join(templates, 'visual-vite', name), join(directory, name), {recursive: true})
  }
  await writePackageJson(directory, manifest, 'visual-vite')
  await writeFile(join(directory, '.gitignore'), 'node_modules/\n.bilimusic/\n', {flag: 'wx'})
  await writeFile(
    join(directory, 'README.md'),
    '# 视觉作者模板\n\n在 `src/effects/` 编写带类型的视觉定义。`npm run generate` 使用 Vite 触发器输出 `effects/*.json`。\n`npm run validate` 或 `bilimusic-plugin validate .` 由宿主契约校验；`npm run preview` 打开使用真实宿主编译和采样的预览。\n`npm run build` 生成可安装的 `.bmplugin` 包。\n',
    {flag: 'wx'}
  )
  const vendor = join(directory, 'vendor', 'plugin-tools')
  await mkdir(join(vendor, 'dist'), {recursive: true})
  await cp(join(packageRoot, 'dist'), join(vendor, 'dist'), {recursive: true})
  const {version, dependencies} = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  await writeFile(
    join(vendor, 'package.json'),
    json({
      name: '@bilimusic/plugin-tools',
      version,
      type: 'module',
      bin: {'bilimusic-plugin': './dist/cli.mjs'},
      exports: {
        '.': './dist/cli.mjs',
        './core': {types: './dist/index.d.ts', default: './dist/index.js'},
        './vite': {types: './dist/vite.d.mts', default: './dist/vite.mjs'}
      },
      dependencies: {
        ...dependencies,
        '@bilimusic/plugin-sdk': 'file:../plugin-sdk'
      }
    }),
    {flag: 'wx'}
  )
}

export async function initializeProject(root: string, options: InitializeOptions): Promise<PluginManifest> {
  const {platforms = [...PLUGIN_PLATFORMS], template = 'chapter-editor'} = options
  if (platforms.some(platform => !PLUGIN_PLATFORMS.includes(platform))) throw new Error(`Choose platforms from ${PLUGIN_PLATFORMS.join(', ')}`)
  if (template !== 'chapter-editor' && template !== 'visual-vite' && !isPlayerLayoutTemplate(template)) {
    throw new Error('Choose template chapter-editor, visual-vite, player-layout or compact-player-layout')
  }
  const manifest = buildManifestForTemplate(options, template)
  const directory = resolve(root)
  await mkdir(directory, {recursive: true})
  if ((await readdir(directory)).length) throw new Error('Initialize in an empty project directory')
  if (template === 'chapter-editor') {
    for (const name of ['code', 'views', 'tests']) await cp(join(templates, name), join(directory, name), {recursive: true})
    await writePackageJson(directory, manifest, template)
    await writeFile(join(directory, '.gitignore'), 'node_modules/\n.bilimusic/\n', {flag: 'wx'})
    await writeFile(join(directory, 'README.md'), '# 章节编辑器\n\n在本目录运行 `bilimusic-plugin test` 和 `bilimusic-plugin validate`。\n用 `bilimusic-plugin build` 生成签名目录可读取的包。\n开发调试用 `bilimusic-plugin dev` 生成回环测试目录。\n', {flag: 'wx'})
  } else if (template === 'visual-vite') {
    await writeVisualViteTemplate(directory, manifest)
  } else {
    await writePlayerLayoutTemplate(directory, manifest, template)
  }
  await writeFile(join(directory, 'manifest.json'), json(manifest), {flag: 'wx'})
  const sdk = join(directory, 'vendor', 'plugin-sdk')
  await mkdir(sdk, {recursive: true})
  for (const name of distribution) await cp(join(sdkRoot, name), join(sdk, name), {recursive: true})
  return manifest
}

interface CliValues {
  help?: boolean
  id?: string
  platforms?: string
  'min-app-version'?: string
  template?: string
  output?: string
  port?: string
  catalog?: string
  'release-url'?: string
  repo?: string
  'author-name'?: string
  repository?: string
  'support-url'?: string
  'dry-run'?: boolean
  'registry-dir'?: string
  from?: string
  map?: string
  property?: string
  target?: string
  to?: string
  'max-keyframes'?: string
  easing?: string
  'cubic-bezier'?: string
  image?: string
  kind?: string
  name?: string
  json?: boolean
  surface?: string
}

type CliContext = {values: CliValues; positionals: string[]; cwd: string}

function numericFlag(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) throw new Error(`Invalid numeric value for --${name}`)
  return parsed
}

async function readCurveInput(input: string): Promise<unknown> {
  const trimmed = input.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed)
  return JSON.parse(await readFile(resolve(input), 'utf8'))
}

function cubicBezierFlag(value: string): {type: 'cubic-bezier'; x1: number; y1: number; x2: number; y2: number} {
  const parts = value.split(',').map(part => Number(part.trim()))
  if (parts.length !== 4 || parts.some(part => !Number.isFinite(part))) throw new Error('--cubic-bezier expects x1,y1,x2,y2')
  return {type: 'cubic-bezier', x1: parts[0], y1: parts[1], x2: parts[2], y2: parts[3]}
}

async function authoredCurve(values: CliValues, positionals: string[], cwd: string): Promise<unknown> {
  if (values['cubic-bezier'] !== undefined) return cubicBezierFlag(values['cubic-bezier'])
  if (values.easing !== undefined) return values.easing
  if (positionals[1] !== undefined) return readCurveInput(resolve(cwd, positionals[1]))
  throw new Error('Provide curve input JSON or --easing/--cubic-bezier')
}

function curveOptions(values: CliValues): Parameters<typeof authoring.convertCurve>[1] {
  const options: Parameters<typeof authoring.convertCurve>[1] = {}
  if (values.property !== undefined) options.property = values.property as VisualProperty
  if (values.target !== undefined) options.target = values.target
  if (values.from !== undefined) options.from = numericFlag(values.from, 'from')
  if (values.to !== undefined) options.to = numericFlag(values.to, 'to')
  if (values['max-keyframes'] !== undefined) options.maxKeyframes = numericFlag(values['max-keyframes'], 'max-keyframes')
  return options
}

async function writeJsonOutput(cwd: string, output: string | undefined, value: unknown): Promise<void> {
  const text = json(value)
  if (output) await writeFile(resolve(cwd, output), text)
  else process.stdout.write(text)
}

async function curveCommand({values, positionals, cwd}: CliContext): Promise<void> {
  const authored = await authoredCurve(values, positionals, cwd)
  const result = authoring.convertCurve(authored as Parameters<typeof authoring.convertCurve>[0], curveOptions(values))
  await writeJsonOutput(cwd, values.output, result)
}

function atlasKind(input: string, kind: string | undefined): 'svg' | 'json' {
  if (kind === undefined) return input.toLowerCase().endsWith('.svg') ? 'svg' : 'json'
  if (kind !== 'svg' && kind !== 'json') throw new Error('Choose --kind svg or json')
  return kind
}

function imageNameFromAtlas(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const item = parsed as {meta?: {image?: unknown}; image?: unknown}
  if (typeof item.meta?.image === 'string') return item.meta.image
  if (typeof item.image === 'string') return item.image
  return undefined
}

async function rasterAtlasDocument(...args: [parsed: unknown, values: CliValues, inputPath: string, cwd: string]): Promise<unknown> {
  const [parsed, values, inputPath, cwd] = args
  const {convertRasterAtlas, pngSize} = await import('./atlas.mjs')
  const imageName = values.image ?? imageNameFromAtlas(parsed)
  const imageBase = values.image ? cwd : dirname(inputPath)
  const imagePath = imageName ? resolve(imageBase, imageName) : undefined
  let imageSize: {width: number; height: number} | undefined
  if (imagePath) {
    const bytes = await readFile(imagePath).catch(() => undefined)
    imageSize = bytes ? pngSize(bytes) : undefined
  }
  const options = {...(imagePath ? {imagePath} : {}), ...(imageSize ? {imageSize} : {}), ...(values.name ? {name: values.name} : {})}
  return convertRasterAtlas(parsed, options)
}

async function atlasCommand({values, positionals, cwd}: CliContext): Promise<void> {
  if (positionals.length !== 2) throw new Error(help)
  const input = resolve(cwd, positionals[1])
  const kind = atlasKind(input, values.kind)
  let result: unknown
  if (kind === 'svg') {
    const {convertVectorAtlas} = await import('./atlas.mjs')
    result = convertVectorAtlas(await readFile(input, 'utf8'), {...(values.name ? {name: values.name} : {})})
  } else {
    const parsed: unknown = JSON.parse(await readFile(input, 'utf8'))
    result = await rasterAtlasDocument(parsed, values, input, cwd)
  }
  await writeJsonOutput(cwd, values.output, result)
}

async function budgetCommand({values, positionals, cwd}: CliContext): Promise<void> {
  const directory = resolve(cwd, positionals[1] ?? '.')
  const built = await buildProject(directory, {write: false})
  const report = analyzePluginBudget({manifest: built.manifest, files: readPluginArchive(built.bytes).files, archiveBytes: built.bytes.byteLength})
  if (values.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  for (const [name, metric] of Object.entries(report.metrics)) console.log(`${name}: ${metric.used}/${metric.limit} (${Math.round(metric.ratio * 100)}%)`)
  for (const hint of formatBudgetHints(report.hints)) console.error(hint)
  console.log(report.hints.length ? `预算提示 ${report.hints.length} 项` : '预算充足')
}

function validPort(values: CliValues): number {
  const port = values.port === undefined ? 0 : Number(values.port)
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Invalid port number')
  return port
}

async function previewCommand({values, positionals, cwd}: CliContext): Promise<void> {
  const port = validPort(values)
  const {startVisualPreview} = await import('./preview.mjs')
  const session = await startVisualPreview(resolve(cwd, positionals[1] ?? '.'), {port})
  console.log(`视觉预览 ${session.url}`)
  await new Promise<void>(resolve => {
    const stop = () => resolve()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  await session.close()
}

function printBudgetHintsFor(manifest: PluginManifest, bytes: Uint8Array): void {
  const report = analyzePluginBudget({manifest, files: readPluginArchive(bytes).files, archiveBytes: bytes.byteLength})
  for (const line of formatBudgetHints(report.hints)) console.error(line)
}

async function printMaterialReports(files: ReadonlyMap<string, Uint8Array>, manifest: PluginManifest): Promise<void> {
  for (const {entry} of manifest.contributes?.themes ?? []) {
    const {theme} = await import('../dist/sdk-source.js')
    const {parseThemeSource} = await import('../dist/theme-source.js')
    const doc = parseThemeSource(new TextDecoder().decode(files.get(entry)))
    if (!theme.needsMaterialUpgrade(doc)) continue
    const {renderTheme} = await import(pathToFileURL(join(sdkRoot, 'material-render.mjs')).href)
    for (const mode of ['light', 'dark']) {
      for (const profile of ['standard', 'android', 'static']) {
        const {parts, material} = renderTheme(doc, mode, profile)
        console.error([entry, mode, profile, parts, ...new Set(material.report)].join(' | '))
      }
    }
  }
}

async function importIconsCommand({values, positionals, cwd}: CliContext): Promise<void> {
  const from = values.from
  if (positionals.length !== 2 || !values.output || (from !== 'svg-dir' && from !== 'iconify')) throw new Error(help)
  const {importIcons} = await import('./import-icons.mjs')
  const {theme} = await import('../dist/sdk-source.js')
  const input = resolve(cwd, positionals[1])
  const document = await importIcons({from, input, mapPath: values.map && resolve(cwd, values.map)})
  const output = JSON.stringify(document) + '\n'
  theme.validateIconThemeDocument(document, Buffer.byteLength(output))
  await writeFile(resolve(cwd, values.output), output)
  console.log(`已导入 ${Object.keys(document.icons).length} / ${theme.ICON_SLOTS.length} 个语义槽位`)
}

async function initCommand({values, positionals, cwd}: CliContext): Promise<void> {
  if (!values.id) throw new Error('Supply an ID such as --id author.chapter-editor')
  const directory = resolve(cwd, positionals[1] ?? '.')
  const manifest = await initializeProject(directory, {
    id: values.id,
    platforms: values.platforms?.split(',') as Platform[] | undefined,
    minAppVersion: values['min-app-version'],
    ...(values.template === undefined ? {} : {template: values.template as ProjectTemplate})
  })
  console.log(`${manifest.id} ${directory}`)
}

async function validateCommand({positionals, cwd}: CliContext): Promise<void> {
  const directory = resolve(cwd, positionals[1] ?? '.')
  const {bytes} = await buildProject(directory, {write: false})
  const {manifest, files} = readPluginArchive(bytes)
  printBudgetHintsFor(manifest, bytes)
  await printMaterialReports(files, manifest)
  console.log(`${manifest.id} ${manifest.version} valid`)
}

async function buildCommand({values, positionals, cwd}: CliContext): Promise<void> {
  const directory = resolve(cwd, positionals[1] ?? '.')
  const {path, sha256, manifest, bytes} = await buildProject(directory, {output: values.output})
  printBudgetHintsFor(manifest, bytes)
  console.log(JSON.stringify({path, sha256}))
}

function testCommand({positionals, cwd}: CliContext): void {
  testProject(resolve(cwd, positionals[1] ?? '.'))
}

async function publishCommand({values, positionals, cwd}: CliContext): Promise<void> {
  const directory = resolve(cwd, positionals[1] ?? '.')
  const {publishProject} = await import('./publish.mjs')
  await publishProject(directory, {
    releaseUrl: values['release-url'],
    repo: values.repo,
    authorName: values['author-name'],
    repository: values.repository,
    supportUrl: values['support-url'],
    dryRun: values['dry-run'],
    registryDir: values['registry-dir'] && resolve(cwd, values['registry-dir'])
  })
}

async function devCommand({values, positionals, cwd}: CliContext): Promise<void> {
  const directory = resolve(cwd, positionals[1] ?? '.')
  const local = await startDevelopment(directory, {
    port: validPort(values),
    catalogPath: values.catalog && resolve(cwd, values.catalog),
    onUpdate: entry => console.log(JSON.stringify({event: 'catalog-updated', ...entry})),
    onError: error => console.error(error.message)
  })
  console.log(JSON.stringify({event: 'ready', id: local.id, url: local.url, env: local.env}))
  const {identifier, sh, powershell} = desktopDevelopmentCommands(local.env)
  console.log(`在 BiliMusic 宿主仓库根目录的新终端运行。隔离应用标识 ${identifier}。`)
  console.log(`macOS / Linux\n${sh}\nWindows PowerShell\n${powershell}`)
  const stop = () => void local.stop().catch(error => console.error(error.message))
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

function componentsCommand({values, positionals}: CliContext): void {
  const text = positionals[1]
  const entries = listComponents({
    ...(text !== undefined ? {text} : {}),
    ...(values.surface !== undefined ? {surface: values.surface} : {})
  })
  console.log(values.json ? JSON.stringify(entries, null, 2) : formatComponentCatalog(entries))
}

const commandHandlers: Record<string, (context: CliContext) => void | Promise<void>> = {
  curve: curveCommand,
  atlas: atlasCommand,
  budget: budgetCommand,
  preview: previewCommand,
  'import-icons': importIconsCommand,
  components: componentsCommand,
  init: initCommand,
  validate: validateCommand,
  build: buildCommand,
  test: testCommand,
  publish: publishCommand,
  dev: devCommand
}

export async function runCli(args: string[], cwd = process.cwd()): Promise<void> {
  if (args[0] === 'device' || (args[0] === 'dev' && args.includes('--device'))) return runDevice(args, cwd)
  const {positionals, values} = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: {type: 'boolean', short: 'h'},
      id: {type: 'string'},
      platforms: {type: 'string'},
      'min-app-version': {type: 'string'},
      template: {type: 'string'},
      output: {type: 'string'},
      port: {type: 'string'},
      catalog: {type: 'string'},
      'release-url': {type: 'string'},
      repo: {type: 'string'},
      'author-name': {type: 'string'},
      repository: {type: 'string'},
      'support-url': {type: 'string'},
      'dry-run': {type: 'boolean'},
      'registry-dir': {type: 'string'},
      from: {type: 'string'},
      map: {type: 'string'},
      property: {type: 'string'},
      target: {type: 'string'},
      to: {type: 'string'},
      'max-keyframes': {type: 'string'},
      easing: {type: 'string'},
      'cubic-bezier': {type: 'string'},
      image: {type: 'string'},
      kind: {type: 'string'},
      name: {type: 'string'},
      json: {type: 'boolean'},
      surface: {type: 'string'}
    }
  })
  const [command] = positionals
  if (values.help || !command) {
    console.log(command === 'publish' ? publishHelp : help)
    return
  }
  if (positionals.length > 2) throw new Error('Use one project path')
  const handler = commandHandlers[command]
  if (!handler) throw new Error(help)
  await handler({values: values as CliValues, positionals, cwd})
}

// Early Node 22 builds need a fallback. Windows may spell the same temp
// directory as a short path in one argument and a long path in the other.
async function isEntryPoint() {
  if (typeof import.meta.main === 'boolean') return import.meta.main
  if (!process.argv[1]) return false
  const canonical = (path: string) => realpath(path).catch(() => resolve(path))
  return relative(await canonical(process.argv[1]), await canonical(fileURLToPath(import.meta.url))) === ''
}

if (await isEntryPoint()) {
  await runCli(process.argv.slice(2)).catch(error => {
    if (process.argv.includes('--json') && (process.argv[2] === 'device' || process.argv.includes('--device'))) console.log(JSON.stringify({ok: false, error: error.message}))
    else console.error(error.message)
    process.exitCode = 1
  })
}
