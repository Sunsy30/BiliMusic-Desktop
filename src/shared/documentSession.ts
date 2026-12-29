// Native page-load completion can race React effects. No per-frame handshake.
type HostWindow = typeof globalThis & {__BM_DOCUMENT__?: string; __TAURI_INTERNALS__?: unknown}
export async function documentSession(): Promise<string | undefined> {
  const view = globalThis as HostWindow
  if (view.__BM_DOCUMENT__ || !view.__TAURI_INTERNALS__) return view.__BM_DOCUMENT__
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timeout)
      window.removeEventListener('bm-document-ready', finish)
      if (view.__BM_DOCUMENT__) resolve(view.__BM_DOCUMENT__)
      else reject(new Error('Document unavailable'))
    }
    const timeout = setTimeout(finish, 3000)
    window.addEventListener('bm-document-ready', finish)
  })
}
