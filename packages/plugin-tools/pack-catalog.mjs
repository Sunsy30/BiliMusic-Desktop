import {copyFile, cp, mkdir, readFile, stat} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

await build({
  entryPoints: [fileURLToPath(new URL('../../scripts/plugins/catalog.mjs', import.meta.url))],
  outfile: fileURLToPath(new URL('./.packed/catalog.mjs', import.meta.url)),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['esbuild']
})

const sdk = new URL('../plugin-sdk/', import.meta.url)
const packed = new URL('./.packed/plugin-sdk/', import.meta.url)
const {files} = JSON.parse(await readFile(new URL('package.json', sdk), 'utf8'))
await mkdir(packed, {recursive: true})
await Promise.all([...new Set([...files, 'package.json', 'LICENSE'])].map(async file => {
  const source = new URL(file, sdk)
  const destination = new URL(file, packed)
  if ((await stat(source)).isDirectory()) await cp(source, destination, {recursive: true})
  else await copyFile(source, destination)
}))
