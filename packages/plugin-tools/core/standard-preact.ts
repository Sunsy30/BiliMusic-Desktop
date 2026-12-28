import {readFileSync, realpathSync, statSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path'

export const STANDARD_PREACT_VERSION = '11.3.0' as const
export const STANDARD_UI_ASYNC_STATE_MIN_APP = '0.6.6' as const
export const STANDARD_PREACT_RUNTIME_SUBPATHS = ['preact/hooks', 'preact/jsx-runtime', 'preact/jsx-dev-runtime'] as const
export type StandardPreactRuntimeSubpath = (typeof STANDARD_PREACT_RUNTIME_SUBPATHS)[number]

export const STANDARD_PREACT_ERRORS = {
  declaration: 'standard_preact_declaration',
  installed: 'standard_preact_installed',
  subpath: 'standard_preact_subpath',
  runtime: 'standard_preact_runtime',
  minApp: 'standard_preact_min_app'
} as const
export type StandardPreactErrorCode = (typeof STANDARD_PREACT_ERRORS)[keyof typeof STANDARD_PREACT_ERRORS]

export interface StandardPreactRuntime {
  version: typeof STANDARD_PREACT_VERSION
  packageRoot: string
  core: string
  hooks: string
  jsxRuntime: string
  jsxDevRuntime: string
}

export class StandardPreactError extends Error {
  readonly code: StandardPreactErrorCode

  constructor(code: StandardPreactErrorCode, message: string) {
    super(message)
    this.name = 'StandardPreactError'
    this.code = code
  }
}

function runtimeFailure(reason: string): never {
  throw new StandardPreactError(STANDARD_PREACT_ERRORS.runtime, `Unable to resolve the preact@${STANDARD_PREACT_VERSION} toolchain runtime: ${reason}`)
}

function runtime<T>(action: () => T, reason: string): T {
  try {
    return action()
  } catch (error) {
    if (error instanceof StandardPreactError) throw error
    return runtimeFailure(reason)
  }
}

const versionCharacters = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.+_-'
const printableVersion = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 32) return undefined
  const first = value.charCodeAt(0)
  if (first < 48 || first > 57 || [...value].some(character => !versionCharacters.includes(character))) return undefined
  return value
}

/**
 * Resolve the pinned Preact runtime from the toolchain package that owns
 * `anchorPackageJson`. Never falls back to this module's location or the cwd.
 */
