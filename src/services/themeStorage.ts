// Separate from both the plugin's private KV and the public boot palette.
// ArrayBuffer works on WebViews that cannot structured-clone a Blob.
const table = 'themes'
let pending = Promise.resolve()
const installations = new Map<string, AbortController>()

// An uninstall can complete while extension_active is still refreshing. Drop
// private data synchronously from those editors and fence off outstanding reads.
export function themePreferenceSignal(plugin: string) {
  let controller = installations.get(plugin)
  if (!controller) {
    controller = new AbortController()
    installations.set(plugin, controller)
  }
  return controller.signal
}

function transaction<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const result = pending.then(
    () =>
      new Promise<T>((resolve, reject) => {
        const open = indexedDB.open('bilimusic-local-themes', 1)
        open.onupgradeneeded = () => open.result.createObjectStore(table)
        open.onerror = () => reject(open.error ?? new Error('打开本机主题存储失败'))
        open.onsuccess = () => {
          const db = open.result
          let tx: IDBTransaction | undefined
          try {
            tx = db.transaction(table, mode)
            tx.onabort = () => reject(tx?.error ?? new Error('本机主题存储已中止'))
            const request = action(tx.objectStore(table))
            tx.oncomplete = () => resolve(request.result)
          } catch (error) {
            tx?.abort()
            reject(error instanceof Error ? error : new Error('本机主题设置不可用'))
          } finally {
            db.close()
          }
        }
      })
  )
  pending = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

function children(prefix: string[]) {
  return IDBKeyRange.bound(prefix, [...prefix, []])
}

type Stored = {values?: unknown; photos?: unknown}
export async function readThemePreferences(plugin: string, theme: string): Promise<unknown> {
  const rows = await transaction('readonly', store => store.getAll(children([plugin, theme])) as IDBRequest<Stored[]>)
  // The settings row sorts after the photos row. Keep accepting older combined rows.
  const result: Stored = {}
  for (const row of rows) {
    if (row?.photos !== undefined) result.photos = row.photos
    if (row?.values !== undefined) result.values = row.values
  }
  return rows.length ? result : undefined
}

export function saveThemePreferences(plugin: string, theme: string, state: Stored) {
  return transaction('readwrite', store => {
    // Slider-only saves skip multi-megabyte structured clones.
    if (state.photos !== undefined) store.put({photos: state.photos}, [plugin, theme])
    return store.put({values: state.values}, [plugin, theme, 'values'])
  })
}

export function removeThemePreferences(plugin: string) {
  const removal = transaction('readwrite', store => store.delete(children([plugin])))
  const controller = installations.get(plugin)
  installations.delete(plugin)
  controller?.abort()
  return removal
}
