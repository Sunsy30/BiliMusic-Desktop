import {describe, expect, test} from 'vitest'
import type {DownloadRecord} from '../src/domain/downloads'
import type {Track} from '../src/domain/track'
import {createDownloadRemovalSnapshot, downloadRemovalSnapshotCurrent, selectTrackActions, selectedTrackAction, trackDownloadIdentity, trackDownloadState, type TrackActionCallbacks, type TrackActionInput} from '../src/features/library/trackActionModel'
import {resolveLargeVideoEntry, videoEntryRowPrimary} from '../src/large-screen/videoEntry'

function track(overrides: Partial<Track> = {}): Track {
  return {
    id: 'bilibili:BV1test:11',
    source: {provider: 'bilibili', bvid: 'BV1test', cid: 11, page: 1},
    title: '测试歌曲',
    durationSeconds: 200,
    liked: false,
    partCount: 1,
    ...overrides
  }
}

function record(overrides: Partial<DownloadRecord> = {}): DownloadRecord {
  return {
    id: 'download-1',
    trackId: 'bilibili:BV1test:11',
    targetPath: '/music/song.m4a',
    status: 'completed',
    receivedBytes: 100,
    totalBytes: 100,
    ...overrides
  }
}

const callbacks: TrackActionCallbacks = {
  play: () => {},
  playNext: () => {},
  favorite: () => {},
  addToPlaylist: () => {},
  openParts: () => {},
  replaceVideo: () => {},
  hide: () => {},
  download: () => {},
  cancelDownload: () => {},
  manageDownloads: () => {},
  removeDownload: () => {},
  retryDownload: () => {},
  editMetadata: () => {},
  editLyrics: () => {},
  removeLinked: () => {},
  deleteHistory: () => {},
  removePlaylist: () => {},
  removeQueue: () => {},
  extension: () => {}
}

function input(overrides: Partial<TrackActionInput> = {}): TrackActionInput {
  return {
    track: track(),
    rowPrimary: 'play',
    offline: false,
    offlineUnavailable: false,
    callbacks: {...callbacks},
    ...overrides
  }
}

const ids = (value: TrackActionInput) => selectTrackActions(value).map(action => action.id)

describe('R39 行主操作与信息入口', () => {
  test('行点击即可播放时省去播放，进入详情时保留播放与常用操作', () => {
    expect(ids(input({rowPrimary: 'play'}))).not.toContain('play')
    expect(ids(input({rowPrimary: 'detail'}))).toContain('play')
    expect(ids(input({rowPrimary: 'none'}))).toContain('play')
    const detail = selectTrackActions(input({rowPrimary: 'detail'}))
    expect(detail.map(action => action.label)).toEqual(expect.arrayContaining(['播放', '下一首播放', '收藏到歌单…', '编辑歌曲信息']))
    expect(detail.find(action => action.id === 'play')?.disabled).toBe(false)
  })

  test('离线不可用与失效来源禁用播放、下一首、下载和编辑，但保留危险入口', () => {
    const blocked = selectTrackActions(input({rowPrimary: 'detail', offlineUnavailable: true, recent: true, downloads: [record()]}))
    expect(blocked.find(action => action.id === 'play')?.disabled).toBe(true)
    expect(blocked.find(action => action.id === 'play-next')?.disabled).toBe(true)
    expect(blocked.find(action => action.id === 'edit-metadata')?.disabled).toBe(false)
    const expired = selectTrackActions(input({rowPrimary: 'detail', track: track({sourceExpired: true}), linked: {multipart: true, expired: true}, downloads: [record({status: 'missing'})]}))
    expect(expired.find(action => action.id === 'play')?.disabled).toBe(true)
    expect(expired.find(action => action.id === 'retry-download')?.disabled).toBe(true)
    expect(expired.find(action => action.id === 'edit-metadata')?.disabled).toBe(true)
    const expiredDownload = selectTrackActions(input({linked: {multipart: true, expired: true}}))
    expect(expiredDownload.find(action => action.id === 'download')?.disabled).toBe(true)
    const offline = selectTrackActions(input({offline: true, rowPrimary: 'detail'}))
    expect(offline.find(action => action.id === 'play')?.disabled).toBe(false)
    expect(offline.find(action => action.id === 'download')?.disabled).toBe(true)
  })

  test('不显示已迁移的简介、片头片尾和自动匹配动作', () => {
    const value = ids(input({rowPrimary: 'detail', visibility: {scope: 'video:BV1test', hidden: false}}))
    expect(value).not.toContain('description')
    expect(value).not.toContain('trim')
    expect(value).not.toContain('auto-match')
    expect(value).toContain('hide')
  })

  test('分 P、查看分 P 与更换视频只在适用时出现', () => {
    expect(ids(input({callbacks: {...callbacks, openParts: undefined, replaceVideo: undefined}}))).toEqual(expect.not.arrayContaining(['open-parts', 'replace-video']))
    const episode = selectTrackActions(input({parts: 'episode'}))
    expect(episode.find(action => action.id === 'open-parts')?.label).toBe('查看分集')
    const video = selectTrackActions(input({parts: 'video'}))
    expect(video.find(action => action.id === 'open-parts')?.label).toBe('查看分 P')
    expect(video.find(action => action.id === 'replace-video')?.label).toBe('更换视频')
  })
})

