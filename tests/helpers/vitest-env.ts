type TauriHandler = (payload?: unknown) => unknown

// Vitest loads ES modules directly, so DOM/Tauri globals must exist before a
// product module is imported. Unknown Tauri commands fail loudly instead of
// silently returning undefined.
export function installVitestBrowserGlobals(handlers: Record<string, TauriHandler> = {}) {
  const invoke = async (command: string, payload?: unknown) => {
    const handler = handlers[command]
    if (!handler) throw new Error(`unexpected Tauri command: ${command}`)
    return handler(payload)
  }
  const window = Object.assign(new EventTarget(), {
    setInterval: () => 0,
    setTimeout,
    clearTimeout,
    __TAURI_INTERNALS__: {invoke}
  })
  Object.assign(globalThis, {
    window,
    document: Object.assign(new EventTarget(), {hidden: false}),
    localStorage: {getItem: () => null, setItem() {}, removeItem() {}},
    sessionStorage: {removeItem() {}}
  })
  return window
}
