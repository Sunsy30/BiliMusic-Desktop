import {spawnSync} from 'node:child_process'
import {rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {expect, test} from 'vitest'

const root = process.cwd()
const script = 'scripts/check-test-language.mjs'

test('the lint gate accepts the migrated TypeScript suite and legacy allowlist', () => {
  const result = spawnSync(process.execPath, [script], {cwd: root, encoding: 'utf8'})
  expect(result.stderr).toBe('')
  expect(result.status).toBe(0)
})

test('the lint gate rejects a new JavaScript test outside the allowlist', () => {
  const file = `tests/__test_language_gate_${process.pid}.test.mjs`
  writeFileSync(join(root, file), '// temporary gate fixture\n')
  try {
    const result = spawnSync(process.execPath, [script], {cwd: root, encoding: 'utf8'})
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(file)
  } finally {
    rmSync(join(root, file), {force: true})
  }
})