describe('R39 下载状态、真实身份与互斥', () => {
  test('按 bvid 与 cid 的真实身份匹配下载记录，分 P 互不串用，缓存不参与判断', () => {
    const part = track({id: 'linked:display-id', source: {provider: 'bilibili', bvid: 'BV1test', cid: 11, page: 1}})
    expect(trackDownloadIdentity(part)).toBe('bilibili:BV1test:11')
    const records = [record({trackId: 'bilibili:BV1test:11', status: 'completed'}), record({id: 'download-2', trackId: 'bilibili:BV1test:12', status: 'completed'})]
    expect(trackDownloadState(part, records).kind).toBe('completed')
    const second = track({id: 'bilibili:BV1test:12', source: {provider: 'bilibili', bvid: 'BV1test', cid: 12, page: 2}})
    expect(trackDownloadState(second, records).kind).toBe('completed')
    const third = track({id: 'bilibili:BV1test:13', source: {provider: 'bilibili', bvid: 'BV1test', cid: 13, page: 3}})
    expect(trackDownloadState(third, records).kind).toBe('none')
    const videoRow = track({id: 'bilibili:BV1test:0', resolveParts: true, source: {provider: 'bilibili', bvid: 'BV1test', cid: 0, page: 1}})
    expect(trackDownloadIdentity(videoRow)).toBeUndefined()
    expect(trackDownloadState(videoRow, records).kind).toBe('none')
    expect(selectTrackActions(input({track: videoRow, downloads: records})).map(action => action.id)).toContain('download')
    expect(selectTrackActions(input({track: third, downloads: records})).map(action => action.id)).toContain('download')
  })

  test('未下载显示下载，下载中显示进度与取消，不显示删除或再次下载', () => {
    const none = selectTrackActions(input())
    expect(none.find(action => action.id === 'download')?.label).toBe('下载歌曲')
    expect(none.some(action => action.id === 'remove-download' || action.id === 'download-progress')).toBe(false)
    for (const [status, label] of [
      ['downloading', '下载中 50%'],
      ['paused', '已暂停'],
      ['queued', '等待下载']
    ] as const) {
      const actions = selectTrackActions(input({downloads: [record({status, receivedBytes: 50, totalBytes: 100})]}))
      const progress = actions.find(action => action.id === 'download-progress')
      expect(progress?.label).toBe(label)
      expect(progress?.disabled).toBe(true)
      expect(actions.find(action => action.id === 'cancel-download')?.label).toBe(status === 'downloading' ? '取消下载' : '移除下载任务')
      expect(actions.some(action => ['download', 'remove-download', 'retry-download'].includes(action.id))).toBe(false)
    }
  })

  test('已完成显示管理与删除且危险操作置底', () => {
    const completed = selectTrackActions(input({downloads: [record()]}))
    expect(completed.some(action => action.id === 'download')).toBe(false)
    expect(completed.find(action => action.id === 'download-manage')?.label).toBe('下载管理')
    expect(completed.find(action => action.id === 'remove-download')).toMatchObject({label: '删除文件', danger: true})
    expect(completed.at(-1)?.id).toBe('remove-download')
    expect(completed.at(-1)?.danger).toBe(true)
  })

  test('文件失效只显示重新下载，不同时出现删除文件', () => {
    for (const status of ['missing', 'failed'] as const) {
      const actions = selectTrackActions(input({downloads: [record({status})]}))
      expect(actions.find(action => action.id === 'retry-download')?.label).toBe('重新下载')
      expect(actions.some(action => action.id === 'remove-download')).toBe(false)
      expect(actions.some(action => action.id === 'download')).toBe(false)
    }
  })

  test('同分 P 多音质不提供笼统删除，只能从明确记录或下载管理处理', () => {
    const qualities = [
      record({id: 'quality-a', targetPath: '/music/song-a.m4a', options: {directory: '/music', audioId: 1, exportFormat: 'original', skipExisting: false}}),
      record({id: 'quality-b', targetPath: '/music/song-b.flac', options: {directory: '/music', audioId: 2, exportFormat: 'flac', skipExisting: false}})
    ]
    const ambiguous = selectTrackActions(input({downloads: qualities}))
    expect(ambiguous.some(action => action.id === 'download')).toBe(false)
    expect(ambiguous.some(action => action.id === 'remove-download')).toBe(false)
    expect(ambiguous.find(action => action.id === 'download-manage')?.label).toBe('下载管理')
    const noManage = selectTrackActions(input({downloads: qualities, callbacks: {...callbacks, manageDownloads: undefined}}))
    expect(noManage.some(action => ['download', 'remove-download', 'download-manage'].includes(action.id))).toBe(false)
    const explicit = selectTrackActions(input({downloads: qualities, downloadRecord: qualities[0]}))
    expect(explicit.find(action => action.id === 'remove-download')).toMatchObject({danger: true, records: [qualities[0]]})
  })

  test('明确记录入口不遮盖真实下载状态，也不伪造已完成', () => {
    const pending = selectTrackActions(input({downloads: [record({status: 'downloading', receivedBytes: 20, totalBytes: 100})]}))
    expect(pending.some(action => action.id === 'download-progress')).toBe(true)
    expect(pending.some(action => action.id === 'cancel-download')).toBe(true)
    expect(pending.some(action => action.id === 'remove-download' || action.id === 'download')).toBe(false)
    const missing = selectTrackActions(input({downloads: [record({status: 'missing'})]}))
    expect(missing.some(action => action.id === 'retry-download')).toBe(true)
    expect(missing.some(action => action.id === 'remove-download')).toBe(false)
    const none = selectTrackActions(input({downloadRecord: record()}))
    expect(none.some(action => action.id === 'download')).toBe(false)
    expect(none.some(action => action.id === 'remove-download' || action.id === 'download-manage')).toBe(false)
  })

  test.each(['queued', 'paused', 'downloading'] as const)('同分 P 的 %s 任务不会替代已完成行', status => {
    const a = record(),
      b = record({id: 'other', status})
    const value = input({downloads: [a, b]})
    expect(selectedTrackAction(value, 'download-manage')).toBeTruthy()
    expect(selectedTrackAction(value, 'cancel-download')).toBeUndefined()
    const row = {...value, downloadRecord: a}
    expect(selectedTrackAction(row, 'remove-download')?.records).toEqual([a])
    expect(selectedTrackAction(row, 'cancel-download')).toBeUndefined()
    expect(selectedTrackAction({...row, downloads: [b]}, 'cancel-download')).toBeUndefined()
    expect(selectedTrackAction({...row, downloads: [{...a, targetPath: 'changed'}]}, 'remove-download')).toBeUndefined()
    const original = selectTrackActions(input({downloads: [b]}))
    expect(selectedTrackAction(input({downloads: [{...b, id: 'new'}]}), 'cancel-download', original)).toBeUndefined()
  })

  test('多音质失效记录不退化为单个重试或删除，转下载管理', () => {
    const invalid = [record({id: 'missing-a', status: 'missing'}), record({id: 'failed-b', status: 'failed'})]
    const actions = selectTrackActions(input({downloads: invalid}))
    expect(actions.some(action => action.id === 'retry-download' || action.id === 'remove-download' || action.id === 'download')).toBe(false)
    expect(actions.find(action => action.id === 'download-manage')?.label).toBe('下载管理')
  })
})

