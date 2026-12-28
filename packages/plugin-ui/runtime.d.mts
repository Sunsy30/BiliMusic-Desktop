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
/**
 * Report whether any dirty render is pending for a page.
 *
 * @param _page page identifier.
 * @returns whether a dirty render is pending.
 */
export declare function pendingDirty(_page: string): boolean;
/**
 * Report whether any Preact frame work is pending.
 *
 * @returns whether a frame tick is pending.
 */
export declare function pendingFrame(): boolean;
/**
 * Run a callback in a page context when called outside the worker.
 *
 * @param _context page context descriptor.
 * @param callback callback to run.
 * @returns the callback result.
 */
export declare function withPageContext<T>(_context: unknown, callback: () => T): T;
/**
 * Prepare a normal page task slot when called outside the worker.
 *
 * @returns an empty task preparation receipt.
 */
export declare function prepareNormalTask(): string;
/**
 * Mark the currently loading entry bundle as built by the toolchain.
 *
 * @param marker entry build marker.
 * @returns whether the marker is accepted.
 */
export declare function registerEntryBuild(marker: string): boolean;
type CopyHandle = {
    coordinator: boolean;
    claims: Set<object>;
    owns: (component: unknown) => boolean;
    claimComponent: (component: unknown) => boolean;
    noteAfterPaint: (callback: unknown) => void;
    promote: (page: string, generation: number) => void;
    wrap: <T>(kind: string, callback: T) => T;
    beforeChain: (kind: string) => number;
    afterChain: (kind: string, before: number) => void;
    checkComponent: (component: unknown) => boolean;
};
/**
 * Create a per-module Preact hooks handle when called outside the worker.
 *
 * @returns a minimal hooks copy handle.
 */
export declare function createCopyHandle(): CopyHandle;
export {};
