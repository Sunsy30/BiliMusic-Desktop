export function subscribeMediaQuery(query: MediaQueryList, listener: () => void) {
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', listener)
    return () => query.removeEventListener('change', listener)
  }
  // eslint-disable-next-line sonarjs/deprecation -- addListener is the only fallback for WebViews without MediaQueryList.addEventListener.
  if (typeof query.addListener === 'function') {
    // eslint-disable-next-line sonarjs/deprecation -- addListener is the only fallback for WebViews without MediaQueryList.addEventListener.
    query.addListener(listener)
    // eslint-disable-next-line sonarjs/deprecation -- removeListener matches the addListener fallback above.
    return () => query.removeListener?.(listener)
  }
  return () => undefined
}
