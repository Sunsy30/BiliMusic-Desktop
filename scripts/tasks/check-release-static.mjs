// Keep push checks and the release plan in sync. Report independent failures together.
import {spawnSync} from 'node:child_process'
import {root} from './run.mjs'

const failed = []
for (const [script, ...args] of [['scripts/tasks/format.mjs', '--check'], ['scripts/ui/check.mjs', '--static-only'], ['scripts/css-compat.mjs']]) {
  const result = spawnSync(process.execPath, [script, ...args], {cwd: root, stdio: 'inherit'})
  if (result.status !== 0) failed.push(script)
}
if (failed.length) {
  console.error('Release preflight failed:', failed.join(', '))
  process.exitCode = 1
}
