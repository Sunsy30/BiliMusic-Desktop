import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'

test('release static checks collect all failures and require every check to pass', t => {
  const root = mkdtempSync(join(tmpdir(), 'bm-preflight-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const tasks = join(root, 'scripts/tasks')
  mkdirSync(tasks, {recursive: true})
  for (const name of ['check-release-static.mjs', 'run.mjs']) {
    copyFileSync(new URL('../tasks/' + name, import.meta.url), join(tasks, name))
  }
  const checks = ['scripts/tasks/format.mjs', 'scripts/ui/check.mjs', 'scripts/css-compat.mjs']
  const run = () => spawnSync(process.execPath, ['scripts/tasks/check-release-static.mjs'], {cwd: root, encoding: 'utf8'})
  for (const check of checks) {
    mkdirSync(dirname(join(root, check)), {recursive: true})
    writeFileSync(join(root, check), 'process.exitCode = 1')
  }
  const result = run()
  assert.equal(result.status, 1)
  for (const check of checks) {
    assert.ok(result.stderr.includes(check))
    writeFileSync(join(root, check), 'process.exitCode = 0')
  }
  assert.equal(run().status, 0)
})
