import {createHash} from 'node:crypto'
import {mkdtemp, readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'

const VALUE_OPTIONS = new Set(['--repo', '--market', '--out-dir', '--out', '--samples-dir', '--packages'])
const BOOLEAN_OPTIONS = new Set(['--skip-chrome', '--update-samples'])

export function parseFlags(argv) {
  const values = {}
  const flags = new Set()
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (!argument.startsWith('--')) throw new Error(`Unexpected argument: ${argument}`)
    const equals = argument.indexOf('=')
    const name = equals >= 0 ? argument.slice(0, equals) : argument
    if (VALUE_OPTIONS.has(name)) {
      const value = equals >= 0 ? argument.slice(equals + 1) : argv[++index]
      if (value === undefined || value === '') throw new Error(`Missing value for ${name}`)
      values[name] = value
    } else if (BOOLEAN_OPTIONS.has(name)) {
      flags.add(name)
    } else {
      throw new Error(`Unknown option: ${name}`)
    }
  }
  return {values, flags}
}

export function cleanEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_CONFIG_')))
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

export function relativeLabel(root, target) {
  const relative = path.relative(root, target).split(path.sep).join('/')
  return relative && !relative.startsWith('..') ? relative : path.basename(target)
}

export async function createDefaultOutputDir(prefix) {
  return mkdtemp(path.join(tmpdir(), prefix))
}
