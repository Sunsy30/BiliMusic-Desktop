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
/**
 * Report whether any dirty render is pending for a page.
 *
 * @param _page page identifier.
 * @returns whether a dirty render is pending.
 */
export function pendingDirty(_page: string): boolean {
  return false
}

/**
 * Report whether any Preact frame work is pending.
 *
 * @returns whether a frame tick is pending.
 */
export function pendingFrame(): boolean {
  return false
}

/**
 * Run a callback in a page context when called outside the worker.
 *
 * @param _context page context descriptor.
 * @param callback callback to run.
 * @returns the callback result.
 */
export function withPageContext<T>(_context: unknown, callback: () => T): T {
  return callback()
}

/**
 * Prepare a normal page task slot when called outside the worker.
 *
 * @returns an empty task preparation receipt.
 */
export function prepareNormalTask(): string {
  return ''
}

/**
 * Mark the currently loading entry bundle as built by the toolchain.
 *
 * @param marker entry build marker.
 * @returns whether the marker is accepted.
 */
export function registerEntryBuild(marker: string): boolean {
  return typeof marker === 'string' && marker.length > 0 && marker.length <= 128 && /^[A-Za-z0-9._/-]+$/.test(marker)
}

type CopyHandle = {
  coordinator: boolean
  claims: Set<object>
  owns: (component: unknown) => boolean
  claimComponent: (component: unknown) => boolean
  noteAfterPaint: (callback: unknown) => void
  promote: (page: string, generation: number) => void
  wrap: <T>(kind: string, callback: T) => T
  beforeChain: (kind: string) => number
  afterChain: (kind: string, before: number) => void
  checkComponent: (component: unknown) => boolean
}

/**
 * Create a per-module Preact hooks handle when called outside the worker.
 *
 * @returns a minimal hooks copy handle.
 */
export function createCopyHandle(): CopyHandle {
  const claims = new Set<object>()
  return {
    coordinator: false,
    claims,
    owns: component => typeof component === 'object' && component !== null && claims.has(component),
    claimComponent(component) {
      if (typeof component !== 'object' || component === null) return false
      claims.add(component)
      return true
    },
    noteAfterPaint() {},
    promote() {},
    wrap: (_kind, callback) => callback,
    beforeChain: () => 0,
    afterChain() {},
    checkComponent: component => typeof component === 'object' && component !== null && claims.has(component)
  }
}
