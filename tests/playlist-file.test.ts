// @vitest-environment jsdom
import {describe, it, expect} from 'vitest'
import {readPlaylistFile} from '../src/services/playlistFile'
import {playlistLinkPlatform, parseSongList} from '../src/services/playlistImportModel'

const read = (data: BlobPart, name = '列表.xml', signal = new AbortController().signal) => readPlaylistFile(new File([data], name), signal, () => {})
const track = (id: number) => `<key>${id}</key><dict><key>Track ID</key><integer>${id}</integer><key>Name</key><string>歌曲 &amp; ${id}</string><key>Artist</key><string>歌手</string><key>Total Time</key><integer>120500</integer><key>Location</key><string>file:///private</string></dict>`
const reference = (id: number) => `<dict><key>Track ID</key><integer>${id}</integer></dict>`
const playlist = (name: string, ids: number[]) => `<dict><key>Name</key><string>${name}</string><key>Playlist Items</key><array>${ids.map(reference).join('')}</array></dict>`
const xml = (tracks: string, lists: string) => `<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Tracks</key><dict>${tracks}</dict><key>Playlists</key><array>${lists}</array></dict></plist>`
describe('外部歌单导入', () => {
  it('识别概念版与 Apple 链接，排除相似域名', () => {
    expect(playlistLinkPlatform('分享 https://activity.kugou.com/page/a')).toBe('酷狗音乐')
    expect(playlistLinkPlatform('https://music.apple.com/us/playlist/pl.demo')).toBe('Apple Music')
    expect(playlistLinkPlatform('https://music.apple.com.example.org/us/playlist/pl.demo')).toBeUndefined()
  })
  it('XML 按歌单顺序读取多列表、保留重复项并跳过失效条目，不导入路径', async () => {
    const lists = await read(xml(track(1) + track(2), playlist('甲', [2, 3, 1, 2]) + playlist('乙', [1])))
    expect(lists.map(l => l.name)).toEqual(['甲', '乙'])
    expect(lists[0].songs.map(s => s.title)).toEqual(['歌曲 & 2', '歌曲 & 1', '歌曲 & 2'])
    expect(lists[0].unavailableCount).toBe(1)
    expect(lists[0].songs[0].durationSeconds).toBe(120.5)
    expect(JSON.stringify(lists)).not.toContain('private')
  })
  it('大文件跨块解析和粘贴清单可超过五千首，支持取消', async () => {
    const ids = Array.from({length: 6200}, (_, i) => i + 1)
    const data = xml(ids.map(track).join(''), playlist('全集', ids))
    const [list] = await read(data)
    expect(list.songs[6199].title).toBe('歌曲 & 6200')
    expect(parseSongList(ids.map(i => '曲目' + i).join('\n')).songs).toHaveLength(ids.length)
    const task = new AbortController()
    task.abort()
    await expect(read(data, 'a.xml', task.signal)).rejects.toMatchObject({name: 'AbortError'})
  })
  it('空播放列表不会误导入整个资料库', async () => {
    await expect(read(xml(track(1), playlist('空', [])))).rejects.toThrow('播放列表为空')
  })
  it('读取 UTF-16 和本地化文本表头', async () => {
    const [list] = await read(
      Uint16Array.from(Array.from('\ufeff名称\t艺人\t专辑\t时间\r小曲\t无名\t甲\t2:03'), x => x.charCodeAt(0)),
      '音乐.txt'
    )
    expect(list.songs[0]).toMatchObject({title: '小曲', artists: ['无名'], album: '甲', durationSeconds: 123})
  })
  it('拒绝损坏的 XML、实体声明与普通文本', async () => {
    await expect(read('<plist>')).rejects.toThrow('XML')
    await expect(read('<!DOCTYPE plist [<!ENTITY x "oops">]><plist/>')).rejects.toThrow('XML')
    await expect(read('随便写写', 'a.txt')).rejects.toThrow('制表符')
  })
  it('兼容 Spotify 导出', async () => {
    const [list] = await read('Track URI,Track Name,Artist Name(s)\nspotify:track:0000000000000000000001,曲目,艺人', 'a.csv')
    expect(list.source).toBe('spotify')
  })
})
