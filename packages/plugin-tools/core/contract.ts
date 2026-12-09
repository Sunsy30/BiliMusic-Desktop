import {contract} from '../sdk-source.mjs'

// Read-only forward of the SDK's host contract surface. The values are the same
// frozen objects; this module never defines a second copy.
export const {HOST_CONTRACTS, METHODS, PACKAGE_FORMAT, PLUGIN_PLATFORMS, PLUGIN_VIEW_TARGETS} = contract

export type {ContractName} from '@bilimusic/plugin-sdk/contract'
