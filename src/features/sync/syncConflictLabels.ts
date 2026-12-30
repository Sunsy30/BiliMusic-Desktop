import type {SyncConflict} from '../../services/sync'

export type Cell = {type: 'missing'} | {type: 'value'; value: unknown}
export type CandidateOption = {cell: Cell; label: string}

const fields: Record<string, string> = {
  id: '标识',
  bvid: '视频 BV 号',
  cid: '分 P 编号',
  name: '名称',
  description: '简介',
  coverUrl: '封面',
  displayRank: '列表顺序',
  sortRule: '排序方式',
  scope: '分组范围',
  folderId: '所在文件夹',
  creatorNote: 'UP 主备注',
  playlistId: '所属歌单',
  trackId: '歌曲',
  position: '曲目位置',
  reference: '合集引用',
  checkpoint: '播放进度',
  playedAt: '播放时间',
  resume: '续播进度',
  title: '歌曲名',
  artist: '歌手',
  overrideTitle: '自定义歌曲名',
  overrideArtist: '自定义歌手',
  overrideAlbum: '自定义专辑',
  overrideCover: '自定义封面',
  provider: '歌词来源',
  providerLyricId: '歌词编号',
  biasMs: '歌词偏移',
  manual: '手动指定歌词',
  biasSource: '偏移来源',
  lyrics: '歌词',
  lyricOffset: '歌词偏移',
  __present: '保留或删除',
  __record: '整项资料',
  __parent: '所属歌单或文件夹',
  __order: '排序顺序'
}

const entities: Record<string, string> = {
  playlist: '歌单',
  item: '歌单曲目',
  collection: '收藏合集',
  collectionFolder: '收藏文件夹',
  linkedFolder: '关联收藏夹',
  collectionProgress: '合集进度',
  track: '歌曲',
  lyric: '歌词',
  favorite: '收藏',
  history: '播放记录',
  view: '列表'
}

const lyricProviders: Record<string, string> = {
  netease: '网易云音乐',
  qq: 'QQ 音乐',
  lrclib: 'LRCLIB',
  bilibili: 'B 站字幕',
  local: '本地歌词'
}

const biasSources: Record<string, string> = {
  manual: '手动校准',
  auto: '自动对齐',
  none: '无偏移'
}

const collectionScopes: Record<string, string> = {
  '': '默认（收藏合集）',
  collections: '收藏合集',
  creators: '关注 UP 主'
}

const sortRules: Record<string, string> = {
  'source:asc': '默认顺序',
  'source:desc': '默认倒序',
  'name:asc': '按名称升序',
  'name:desc': '按名称降序',
  'date:asc': '按添加时间升序',
  'date:desc': '按添加时间降序'
}

