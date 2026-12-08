// Shared pure-Node core: archive, manifest and submission rules used by both
// the CLI and @bilimusic/vite-bmplugin. Never import esbuild or any build tool
// from here.
export {buildPluginArchive, LIMITS, readPluginArchive} from './archive.js'
export type {PluginArchive} from './archive.js'
export {validateManifestObject} from './manifest.js'
export {publishArtifact} from './publish.js'
export type {AssetFetcher, PublishArtifactInput, PublishDependencies, PublishOptions, PublishResult} from './publish.js'
export {mergeRelease, openSubmission} from './submission.js'
export type {CommandOptions, CommandRunner, SubmissionBaseline} from './submission.js'
export type {PluginRelease, RegistryAuthor, RegistryPlugin} from './types.js'
