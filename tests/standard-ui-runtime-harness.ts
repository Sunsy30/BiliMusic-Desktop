import {createRequire} from 'node:module'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {createContext, runInContext, type Context} from 'node:vm'
import {build} from 'esbuild'

type ProjectTools = {
  buildProject(path: string, options: {write: boolean}): Promise<{bytes: Uint8Array}>
}
type ArchiveTools = {
  readPluginArchive(input: Uint8Array): {files: Map<string, Uint8Array>}
}
const toolsModule = (name: string) => import(/* @vite-ignore */ pathToFileURL(fileURLToPath(new URL(`../packages/plugin-tools/dist/${name}`, import.meta.url))).href) as Promise<unknown>
const {buildProject} = (await toolsModule('project.mjs')) as ProjectTools
const {readPluginArchive} = (await toolsModule('archive.js')) as ArchiveTools

export const ROOT = process.cwd()
export type Frame = {type: string; id?: number; method?: string; args?: unknown[]; page?: string; pageGeneration?: number; event?: {type: string; page?: string; generation?: number; pages?: {page: string; generation: number}[]}}
export type RuntimeApi = {
  getInternalRuntime: () => Record<string, (...args: unknown[]) => unknown>
  setInvocation: (invocation: number | null, page?: string | null, generation?: number | null, message?: boolean) => void
  activatePage: (page: string, generation?: number) => boolean
  suspendPage: (page: string) => void
  closePage: (page: string) => void
  request: (method: string, args?: unknown[]) => Promise<unknown>
  complete: (id: number, ok: boolean, value: unknown, invocation?: number | null) => void
  runTimer: (id: number) => Promise<unknown>
  cancelPending: (code: string, message: string) => number
  prepareNormalTask: () => string
  flushPendingNotifications: () => void
  beginFrameTick: (args: string) => string | null
  endFrameTick: () => string
  beginEntryLoad: () => void
  finishEntryLoad: () => string
  takeTaskFailure: () => string | null
  isActive: (page: string, generation?: number) => boolean
  diagnostics: () => string[]
  pendingDirty: (page: string) => boolean
  snapshotVersion: (page: string) => number
  pendingFrame: () => boolean
  registerRoot: (page: string, root: unknown, generation?: number) => boolean
  unregisterRoot: (page: string) => void
  coverSnapshot: (page: string, version: number) => void
}
export type InternalApi = {
  diagnostics: () => string[]
  snapshotVersion: (page: string) => number
  pendingDirty: (page: string) => boolean
  pendingFrame: () => boolean
  registerEntryBuild: (marker: string) => boolean
  isActive: (page: string, generation?: number) => boolean
  pageFailed: (page: string) => boolean
  verifyOptions: () => boolean
  beginFrameTick: (args: string) => string | null
  endFrameTick: () => string
  prepareNormalTask: () => string
  flushPendingNotifications: () => void
  takeTaskFailure: () => string | null
}
export type Harness = {
  frames: Frame[]
  sandbox: Record<string, unknown>
  context: Context
  rt: RuntimeApi
  internal: InternalApi
  preact: {h: (...args: unknown[]) => unknown; options: Record<string, unknown>; render: (vnode: unknown, parent: Element) => void}
  hooks: Record<string, unknown>
  loadView: (id: string) => ((page: string, initial: unknown) => Promise<(message: unknown) => Promise<unknown>>) & {call: (page: string, initial: unknown) => Promise<(message: unknown) => Promise<unknown>>}
  loadRaw: (code: string, options?: {marked?: boolean; beforeFinish?: () => void}) => (page: string, initial: unknown) => Promise<(message: unknown) => Promise<unknown>>
  runMicrotasks: () => Promise<void>
  beginTick: (blockedPages?: string[]) => string
}

const require = createRequire(import.meta.url)
type JsdomConstructor = new (html: string, options?: {url?: string; pretendToBeVisual?: boolean}) => {window: Window & typeof globalThis}
const {JSDOM} = require('jsdom') as {JSDOM: JsdomConstructor}
const dom = new JSDOM('<!doctype html><html><body></body></html>', {url: 'https://tauri.localhost/', pretendToBeVisual: true})
const windowRecord = dom.window as unknown as Record<string, unknown>
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'MutationObserver', 'localStorage']) {
  const value = windowRecord[name]
  if (value !== undefined) Object.defineProperty(globalThis, name, {value, configurable: true})
}
Object.defineProperty(globalThis, 'getComputedStyle', {value: dom.window.getComputedStyle.bind(dom.window), configurable: true})

