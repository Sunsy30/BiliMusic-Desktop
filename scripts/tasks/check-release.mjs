import {forwardedArgs, runCommand} from './run.mjs'

runCommand('node scripts/tasks/check-release-static.mjs')
runCommand('pnpm run build')
runCommand('pnpm run lint', forwardedArgs(2))
