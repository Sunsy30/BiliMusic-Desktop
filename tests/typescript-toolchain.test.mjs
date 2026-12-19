import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const require = createRequire(import.meta.url)

async function readManifest(path) {
  return JSON.parse(await readFile(join(root, path), 'utf8'))
}

test('runtime typecheck and package builds use the pinned TypeScript 7 compiler', async () => {
  const manifest = await readManifest('package.json')
  assert.match(manifest.devDependencies.typescript, /^~5\.9\./)
  assert.equal(manifest.devDependencies.tsgo, 'npm:typescript@7.0.2')
  assert.equal(manifest.scripts.typecheck, 'node scripts/tasks/tsgo.mjs --noEmit && node scripts/tasks/tsgo.mjs -p tsconfig.test.json --noEmit')

  const typescript = JSON.parse(await readFile(require.resolve('typescript/package.json'), 'utf8'))
  const tsgo = JSON.parse(await readFile(require.resolve('tsgo/package.json'), 'utf8'))
  assert.match(typescript.version, /^5\.9\./)
  assert.equal(tsgo.version, '7.0.2')

  const version = spawnSync(process.execPath, ['scripts/tasks/tsgo.mjs', '--version'], {cwd: root, encoding: 'utf8'})
  assert.equal(version.status, 0, version.stderr || version.stdout)
  assert.match(`${version.stdout}${version.stderr}`, /Version 7\.0\.\d+/)

  const fixture = await mkdtemp(join(tmpdir(), 'bilimusic-tsgo-cwd-'))
  try {
    await writeFile(join(fixture, 'value.ts'), 'export const value: number = 1\n')
    await writeFile(join(fixture, 'tsconfig.cwd-fixture.json'), JSON.stringify({compilerOptions: {noEmit: true, strict: true}, files: ['value.ts']}))
    const preserved = spawnSync(process.execPath, [join(root, 'scripts/tasks/tsgo.mjs'), '-p', 'tsconfig.cwd-fixture.json'], {cwd: fixture, encoding: 'utf8'})
    assert.equal(preserved.status, 0, preserved.stderr || preserved.stdout)
  } finally {
    await rm(fixture, {recursive: true, force: true})
  }

  for (const [file, script] of [
    ['package.json', manifest.scripts['build:plugin-ui']],
    ['packages/plugin-sdk/package.json', (await readManifest('packages/plugin-sdk/package.json')).scripts.build],
    ['packages/plugin-ui/package.json', (await readManifest('packages/plugin-ui/package.json')).scripts.build],
    ['packages/plugin-tools/package.json', (await readManifest('packages/plugin-tools/package.json')).scripts.build],
    ['packages/plugin-platform/package.json', (await readManifest('packages/plugin-platform/package.json')).scripts.typecheck]
  ]) {
    assert.match(script, /scripts\/tasks\/tsgo\.mjs/, `${file} must invoke the TS7 wrapper`)
    assert.doesNotMatch(script, /(^|&&\s*)tsc\b/, `${file} must not invoke bare tsc`)
  }
})
