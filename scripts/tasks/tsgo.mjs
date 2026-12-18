import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const require = createRequire(import.meta.url)
const tsc = join(dirname(require.resolve('tsgo/package.json')), 'bin', 'tsc')

/** Compile with the pinned TypeScript 7 binary, preserving the caller working directory for package builds. */
export function runTsgo(args = []) {
  const result = spawnSync(process.execPath, [tsc, ...args], {cwd: process.cwd(), stdio: 'inherit'})
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runTsgo(process.argv.slice(2))