const preactSource = await readFile(join(ROOT, 'node_modules/preact/dist/preact.mjs'), 'utf8')
const runtimeSource = await readFile(join(ROOT, 'src-tauri/src/plugin_runtime/standard_ui.mjs'), 'utf8')
const uninstrumentedHooksCjs = (
  await build({
    stdin: {contents: await readFile(join(ROOT, 'node_modules/preact/hooks/dist/hooks.mjs'), 'utf8'), loader: 'js', resolveDir: ROOT},
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    external: ['preact']
  })
).outputFiles[0].text
let preactCounter = 1

export async function buildStandardEntries(views: Record<string, string>, options: {minAppVersion?: string} = {}): Promise<Record<string, string>> {
  const cache = join(ROOT, 'node_modules', '.cache')
  await mkdir(cache, {recursive: true})
  const dir = await mkdtemp(join(cache, 'bm-standard-ui-'))
  try {
    await mkdir(join(dir, 'code'))
    const manifest = {
      format: 'bmplugin/1',
      id: 'bilimusic-examples.ui-harness',
      version: '1.0.0',
      hostApiVersion: 2,
      minAppVersion: options.minAppVersion ?? '0.6.6',
      platforms: ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony'],
      entry: 'code/main.js',
      permissions: [{name: 'views.open', scope: {renderers: ['standard']}}],
      contributes: {
        commands: [{id: 'open', title: 'Open', placements: ['plugin.tools', 'commandPalette']}],
        views: Object.keys(views).map((id, i) => ({
          id,
          title: id,
          presentation: 'page',
          renderer: 'standard',
          registration: `r${i}`,
          uiEntry: `code/${id}.js`,
          components: ['Stack', 'Text', 'Button'],
          skeleton: 'list'
        }))
      }
    }
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(dir, 'code/main.js'), 'export function activate(){}')
    for (const [id, code] of Object.entries(views)) await writeFile(join(dir, `code/${id}.js`), code)
    const built = await buildProject(dir, {write: false})
    const {files} = readPluginArchive(built.bytes)
    const result: Record<string, string> = {}
    for (const id of Object.keys(views)) {
      const esm = files.get(`code/${id}.js`)
      if (!esm) throw new Error(`missing built entry ${id}`)
      const converted = await build({
        stdin: {contents: esm.toString(), loader: 'js', resolveDir: ROOT},
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'node',
        external: ['preact', '@bilimusic/standard-view-runtime']
      })
      result[id] = converted.outputFiles[0].text
    }
    return result
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
}

function wrapEntry(code: string): string {
  return `(function(require, module, exports){${code}\n})`
}

