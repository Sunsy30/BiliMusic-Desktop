import assert from 'node:assert/strict'
import {realpathSync, statSync} from 'node:fs'
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, isAbsolute, join, relative} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {classifyStandardPreactSpecifier, resolveStandardPreactRuntime, standardPreactSubpathMessage, STANDARD_PREACT_ERRORS, STANDARD_PREACT_VERSION, STANDARD_UI_ASYNC_STATE_MIN_APP, StandardPreactError, validateAuthorPreactProject} from './dist/standard-preact.js'
import {readPluginArchive} from './dist/archive.js'
import {initializeProject} from './dist/cli.mjs'
import {buildProject} from './dist/project.mjs'

const fixture = JSON.parse(await readFile(new URL('../../tests/fixtures/ui-plugin/protocols.json', import.meta.url), 'utf8'))
const standardManifest = fixture.manifestCases.find(item => item.id === 'standard').manifest
const toolchainAnchor = fileURLToPath(new URL('./package.json', import.meta.url))
const defaultUi = `import {useState} from 'preact/hooks'
export default function Page() {
  const [count] = useState(0)
  return <div data-count={count}>Hello</div>
}
`

async function tempDir(t: import('node:test').TestContext, prefix = 'bilimusic-preact-') {
  const root = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(root, {recursive: true, force: true}))
  return root
}

async function writeJson(path: string, value: unknown) {
  await mkdir(dirname(path), {recursive: true})
  await writeFile(path, JSON.stringify(value))
}

async function makeStandardProject(
  t: import('node:test').TestContext,
  {
    packageJson,
    ui = defaultUi,
    installedPreact,
    extraFiles = {},
    minAppVersion = STANDARD_UI_ASYNC_STATE_MIN_APP
  }: {
    packageJson?: unknown
    ui?: string
    installedPreact?: string
    extraFiles?: Record<string, string>
    minAppVersion?: string
  } = {}
) {
  const root = await tempDir(t)
  await mkdir(join(root, 'code'), {recursive: true})
  await writeJson(join(root, 'manifest.json'), {...structuredClone(standardManifest), id: 'test-author.preact', minAppVersion})
  await writeFile(join(root, 'code/main.ts'), 'export function activate(){}')
  await writeFile(join(root, 'code/ui.tsx'), ui)
  if (packageJson !== undefined) await writeFile(join(root, 'package.json'), JSON.stringify(packageJson))
  if (installedPreact !== undefined) {
    await writeJson(join(root, 'node_modules/preact/package.json'), {name: 'preact', version: installedPreact, type: 'module'})
  }
  for (const [name, content] of Object.entries(extraFiles)) {
    const file = join(root, name)
    await mkdir(dirname(file), {recursive: true})
    await writeFile(file, content)
  }
  return root
}

const declaredPackage = {name: 'test-author.preact', version: '1.0.0', type: 'module', private: true, dependencies: {preact: '11.3.0'}}

function uiOf(result: {bytes: Uint8Array}): string {
  const {files} = readPluginArchive(result.bytes)
  const ui = files.get('code/ui.js')
  assert.ok(ui, 'code/ui.js is packaged')
  return ui.toString()
}

function externalImports(source: string): string[] {
  const found: string[] = []
  for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*)["']([^"']+)["']/gu)) found.push(match[1])
  return found
}

const standardRuntimeImport = '@bilimusic/standard-view-runtime'

