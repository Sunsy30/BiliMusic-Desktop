import type {StorageCache, StorageOverview_Serialize as StorageOverview} from '../../services/bindings.gen'

const MIB = 1024 * 1024

export function storageSize(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(bytes % MIB ? 1 : 0)} MB`
  return `${Math.ceil(Math.max(0, bytes) / 1024)} KB`
}

export type Consumer = StorageOverview['consumers'][number]
export type CacheId = StorageCache | 'playback_cache'
export type CacheItem = Consumer & {id: CacheId}

export const cacheOptions: Record<CacheId, {title: string; hint: string}> = {
  plugin_artwork: {title: '插件封面缓存', hint: '下次浏览时重新加载图片'},
  hot_search: {title: '热搜缓存', hint: '下次搜索时重新获取热搜'},
  sync_cache: {title: '同步缓存', hint: '下次同步会重新下载副本，未同步的修改会保留'},
  updates: {title: '安装包缓存', hint: '清理旧安装包，更新进行时跳过'},
  playback_cache: {title: '播放缓存', hint: '仅缓存的歌曲将无法离线播放，关联的离线字幕也会清除。若音源失效，可能无法再听。保留当前曲目和最近使用的缓存。'}
}

export function isCache(item: Consumer): item is CacheItem {
  return Object.hasOwn(cacheOptions, item.id)
}

export function canClear(item: Consumer): item is CacheItem {
  return isCache(item) && item.reclaimable && item.bytes > 0 && !item.errorKind
}

export function cleanupResult(selected: CacheItem[], after: StorageOverview | undefined, failures: string[], retained: boolean) {
  const messages = []
  if (selected.length > failures.length) {
    const remaining = selected.map(item => after?.consumers.find(row => row.id === item.id))
    const measured = remaining.every(row => row && !row.errorKind)
    const delta = selected.reduce((bytes, item, index) => bytes + item.bytes - (remaining[index]?.bytes ?? 0), 0)
    const result = failures.length ? '部分清理完成' : '清理完成'
    messages.push(measured && delta > 0 ? `${result}，所选缓存占用减少 ${storageSize(delta)}。` : `${result}。`)
    if (retained) messages.push('已保留正在使用或最近播放的缓存。')
    if (!measured) messages.push('暂时无法核对剩余占用，请刷新。')
    else if (delta <= 0 && !retained) messages.push('占用未减少，索引或新生成的缓存可能仍在。')
  }
  return {text: [...messages, ...failures].join(' '), error: failures.length > 0}
}