export async function createHarness(views: Record<string, string>): Promise<Harness> {
  const frames: Frame[] = []
  let nextCall = 0
  const sandbox: Record<string, unknown> = {
    console,
    __bilimusicNextCallId: () => ++nextCall,
    __bilimusicStandardSend: (frame: string) => frames.push(JSON.parse(frame) as Frame),
    queueMicrotask: (callback: () => void) => globalThis.queueMicrotask(callback),
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Blob: globalThis.Blob,
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
    WeakRef: globalThis.WeakRef,
    FinalizationRegistry: globalThis.FinalizationRegistry,
    setTimeout: undefined,
    clearTimeout: undefined
  }
  for (const name of ['window', 'document', 'navigator', 'customElements', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'MutationObserver', 'localStorage']) {
    const value = windowRecord[name]
    if (value !== undefined) sandbox[name] = value
  }
  const context = createContext(sandbox)
  const preactModuleSource = `${preactSource}\n//${preactCounter++}`
  const preact = (await import(`data:text/javascript;base64,${Buffer.from(preactModuleSource).toString('base64')}`)) as Harness['preact']
  sandbox.__bilimusicPreactOptions = preact.options
  const runtimeCode = `${runtimeSource.replace(/^export function /gm, 'function ')}
;globalThis.__runtime = {getInternalRuntime, setInvocation, activatePage, suspendPage, closePage, request, complete, runTimer, count, cancelPending, resolved, prepareNormalTask, flushPendingNotifications, beginFrameTick, endFrameTick, beginEntryLoad, finishEntryLoad, takeTaskFailure, isActive, diagnostics, pendingDirty, snapshotVersion, pendingFrame, registerRoot, unregisterRoot, coverSnapshot}
`
  // eslint-disable-next-line sonarjs/code-eval -- evaluates the checked-in standard UI runtime in an isolated VM context.
  runInContext(`(() => {${runtimeCode}})()`, context)
  const rt = sandbox.__runtime as RuntimeApi
  const internal = rt.getInternalRuntime() as unknown as InternalApi
  const bridge = new Proxy(
    {},
    {
      get:
        (_target, name) =>
        (...args: unknown[]) =>
          (internal[name as keyof InternalApi] as (...values: unknown[]) => unknown)(...args)
    }
  )
  const runFactory = (source: string, raw = false) => {
    const module = {exports: {} as Record<string, unknown>}
    let rawHooks: Record<string, unknown> | undefined
    // eslint-disable-next-line sonarjs/code-eval -- loads built standard UI bundles in an isolated VM context.
    const fn = runInContext(wrapEntry(source), context) as (require: (name: string) => unknown, module: {exports: Record<string, unknown>}, exports: Record<string, unknown>) => void
    fn(
      name => {
        if (name === 'preact') return preact
        if (name === '@bilimusic/standard-view-runtime') return bridge
        if (raw && name === 'preact/hooks') {
          if (!rawHooks) {
            const hooksModule = {exports: {} as Record<string, unknown>}
            // eslint-disable-next-line sonarjs/code-eval -- loads the pinned Preact hooks copy in the isolated VM context.
            const hooksFn = runInContext(wrapEntry(uninstrumentedHooksCjs), context) as (require: (name: string) => unknown, module: {exports: Record<string, unknown>}, exports: Record<string, unknown>) => void
            hooksFn(
              inner => {
                if (inner === 'preact') return preact
                throw new Error(`unknown require ${inner}`)
              },
              hooksModule,
              hooksModule.exports
            )
            rawHooks = hooksModule.exports
          }
          return rawHooks
        }
        throw new Error(`unknown require ${name}`)
      },
      module,
      module.exports
    )
    return module.exports.default as Harness['loadView'] extends (id: string) => infer T ? T : never
  }
  const loadView = (id: string) => {
    rt.beginEntryLoad()
    let loaded: ReturnType<Harness['loadView']>
    let result = ''
    try {
      const factory = runFactory(views[id])
      loaded = factory
    } finally {
      result = rt.finishEntryLoad()
    }
    if (result !== 'marked') throw new Error(`entry ${id} was not marked: ${result}`)
    return loaded
  }
  const loadRaw = (code: string, options: {marked?: boolean; beforeFinish?: () => void} = {}) => {
    rt.beginEntryLoad()
    let loaded: ReturnType<Harness['loadRaw']>
    try {
      const factory = runFactory(code, true)
      loaded = factory
      if (options.marked) internal.registerEntryBuild('standard-ui.async-state/1')
      options.beforeFinish?.()
    } finally {
      rt.finishEntryLoad()
    }
    return loaded
  }
  const runMicrotasks = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve()
  }
  return {
    frames,
    sandbox,
    context,
    rt,
    internal,
    preact,
    hooks: {useState: preact.options},
    loadView,
    loadRaw,
    runMicrotasks,
    beginTick(blockedPages: string[] = []) {
      const result = rt.beginFrameTick(JSON.stringify({blockedPages}))
      return result ?? ''
    }
  }
}

export function openHandler(harness: Harness, view: ReturnType<Harness['loadView']>, page: string, initial: unknown, generation = 1) {
  harness.rt.setInvocation(1, page, generation, true)
  harness.rt.activatePage(page, generation)
  return view(page, initial)
}

export function parseJson<T>(value: unknown): T {
  return JSON.parse(String(value)) as T
}