const viewNames: Record<string, string> = {
  favorites: '我喜欢',
  saved: '已收藏'
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const biliTrackPattern = /^bilibili:([^:]+):(\d+)$/
const seasonPattern = /^season:(\d+):(\d+)$/
const seriesPattern = /^series:(\d+):(\d+)$/
const bvidPattern = /^BV[0-9A-Za-z]+$/

function shortId(value: string): string {
  return uuidPattern.test(value) ? value.slice(0, 8) : value
}

function formatTrackReference(raw: string): string {
  const match = biliTrackPattern.exec(raw)
  if (!match) return raw
  const [, bvid, cid] = match
  return cid === '1' ? `视频 ${bvid}` : `视频 ${bvid}（分 P ${cid}）`
}

function formatCollectionReference(raw: string): string {
  if (raw.startsWith('up:')) return `UP 主（UID ${raw.slice(3)}）`
  const season = seasonPattern.exec(raw)
  if (season) return `合集 #${season[2]}（UP 主 ${season[1]}）`
  const series = seriesPattern.exec(raw)
  if (series) return `系列 #${series[2]}（UP 主 ${series[1]}）`
  if (bvidPattern.test(raw)) return `视频 ${raw}`
  return raw
}

function recordTitle(value: unknown): string {
  if (!value || typeof value !== 'object') return ''
  const record = value as {fields?: {name?: unknown; overrideTitle?: unknown; title?: unknown}}
  const candidates = [record.fields?.name, record.fields?.overrideTitle, record.fields?.title]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return ''
}

function formatPlaylistTitle(rest: string, field: string): string {
  if (field === 'name') return rest.startsWith('import:') ? '导入歌单' : ''
  return rest.startsWith('import:') ? `导入歌单（编号 ${shortId(rest.slice('import:'.length))}）` : `编号 ${shortId(rest)}`
}

function formatItemTitle(rest: string): string {
  const separator = rest.indexOf('|')
  if (separator <= 0) return formatTrackReference(rest)
  const playlistId = rest.slice(0, separator)
  const trackLabel = formatTrackReference(rest.slice(separator + 1))
  const playlistLabel = playlistId.startsWith('import:') ? '导入歌单' : `歌单 ${shortId(playlistId)}`
  return trackLabel ? `${playlistLabel} · ${trackLabel}` : playlistLabel
}

function titleFromOptions(conflict: Pick<SyncConflict, 'local' | 'remote'>, options?: CandidateOption[]): string {
  for (const option of options ?? []) {
    if (option.cell.type === 'value') {
      const title = recordTitle(option.cell.value)
      if (title) return title
    }
  }
  return recordTitle(conflict.local) || recordTitle(conflict.remote)
}

export function conflictFieldLabel(field: string): string {
  return fields[field] || field
}

export function conflictEntityLabel(key: string): string {
  const prefix = key.split(':')[0] || ''
  return entities[prefix] || '资料'
}

export function conflictObjectTitle(conflict: Pick<SyncConflict, 'key' | 'field' | 'local' | 'remote'>, options?: CandidateOption[]): string {
  const extracted = titleFromOptions(conflict, options)
  if (extracted) return extracted

  const colon = conflict.key.indexOf(':')
  const kind = colon >= 0 ? conflict.key.slice(0, colon) : conflict.key
  const rest = colon >= 0 ? conflict.key.slice(colon + 1) : ''
  if (!rest) return ''

  switch (kind) {
    case 'view':
      return viewNames[rest] || rest
    case 'track':
    case 'lyric':
    case 'favorite':
    case 'history':
      return formatTrackReference(rest)
    case 'collection':
    case 'collectionProgress':
      return formatCollectionReference(rest)
    case 'linkedFolder':
      return `B 站收藏夹 #${rest}`
    case 'playlist':
      return formatPlaylistTitle(rest, conflict.field)
    case 'collectionFolder':
      return conflict.field === 'name' ? '' : `编号 ${shortId(rest)}`
    case 'item':
      return formatItemTitle(rest)
    default:
      return rest
  }
}

export function conflictManualHint(field: string, options: CandidateOption[] | undefined, bulkSide?: '' | '本机' | '云端'): string {
  if (!options?.length) return ''
  const localCount = options.filter(option => option.label.startsWith('本机')).length
  const cloudCount = options.filter(option => option.label.startsWith('云端')).length
  if (field === '__parent' && localCount === 0) {
    return '所属歌单或文件夹已在云端删除且无法恢复，“全部保留本机”不会自动选中，请手动确认移除这条引用。'
  }
  if (localCount === 0) return '此项没有可保留的本机版本，“全部保留本机”不会自动选中，请手动选择。'
  if (cloudCount > 1) return '此项存在多个云端版本，“全部保留云端”不会自动选中，请手动选择要保留的版本。'
  if (cloudCount === 0) return '此项没有可保留的云端版本，“全部保留云端”不会自动选中，请手动选择。'
  if (bulkSide === '本机' && localCount !== 1) return '此项无法通过“全部保留本机”自动选中，请手动选择。'
  if (bulkSide === '云端' && cloudCount !== 1) return '此项无法通过“全部保留云端”自动选中，请手动选择。'
  return ''
}

function formatStringValue(value: string, field: string): string {
  if (field === 'provider' && value in lyricProviders) return lyricProviders[value]
  if (field === 'biasSource' && value in biasSources) return biasSources[value]
  if (field === 'scope' && value in collectionScopes) return collectionScopes[value]
  if (field === 'sortRule' && value in sortRules) return sortRules[value]
  if (field === 'folderId' && value === '') return '未分组（根目录）'
  return value || '空白'
}

function formatOffsetMs(value: number): string {
  if (value === 0) return '0 毫秒（无偏移）'
  const sign = value > 0 ? '+' : ''
  return `${sign}${value} 毫秒`
}

function formatPrimitiveValue(value: unknown, field: string): string {
  if ((field === 'biasMs' || field === 'lyricOffset') && typeof value === 'number') return formatOffsetMs(value)
  if (field === 'manual' && typeof value === 'boolean') return value ? '手动指定' : '自动匹配'
  if (typeof value === 'string') return formatStringValue(value, field)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return '空白'
}

export function conflictText(cell: Cell, field: string): string {
  if (field === '__parent') return cell.type === 'missing' ? '移除这条引用' : '恢复所属歌单或文件夹'
  if (cell.type === 'missing') return '未设置 / 已移除'
  if (field === '__present') return cell.value ? '保留这项资料' : '删除这项资料'
  if (cell.value === null) return '清空此项'
  if (typeof cell.value === 'object') return recordTitle(cell.value) || JSON.stringify(cell.value)
  return formatPrimitiveValue(cell.value, field)
}
