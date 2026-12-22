import {contract} from './sdk-source.js'

// Read-only forward of the SDK's host contract surface. The values are the same
// frozen objects; this module never defines a second copy.
export const {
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
} = contract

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
} from '@bilimusic/plugin-sdk/contract'
