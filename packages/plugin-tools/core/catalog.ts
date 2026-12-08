import {existsSync} from 'node:fs'

interface CatalogSchema {
  compareVersions(left: string, right: string): number
  validateAuthor(value: unknown, source?: boolean): void
  validatePluginEntry(value: unknown, published?: boolean, format?: string): void
}

// When the package is packed, .packed/catalog.mjs holds the bundled catalog
// validators; in the source tree the CLI reads scripts/plugins/catalog.mjs.
const packedCatalog = new URL('../.packed/catalog.mjs', import.meta.url)
const sourceCatalog = new URL('../../../scripts/plugins/catalog.mjs', import.meta.url)
const schema = (await import((existsSync(packedCatalog) ? packedCatalog : sourceCatalog).href)) as CatalogSchema

export const {compareVersions, validateAuthor, validatePluginEntry}: CatalogSchema = schema
