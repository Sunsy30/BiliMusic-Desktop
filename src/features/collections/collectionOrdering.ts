import type {Collection, CollectionFolder} from '../../services/collections'
import {rankList, sortList, type ListPreference, type SortRule} from '../../services/listOrdering'

export const rootCollectionFolderEntity = 'collectionFolder:'

export const collectionFolderEntity = (folderId: string) => `collectionFolder:${folderId}`
export const collectionItemEntity = (bvid: string) => `collection:${bvid}`
export const collectionOrderEntity = (folderId?: string) => collectionFolderEntity(folderId || '')

export function collectionFolderName(folders: CollectionFolder[] | undefined, folderId: string | undefined) {
  if (!folderId) return undefined
  return folders?.find(folder => folder.id === folderId && folder.scope !== 'creators')?.name
}

export type CollectionOrderValues = {
  dates: Record<string, number>
  playCounts?: Record<string, number>
}

/**
 * Order one complete collection directory.
 *
 * Manual order is stored on each collection entity's existing displayRank. It
 * applies to the default/source rule, including the reversed source direction,
 * while name/date/play-count rules stay pure and never rewrite stored ranks.
 */
export function orderCollectionItems(items: Collection[], rule: SortRule, preferences: ListPreference[], {dates, playCounts = {}}: CollectionOrderValues) {
  if (rule === 'source:asc' || rule === 'source:desc') {
    const manual = rankList(items, preferences, item => collectionItemEntity(item.bvid))
    return rule === 'source:desc' ? [...manual].reverse() : manual
  }
  return sortList(items, rule, item => ({
    id: item.bvid,
    name: item.title || item.bvid,
    date: dates[item.bvid],
    playCount: playCounts[item.bvid]
  }))
}