function assertOnlyBarePreactExternal(ui: string) {
  const imports = externalImports(ui)
  assert.ok(imports.length > 0, 'standard UI keeps the host-provided preact import')
  assert.deepEqual([...new Set(imports)].sort(), [standardRuntimeImport, 'preact'])
  assert.doesNotMatch(ui, /["']preact\/(?:hooks|jsx-runtime|jsx-dev-runtime)["']/u)
}

function assertOnlyLegacyPreactExternal(ui: string) {
  const imports = externalImports(ui)
  assert.ok(imports.length > 0, 'legacy standard UI keeps the host-provided preact import')
  assert.deepEqual([...new Set(imports)], ['preact'])
  assert.equal(ui.includes(standardRuntimeImport), false)
  assert.equal(ui.includes('standard-ui.async-state/1'), false)
  assert.doesNotMatch(ui, /["']preact\/(?:hooks|jsx-runtime|jsx-dev-runtime)["']/u)
}

test('P-01 builds a standard view with the toolchain hooks and JSX runtime and keeps only pinned host imports external', async t => {
  const root = await makeStandardProject(t, {packageJson: declaredPackage, installedPreact: '11.3.0'})
  const built = await buildProject(root, {write: false})
  const ui = uiOf(built)
  assertOnlyBarePreactExternal(ui)
  const {manifest} = readPluginArchive(built.bytes)
  assert.equal(manifest.id, 'test-author.preact')
})

test('P-02 ignores a tampered author Preact copy and keeps the archive bytes reproducible', async t => {
  const root = await makeStandardProject(t, {
    packageJson: declaredPackage,
    installedPreact: '11.3.0',
    extraFiles: {
      'node_modules/preact/hooks': 'export const stub = "AUTHOR_HOOKS_MARKER"',
      'node_modules/preact/jsx-runtime': 'export const stub = "AUTHOR_JSX_MARKER"',
      'node_modules/preact/dist/preact.mjs': 'export const stub = "AUTHOR_CORE_MARKER"'
    }
  })
  const first = await buildProject(root, {write: false})
  const firstUi = uiOf(first)
  assertOnlyBarePreactExternal(firstUi)
  await writeFile(join(root, 'node_modules/preact/hooks'), 'throw new Error("AUTHOR_TAMPERED_HOOKS")')
  await writeFile(join(root, 'node_modules/preact/jsx-runtime'), 'throw new Error("AUTHOR_TAMPERED_JSX")')
  await writeFile(join(root, 'node_modules/preact/dist/preact.mjs'), 'throw new Error("AUTHOR_TAMPERED_CORE")')
  const second = await buildProject(root, {write: false})
  assert.deepEqual(Buffer.from(second.bytes), Buffer.from(first.bytes))
  assert.equal(second.sha256, first.sha256)
  assert.equal(uiOf(second), firstUi)
  const ui = uiOf(second)
  for (const marker of ['AUTHOR_HOOKS_MARKER', 'AUTHOR_JSX_MARKER', 'AUTHOR_CORE_MARKER', 'AUTHOR_TAMPERED_']) {
    assert.equal(ui.includes(marker), false, marker)
  }
})

test('P-03 rejects non-exact preact declarations in any dependency area', async t => {
  const root = await tempDir(t)
  const rejected = ['^11.0.0', '^11.3.0', '~11.3.0', '*', 'latest', 'workspace:*', 'catalog:', '11.3.0 || 11.2.0', '11.2.0']
  for (const value of rejected) {
    const result = await validateAuthorPreactProject(root, {dependencies: {preact: value}})
    assert.equal(result.ok, false, value)
    if (!result.ok) {
      assert.equal(result.issue.code, STANDARD_PREACT_ERRORS.declaration)
      assert.equal(result.issue.field, 'dependencies.preact')
      assert.equal(result.issue.actual, value)
      assert.match(result.issue.message, /preact must be declared exactly as "11\.3\.0"/u)
    }
  }
  for (const area of ['devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const result = await validateAuthorPreactProject(root, {[area]: {preact: '^11.0.0'}})
    assert.equal(result.ok, false, area)
    if (!result.ok) {
      assert.equal(result.issue.code, STANDARD_PREACT_ERRORS.declaration)
      assert.equal(result.issue.field, `${area}.preact`)
      assert.equal(result.issue.actual, '^11.0.0')
    }
  }
  const mixed = await validateAuthorPreactProject(root, {dependencies: {preact: '11.3.0'}, optionalDependencies: {preact: '~11.3.0'}})
  assert.equal(mixed.ok, false)
  if (!mixed.ok) assert.equal(mixed.issue.field, 'optionalDependencies.preact')
  const exact = await validateAuthorPreactProject(root, {
    dependencies: {preact: '11.3.0'},
    devDependencies: {preact: '11.3.0'},
    peerDependencies: {preact: '11.3.0'},
    optionalDependencies: {preact: '11.3.0'}
  })
  assert.deepEqual(exact, {ok: true})
})

test('P-04 validates the installed author Preact after exact declarations and reports declaration mismatches first', async t => {
  const root = await tempDir(t)
  const ok = await validateAuthorPreactProject(root, undefined)
  assert.deepEqual(ok, {ok: true})
  const declared = await makeStandardProject(t, {packageJson: declaredPackage})
  assert.deepEqual(await validateAuthorPreactProject(declared, declaredPackage), {ok: true})

  for (const version of ['11.2.0', '10.0.0']) {
    const mismatched = await makeStandardProject(t, {packageJson: declaredPackage, installedPreact: version})
    const result = await validateAuthorPreactProject(mismatched, declaredPackage)
    assert.equal(result.ok, false, version)
    if (!result.ok) {
      assert.equal(result.issue.code, STANDARD_PREACT_ERRORS.installed)
      assert.equal(result.issue.actual, version)
      assert.match(result.issue.message, /install preact@11\.3\.0/u)
    }
    await assert.rejects(buildProject(mismatched, {write: false}), (error: unknown) => {
      assert.ok(error instanceof StandardPreactError)
      assert.equal(error.code, STANDARD_PREACT_ERRORS.installed)
      assert.match(error.message, /install preact@11\.3\.0/u)
      return true
    })
  }

  const wrongDeclaration = {dependencies: {preact: '11.2.0'}}
  const bothWrong = await makeStandardProject(t, {packageJson: wrongDeclaration, installedPreact: '11.2.0'})
  const first = await validateAuthorPreactProject(bothWrong, wrongDeclaration)
  assert.equal(first.ok, false)
  if (!first.ok) {
    assert.equal(first.issue.code, STANDARD_PREACT_ERRORS.declaration)
    assert.equal(first.issue.field, 'dependencies.preact')
  }
  await assert.rejects(buildProject(bothWrong, {write: false}), (error: unknown) => {
    assert.ok(error instanceof StandardPreactError)
    assert.equal(error.code, STANDARD_PREACT_ERRORS.declaration)
    return true
  })
})

test('P-05 allows undeclared standard projects with no Preact install or an exact author install', async t => {
  for (const packageJson of [undefined, {name: 'test-author.preact', type: 'module'}]) {
    const project = await makeStandardProject(t, {packageJson})
    const built = await buildProject(project, {write: false})
    assertOnlyBarePreactExternal(uiOf(built))
  }
  const installed = await makeStandardProject(t, {packageJson: {name: 'test-author.preact'}, installedPreact: '11.3.0'})
  const built = await buildProject(installed, {write: false})
  assertOnlyBarePreactExternal(uiOf(built))
})

test('P-06 rejects unsupported preact subpaths in standard entries without bundling them', async t => {
  assert.deepEqual(classifyStandardPreactSpecifier('preact'), {kind: 'external', specifier: 'preact'})
  for (const specifier of ['preact/hooks', 'preact/jsx-runtime', 'preact/jsx-dev-runtime']) {
    assert.deepEqual(classifyStandardPreactSpecifier(specifier), {kind: 'runtime', specifier})
  }
  const unsupported = ['preact/compat', 'preact/debug', 'preact/devtools', 'preact/test-utils', 'preact/compat/client']
  for (const specifier of unsupported) {
    assert.deepEqual(classifyStandardPreactSpecifier(specifier), {kind: 'unsupported', specifier})
    const message = standardPreactSubpathMessage(specifier)
    assert.match(message, /Standard UI cannot import /u)
    assert.match(message, /preact\/hooks/u)
    const root = await makeStandardProject(t, {
      packageJson: declaredPackage,
      ui: `import {marker} from '${specifier}'\nexport default () => marker\n`,
      installedPreact: '11.3.0'
    })
    await assert.rejects(buildProject(root, {write: false}), (error: unknown) => {
      assert.ok(error instanceof StandardPreactError, specifier)
      assert.equal(error.code, STANDARD_PREACT_ERRORS.subpath)
      assert.equal(error.message, message)
      return true
    })
  }
})

test('P-07 resolves one pinned JSX runtime, allows jsx-dev-runtime imports and rejects invalid runtime layouts', async t => {
  const runtime = resolveStandardPreactRuntime(toolchainAnchor)
  assert.equal(runtime.version, STANDARD_PREACT_VERSION)
  assert.equal(runtime.version, '11.3.0')
  assert.equal(runtime.jsxDevRuntime, runtime.jsxRuntime)
  for (const file of [runtime.core, runtime.hooks, runtime.jsxRuntime, runtime.jsxDevRuntime]) {
    assert.ok(isAbsolute(file))
    assert.equal(realpathSync(file), file)
    assert.ok(statSync(file).isFile())
    const local = relative(runtime.packageRoot, file)
    assert.ok(local && !isAbsolute(local) && !local.startsWith('..'))
  }
  assert.equal(realpathSync(runtime.packageRoot), runtime.packageRoot)
  assert.equal(classifyStandardPreactSpecifier('preact/jsx-dev-runtime').kind, 'runtime')

  const root = await makeStandardProject(t, {
    packageJson: declaredPackage,
    installedPreact: '11.3.0',
    ui: `import {jsx} from 'preact/jsx-dev-runtime'\nexport default () => jsx('div', {children: 'dev'})\n`
  })
  const built = await buildProject(root, {write: false})
  assertOnlyBarePreactExternal(uiOf(built))

  assert.throws(
    () => resolveStandardPreactRuntime('package.json'),
    (error: unknown) => {
      assert.ok(error instanceof StandardPreactError)
      assert.equal(error.code, STANDARD_PREACT_ERRORS.runtime)
      assert.doesNotMatch(error.message, /package\.json$/u)
      return true
    }
  )

  const toolchain = await tempDir(t, 'bilimusic-preact-toolchain-')
  await writeJson(join(toolchain, 'package.json'), {name: 'fake-toolchain', private: true})
  assert.throws(
    () => resolveStandardPreactRuntime(join(toolchain, 'package.json')),
    (error: unknown) => {
      assert.ok(error instanceof StandardPreactError)
      assert.equal(error.code, STANDARD_PREACT_ERRORS.runtime)
      assert.equal(error.message.includes(toolchain), false)
      return true
    }
  )
  await writeJson(join(toolchain, 'node_modules/preact/package.json'), {name: 'preact', version: '11.2.0'})
  assert.throws(
    () => resolveStandardPreactRuntime(join(toolchain, 'package.json')),
    (error: unknown) => {
      assert.ok(error instanceof StandardPreactError)
      assert.equal(error.code, STANDARD_PREACT_ERRORS.runtime)
      assert.match(error.message, /installed version 11\.2\.0/u)
      assert.equal(error.message.includes(toolchain), false)
      return true
    }
  )

  const split = await tempDir(t, 'bilimusic-preact-split-')
  await writeJson(join(split, 'package.json'), {name: 'fake-toolchain', private: true})
  await mkdir(join(split, 'node_modules/preact'), {recursive: true})
  for (const file of ['core.mjs', 'hooks.mjs', 'jsx.mjs', 'jsx-dev.mjs']) {
    await writeFile(join(split, 'node_modules/preact', file), 'export const value = 1\n')
  }
  await writeJson(join(split, 'node_modules/preact/package.json'), {
    name: 'preact',
    version: '11.3.0',
    type: 'module',
    exports: {
      '.': './core.mjs',
      './hooks': './hooks.mjs',
      './jsx-runtime': './jsx.mjs',
      './jsx-dev-runtime': './jsx-dev.mjs',
      './package.json': './package.json'
    }
  })
  assert.throws(
    () => resolveStandardPreactRuntime(join(split, 'package.json')),
    (error: unknown) => {
      assert.ok(error instanceof StandardPreactError)
      assert.equal(error.code, STANDARD_PREACT_ERRORS.runtime)
      assert.match(error.message, /jsx-dev-runtime does not match/u)
      assert.equal(error.message.includes(split), false)
      return true
    }
  )
})

test('P-08 produces identical archives across repeated builds and different project paths', async t => {
  const root = await makeStandardProject(t, {packageJson: declaredPackage})
  const first = await buildProject(root, {write: false})
  const second = await buildProject(root, {write: false})
  assert.equal(second.sha256, first.sha256)
  assert.deepEqual(Buffer.from(second.bytes), Buffer.from(first.bytes))
  const firstUi = uiOf(first)

  const nested = join(root, 'deeper', 'checkout', 'with-a-longer-directory-name')
  await mkdir(nested, {recursive: true})
  for (const name of ['manifest.json', 'code', 'package.json']) await cp(join(root, name), join(nested, name), {recursive: true})
  const third = await buildProject(nested, {write: false})
  assert.equal(third.sha256, first.sha256)
  assert.deepEqual(Buffer.from(third.bytes), Buffer.from(first.bytes))
  assert.equal(uiOf(third), firstUi)
})

test('P-09 keeps logic and WebView projects unaffected by standard Preact checks', async t => {
  const webview = await tempDir(t, 'bilimusic-webview-')
  await initializeProject(webview, {id: 'test-author.webview', platforms: ['macos']})
  await writeFile(
    join(webview, 'package.json'),
    JSON.stringify({
      name: 'test-author.webview',
      version: '1.0.0',
      type: 'module',
      private: true,
      dependencies: {'@bilimusic/plugin-sdk': 'file:vendor/plugin-sdk', preact: '^11.0.0'}
    })
  )
  await writeJson(join(webview, 'node_modules/preact/package.json'), {name: 'preact', version: '11.2.0'})
  const webviewBuilt = await buildProject(webview, {write: false})
  assert.equal(readPluginArchive(webviewBuilt.bytes).manifest.id, 'test-author.webview')
  assert.ok(readPluginArchive(webviewBuilt.bytes).files.has('views/editor/editor.js'))

  const logic = await tempDir(t, 'bilimusic-logic-')
  await mkdir(join(logic, 'code'), {recursive: true})
  await writeJson(join(logic, 'manifest.json'), {
    format: 'bmplugin/1',
    id: 'test-author.logic',
    version: '1.0.0',
    hostApiVersion: 2,
    minAppVersion: '0.4.8',
    entry: 'code/main.js',
    platforms: ['macos'],
    permissions: []
  })
  await writeFile(join(logic, 'code/main.ts'), 'export function activate(){}')
  await writeFile(join(logic, 'package.json'), JSON.stringify({name: 'test-author.logic', dependencies: {preact: '^11.0.0'}}))
  await writeJson(join(logic, 'node_modules/preact/package.json'), {name: 'preact', version: '10.0.0'})
  const logicBuilt = await buildProject(logic, {write: false})
  assert.equal(readPluginArchive(logicBuilt.bytes).manifest.id, 'test-author.logic')
  assert.ok(readPluginArchive(logicBuilt.bytes).files.has('code/main.js'))

  const declared = await validateAuthorPreactProject(join(logic), {dependencies: {preact: '^11.0.0'}})
  assert.equal(declared.ok, false)
})

test('P-10 rejects author imports of the internal standard runtime', async t => {
  const root = await makeStandardProject(t, {
    packageJson: declaredPackage,
    installedPreact: '11.3.0',
    ui: `import {registerRoot} from '@bilimusic/standard-view-runtime'\nexport default () => <div>{String(registerRoot)}</div>\n`
  })
  await assert.rejects(buildProject(root, {write: false}), (error: unknown) => {
    assert.match(String(error), /Standard UI cannot import "@bilimusic\/standard-view-runtime"/u)
    return true
  })
})

test('P-11 keeps legacy minAppVersion standard views synchronous without the internal runtime import', async t => {
  const syncUi = `import {useState, useLayoutEffect} from 'preact/hooks'
export default function Page() {
  const [count] = useState(0)
  useLayoutEffect(() => {}, [])
  return <div data-count={count}>Legacy</div>
}
`
  const legacy = await makeStandardProject(t, {packageJson: declaredPackage, ui: syncUi, minAppVersion: '0.6.2'})
  const built = await buildProject(legacy, {write: false})
  const ui = uiOf(built)
  assertOnlyLegacyPreactExternal(ui)
  assert.equal(readPluginArchive(built.bytes).manifest.minAppVersion, '0.6.2')

  // The same source targeted at the async-state host takes the marked modern path.
  const modern = await makeStandardProject(t, {packageJson: declaredPackage, ui: syncUi})
  assertOnlyBarePreactExternal(uiOf(await buildProject(modern, {write: false})))
})

test('P-12 rejects useEffect in standard views that declare an older minAppVersion', async t => {
  const asyncUi = `import {useState, useEffect} from 'preact/hooks'
export default function Page() {
  const [count, setCount] = useState(0)
  useEffect(() => { setCount(1) }, [])
  return <div>{count}</div>
}
`
  for (const minAppVersion of ['0.6.0', '0.6.2', '0.6.5']) {
    const root = await makeStandardProject(t, {packageJson: declaredPackage, ui: asyncUi, minAppVersion})
    await assert.rejects(buildProject(root, {write: false}), (error: unknown) => {
      assert.ok(error instanceof StandardPreactError, minAppVersion)
      assert.equal(error.code, STANDARD_PREACT_ERRORS.minApp)
      assert.match(error.message, /useEffect/u)
      assert.match(error.message, /minAppVersion/u)
      assert.ok(error.message.includes(`manifest minAppVersion is "${minAppVersion}"`), error.message)
      assert.ok(error.message.includes(`in app ${STANDARD_UI_ASYNC_STATE_MIN_APP} or newer`), error.message)
      return true
    })
  }
  const modern = await makeStandardProject(t, {packageJson: declaredPackage, ui: asyncUi})
  assertOnlyBarePreactExternal(uiOf(await buildProject(modern, {write: false})))
})

test('P-13 checks live hook bindings across aliases, namespaces and dependencies on legacy hosts', async t => {
  for (const binding of [
    "import {useEffect as effect} from 'preact/hooks'",
    "import * as hooks from 'preact/hooks'; const effect = hooks.useEffect",
    "import * as hooks from 'preact/hooks'; const {useEffect: effect} = hooks",
    "import * as hooks from 'preact/hooks'; const effect = hooks['useEffect']",
    "import {effect} from './alias'"
  ]) {
    const ui = binding + '\nexport default function Page(){effect(()=>{},[]);return <div/>}'
    const root = await makeStandardProject(t, {packageJson: declaredPackage, ui, minAppVersion: '0.6.5'})
    await writeFile(join(root, 'code/alias.ts'), "export {useEffect as effect} from 'preact/hooks'")
    await assert.rejects(buildProject(root, {write: false}), (error: unknown) => error instanceof StandardPreactError && error.code === STANDARD_PREACT_ERRORS.minApp, binding)
  }
})

test('P-14 ignores type imports, comments and synchronous namespace hooks on legacy hosts', async t => {
  const ui = `import type {useEffect} from 'preact/hooks'
import * as hooks from 'preact/hooks'
// hooks.useEffect()
export default function Page(){const [value] = hooks.useState('hooks.useEffect'); return <div>{value}</div>}`
  const root = await makeStandardProject(t, {packageJson: declaredPackage, ui, minAppVersion: '0.6.5'})
  assertOnlyLegacyPreactExternal(uiOf(await buildProject(root, {write: false})))
})
