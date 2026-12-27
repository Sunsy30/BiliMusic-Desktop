/**
 * Register a view root for a page and mark the page active.
 *
 * @param page page identifier.
 * @param _root view root element.
 * @param _generation current page generation.
 * @returns whether registration succeeded.
 */
export declare function registerRoot(page: string, _root: unknown, _generation?: number): boolean;
/**
 * Unregister a view root and mark the page inactive.
 *
 * @param page page identifier.
 * @returns nothing.
 */
export declare function unregisterRoot(page: string): void;
type Lifecycle = {
    suspend?: () => unknown;
    clear?: () => unknown;
};
/**
 * Register a page lifecycle holder.
 *
 * @param page page identifier.
 * @param _lifecycle lifecycle holder.
 * @returns whether registration succeeded.
 */
export declare function registerLifecycle(page: string, _lifecycle: Lifecycle): boolean;
/**
 * Unregister a page lifecycle holder.
 *
 * @param page page identifier.
 * @returns nothing.
 */
export declare function unregisterLifecycle(page: string): void;
/**
 * Read the current committed tree version for a page.
 *
 * @param _page page identifier.
 * @returns committed tree version.
 */
export declare function snapshotVersion(_page: string): number;
/**
 * Mark a generated response batch as covering a tree version.
 *
 * @param _page page identifier.
 * @param _version covered tree version.
 * @returns nothing.
 */
export declare function coverSnapshot(_page: string, _version: number): void;
/**
 * Check whether a page is still active.
 *
 * @param page page identifier.
 * @param _generation current page generation.
 * @returns whether the page is active.
 */
export declare function isActive(page: string, _generation?: number | null): boolean;
export {};