describe('R39 删除文件快照校验', () => {
  test('账号快照与记录集合一致时允许删除', () => {
    const snapshot = createDownloadRemovalSnapshot(track(), [record()], 7)
    expect(snapshot).toMatchObject({epoch: 7, trackKey: 'bilibili:BV1test:11', title: '测试歌曲'})
    expect(downloadRemovalSnapshotCurrent(snapshot!, [record()])).toBe(true)
  })

  test('状态、文件、音质、记录替换或集合变化均拒绝删除', () => {
    const base = record({options: {directory: '/music', audioId: 1, exportFormat: 'original', skipExisting: false}})
    const snapshot = createDownloadRemovalSnapshot(track(), [base], 3)!
    expect(downloadRemovalSnapshotCurrent(snapshot, [base])).toBe(true)
    expect(downloadRemovalSnapshotCurrent(snapshot, [{...base, status: 'missing'}])).toBe(false)
    expect(downloadRemovalSnapshotCurrent(snapshot, [{...base, targetPath: '/music/other.m4a'}])).toBe(false)
    expect(downloadRemovalSnapshotCurrent(snapshot, [{...base, options: {...base.options!, audioId: 2}}])).toBe(false)
    expect(downloadRemovalSnapshotCurrent(snapshot, [{...base, id: 'download-replaced'}])).toBe(false)
    expect(downloadRemovalSnapshotCurrent(snapshot, [base, record({id: 'download-2'})])).toBe(false)
    expect(downloadRemovalSnapshotCurrent(snapshot, [record({id: 'other-part', trackId: 'bilibili:BV1test:12'})])).toBe(false)
  })

  test('快照只接受同一分 P 身份的有效完成记录', () => {
    expect(createDownloadRemovalSnapshot(track(), [], 1)).toBeUndefined()
    expect(createDownloadRemovalSnapshot(track(), [record({status: 'missing'})], 1)).toBeUndefined()
    expect(createDownloadRemovalSnapshot(track(), [record({trackId: 'bilibili:BV1test:12', track: undefined})], 1)).toBeUndefined()
    const otherPart = track({id: 'bilibili:BV1test:12', source: {provider: 'bilibili', bvid: 'BV1test', cid: 12, page: 2}})
    expect(createDownloadRemovalSnapshot(track(), [record({track: otherPart})], 1)).toBeUndefined()
    expect(createDownloadRemovalSnapshot(track(), [record({track: {...track(), id: 'bilibili:BV1test:11', source: {provider: 'bilibili', bvid: 'BV1test', cid: 13, page: 3}}})], 1)).toBeUndefined()
    const videoRow = track({id: 'bilibili:BV1test:0', resolveParts: true, source: {provider: 'bilibili', bvid: 'BV1test', cid: 0, page: 1}})
    expect(createDownloadRemovalSnapshot(videoRow, [record()], 1)).toBeUndefined()
  })
})

