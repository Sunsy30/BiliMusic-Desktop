// Shared pure-Node core: archive, manifest and submission rules used by both
// the CLI and @bilimusic/vite-bmplugin. Never import esbuild or any build tool
// from here.
export {buildPluginArchive, LIMITS, readPluginArchive} from './archive.js'
export {analyzePluginBudget, formatBudgetHints} from './budget.js'
export type {PluginBudgetInput, PluginBudgetReport, VisualBudgetEntry} from './budget.js'
export type {PluginArchive} from './archive.js'
export {
  HOST_CONTRACTS,
  METHODS,
  PARAMETER_LEVEL_PERMISSIONS,
  PACKAGE_FORMAT,
  PLUGIN_PLATFORMS,
  PLUGIN_VIEW_TARGETS,
  VISUAL,
  VISUAL_BUILTIN_LAYOUTS,
  VISUAL_LAYOUT_DERIVATION_MIN_APP,
  VISUAL_MIN_APP,
  VISUAL_OPTIONS_MIN_APP,
  expandVisualLayoutDocument,
  getVisualBuiltinLayout,
  isVisualDerivedLayoutDocument,
  isVisualHostControl,
  listVisualBuiltinLayouts,
  parseVisualBuiltinLayoutReference,
  parseVisualPresetOptions,
  resolveVisualBuiltinLayout,
  validateVisualDocument,
  visualBuiltinLayoutReference,
  visualDocumentMinimumApp,
  visualVersionAtLeast
} from './contract.js'
export type {
  ContractName,
  ResolvedVisualBuiltinLayout,
  VisualBuiltinLayoutRecord,
  VisualBuiltinLayoutReference,
  VisualBuiltinLayoutRegion,
  VisualCategory,
  VisualDocumentValidationContext,
  VisualLayoutExpansionOptions,
  VisualLayoutExpansionResult,
  VisualLayoutManifestContext,
  VisualOptionBinding,
  VisualOptionCondition,
  VisualOptionDeclaration
} from './contract.js'
export {validateManifestObject} from './manifest.js'
export {compileThemeStyles, parseThemeSource} from './theme-source.js'
export {MARKETPLACE_IMAGE_LIMIT, MARKETPLACE_SCREENSHOT_LIMIT, validateMarketplaceAssets} from './marketplace.js'
export type {MarketplaceAsset, MarketplaceAssets} from './marketplace.js'
export {INTRODUCED_IN, NAME_MAX_BYTES, PERMISSIONS, STANDALONE_PERMISSIONS, SCOPE_MAX_BYTES, platformRules} from './permissions.js'
export type {PermissionName, PermissionPlatform, PermissionRisk, PlatformRule} from './permissions.js'
export {publishArtifact} from './publish.js'
export type {AssetFetcher, PublishArtifactInput, PublishDependencies, PublishOptions, PublishResult} from './publish.js'
export {mergeRelease, openSubmission} from './submission.js'
export {
  classifyStandardPreactSpecifier,
  hasStandardAsyncStateHook,
  resolveStandardPreactRuntime,
  standardAsyncStateVersionError,
  standardPreactSubpathMessage,
  STANDARD_PREACT_ERRORS,
  STANDARD_PREACT_RUNTIME_SUBPATHS,
  STANDARD_PREACT_VERSION,
  STANDARD_UI_ASYNC_STATE_MIN_APP,
  StandardPreactError,
  validateAuthorPreactProject
} from './standard-preact.js'
export type {CommandOptions, CommandRunner, SubmissionBaseline} from './submission.js'
export type {StandardPreactErrorCode, StandardPreactIssue, StandardPreactRuntime, StandardPreactRuntimeSubpath, StandardPreactSpecifier, StandardPreactValidation} from './standard-preact.js'
export type {PluginRelease, RegistryAuthor, RegistryPlugin} from './types.js'
