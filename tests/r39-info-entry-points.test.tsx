// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {cleanup, fireEvent, render, screen} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {ReactNode} from 'react'

vi.mock('../src/shared/icons', () => ({
  FileText: () => null,
  Search: () => null,
  Copy: () => null,
  ChevronDown: () => null
}))
vi.mock('../src/shared/Artwork', () => ({Artwork: () => null}))
vi.mock('../src/shared/PublishedDate', () => ({PublishedDate: () => null}))
vi.mock('../src/shared/VideoAccessBadge', () => ({VideoAccessBadge: () => null}))
vi.mock('../src/features/collections/CollectionBookmark', () => ({CollectionBookmark: () => null}))
vi.mock('../src/features/library/VideoPartsList', () => ({VideoPartsList: () => null}))
vi.mock('../src/shared/MobilePage', async () => {
  const {createElement} = await import('react')
  return {MobilePage: ({title, children}: {title: string; children: ReactNode}) => createElement('main', {'aria-label': title}, children)}
})
vi.mock('../src/shared/CollectionDialog', async () => {
  const {createElement} = await import('react')
  return {
    CollectionDialog: ({title, children, onClose}: {title: string; children: ReactNode; onClose: () => void}) => createElement('div', {role: 'dialog', 'aria-label': title}, createElement('button', {type: 'button', onClick: onClose}, '关闭'), children)
  }
})
vi.mock('../src/features/video/VideoDescription', async () => {
  const {createElement} = await import('react')
  return {
    videoDescriptionBvid: ({bvid}: {bvid: string}) => (bvid ? `BV${bvid.slice(2)}` : undefined),
    VideoDescriptionBody: ({bvid, title}: {bvid: string; title: string}) => createElement('div', {'data-testid': 'description-body'}, `${bvid}:${title}`)
  }
})

const {MobilePartsContent} = await import('../src/features/library/MobilePartsContent')

afterEach(() => cleanup())

describe('R39 信息入口迁移可达', () => {
  test('视频详情提供视频简介入口并打开真实简介内容', () => {
    render(
      <MobilePartsContent
        detail={{
          bvid: 'BV1test',
          aid: 1,
          title: '视频标题',
          coverUrl: '',
          uploaderName: 'UP 主',
          uploaderId: 1,
          parts: [{cid: 11, page: 1, title: '正片', durationSeconds: 200, coverUrl: ''}]
        }}
        onBack={() => {}}
      />
    )
    expect(screen.getByRole('main', {name: '视频详情'})).toBeTruthy()
    fireEvent.click(screen.getByRole('button', {name: /查看视频简介/}))
    const dialog = screen.getByRole('dialog', {name: '视频简介'})
    expect(dialog.textContent).toContain('BV1test:视频标题')
  })

  test('歌曲信息承载自动匹配，片头片尾在普通与大屏播放设置，简介在视频详情', () => {
    const metadata = readFileSync('src/features/library/MetadataDialog.tsx', 'utf8')
    const normalActions = readFileSync('src/features/library/TrackActions.tsx', 'utf8')
    const largeActions = readFileSync('src/large-screen/TrackActions.tsx', 'utf8')
    const lyrics = readFileSync('src/features/lyrics/LyricsView.tsx', 'utf8')
    const largePlayer = readFileSync('src/large-screen/Player.tsx', 'utf8')
    const mobileParts = readFileSync('src/features/library/MobilePartsContent.tsx', 'utf8')
    const collection = readFileSync('src/features/collections/CollectionDetail.tsx', 'utf8')
    const largeLibrary = readFileSync('src/large-screen/Library.tsx', 'utf8')
    const linkedFolder = readFileSync('src/features/library/LinkedFolderView.tsx', 'utf8')
    expect(metadata).toContain('自动匹配')
    expect(metadata).toContain('autoMatchDisabled')
    expect(metadata).toContain('autoMatching || autoMatchDisabled')
    expect(metadata).toContain('onAutoMatch &&')
    expect(normalActions).toContain('onAutoMatch={')
    expect(normalActions).toContain('autoMatchDisabled={offlineUnavailable(editing, offlineState) || Boolean(editing.sourceExpired)}')
    expect(normalActions).not.toContain('TrackTrimDialog')
    expect(normalActions).not.toContain('查看简介')
    expect(normalActions).not.toContain('跳过片头片尾')
    expect(normalActions).not.toContain('自动匹配')
    expect(largeActions).toContain('onAutoMatch={')
    expect(largeActions).toContain('autoMatchDisabled={offlineUnavailable(editor.track, offlineState) || Boolean(editor.track.sourceExpired)}')
    expect(largeActions).not.toContain('查看简介')
    expect(largeActions).not.toContain('跳过片头片尾')
    expect(largeActions).not.toContain('自动匹配')
    expect(lyrics).toContain('TrackTrimEntry')
    expect(lyrics).toContain('setTrimOpen(true)')
    expect(lyrics).toContain('onAutoMatch={')
    expect(lyrics).toContain('autoMatchDisabled={offline || Boolean(activeEditor.track.sourceExpired)}')
    expect(largePlayer).toContain('TrackTrimEntry')
    expect(largePlayer).toContain('setTrimOpen(true)')
    expect(largePlayer).toContain('TrackTrimDialog')
    expect(mobileParts).toContain('VideoDescriptionBody')
    expect(mobileParts).toContain('查看视频简介')
    expect(mobileParts).toContain('descriptionOpen && descriptionBvid')
    expect(collection).toContain('VideoDescriptionBody')
    expect(collection).toContain('!reference ? videoDescriptionBvid')
    expect(collection).toContain('查看视频简介')
    expect(collection).toContain('setDescription({bvid: descriptionBvid')
    expect(collection).toContain('setDescription({bvid: openedBvid')
    expect(collection).toContain('description &&')
    expect(largeLibrary).toContain('VideoDescriptionBody')
    expect(largeLibrary).toContain('!season ? videoDescriptionBvid')
    expect(largeLibrary).toContain('视频简介')
    expect(largeLibrary).toContain('descriptionOpen && descriptionBvid')
    expect(linkedFolder).toContain("rowPrimary: multiple ? ('detail' as const) : ('play' as const)")
    expect(linkedFolder).toContain('const openOrPlay = multiple ? onOpen : playbackClick(play)')
  })

  test('行点击不播放的下载与当前播放栏保留播放，大屏详情行与关联视频按实际分 P 判定', () => {
    const app = readFileSync('src/app/App.tsx', 'utf8')
    const downloads = readFileSync('src/features/downloads/DownloadsView.tsx', 'utf8')
    const largeLibrary = readFileSync('src/large-screen/Library.tsx', 'utf8')
    const largeScreenApp = readFileSync('src/large-screen/LargeScreenApp.tsx', 'utf8')
    expect(app).toContain("showTrackMenu(event, current, undefined, undefined, {rowPrimary: 'none'})")
    expect(downloads).toContain("rowPrimary: 'none' as const")
    expect(largeLibrary).toContain('videoEntryRowPrimary(track, knownParts?.length)')
    expect(largeLibrary).toContain("rowPrimary: TrackActionRowPrimary | undefined = linked && !offline.offline ? videoEntryRowPrimary(track, knownParts?.length) : 'play'")
    expect(largeScreenApp).toContain('onMore={(track, replaceVideo, linked, rowPrimary) => setMenu({track, replaceVideo, linked, rowPrimary,')
  })
})
