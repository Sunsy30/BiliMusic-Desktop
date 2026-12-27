// Type-only source for the timer globals installed by the standard UI runtime.
// The generator verifies these declared names against the globals installed by
// the standard UI runtime; logic and custom WebView pages do not include them.
// Standard page timers require host feature `standard-ui.timers` and are bounded
// by per-page and per-plugin limits, not browser or Node timers, and add no permissions.

/**
 * Schedules a one-shot timer callback in the standard page context.
 * Requires host feature `standard-ui.timers`; `millis` is truncated and clamped to 0..15000.
 * Calling on a closed or inactive page throws an error with `code: 'stale_context'`; exceeding
 * the 16-per-page or 32-per-plugin active timer limit throws an error with `code: 'limit_exceeded'`.
 */
declare function setTimeout<TArgs extends unknown[]>(callback: (...args: TArgs) => void, millis?: number, ...args: TArgs): number

/** Cancels a pending timer started by the standard page's `setTimeout`. */
declare function clearTimeout(id: number): void
