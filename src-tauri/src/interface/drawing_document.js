// Evaluated directly by the WebView, including Chromium 66. Vite does not transpile this file.
;(function (session) {
  const root = document.documentElement
  Object.defineProperty(window, '__BM_DOCUMENT__', {configurable: true, get: () => (document.documentElement === root ? session : undefined)})
  const close = () => {
    window.removeEventListener('pagehide', onHide)
    observer.disconnect()
    const bridge = window.__TAURI_INTERNALS__
    if (bridge && typeof bridge.invoke === 'function') void bridge.invoke('drawing_document_closed', {session}).catch(() => {})
  }
  // Document.open can replace the root without a native navigation.
  const observer = new MutationObserver(() => {
    if (document.documentElement !== root) close()
  })
  observer.observe(document, {childList: true})
  const onHide = event => {
    if (!event.persisted) close()
  }
  window.addEventListener('pagehide', onHide)
  window.dispatchEvent(new Event('bm-document-ready'))
})('__BM_SESSION_ID__')
