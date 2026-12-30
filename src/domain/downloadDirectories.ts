import type {DownloadRecord} from './downloads'
import type {Track} from './track'
import {trackSeasonReference} from './sourceTitle'
import type {Playlist} from './library'
import type {Collection, Collections} from '../services/collections'
import type {CatalogSnapshot} from '../services/collectionSnapshots'

export type DownloadDirectory = {
  id: string
  title: string
  coverUrl?: string
  type?: '合集' | '多 P' | '歌单' | '关联收藏夹'
  reference?: string
  folder?: string
  records: DownloadRecord[]
  total?: number
  covered?: number
  searchHit?: boolean
  tracks?: Track[]
}

export type LocalPlaylist = {playlist: Playlist; tracks: Track[]}

const matchVideo = (track: Track) => track.resolveParts || track.source.cid <= 0
export const downloadTitle = (record: DownloadRecord) => record.track?.displayTitle || record.track?.title || record.targetPath.split(/[\\/]/).pop() || '音乐文件'

function addToIndex<T>(index: Map<string, T[]>, key: string, value: T) {
  const group = index.get(key)
  if (group) group.push(value)
  else index.set(key, [value])
}

export function recordVideo(record: DownloadRecord) {
  return record.track?.source.bvid || /^bilibili:(BV[a-zA-Z0-9]+):\d+$/.exec(record.trackId)?.[1] || ''
}

function indexDownloads(records: DownloadRecord[]) {
  const byVideo = new Map<string, DownloadRecord[]>()
  const byTrack = new Map<string, DownloadRecord[]>()
  for (const record of records) {
    const bvid = recordVideo(record)
    if (bvid) addToIndex(byVideo, bvid, record)
    addToIndex(byTrack, record.trackId, record)
  }
  function forTracks(tracks: Track[]) {
    const unique = new Map<string, DownloadRecord>()
    for (const track of tracks) {
      const matches = matchVideo(track) ? byVideo.get(track.source.bvid) : byTrack.get(track.id)
      for (const record of matches ?? []) unique.set(record.id, record)
    }
    return [...unique.values()]
  }
  return {byVideo, byTrack, forTracks}
}

function appendOther(groups: DownloadDirectory[], records: DownloadRecord[], id: string, title: string) {
  const grouped = new Set(groups.flatMap(group => group.records.map(record => record.id)))
  const remaining = records.filter(record => !grouped.has(record.id))
  if (remaining.length) groups.push({id, title, records: remaining})
  return groups
}

function catalogDirectory(reference: string, records: DownloadRecord[], saved: Collection | undefined, folder: string | undefined, snapshot: CatalogSnapshot | undefined): DownloadDirectory {
  const track = records.find(record => record.track)?.track
  const isSeason = reference.startsWith('season:')
  const localSeason = isSeason ? records.find(record => record.track && trackSeasonReference(record.track) === reference)?.track?.sourceTitleContext?.season : undefined
  return {
    id: reference,
    reference,
    type: isSeason ? '合集' : '多 P',
    title: saved?.title || snapshot?.title || localSeason?.title || track?.videoTitle || track?.sourceTitleContext?.videoTitle || track?.title || reference,
    coverUrl: saved?.coverUrl || snapshot?.coverUrl || localSeason?.coverUrl || track?.coverUrl,
    folder,
    records,
    tracks: snapshot?.tracks
  }
}

export function collectionDownloadDirectories(records: DownloadRecord[], collections: Collections | undefined, snapshots: CatalogSnapshot[]) {
  const {byVideo, forTracks} = indexDownloads(records)
  const saved = new Map(collections?.items.filter(item => !item.bvid.startsWith('up:')).map(item => [item.bvid, item]))
  const folders = new Map(collections?.folders.map(folder => [folder.id, folder.name]))
  const catalogs = new Map(snapshots.map(snapshot => [snapshot.reference, snapshot]))
  const bySeason = new Map<string, DownloadRecord[]>()
  for (const record of records) {
    const reference = record.track && trackSeasonReference(record.track)
    if (reference) addToIndex(bySeason, reference, record)
  }
  const references = new Set([...saved.keys(), ...catalogs.keys(), ...bySeason.keys()])
  const groups: DownloadDirectory[] = []
  for (const reference of references) {
    const item = saved.get(reference)
    const snapshot = catalogs.get(reference)
    const isSeason = reference.startsWith('season:')
    const downloads = isSeason ? [...new Map([...forTracks(snapshot?.tracks ?? []), ...(bySeason.get(reference) ?? [])].map(record => [record.id, record])).values()] : (byVideo.get(reference) ?? [])
    // A single downloaded part does not create an unsolicited multi-P directory.
    if (!downloads.length || (!item && !isSeason && new Set(downloads.map(record => record.trackId)).size < 2)) continue
    groups.push(catalogDirectory(reference, downloads, item, folders.get(item?.folderId ?? ''), snapshot))
  }
  for (const [reference, downloads] of byVideo) {
    if (!references.has(reference) && new Set(downloads.map(record => record.trackId)).size >= 2) groups.push(catalogDirectory(reference, downloads, undefined, undefined, undefined))
  }
  return appendOther(groups, records, 'other-tracks', '其他单曲')
}

