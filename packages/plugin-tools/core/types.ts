/** A release record stored in the plugin registry. */
export interface PluginRelease {
  version: string
  changelog?: string[]
  releaseUrl?: string
  sha256?: string
  size?: number
  [key: string]: unknown
}

/** A plugin entry stored in the plugin registry. */
export interface RegistryPlugin {
  id?: string
  name?: string
  description?: string
  author?: string
  category?: string
  keywords?: string[]
  repository?: string
  supportUrl?: string
  releases?: PluginRelease[]
  [key: string]: unknown
}

/** An author entry stored in the plugin registry. */
export interface RegistryAuthor {
  id?: string
  name?: string
  description?: string
  homepage?: string
  [key: string]: unknown
}
