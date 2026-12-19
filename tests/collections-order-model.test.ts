import {describe, expect, test} from 'vitest'
import type {Collection, CollectionFolder} from '../src/services/collections'
import {rankChanges, type ListPreference} from '../src/services/listOrdering'
import {collectionFolderEntity, collectionFolderName, collectionItemEntity, collectionOrderEntity, orderCollectionItems, rootCollectionFolderEntity} from '../src/features/collections/collectionOrdering'

const item = (bvid: string, folderId: string, title = bvid): Collection => ({bvid, folderId, title, coverUrl: '', uploaderName: ''})

const a1 = item('a1', 'A', 'Alpha')
const a2 = item('a2', 'A', 'Beta')
const a3 = item('a3', 'A', 'Gamma')
const b1 = item('b1', 'B', 'One')
const b2 = item('b2', 'B', 'Two')
const root1 = item('r1', '', 'Root 1')
const root2 = item('r2', '', 'Root 2')

const rank = (n: number) => BigInt(n).toString().padStart(20, '0')
const values = {
  dates: {a1: 100, a2: 200, a3: 300, b1: 150, b2: 250, r1: 50, r2: 60},
  playCounts: {a1: 10, a2: 30, a3: 20, b1: 5, b2: 7, r1: 1, r2: 2}
}

describe('R38 collection ordering model', () => {
  test('active folder title resolves only collection folders', () => {
    const folders: CollectionFolder[] = [
      {id: 'english', name: '英语播客', scope: 'collections'},
      {id: 'creator', name: '关注分组', scope: 'creators'}
    ]
    expect(collectionFolderName(folders, 'english')).toBe('英语播客')
    expect(collectionFolderName(folders, 'creator')).toBeUndefined()
    expect(collectionFolderName(folders, 'missing')).toBeUndefined()
    expect(collectionFolderName(undefined, 'english')).toBeUndefined()
    expect(collectionFolderName(folders, undefined)).toBeUndefined()
  })

  test('root, folder A and folder B use existing entity names and never share ranks', () => {
    expect(rootCollectionFolderEntity).toBe('collectionFolder:')
    expect(collectionOrderEntity()).toBe('collectionFolder:')
    expect(collectionOrderEntity('A')).toBe(collectionFolderEntity('A'))
    expect(collectionItemEntity('a1')).toBe('collection:a1')

    const preferences = [
      {entity: collectionFolderEntity('A'), displayRank: rank(30), sortRule: 'source:asc' as const},
      {entity: collectionFolderEntity('B'), displayRank: rank(20), sortRule: 'source:asc' as const},
      {entity: collectionItemEntity('a1'), displayRank: rank(30)},
      {entity: collectionItemEntity('a2'), displayRank: rank(10)},
      {entity: collectionItemEntity('a3'), displayRank: rank(20)},
      {entity: collectionItemEntity('b1'), displayRank: rank(20)},
      {entity: collectionItemEntity('b2'), displayRank: rank(10)},
      {entity: collectionItemEntity('r1'), displayRank: rank(20)},
      {entity: collectionItemEntity('r2'), displayRank: rank(10)}
    ]

    expect(orderCollectionItems([a1, a2, a3], 'source:asc', preferences, values).map(row => row.bvid)).toEqual(['a2', 'a3', 'a1'])
    expect(orderCollectionItems([b1, b2], 'source:asc', preferences, values).map(row => row.bvid)).toEqual(['b2', 'b1'])
    expect(orderCollectionItems([root1, root2], 'source:asc', preferences, values).map(row => row.bvid)).toEqual(['r2', 'r1'])
  })

  test('rule sorting is pure, deterministic for missing metadata and switches back to manual order', () => {
    const folder = [a1, a2, a3, item('a4', 'A', 'Delta')]
    const preferences = [
      {entity: collectionItemEntity('a1'), displayRank: rank(30)},
      {entity: collectionItemEntity('a2'), displayRank: rank(10)},
      {entity: collectionItemEntity('a3'), displayRank: rank(20)}
    ]
    const snapshot = JSON.parse(JSON.stringify(preferences))
    const dates: Record<string, number> = Object.fromEntries(Object.entries(values.dates).filter(([id]) => id !== 'a2'))
    const playCounts: Record<string, number> = Object.fromEntries(Object.entries(values.playCounts).filter(([id]) => id !== 'a1'))

    expect(orderCollectionItems(folder, 'name:asc', preferences, {dates, playCounts}).map(row => row.bvid)).toEqual(['a1', 'a2', 'a4', 'a3'])
    expect(orderCollectionItems(folder, 'name:desc', preferences, {dates, playCounts}).map(row => row.bvid)).toEqual(['a3', 'a4', 'a2', 'a1'])
    expect(orderCollectionItems(folder, 'date:desc', preferences, {dates, playCounts}).map(row => row.bvid)).toEqual(['a3', 'a1', 'a2', 'a4'])
    expect(orderCollectionItems(folder, 'date:asc', preferences, {dates, playCounts}).map(row => row.bvid)).toEqual(['a1', 'a3', 'a2', 'a4'])
    expect(orderCollectionItems(folder, 'plays:desc', preferences, {dates, playCounts}).map(row => row.bvid)).toEqual(['a2', 'a3', 'a1', 'a4'])
    expect(orderCollectionItems(folder, 'plays:asc', preferences, {dates, playCounts}).map(row => row.bvid)).toEqual(['a3', 'a2', 'a1', 'a4'])
    // Switching back to the source rule shows the stored manual ranks again.
    expect(orderCollectionItems(folder, 'source:asc', preferences, {dates, playCounts}).map(row => row.bvid)).toEqual(['a4', 'a2', 'a3', 'a1'])
    expect(orderCollectionItems(folder, 'source:desc', preferences, {dates, playCounts}).map(row => row.bvid)).toEqual(['a1', 'a3', 'a2', 'a4'])
    expect(preferences).toEqual(snapshot)
  })

  test('sorting one directory writes only its collection entities and survives a sync-shaped roundtrip', () => {
    const preferences = [
      {entity: collectionFolderEntity('A'), displayRank: rank(10), sortRule: 'name:desc' as const},
      {entity: collectionFolderEntity('B'), displayRank: rank(20), sortRule: 'name:asc' as const},
      {entity: collectionItemEntity('b1'), displayRank: rank(10)},
      {entity: collectionItemEntity('r1'), displayRank: rank(10)},
      {entity: collectionItemEntity('r2'), displayRank: rank(20)}
    ]
    const changes = rankChanges([collectionItemEntity('a3'), collectionItemEntity('a1'), collectionItemEntity('a2')], preferences)
    expect(changes.map(change => change.entity).sort()).toEqual(['collection:a1', 'collection:a2', 'collection:a3'])
    expect(changes.every(change => /^\d{20}$/.test(change.displayRank || ''))).toBe(true)
    expect(changes.some(change => change.sortRule !== undefined)).toBe(false)

    const merged = [...preferences.filter(row => !changes.some(change => change.entity === row.entity)), ...changes]
    const synced = JSON.parse(JSON.stringify(merged)) as ListPreference[]
    expect(orderCollectionItems([a1, a2, a3], 'source:asc', synced, values).map(row => row.bvid)).toEqual(['a3', 'a1', 'a2'])
    expect(synced.find(row => row.entity === collectionFolderEntity('A'))?.sortRule).toBe('name:desc')
    expect(synced.find(row => row.entity === collectionFolderEntity('B'))?.displayRank).toBe(rank(20))
    expect(synced.filter(row => row.entity.startsWith('collection:'))).toHaveLength(6)
  })
})
