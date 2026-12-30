import {build} from 'esbuild'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outfile = resolve(process.argv[2])
const outputDir = dirname(outfile)
const outputs = [
  {entry: 'scripts/desktop-policy.mjs', target: resolve(outputDir, 'desktop-policy.js')},
  {entry: 'scripts/queue-ranker.mjs', target: outfile},
  {
    contents: "import {validateQueuePayload} from './scripts/queue-validation.mjs'\nglobalThis.queueRankValidation = message => JSON.stringify(validateQueuePayload(JSON.parse(message)) ?? null)\n",
    target: resolve(outputDir, 'queue-validation.js')
  },
  {
    contents: "import {convertQueueTrack} from './scripts/queue-track.mjs'\nglobalThis.queueRankTrack = message => JSON.stringify(convertQueueTrack(JSON.parse(message)) ?? null)\n",
    target: resolve(outputDir, 'queue-track.js')
  }
]
const changed = new Set()
for (const {entry, contents, target} of outputs) {
  const {metafile} = await build({
    absWorkingDir: root,
    ...(entry ? {entryPoints: [entry]} : {stdin: {contents, resolveDir: root, loader: 'js'}}),
    outfile: target,
    target: 'es2020',
    format: 'iife',
    bundle: true,
    platform: 'neutral',
    mainFields: ['module', 'main'],
    metafile: true,
    minify: true,
    charset: 'utf8'
  })
  for (const path of Object.keys(metafile.inputs)) {
    if (path !== '<stdin>') changed.add(resolve(root, path))
  }
}
for (const path of changed) console.log('cargo:rerun-if-changed=' + path)