export function resolveStandardPreactRuntime(anchorPackageJson: string): StandardPreactRuntime {
  const anchor = runtime(() => {
    if (typeof anchorPackageJson !== 'string' || !isAbsolute(anchorPackageJson)) runtimeFailure('anchor package.json must be an absolute path')
    const resolved = realpathSync(anchorPackageJson)
    if (!statSync(resolved).isFile()) runtimeFailure('anchor package.json is not a file')
    return resolved
  }, 'anchor package.json not found')
  const requireFromAnchor = runtime(() => createRequire(anchor), 'anchor package.json is invalid')

  const resolveRuntimeFile = (specifier: string, label: string): string =>
    runtime(() => {
      const resolved = requireFromAnchor.resolve(specifier)
      const file = realpathSync(resolved)
      if (!statSync(file).isFile()) runtimeFailure(`missing ${label}`)
      return file
    }, `missing ${label}`)

  const metadataPath = resolveRuntimeFile('preact/package.json', 'preact package metadata')
  let metadata: unknown
  try {
    metadata = JSON.parse(readFileSync(metadataPath, 'utf8'))
  } catch {
    return runtimeFailure('unreadable preact package metadata')
  }
  const version = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? (metadata as {version?: unknown}).version : undefined
  if (version !== STANDARD_PREACT_VERSION) {
    const actual = printableVersion(version)
    return runtimeFailure(actual ? `installed version ${actual}` : 'installed version is invalid')
  }

  const packageRoot = dirname(metadataPath)
  const files = {
    core: resolveRuntimeFile('preact', 'preact'),
    hooks: resolveRuntimeFile('preact/hooks', 'preact/hooks'),
    jsxRuntime: resolveRuntimeFile('preact/jsx-runtime', 'preact/jsx-runtime'),
    jsxDevRuntime: resolveRuntimeFile('preact/jsx-dev-runtime', 'preact/jsx-dev-runtime')
  }
  for (const [label, file] of Object.entries(files)) {
    const local = relative(packageRoot, file)
    if (!local || isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`)) runtimeFailure(`${label} resolves outside the pinned preact package`)
  }
  // Preact 11.3.0 points both JSX runtimes at one file. A future layout split
  // must be reviewed explicitly instead of being accepted silently.
  if (files.jsxDevRuntime !== files.jsxRuntime) runtimeFailure('jsx-dev-runtime does not match the pinned jsx-runtime')
  return {version: STANDARD_PREACT_VERSION, packageRoot, ...files}
}

export interface StandardPreactIssue {
  code: Exclude<StandardPreactErrorCode, 'standard_preact_subpath' | 'standard_preact_runtime' | 'standard_preact_min_app'>
  message: string
  field?: string
  actual?: string
}

export type StandardPreactValidation = {ok: true} | {ok: false; issue: StandardPreactIssue}

const dependencyFields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const

function declarationIssue(packageJson: unknown): StandardPreactIssue | undefined {
  if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson)) return undefined
  for (const area of dependencyFields) {
    const group = (packageJson as Record<string, unknown>)[area]
    if (!group || typeof group !== 'object' || Array.isArray(group)) continue
    if (!Object.prototype.hasOwnProperty.call(group, 'preact')) continue
    const value = (group as Record<string, unknown>).preact
    if (typeof value === 'string' && value === STANDARD_PREACT_VERSION) continue
    const actual = typeof value === 'string' ? value : String(value)
    const field = `${area}.preact`
    return {
      code: STANDARD_PREACT_ERRORS.declaration,
      message: `preact must be declared exactly as "${STANDARD_PREACT_VERSION}" in package.json ${field} (found ${actual})`,
      field,
      actual
    }
  }
  return undefined
}

function installedIssue(actual: string): StandardPreactIssue {
  return {
    code: STANDARD_PREACT_ERRORS.installed,
    message: `Installed preact ${actual} does not match required ${STANDARD_PREACT_VERSION}; install preact@${STANDARD_PREACT_VERSION}`,
    actual
  }
}

/**
 * Validate an author project's Preact declaration and installed copy. Only
 * projects that build a standard `uiEntry` call this; pure logic and WebView
 * projects keep their existing dependency rules.
 */
export async function validateAuthorPreactProject(root: string, packageJson: unknown): Promise<StandardPreactValidation> {
  const declaration = declarationIssue(packageJson)
  if (declaration) return {ok: false, issue: declaration}

  const requireFromRoot = createRequire(join(resolve(root), 'package.json'))
  let installedPath: string
  try {
    installedPath = requireFromRoot.resolve('preact/package.json')
  } catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
    if (code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') return {ok: true}
    return {ok: false, issue: installedIssue('unknown')}
  }
  let actual = 'unknown'
  try {
    const metadata: unknown = JSON.parse(await readFile(installedPath, 'utf8'))
    if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
      const version = (metadata as {version?: unknown}).version
      if (typeof version === 'string') actual = version.slice(0, 64)
      else if (version !== undefined) actual = String(version).slice(0, 64)
    }
  } catch {
    return {ok: false, issue: installedIssue(actual)}
  }
  return actual === STANDARD_PREACT_VERSION ? {ok: true} : {ok: false, issue: installedIssue(actual)}
}

export type StandardPreactSpecifier = {kind: 'external'; specifier: 'preact'} | {kind: 'runtime'; specifier: StandardPreactRuntimeSubpath} | {kind: 'unsupported'; specifier: string}

export function classifyStandardPreactSpecifier(specifier: string): StandardPreactSpecifier {
  if (specifier === 'preact') return {kind: 'external', specifier: 'preact'}
  if (specifier === 'preact/hooks' || specifier === 'preact/jsx-runtime' || specifier === 'preact/jsx-dev-runtime') {
    return {kind: 'runtime', specifier}
  }
  return {kind: 'unsupported', specifier}
}

export function standardPreactSubpathMessage(specifier: string): string {
  return `Standard UI cannot import "${specifier}"; supported Preact entries are "preact" (host-provided), "preact/hooks", "preact/jsx-runtime" and "preact/jsx-dev-runtime" (bundled by the toolchain)`
}

export function standardAsyncStateVersionError(minAppVersion: string | undefined): StandardPreactError {
  const declared = minAppVersion === undefined ? 'undeclared' : `"${minAppVersion}"`
  return new StandardPreactError(
    STANDARD_PREACT_ERRORS.minApp,
    `Standard UI entry uses "useEffect" from preact/hooks, which requires the standard-ui.async-state runtime in app ${STANDARD_UI_ASYNC_STATE_MIN_APP} or newer; manifest minAppVersion is ${declared}. Raise minAppVersion to ${STANDARD_UI_ASYNC_STATE_MIN_APP} or newer, or keep legacy entries synchronous (useState/useLayoutEffect only)`
  )
}
