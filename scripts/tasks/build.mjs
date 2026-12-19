import {rmSync} from 'node:fs'
import {join} from 'node:path'
import {forwardedArgs, root, runCommand} from './run.mjs'
import {runTsgo} from './tsgo.mjs'

const task = process.argv[2]
const args = forwardedArgs()
if (task === 'plugin-sdk') {
  rmSync(join(root, 'packages/plugin-sdk/dist'), {recursive: true, force: true})
  runTsgo(['-p', 'packages/plugin-sdk/tsconfig.runtime.json'])
  runTsgo(['-p', 'packages/plugin-sdk/tsconfig.json', ...args])
} else if (task === 'plugin-tools') {
  runCommand('pnpm run build:plugin-sdk')
  rmSync(join(root, 'packages/plugin-tools/dist'), {recursive: true, force: true})
  runTsgo(['-p', 'packages/plugin-tools/core/tsconfig.json'])
  runTsgo(['-p', 'packages/plugin-tools/tsconfig.build.json'])
  runCommand('node scripts/plugins/build-preview-engine.mjs')
  runTsgo(['-p', 'packages/plugin-tools/tsconfig.test.json', ...args])
} else {
  throw new Error(`Unknown build task: ${task}`)
}