describe('R39 最近播放、歌单、队列、扩展与去重', () => {
  test('删除记录、移出歌单和移出队列使用准确名称并位于危险区', () => {
    const recent = selectTrackActions(input({recent: true}))
    expect(recent.find(action => action.id === 'remove-history')).toMatchObject({label: '删除播放记录', danger: true})
    expect(recent.at(-1)?.id).toBe('remove-history')
    const playlist = selectTrackActions(input({playlistId: 'custom', favoritesPlaylistId: 'system:favorites'}))
    expect(playlist.find(action => action.id === 'remove-playlist')).toMatchObject({label: '移出歌单', danger: true})
    expect(playlist.at(-1)?.id).toBe('remove-playlist')
    expect(ids(input({playlistId: 'system:favorites', favoritesPlaylistId: 'system:favorites'}))).not.toContain('remove-playlist')
    const queue = selectTrackActions(input({queue: true}))
    expect(queue.find(action => action.id === 'remove-queue')?.label).toBe('移出队列')
  })

  test('扩展命令按稳定 ID 去重分组并排在危险操作之前，撤销后不出现', () => {
    const extensionCommands = [
      {plugin: 'alpha', id: 'export', title: '导出笔记'},
      {plugin: 'alpha', id: 'export', title: '重复命令'},
      {plugin: 'beta', id: 'note', title: '写入笔记'}
    ]
    const actions = selectTrackActions(input({extensionCommands, recent: true}))
    expect(actions.filter(action => action.group === 'extension').map(action => action.id)).toEqual(['extension:alpha:export', 'extension:beta:note'])
    expect(actions.find(action => action.id === 'extension:alpha:export')?.label).toBe('导出笔记')
    expect(actions.findIndex(action => action.group === 'extension')).toBeLessThan(actions.findIndex(action => action.danger))
    expect(selectTrackActions(input({extensionHost: false, extensionCommands})).some(action => action.group === 'extension')).toBe(false)
  })

  test('动作 ID 稳定且危险操作统一置底，selectedTrackAction 用同一选择规则校验', () => {
    const value = input({rowPrimary: 'detail', recent: true, playlistId: 'custom', queue: true, linked: {multipart: true}, downloads: [record()], extensionCommands: [{plugin: 'alpha', id: 'run', title: '运行'}], visibility: {scope: 'season:1:2', hidden: false}})
    const first = selectTrackActions(value)
    const second = selectTrackActions(value)
    expect(second).toEqual(first)
    expect(new Set(first.map(action => action.id)).size).toBe(first.length)
    const dangerIndex = first.findIndex(action => action.danger)
    expect(dangerIndex).toBeGreaterThan(-1)
    expect(first.slice(dangerIndex).every(action => action.danger)).toBe(true)
    expect(selectedTrackAction(value, 'play')?.label).toBe('播放')
    expect(selectedTrackAction({...value, offlineUnavailable: true}, 'download')).toBeUndefined()
  })
})

