import {SaxesParser} from 'saxes'
import type {ImportPlaylist, ImportSong} from './playlistImportModel'
import {parseSpotifyPlaylistFile} from './spotifyPlaylistImport'

function list(name: string, songs: ImportSong[], reportedCount: number): ImportPlaylist {
  return {name, source: 'apple', songs, reportedCount, unavailableCount: reportedCount - songs.length}
}
function song(id: string, title: string, artist: string, album: string, durationSeconds: number): ImportSong {
  return {sourceId: 'apple:' + id, title, artists: artist ? [artist] : [], album: album || undefined, durationSeconds: durationSeconds > 0 && Number.isFinite(durationSeconds) ? durationSeconds : undefined}
}

type Frame = {kind: string; key: string; fields: Map<string, string>; ids: string[]}
// Read only the metadata used for matching. Never resolve file locations or external entities.
function appleLibrary(name: string) {
  const tracks = new Map<string, ImportSong>()
  const playlists: {name: string; ids: string[]}[] = []
  const stack: Frame[] = []
  let hasPlaylistSection = false
  let text = ''
  const parser = new SaxesParser()
  const invalid = () => {
    throw new Error('Apple Music XML 格式有误，请重新导出播放列表')
  }
  parser.on('error', invalid)
  parser.on('doctype', value => {
    if (value.includes('[')) invalid()
  })
  parser.on('opentag', ({name: tag}) => {
    text = ''
    if (tag !== 'dict' && tag !== 'array') return
    if (stack.length > 24) invalid()
    const parent = stack[stack.length - 1]
    let kind = parent?.key || 'root'
    if (parent?.kind === 'Tracks') kind = 'track'
    if (parent?.kind === 'Playlists') kind = 'playlist'
    if (parent?.kind === 'Playlist Items') kind = 'item'
    if (kind === 'Playlists') hasPlaylistSection = true
    stack.push({kind, key: '', fields: new Map(), ids: []})
  })
  parser.on('text', value => {
    text += value
  })
  parser.on('cdata', value => {
    text += value
  })
  parser.on('closetag', ({name: tag}) => {
    const node = stack[stack.length - 1]
    if (!node) return
    if (tag === 'key') {
      node.key = text.trim()
      return
    }
    if (tag !== 'dict' && tag !== 'array') {
      if (['Name', 'Artist', 'Album', 'Total Time', 'Track ID', 'Folder', 'Podcast', 'Movie', 'TV Show', 'Music Video'].includes(node.key)) node.fields.set(node.key, tag === 'true' ? 'true' : text.trim())
      return
    }
    stack.pop()
    finishFrame(node)
  })
  function finishFrame(node: Frame) {
    const parent = stack[stack.length - 1]
    const get = (key: string) => node.fields.get(key) || ''
    const id = get('Track ID'),
      title = get('Name')
    if (node.kind === 'track' && id && title && !['Podcast', 'Movie', 'TV Show', 'Music Video'].some(k => get(k) === 'true')) {
      tracks.set(id, song(id, title, get('Artist'), get('Album'), Number(get('Total Time')) / 1000))
    } else if (node.kind === 'item' && parent) parent.ids.push(id)
    else if (node.kind === 'Playlist Items' && parent) parent.ids = node.ids
    else if (node.kind === 'playlist' && node.ids.length && get('Folder') !== 'true') playlists.push({name: title || name, ids: node.ids})
  }
  return {
    write: (data: string) => parser.write(data),
    finish: () => {
      parser.close()
      if (!tracks.size) throw new Error('未找到歌曲，请使用 Apple Music 或 iTunes 导出的 XML')
      if (hasPlaylistSection && !playlists.length) throw new Error('导出的播放列表为空，请选择其他列表')
      if (!playlists.length) return [list(name, [...tracks.values()], tracks.size)]
      return playlists.map(p =>
        list(
          p.name,
          p.ids.map(id => tracks.get(id)).filter((s): s is ImportSong => !!s),
          p.ids.length
        )
      )
    }
  }
}

function appleText(text: string, name: string) {
  const rows = text.split(/\r\n|[\r\n]/)
  const headers =
    rows
      .shift()
      ?.split('\t')
      .map(h => h.trim().toLowerCase()) || []
  const column = (...keys: string[]) => headers.findIndex(h => keys.includes(h))
  const title = column('name', '名称', '歌曲名称', '歌曲名', '名稱', '名前'),
    artist = column('artist', '艺人', '表演者', '艺术家', '演出者', '歌手', 'アーティスト'),
    album = column('album', '专辑', '專輯', 'アルバム'),
    time = column('time', '时间', '时长', '時間', '再生時間')
  if (title < 0 || artist < 0) throw new Error('请选择 Apple Music 导出的制表符分隔文本')
  const songs: ImportSong[] = []
  let count = 0
  for (const line of rows) {
    if (!line.trim()) continue
    count++
    const fields = line.split('\t')
    if (!fields[title]?.trim()) continue
    const seconds = fields[time]?.split(':').reduce((sum, n) => sum * 60 + Number(n), 0)
    songs.push(song(String(count), fields[title].trim(), fields[artist]?.trim() || '', fields[album]?.trim() || '', seconds))
  }
  return [list(name, songs, count)]
}

function buffer(file: Blob) {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = reader.onabort = () => reject(new Error('无法读取歌单文件'))
    reader.readAsArrayBuffer(file)
  })
}
async function fileEncoding(file: Blob) {
  const head = new Uint8Array(await buffer(file.slice(0, 4)))
  return head[0] === 255 && head[1] === 254 ? 'utf-16le' : head[0] === 254 && head[1] === 255 ? 'utf-16be' : 'utf-8'
}
function detectXml(chunk: string, file: File) {
  if (chunk.trimStart().startsWith('<') || /\.xml$/i.test(file.name)) return true
  if (file.size > 16 * 1024 * 1024) throw new Error('文本或 Spotify 文件超过 16 MB，请分批导出')
  return false
}
export async function readPlaylistFile(file: File, signal: AbortSignal, onProgress: (percent: number) => void) {
  const name = file.name.replace(/\.[^.]+$/, '').trim() || 'Apple Music'
  const step = 128 * 1024
  const encoding = await fileEncoding(file)
  const decoder = new TextDecoder(encoding)
  let xml: ReturnType<typeof appleLibrary> | undefined
  let text = ''
  for (let offset = 0; offset < file.size; offset += step) {
    if (signal.aborted) throw new DOMException('已停止读取', 'AbortError')
    const chunk = decoder.decode(await buffer(file.slice(offset, offset + step)), {stream: offset + step < file.size})
    if (!offset && detectXml(chunk, file)) xml = appleLibrary(name)
    if (xml) xml.write(chunk)
    else text += chunk
    onProgress(Math.min(100, Math.floor(((offset + step) * 100) / file.size)))
  }
  if (xml) return xml.finish()
  if (/\.txt$/i.test(file.name) || text.split(/[\r\n]/, 1)[0].includes('\t')) return appleText(text, name)
  return parseSpotifyPlaylistFile(text, file.name)
}
