import {forwardedArgs, runBin, runCommand} from './run.mjs'

const task = process.argv[2]
const args = forwardedArgs()
const test = 'node --max-old-space-size=768 --import=./scripts/test-guard.mjs --test --test-concurrency=3'
if (task === 'node') runCommand(test, args)
else if (task === 'unit') {
  runCommand('pnpm run build:plugin-tools')
  runBin('vitest', ['run'])
  runCommand(test + ' tests/*.test.mjs tests/*.test.mts', args)
} else if (task === 'app') {
  runBin('vitest', ['run'])
  runCommand(test + ' tests/*.test.mjs tests/*.test.mts', args)
} else if (task === 'vitest') runBin('vitest', ['run', ...args])
else if (task === 'plugin-tools' || task === 'plugin-tools-built') {
  if (task === 'plugin-tools') runCommand('pnpm run build:plugin-tools')
  runCommand(test + ' packages/plugin-tools/*.test.mts', args)
} else if (task === 'release') runCommand(test + ' scripts/tests/test_release*.mjs', args)
else throw new Error(`Unknown test task: ${task}`)
