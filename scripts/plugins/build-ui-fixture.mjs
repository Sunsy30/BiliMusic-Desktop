import {build} from 'esbuild'
const {outputFiles} = await build({
  entryPoints: ['tests/fixtures/ui-plugin/standard.mjs'],
  bundle: true,
  external: ['preact', '@bilimusic/standard-view-runtime'],
  format: 'esm',
  banner: {
    js: 'import { registerEntryBuild as __bilimusicRegisterEntryBuild } from "@bilimusic/standard-view-runtime";__bilimusicRegisterEntryBuild("standard-ui.async-state/1");'
  },
  write: false
})
process.stdout.write(outputFiles[0].contents)
