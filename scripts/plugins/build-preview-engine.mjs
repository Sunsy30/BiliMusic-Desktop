// Bundle the host visual compiler/sampler for the author preview CLI. The
// source is the application implementation, not a preview-only copy.
import {mkdir} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {dirname, join} from 'node:path'
import {build} from 'esbuild'

const root = fileURLToPath(new URL('../..', import.meta.url))
const outdir = join(root, 'packages/plugin-tools/dist')
await mkdir(outdir, {recursive: true})

await build({
  absWorkingDir: root,
  entryPoints: [join(root, 'scripts/plugins/preview-engine-entry.mjs')],
  outfile: join(outdir, 'preview-engine.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minifyWhitespace: true,
  legalComments: 'none',
  logLevel: 'silent'
})

await build({
  absWorkingDir: root,
  entryPoints: [join(root, 'packages/plugin-tools/src/preview-app.mts')],
  outfile: join(outdir, 'preview-app.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minifyWhitespace: true,
  legalComments: 'none',
  logLevel: 'silent'
})

console.log('preview engine bundled:', dirname(join(outdir, 'preview-engine.mjs')))