describe('R39 行主操作与视频入口判定', () => {
  test('按 bvid/cid、分 P 数与已缓存分 P 判定详情或播放，并与大屏点击解析一致', async () => {
    const knownSinglePart = track({id: 'bilibili:BV1test:11', source: {provider: 'bilibili', bvid: 'BV1test', cid: 11, page: 1}, partCount: 1})
    const unknownParts = track({id: 'bilibili:BV1test:0', source: {provider: 'bilibili', bvid: 'BV1test', cid: 0, page: 1}, partCount: undefined, resolveParts: true})
    const zeroCidSingleClaim = track({id: 'bilibili:BV1test:0', source: {provider: 'bilibili', bvid: 'BV1test', cid: 0, page: 1}, partCount: 1, resolveParts: false})
    expect(videoEntryRowPrimary(knownSinglePart, 2)).toBe('play')
    expect(videoEntryRowPrimary(knownSinglePart, 1)).toBe('play')
    expect(videoEntryRowPrimary(track({partCount: 2}), 2)).toBe('detail')
    expect(videoEntryRowPrimary(unknownParts, 1)).toBe('play')
    expect(videoEntryRowPrimary(unknownParts, 2)).toBe('detail')
    expect(videoEntryRowPrimary(unknownParts)).toBeUndefined()
    expect(videoEntryRowPrimary(zeroCidSingleClaim, 1)).toBe('play')
    expect(videoEntryRowPrimary(zeroCidSingleClaim, 2)).toBe('detail')

    const singleDetail = {
      bvid: 'BV1test',
      aid: 1,
      title: '单 P 视频',
      coverUrl: '',
      uploaderName: 'UP 主',
      uploaderId: 1,
      parts: [{cid: 31, page: 1, title: '正片', durationSeconds: 200, coverUrl: ''}]
    }
    const single = await resolveLargeVideoEntry(async () => singleDetail)
    expect(single.kind).toBe('single')
    if (single.kind === 'single') expect(single.track.id).toBe('bilibili:BV1test:31')
    expect(videoEntryRowPrimary(unknownParts, singleDetail.parts.length)).toBe('play')
    const parts = await resolveLargeVideoEntry(async () => ({...singleDetail, parts: [...singleDetail.parts, {...singleDetail.parts[0], cid: 32, page: 2}]}))
    expect(parts.kind).toBe('parts')
    expect(videoEntryRowPrimary(unknownParts, 2)).toBe('detail')
  })
})

test('查看 UP 主只用于有站内主页入口的 B 站歌单条目，离线或来源失效时禁用', () => {
  const uploader = (options: Partial<TrackActionInput>) => selectTrackActions(input({callbacks: {openUploader: () => {}}, ...options})).find(action => action.kind === 'open-uploader')
  const playlist = {playlistId: 'playlist'}
  expect(uploader(playlist)).toMatchObject({group: 'source', label: '查看 UP 主', disabled: false})
  expect(uploader({linked: {multipart: true, expired: false}})?.disabled).toBe(false)
  expect(uploader({...playlist, offline: true})?.disabled).toBe(true)
  expect(uploader({linked: {multipart: false, expired: true}})?.disabled).toBe(true)
  expect(uploader({...playlist, track: track({source: {...track().source, provider: 'local'}})})).toBeUndefined()
  expect(uploader({...playlist, callbacks: {}})).toBeUndefined()
  expect(uploader({})).toBeUndefined()
})
