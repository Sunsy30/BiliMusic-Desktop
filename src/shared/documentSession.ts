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

// A replacement document may subscribe to the current projection. Startup-only
// side effects must fail closed if the native generation is unavailable.
export function rustDocument() {
  return (globalThis as HostWindow & {__BM_DESKTOP_OUTPUT__?: boolean}).__BM_DESKTOP_OUTPUT__ === true
}
export async function firstDesktopDocument() {
  const id = await documentSession().catch(() => undefined)
  return !!id && id === (globalThis as HostWindow & {__BM_FIRST_DOCUMENT__?: string}).__BM_FIRST_DOCUMENT__
}
