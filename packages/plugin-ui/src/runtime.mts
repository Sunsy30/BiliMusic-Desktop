// Fallback bridge used when `@bilimusic/plugin-ui` is imported directly in
// Node (tests and metadata reads). Standard view bundles built by
// `@bilimusic/plugin-tools` replace this module with the worker's internal
// `@bilimusic/standard-view-runtime` host module.

const activePages = new Set<string>()

/**
 * Register a view root for a page and mark the page active.
 *
 * @param page page identifier.
 * @param _root view root element.
 * @param _generation current page generation.
 * @returns whether registration succeeded.
 */
export function registerRoot(page: string, _root: unknown, _generation?: number): boolean {
  activePages.add(page)
  return true
}

/**
 * Unregister a view root and mark the page inactive.
 *
 * @param page page identifier.
 * @returns nothing.
 */
export function unregisterRoot(page: string): void {
  activePages.delete(page)
}

type Lifecycle = {suspend?: () => unknown; clear?: () => unknown}

/**
 * Register a page lifecycle holder.
 *
 * @param page page identifier.
 * @param _lifecycle lifecycle holder.
 * @returns whether registration succeeded.
 */
export function registerLifecycle(page: string, _lifecycle: Lifecycle): boolean {
  activePages.add(page)
  return true
}

/**
 * Unregister a page lifecycle holder.
 *
 * @param page page identifier.
 * @returns nothing.
 */
export function unregisterLifecycle(page: string): void {
  activePages.delete(page)
}

/**
 * Read the current committed tree version for a page.
 *
 * @param _page page identifier.
 * @returns committed tree version.
 */
export function snapshotVersion(_page: string): number {
  return 0
}

/**
 * Mark a generated response batch as covering a tree version.
 *
 * @param _page page identifier.
 * @param _version covered tree version.
 * @returns nothing.
 */
export function coverSnapshot(_page: string, _version: number): void {}

/**
 * Check whether a page is still active.
 *
 * @param page page identifier.
 * @param _generation current page generation.
 * @returns whether the page is active.
 */
export function isActive(page: string, _generation?: number | null): boolean {
  return activePages.has(page)
}
