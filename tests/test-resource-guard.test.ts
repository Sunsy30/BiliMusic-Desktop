import {spawnSync} from 'node:child_process'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {expect, test} from 'vitest'

const guard = pathToFileURL(resolve('scripts/test-guard.mjs')).href

test.each(['memory', 'timeout'])(
  'a blocked test stops on %s and cannot immediately retry',
  reason => {
    const cwd = mkdtempSync(join(tmpdir(), 'bm-guard-'))
    try {
      const file = join(cwd, 'blocked.test.mjs')
      writeFileSync(file, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000)')
      const run = () =>
        spawnSync(process.execPath, ['--import', guard, file], {
          cwd,
          encoding: 'utf8',
          timeout: 4500,
          env: {...process.env, CI: '', BM_TEST_RSS_MB: reason === 'memory' ? '1' : '1024', BM_TEST_TIMEOUT_MS: '120'}
        })
      const stopped = run()
      expect(stopped.error).toBeUndefined()
      expect(stopped.stderr).toContain('[test-guard] ' + reason)
      expect(stopped.status).not.toBe(0)
      const retry = run()
      expect(retry.stderr).toContain('[test-guard] cooldown')
      expect(retry.status).not.toBe(0)
    } finally {
      rmSync(cwd, {recursive: true, force: true})
    }
  },
  12000
)

test('DOM assertion gate rejects node diffs but allows primitive comparisons', () => {
  const script = `
    import {unsafeAssertions} from './scripts/check-dom-assertions.mjs'
    const code = "const item = view.queryByRole('row'); assert.equal(item, null); assert.equal(document.activeElement, item); assert.ok(item === null); assert.equal(item?.textContent, 'abc')"
    console.log(unsafeAssertions('example.test.ts', code).map(node=>node.getText()).join('\\n'))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {encoding: 'utf8'})
  expect(result.stdout.trim().split('\n')).toEqual(['assert.equal(item, null)', 'assert.equal(document.activeElement, item)'])
})
