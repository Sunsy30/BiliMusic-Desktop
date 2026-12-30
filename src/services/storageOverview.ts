import {invoke} from '@tauri-apps/api/core'
import type {StorageCache, StorageOverview_Serialize as StorageOverview} from './bindings.gen'

export function readStorageOverview(): Promise<StorageOverview> {
  return invoke<StorageOverview>('storage_overview')
}

export function clearStorageCache(cache: StorageCache): Promise<void> {
  return invoke<void>('storage_clear_cache', {cache})
}
