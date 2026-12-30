import {commands, type StorageCache, type StorageOverview_Serialize as StorageOverview} from './bindings.gen'

export function readStorageOverview(): Promise<StorageOverview> {
  return commands.storageOverview()
}

export async function clearStorageCache(cache: StorageCache): Promise<void> {
  await commands.storageClearCache(cache)
}
