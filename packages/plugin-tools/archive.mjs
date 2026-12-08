// Compatibility entry: the implementation lives in ./dist/archive.js so the
// Vite adapter can share it without loading esbuild.
export {buildPluginArchive, LIMITS, readPluginArchive} from './dist/archive.js'
