import {forwardedArgs, runBin, runCommand, runSteps} from './run.mjs'

const task = process.argv[2]
const checkTestLanguage = 'node scripts/check-test-language.mjs'
if (task === 'default') runSteps(['pnpm run build:plugin-sdk', checkTestLanguage, 'node scripts/eslint-warning-budget.mjs'], forwardedArgs())
else if (task === 'update-budget') runSteps(['pnpm run build:plugin-sdk', checkTestLanguage, 'node scripts/eslint-warning-budget.mjs --update'], forwardedArgs())
else if (task === 'fix') {
  runCommand('pnpm run build:plugin-sdk')
  runBin('eslint', ['.', '--fix', ...forwardedArgs()])
} else {
  throw new Error(`Unknown lint task: ${task}`)
}