export function groupedHits(records: DownloadRecord[], playlists: Playlist[], hits: [string, string, boolean][], found: string[], selected?: string, detail?: Track[]) {
  const {byVideo, byTrack, forTracks} = indexDownloads(records)
  const {matches, covered} = groupCoverage(hits, byVideo, byTrack)
  const searchMatches = new Set(found)
  const groups: DownloadDirectory[] = []
  for (const list of playlists) {
    const group = matches.get(list.id)
    if (!group) continue
    const tracks = selected === list.id ? detail : undefined
    groups.push({id: list.id, title: list.name, coverUrl: list.coverUrl, type: list.biliFolderId ? '关联收藏夹' : '歌单', records: tracks ? forTracks(tracks) : [...group.values()], total: list.trackCount, covered: covered.get(list.id) ?? 0, searchHit: searchMatches.has(list.id), tracks})
  }
  return appendOther(groups, records, 'no-playlist', '未加入歌单')
}

export function playlistDownloadDirectories(records: DownloadRecord[], playlists: LocalPlaylist[]) {
  const {forTracks} = indexDownloads(records)
  const groups: DownloadDirectory[] = []
  for (const {playlist, tracks} of playlists) {
    const downloads = forTracks(tracks)
    if (!downloads.length) continue
    groups.push({
      id: playlist.id,
      title: playlist.name,
      coverUrl: playlist.coverUrl || tracks.find(track => track.coverUrl)?.coverUrl,
      type: playlist.biliFolderId ? '关联收藏夹' : '歌单',
      records: downloads,
      tracks
    })
  }
  return appendOther(groups, records, 'no-playlist', '未加入歌单')
}

export type DirectoryRow = {kind: 'download'; record: DownloadRecord} | {kind: 'catalog'; track: Track}

export function directoryRows(group: DownloadDirectory, allTracks: boolean): DirectoryRow[] {
  if (!allTracks || !group.tracks) return group.records.map(record => ({kind: 'download', record}))
  const {forTracks} = indexDownloads(group.records)
  const shown = new Set<string>()
  const result: DirectoryRow[] = []
  for (const track of group.tracks) {
    const matches = forTracks([track])
    if (!matches.length) result.push({kind: 'catalog', track})
    for (const record of matches) {
      if (shown.has(record.id)) continue
      shown.add(record.id)
      result.push({kind: 'download', record})
    }
  }
  for (const record of group.records) {
    if (!shown.has(record.id)) result.push({kind: 'download', record})
  }
  return result
}

export function downloadCount(group: DownloadDirectory) {
  const completed = group.records.filter(record => record.status === 'completed')
  if (group.total !== undefined) return `已下载 ${group.covered} / ${group.total} 首`
  if (!group.tracks) return `已下载 ${new Set(completed.map(record => record.trackId)).size} 首`
  const {forTracks} = indexDownloads(completed)
  const covered = group.tracks.filter(track => forTracks([track]).length).length
  return `已下载 ${covered} / ${group.tracks.length} 首`
}

const searchFields = (query: string, fields: (string | undefined)[]) => fields.some(field => field?.toLowerCase().includes(query))

export function matchesDirectoryName(group: DownloadDirectory, query: string) {
  return searchFields(query, [group.title, group.folder, group.id])
}

export function matchesDownloadTrack(track: Track | undefined, query: string) {
  return track && searchFields(query, [track.displayTitle, track.title, track.videoTitle, track.artist, track.source.uploaderName, track.source.bvid])
}

export function matchesDownload(record: DownloadRecord, query: string) {
  return !query || matchesDownloadTrack(record.track, query) || searchFields(query, [downloadTitle(record), recordVideo(record)])
}

export function matchesDownloadDirectory(group: DownloadDirectory, query: string) {
  return group.searchHit || matchesDirectoryName(group, query) || group.records.some(record => matchesDownload(record, query)) || Boolean(group.tracks?.some(track => matchesDownloadTrack(track, query)))
}

export function downloadQueueSource(group: DownloadDirectory | undefined) {
  if (!group?.reference) return undefined
  return {kind: group.type === '合集' ? ('season' as const) : ('video' as const), title: group.title, collectionRef: group.reference}
}

function groupCoverage(hits: [string, string, boolean][], byVideo: Map<string, DownloadRecord[]>, byTrack: Map<string, DownloadRecord[]>) {
  const matches = new Map<string, Map<string, DownloadRecord>>()
  const covered = new Map<string, number>()
  for (const [id, key, video] of hits) {
    const items = (video ? byVideo : byTrack).get(key)
    if (!items?.length) continue
    const group = matches.get(id) ?? new Map<string, DownloadRecord>()
    for (const record of items) group.set(record.id, record)
    matches.set(id, group)
    if (items.some(r => r.status === 'completed')) covered.set(id, (covered.get(id) ?? 0) + 1)
  }
  return {matches, covered}
}
