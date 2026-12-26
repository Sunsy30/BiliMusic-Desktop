// @vitest-environment jsdom
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {cleanup, fireEvent, render, type RenderResult} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {Playlist} from '../src/domain/library'
import type {Track} from '../src/domain/track'
import {trackOccurrence} from '../src/domain/playbackQueue'
import {rememberVideoPages} from '../src/services/videoPages'
import {linkedFolderKey} from '../src/services/linkedFolders'
import {accountQueryKey} from '../src/services/queryKeys'

type VirtualizerRange = {startIndex: number; endIndex: number}
type VirtualizerOptions = {count: number; estimateSize: () => number; getItemKey: (index: number) => string; scrollMargin?: number}
vi.mock('@tanstack/react-virtual', () => ({
  defaultRangeExtractor: (range: VirtualizerRange) => Array.from({length: range.endIndex - range.startIndex + 1}, (_, index) => range.startIndex + index),
  useVirtualizer: (options: VirtualizerOptions) => {
    const count = options.count
    const size = options.estimateSize()
    const margin = options.scrollMargin ?? 0
    const items = Array.from({length: count}, (_, index) => {
      const start = margin + index * size
      return {index, key: options.getItemKey(index), start, end: start + size, size}
    })
    return {
      getVirtualItems: () => items,
      getTotalSize: () => margin + count * size,
      measurementsCache: items,
      range: {startIndex: 0, endIndex: Math.max(0, count - 1)},
      scrollToIndex: () => {},
      measureElement: () => {},
      getVirtualItemForOffset: (offset: number) => items[Math.max(0, Math.min(items.length - 1, Math.floor((offset - margin) / size)))] || undefined,
      shouldAdjustScrollPositionOnItemSizeChange: undefined
    }
  }
}))

const mediaQuery = (media: string): MediaQueryList => ({
  media,
  matches: media === '(prefers-reduced-motion: reduce)',
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false
})
vi.stubGlobal('matchMedia', mediaQuery)
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe(_target: Element): void {}
    disconnect(): void {}
  }
)
vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe(_target: Element): void {}
    disconnect(): void {}
  }
)
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
if (!document.fonts) Object.defineProperty(document, 'fonts', {value: {ready: Promise.resolve(), addEventListener: () => {}, removeEventListener: () => {}}, configurable: true})

const {MediaRow} = await import('../src/shared/Rows')
const {VideoResultRow} = await import('../src/shared/VideoResultRow')
const {Artwork} = await import('../src/shared/Artwork')
const {MiniPlayer} = await import('../src/features/player/MiniPlayer')
const {VisualHostControl} = await import('../src/features/player/VisualHostControl')
const {VisualPlaybackContext, useLiveVisualPlayback} = await import('../src/features/visual/visualPlayback')
const {QueueList} = await import('../src/features/player/QueueList')
const {EntryList} = await import('../src/features/player/EntryList')
const {LinkedFolderView} = await import('../src/features/library/LinkedFolderView')
const {LibraryView} = await import('../src/features/library/LibraryView')
const {VideoPartsList} = await import('../src/features/library/VideoPartsList')
const {TrackRows} = await import('../src/large-screen/Library')
const {usePlayerStore} = await import('../src/features/player/playerStore')
const {newQueue} = await import('../src/domain/playbackQueue')

function makeTrack(overrides: Partial<Track> & {id: string}): Track {
  return {
    title: '测试歌曲',
    artist: '测试歌手',
    durationSeconds: 190,
    liked: false,
    partCount: 1,
    source: {provider: 'bilibili', bvid: 'BV0000000001', cid: 1, page: 1},
    ...overrides
  }
}

const client = new QueryClient({defaultOptions: {queries: {staleTime: Infinity, retry: false, gcTime: Infinity}}})

function resetPlayer(patch: Record<string, unknown> = {}) {
  usePlayerStore.setState({current: null, queue: [], status: 'idle', occurrences: undefined, queueSource: undefined, ...patch})
}

function mount(node: React.ReactNode, container?: HTMLElement): RenderResult {
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>, container ? {container} : undefined)
}

function LiveHostCover() {
  const live = useLiveVisualPlayback()
  return (
    <VisualPlaybackContext.Provider value={live}>
      <VisualHostControl control="cover" callbacks={{}} compact={false} />
    </VisualPlaybackContext.Provider>
  )
}

afterEach(() => {
  cleanup()
  client.clear()
  resetPlayer()
  document.documentElement.removeAttribute('data-extension-theme')
  document.documentElement.removeAttribute('data-theme')
  for (const node of document.querySelectorAll('main.stage-scroll')) node.remove()
})

describe('M1 B1 host DOM markers', () => {
  test('MediaRow marks its row root as track-row and only marks data-current-row when current', () => {
    const track = makeTrack({id: 'media-1'})
    const view = mount(<MediaRow as="article" media={<span />} title={track.title} current onClick={() => {}} />)
    const root = view.container.querySelector('.ui-media-row') as HTMLElement | null
    assert.ok(root !== null)
    assert.ok(root?.getAttribute('data-theme-part') === 'track-row')
    assert.ok(root?.getAttribute('data-current-row') === 'true')
    assert.ok(root?.tagName === 'ARTICLE')
    view.rerender(
      <QueryClientProvider client={client}>
        <MediaRow as="div" media={<span />} title={track.title} onClick={() => {}} />
      </QueryClientProvider>
    )
    const idle = view.container.querySelector('.ui-media-row') as HTMLElement | null
    assert.ok(idle !== null)
    assert.ok(idle?.getAttribute('data-theme-part') === 'track-row')
    assert.equal(idle?.getAttribute('data-current-row'), null)
    assert.ok(idle?.tagName === 'DIV')
  })

  test('MediaRow and VideoResultRow mark data-selected only for selected rows and keep it independent from current', () => {
    const track = makeTrack({id: 'media-selected'})
    const view = mount(<MediaRow as="div" media={<span />} title={track.title} current selected onClick={() => {}} />)
    const selectedCurrent = view.container.querySelector('.ui-media-row') as HTMLElement | null
    assert.ok(selectedCurrent !== null)
    assert.ok(selectedCurrent?.getAttribute('data-selected') === 'true')
    assert.ok(selectedCurrent?.getAttribute('data-current-row') === 'true')
    view.rerender(
      <QueryClientProvider client={client}>
        <MediaRow as="div" media={<span />} title={track.title} current onClick={() => {}} />
      </QueryClientProvider>
    )
    const unselectedCurrent = view.container.querySelector('.ui-media-row') as HTMLElement | null
    assert.equal(unselectedCurrent?.getAttribute('data-selected'), null)
    assert.ok(unselectedCurrent?.getAttribute('data-current-row') === 'true')
    cleanup()

    const video = mount(<VideoResultRow title="测试视频" currentId="video-1" selected coverUrl="" onClick={() => {}} />)
    const selectedRow = video.container.querySelector('.video-result-row') as HTMLElement | null
    assert.ok(selectedRow?.getAttribute('data-selected') === 'true')
    assert.ok(selectedRow?.getAttribute('data-current-row') === 'video-1')
    video.rerender(
      <QueryClientProvider client={client}>
        <VideoResultRow title="测试视频" currentId="video-1" coverUrl="" onClick={() => {}} />
      </QueryClientProvider>
    )
    const plainRow = video.container.querySelector('.video-result-row') as HTMLElement | null
    assert.equal(plainRow?.getAttribute('data-selected'), null)
    assert.ok(plainRow?.getAttribute('data-current-row') === 'video-1')
  })

  test('VideoResultRow marks its row root and keeps the inline cover as a thumbnail artwork', () => {
    const view = mount(<VideoResultRow title="测试视频" currentId="video-1" coverUrl="" onClick={() => {}} />)
    const root = view.container.querySelector('.video-result-row') as HTMLElement | null
    assert.ok(root !== null)
    assert.ok(root?.getAttribute('data-theme-part') === 'track-row')
    assert.ok(root?.getAttribute('data-current-row') === 'video-1')
    const cover = root?.querySelector('.video-result-cover .artwork') as HTMLElement | null
    assert.ok(cover !== null)
    assert.ok(cover?.getAttribute('data-theme-part') === 'cover')
    assert.ok(cover?.getAttribute('data-theme-variant') === 'thumbnail')
    view.rerender(
      <QueryClientProvider client={client}>
        <VideoResultRow title="测试视频" coverUrl="" onClick={() => {}} />
      </QueryClientProvider>
    )
    const idle = view.container.querySelector('.video-result-row') as HTMLElement | null
    assert.equal(idle?.getAttribute('data-current-row'), null)
  })

  test('MiniPlayer and VisualHostControl expose the cover frame wrapper while inner artwork keeps its own variant', () => {
    const track = makeTrack({id: 'cover-1', coverUrl: 'data:image/svg+xml,<svg/>'})
    resetPlayer({current: track, queue: [track], status: 'playing'})
    const mini = mount(<MiniPlayer busy={false} onRestore={() => {}} onFavorite={() => {}} favoritePending={false} onError={() => {}} />)
    const miniFrame = mini.container.querySelector('button.mini-artwork-button') as HTMLElement | null
    assert.ok(miniFrame !== null)
    assert.ok(miniFrame?.getAttribute('data-theme-part') === 'cover-frame')
    assert.equal(miniFrame?.getAttribute('data-theme-variant'), null)
    const miniArtwork = miniFrame?.querySelector('.artwork') as HTMLElement | null
    assert.ok(miniArtwork !== null)
    assert.ok(miniArtwork?.getAttribute('data-theme-part') === 'cover')
    assert.ok(miniArtwork?.getAttribute('data-theme-variant') === 'artwork')
    cleanup()

    const host = mount(<LiveHostCover />)
    const hostFrame = host.container.querySelector('.visual-host-cover') as HTMLElement | null
    assert.ok(hostFrame !== null)
    assert.ok(hostFrame?.getAttribute('data-theme-part') === 'cover-frame')
    assert.equal(hostFrame?.getAttribute('data-theme-variant'), null)
    const hostArtwork = hostFrame?.querySelector('.artwork') as HTMLElement | null
    assert.ok(hostArtwork !== null)
    assert.ok(hostArtwork?.getAttribute('data-theme-part') === 'cover')
    assert.ok(hostArtwork?.getAttribute('data-theme-variant') === 'artwork')
  })

  test('dock cover frame wraps the dock artwork while the inner artwork keeps cover[thumbnail]', () => {
    const view = mount(
      <button type="button" className="dock-track">
        <span className="dock-cover-frame" data-theme-part="cover-frame" data-theme-variant="dock">
          <Artwork variant="thumbnail" src="" className="dock-cover" adaptAspect visualRole="artwork" />
        </span>
        <span className="dock-track-copy">
          <strong>测试歌曲</strong>
          <small>测试歌手</small>
        </span>
      </button>
    )
    const frame = view.container.querySelector('.dock-cover-frame') as HTMLElement | null
    assert.ok(frame !== null)
    assert.ok(frame?.getAttribute('data-theme-part') === 'cover-frame')
    assert.equal(frame?.getAttribute('data-theme-variant'), 'dock')
    const artwork = frame?.querySelector('.artwork') as HTMLElement | null
    assert.ok(artwork !== null)
    assert.ok(artwork?.getAttribute('data-theme-part') === 'cover')
    assert.ok(artwork?.getAttribute('data-theme-variant') === 'thumbnail')
    assert.ok(artwork?.getAttribute('data-theme-variant') !== 'frame')
    assert.ok(frame?.querySelector('.dock-cover') === artwork)
  })

  test('QueueList and EntryList mark track rows and current row roots', () => {
    const first = makeTrack({id: 'part-1', source: {provider: 'bilibili', bvid: 'BV0000000001', cid: 1, page: 1}, resolveParts: true})
    const second = makeTrack({id: 'part-2', source: {provider: 'bilibili', bvid: 'BV0000000001', cid: 2, page: 2}})
    resetPlayer({queue: [first, second], current: first, status: 'paused'})
    const queue = mount(<QueueList open visible sorting={false} locateHost={null} />)
    const heading = queue.container.querySelector('.queue-video-heading') as HTMLElement | null
    assert.ok(heading !== null)
    assert.ok(heading?.getAttribute('data-theme-part') === 'track-row')
    assert.ok(heading?.getAttribute('data-current-row') === null)
    const parts = queue.container.querySelectorAll('.queue-track-row')
    assert.equal(parts.length, 2)
    for (const row of parts) assert.ok(row.getAttribute('data-theme-part') === 'track-row')
    const activePart = queue.container.querySelector('.queue-part-row') as HTMLElement | null
    assert.ok(activePart !== null)
    assert.ok(activePart?.getAttribute('data-current-row') === 'part-1')
    fireEvent.click(queue.getByRole('button', {name: '收起选集'}))
    const collapsed = queue.container.querySelector('.queue-video-heading') as HTMLElement | null
    assert.ok(collapsed?.getAttribute('data-theme-part') === 'track-row')
    assert.ok(collapsed?.getAttribute('data-current-row') === 'part-1')
    fireEvent.click(queue.getByRole('button', {name: /展开选集/}))
    const expandedAgain = queue.container.querySelector('.queue-part-row') as HTMLElement | null
    assert.ok(expandedAgain?.getAttribute('data-current-row') === 'part-1')
    assert.equal(queue.container.querySelector('.queue-video-heading')?.getAttribute('data-current-row'), null)
    cleanup()

    const third = makeTrack({id: 'song-3', source: {provider: 'bilibili', bvid: 'BV0000000003', cid: 3, page: 1}})
    resetPlayer({queue: [first, third], current: third, status: 'paused'})
    const tracks = mount(<QueueList open visible sorting={false} locateHost={null} />)
    const rows = tracks.container.querySelectorAll('.queue-track-row')
    assert.equal(rows.length, 2)
    for (const row of rows) assert.ok(row.getAttribute('data-theme-part') === 'track-row')
    assert.ok(rows[0].getAttribute('data-current-row') === null)
    assert.ok(rows[1].getAttribute('data-current-row') === 'song-3')
    cleanup()

    const entries = [trackOccurrence(first, 'entry-1'), trackOccurrence(second, 'entry-2')]
    const entryQueue = newQueue(entries, 'entry-1', {})
    const entriesView = mount(<EntryList queue={entryQueue} />)
    const entryRows = entriesView.container.querySelectorAll('.entry-queue-row')
    assert.equal(entryRows.length, 2)
    for (const row of entryRows) assert.ok(row.getAttribute('data-theme-part') === 'track-row')
    assert.ok(entryRows[0].getAttribute('data-current-row') === 'entry-1')
    assert.ok(entryRows[1].getAttribute('data-current-row') === null)
  })

  test('LinkedFolderView, LibraryView, TrackRows and VideoPartsList mark row roots and current rows', () => {
    const videos = ['海边来信', '城市漫游'].map((title, index) => ({bvid: `BV000000000${index}`, title, cover: '', duration: 220}))
    client.setQueryData(linkedFolderKey(42), {folderId: 42, name: '通勤电台', refreshedAt: Math.floor(Date.now() / 1000), videos})
    const linkedCurrent = makeTrack({id: 'linked-1', source: {provider: 'bilibili', bvid: videos[0].bvid, cid: 1, page: 1}})
    resetPlayer({current: linkedCurrent, status: 'playing'})
    const linked = mount(<LinkedFolderView playlist={{id: 'linked:42', name: '通勤电台', biliFolderId: 42, trackCount: 2} as Playlist & {biliFolderId: number}} onUnlink={() => {}} />)
    const linkedRows = linked.container.querySelectorAll('.search-result-heading')
    expect(linkedRows.length).toBe(2)
    for (const row of linkedRows) assert.ok(row.getAttribute('data-theme-part') === 'track-row')
    assert.ok(linkedRows[0].getAttribute('data-current-row') === videos[0].bvid)
    assert.ok(linkedRows[1].getAttribute('data-current-row') === null)
    const linkedCover = linkedRows[0].querySelector('.result-cover .artwork') as HTMLElement | null
    assert.ok(linkedCover?.getAttribute('data-theme-variant') === 'thumbnail')
    cleanup()

    const libraryTracks = [makeTrack({id: 'lib-1', title: '一路向北', source: {provider: 'bilibili', bvid: 'BV0000000011', cid: 11, page: 1}}), makeTrack({id: 'lib-2', title: '晴天', source: {provider: 'bilibili', bvid: 'BV0000000012', cid: 12, page: 1}})]
    resetPlayer({current: libraryTracks[0], status: 'playing'})
    const playlist: Playlist = {id: 'local-b1', name: '通勤歌单', description: '', trackCount: 2, isSystem: false}
    client.setQueryData(accountQueryKey('library', 'saved', playlist.id), libraryTracks)
    client.setQueryData(accountQueryKey('list-preferences'), {preferences: [], dates: {}})
    const scroller = document.body.appendChild(document.createElement('main'))
    scroller.className = 'stage-scroll'
    scroller.style.overflowY = 'auto'
    Object.defineProperty(scroller, 'scrollTop', {configurable: true, writable: true, value: 0})
    const library = mount(<LibraryView playlist={playlist} />, scroller)
    const libraryRows = library.container.querySelectorAll('article.library-track')
    expect(libraryRows.length).toBe(2)
    for (const row of libraryRows) assert.ok(row.getAttribute('data-theme-part') === 'track-row')
    assert.ok(libraryRows[0].getAttribute('data-current-row') === 'lib-1')
    assert.ok(libraryRows[1].getAttribute('data-current-row') === null)
    cleanup()

    resetPlayer({current: libraryTracks[1], status: 'playing'})
    const large = mount(<TrackRows tracks={libraryTracks} currentRowId={libraryTracks[0].id} onMore={() => {}} />)
    const largeRows = large.container.querySelectorAll('.large-track')
    expect(largeRows.length).toBe(2)
    for (const row of largeRows) assert.ok(row.getAttribute('data-theme-part') === 'track-row')
    assert.ok(largeRows[0].getAttribute('data-current-row') === 'lib-1')
    assert.ok(largeRows[1].getAttribute('data-current-row') === null)
    cleanup()

    const parts = [makeTrack({id: 'video-part-1', title: 'P1', partCount: 2, source: {provider: 'bilibili', bvid: 'BV0000000021', cid: 21, page: 1}}), makeTrack({id: 'video-part-2', title: 'P2', partCount: 2, source: {provider: 'bilibili', bvid: 'BV0000000021', cid: 22, page: 2}})]
    resetPlayer({current: parts[1], status: 'playing'})
    const partList = mount(<VideoPartsList tracks={parts} />)
    const partRows = partList.container.querySelectorAll('.video-part-row')
    assert.equal(partRows.length, 2)
    for (const row of partRows) assert.ok(row.getAttribute('data-theme-part') === 'track-row')
    assert.ok(partRows[0].getAttribute('data-current-row') === null)
    assert.ok(partRows[1].getAttribute('data-current-row') === 'video-part-2')
  })

  test('linked parts have a single current row, keep group location and separate mixed from selected', () => {
    const bvid = 'BV0000000042'
    const video = {bvid, title: '分集', cover: '', duration: 220}
    const parts = [1, 2].map(page => ({title: '分集' + page, page, cid: page, durationSeconds: 110, coverUrl: ''}))
    rememberVideoPages(bvid, parts)
    client.setQueryData(linkedFolderKey(42), {folderId: 42, name: '通勤电台', refreshedAt: Math.floor(Date.now() / 1000), videos: [video]})
    client.setQueryData(accountQueryKey('collection-parts', bvid), {...video, parts})
    const id = 'bilibili:' + bvid + ':2'
    resetPlayer({current: makeTrack({id, source: {provider: 'bilibili', bvid, cid: 2, page: 2}}), status: 'paused'})
    const {container} = mount(<LinkedFolderView playlist={{id: 'linked:42', name: '通勤电台', biliFolderId: 42, trackCount: 1} as Playlist & {biliFolderId: number}} onUnlink={() => {}} />)
    const current = () => Array.from(container.querySelectorAll('[data-theme-part="track-row"][data-current-row]'), el => el.getAttribute('data-current-row'))
    expect(current()).toEqual([id])
    expect(container.querySelector('[data-locate-group="' + bvid + '"] [data-current-row]')?.getAttribute('data-current-row')).toBe(id)
    fireEvent.click(container.querySelector('.result-main')!)
    expect(current()).toEqual([bvid])
    fireEvent.click(container.querySelector('.result-main')!)
    expect(current()).toEqual([id])
    fireEvent.click(container.querySelector('[data-focus="linked-multiselect"]')!)
    if (!container.querySelector('.multipart-selection-part')) fireEvent.click(container.querySelector('.multipart-disclosure')!)
    expect(current()).toEqual([bvid])
    const checks = container.querySelectorAll('.multipart-selection-part input')
    fireEvent.click(checks[0])
    const heading = container.querySelector('.search-result-heading')!
    expect(heading.querySelector('input')?.getAttribute('aria-checked')).toBe('mixed')
    expect(heading.hasAttribute('data-selected')).toBe(false)
    expect(container.querySelectorAll('.multipart-selection-part[data-theme-part="track-row"][data-selected="true"]').length).toBe(1)
    fireEvent.click(checks[1])
    expect(heading.getAttribute('data-selected')).toBe('true')
  })

  test('multi-select rows expose data-selected only for selected rows while current survives paused playback', () => {
    const videos = ['海边来信', '城市漫游'].map((title, index) => ({bvid: `BV000000000${index}`, title, cover: '', duration: 220}))
    client.setQueryData(linkedFolderKey(42), {folderId: 42, name: '通勤电台', refreshedAt: Math.floor(Date.now() / 1000), videos})
    const linkedCurrent = makeTrack({id: 'linked-1', source: {provider: 'bilibili', bvid: videos[0].bvid, cid: 1, page: 1}})
    resetPlayer({current: linkedCurrent, status: 'paused'})
    const linked = mount(<LinkedFolderView playlist={{id: 'linked:42', name: '通勤电台', biliFolderId: 42, trackCount: 2} as Playlist & {biliFolderId: number}} onUnlink={() => {}} />)
    fireEvent.click(linked.getByRole('button', {name: '多选'}))
    let linkedRows = linked.container.querySelectorAll('.search-result-heading')
    expect(linkedRows.length).toBe(2)
    assert.equal(linkedRows[0].getAttribute('data-selected'), null)
    assert.equal(linkedRows[1].getAttribute('data-selected'), null)
    assert.ok(linkedRows[0].getAttribute('data-current-row') === videos[0].bvid)
    fireEvent.click(linked.getByRole('button', {name: `选择视频 ${videos[0].title}`}))
    linkedRows = linked.container.querySelectorAll('.search-result-heading')
    assert.equal(linkedRows[0].getAttribute('data-selected'), 'true')
    assert.equal(linkedRows[1].getAttribute('data-selected'), null)
    assert.ok(linkedRows[0].getAttribute('data-current-row') === videos[0].bvid)
    cleanup()

    const libraryTracks = [makeTrack({id: 'lib-1', title: '一路向北', source: {provider: 'bilibili', bvid: 'BV0000000011', cid: 11, page: 1}}), makeTrack({id: 'lib-2', title: '晴天', source: {provider: 'bilibili', bvid: 'BV0000000012', cid: 12, page: 1}})]
    resetPlayer({current: libraryTracks[0], status: 'paused'})
    const playlist: Playlist = {id: 'local-b1-select', name: '通勤歌单', description: '', trackCount: 2, isSystem: false}
    client.setQueryData(accountQueryKey('library', 'saved', playlist.id), libraryTracks)
    client.setQueryData(accountQueryKey('list-preferences'), {preferences: [], dates: {}})
    const scroller = document.body.appendChild(document.createElement('main'))
    scroller.className = 'stage-scroll'
    scroller.style.overflowY = 'auto'
    Object.defineProperty(scroller, 'scrollTop', {configurable: true, writable: true, value: 0})
    const library = mount(<LibraryView playlist={playlist} />, scroller)
    fireEvent.click(library.getByRole('button', {name: '多选'}))
    let libraryRows = library.container.querySelectorAll('article.library-track')
    expect(libraryRows.length).toBe(2)
    assert.equal(libraryRows[0].getAttribute('data-selected'), null)
    assert.equal(libraryRows[1].getAttribute('data-selected'), null)
    assert.ok(libraryRows[0].getAttribute('data-current-row') === 'lib-1')
    fireEvent.click(library.getByRole('button', {name: '选择 一路向北'}))
    libraryRows = library.container.querySelectorAll('article.library-track')
    assert.equal(libraryRows[0].getAttribute('data-selected'), 'true')
    assert.equal(libraryRows[1].getAttribute('data-selected'), null)
    assert.ok(libraryRows[0].getAttribute('data-current-row') === 'lib-1')
    cleanup()

    resetPlayer({current: libraryTracks[0], status: 'paused'})
    const selectedIds = new Set(['lib-2'])
    const large = mount(<TrackRows tracks={libraryTracks} currentRowId={libraryTracks[0].id} selection={{ids: selectedIds, toggle: () => {}}} onMore={() => {}} />)
    const largeRows = large.container.querySelectorAll('.large-track')
    expect(largeRows.length).toBe(2)
    assert.equal(largeRows[0].getAttribute('data-selected'), null)
    assert.ok(largeRows[1].getAttribute('data-selected') === 'true')
    assert.ok(largeRows[0].getAttribute('data-current-row') === 'lib-1')
    cleanup()

    const parts = [makeTrack({id: 'video-part-1', title: 'P1', partCount: 2, source: {provider: 'bilibili', bvid: 'BV0000000021', cid: 21, page: 1}}), makeTrack({id: 'video-part-2', title: 'P2', partCount: 2, source: {provider: 'bilibili', bvid: 'BV0000000021', cid: 22, page: 2}})]
    resetPlayer({current: parts[1], status: 'paused'})
    const partList = mount(<VideoPartsList tracks={parts} />)
    fireEvent.click(partList.getByRole('button', {name: '多选'}))
    let partRows = partList.container.querySelectorAll('.video-part-row')
    assert.equal(partRows[0].getAttribute('data-selected'), null)
    assert.equal(partRows[1].getAttribute('data-selected'), null)
    assert.ok(partRows[1].getAttribute('data-current-row') === 'video-part-2')
    fireEvent.click(partList.getByRole('button', {name: '选择 P1'}))
    partRows = partList.container.querySelectorAll('.video-part-row')
    assert.equal(partRows[0].getAttribute('data-selected'), 'true')
    assert.equal(partRows[1].getAttribute('data-selected'), null)
    assert.ok(partRows[1].getAttribute('data-current-row') === 'video-part-2')
  })

  test('source-only covers keep the cover-frame wrapper, remove cover[frame] and separate host dividers from theme borders', async () => {
    const app = await readFile(join(process.cwd(), 'src/app/App.tsx'), 'utf8')
    const hero = app.indexOf('<button className="hero-cover-button"')
    expect(hero).toBeGreaterThan(-1)
    const heroSnippet = app.slice(hero, app.indexOf('</button>', hero))
    expect(heroSnippet).toContain('data-theme-part="cover-frame"')
    expect(heroSnippet).not.toContain('data-theme-variant="frame"')
    expect(heroSnippet).toContain('<Artwork ')
    const head = app.indexOf('className="track-row table-head"')
    expect(head).toBeGreaterThan(-1)
    expect(app.slice(head - 80, head + 120)).not.toContain('data-theme-part')
    const row = app.indexOf('className="track-row playing-row"')
    expect(row).toBeGreaterThan(-1)
    expect(app.slice(row - 120, row + 220)).toContain('data-theme-part="track-row"')

    const player = await readFile(join(process.cwd(), 'src/large-screen/Player.tsx'), 'utf8')
    expect(player).toContain('<span className="large-player-cover" data-theme-part="cover-frame">')
    expect(player).toContain('<Artwork adaptAspect variant="progressive" className="large-player-cover-artwork"')

    const preview = await readFile(join(process.cwd(), 'src/features/settings/CompositionPreview.tsx'), 'utf8')
    expect(preview).toContain('<span className="large-player-cover" data-theme-part="cover-frame">')
    expect(preview).toContain('<Artwork className="large-player-cover-artwork" src={coverUrl} adaptAspect variant="progressive" />')
    expect(preview).toContain('<span className="dock-cover-frame" data-theme-part="cover-frame" data-theme-variant="dock">')
    expect(preview).toContain('<Artwork variant="thumbnail" src={current?.coverUrl} className="dock-cover" adaptAspect />')

    const dockFrameCount = app.match(/<span className="dock-cover-frame" data-theme-part="cover-frame" data-theme-variant="dock">/g)?.length ?? 0
    expect(dockFrameCount).toBe(2)
    const dockArtworkCount = app.match(/<Artwork variant="thumbnail" src=\{current\?\.coverUrl\} className="dock-cover" adaptAspect visualRole="artwork"/g)?.length ?? 0
    expect(dockArtworkCount).toBe(2)
    const artworkCss = await readFile(join(process.cwd(), 'src/styles/components/artwork.css'), 'utf8')
    expect(artworkCss).toContain('.app-shell .dock-track .dock-cover-frame { display:block;width:45px;height:45px;flex:0 0 45px;margin:0 7.5px;overflow:hidden;border-radius:8px;background:transparent; }')
    expect(artworkCss).toContain('.app-shell .dock-track .dock-cover-frame > .dock-cover { display:flex;align-items:center;justify-content:center;width:100%;height:100%;background:transparent;border-radius:0; }')
    expect(artworkCss).toContain('.app-shell .dock-track .dock-cover-frame > .dock-cover img { width:100%;height:100%;max-width:100%;max-height:100%;border-radius:0;object-fit:contain; }')
    expect(artworkCss).toContain('.app-shell .dock-track .dock-cover-frame:has([data-artwork-wide])')
    expect(artworkCss).toContain(':root[data-platform="desktop"] .app-shell .dock-track .dock-cover-frame { width:36px;height:36px;flex-basis:36px;margin:0 2px; }')
    expect(artworkCss).not.toContain('.dock-cover[data-artwork-wide]')
    const immersiveCss = await readFile(join(process.cwd(), 'src/styles/immersive.css'), 'utf8')
    expect(immersiveCss).toContain('.dock-track > :is(.dock-cover-frame, .dock-track-copy)')

    const visual = await readFile(join(process.cwd(), 'src/features/visual/VisualLayoutView.tsx'), 'utf8')
    expect(visual).toContain('<span className="visual-cover-display-art" data-theme-part="cover-frame">')
    expect(visual).toContain('<Artwork src={current?.coverUrl} variant="progressive" />')

    const mini = await readFile(join(process.cwd(), 'src/features/player/MiniPlayer.tsx'), 'utf8')
    expect(mini).toContain('className="mini-artwork-button" data-theme-part="cover-frame"')
    const host = await readFile(join(process.cwd(), 'src/features/player/VisualHostControl.tsx'), 'utf8')
    expect(host).toContain('className="visual-host-cover" data-theme-part="cover-frame"')
    const lyrics = await readFile(join(process.cwd(), 'src/features/lyrics/LyricsView.tsx'), 'utf8')
    expect(lyrics).toContain("data-theme-part={mediaMode === 'cover' ? 'cover-frame' : undefined}")
    expect(lyrics.match(/cover-frame/g)?.length).toBe(1)
    for (const file of ['src/app/App.tsx', 'src/features/player/VisualHostControl.tsx', 'src/features/player/MiniPlayer.tsx', 'src/large-screen/Player.tsx', 'src/features/visual/VisualLayoutView.tsx', 'src/features/settings/CompositionPreview.tsx', 'src/features/lyrics/LyricsView.tsx']) {
      const source = await readFile(join(process.cwd(), file), 'utf8')
      expect(source, file).not.toContain('data-theme-variant="frame"')
      expect(source, file).not.toMatch(/data-theme-part="cover"\s+data-theme-variant="frame"/)
    }

    const largeCss = await readFile(join(process.cwd(), 'src/large-screen/large-screen.css'), 'utf8')
    expect(largeCss).toContain('.large-player-cover > .artwork')
    expect(largeCss).toContain('.visual-cover-display-art > .artwork')
    expect(largeCss).toContain('.large-media-frame>.large-player-cover > .artwork')
    expect(largeCss).toContain('.large-player-cover { display:grid;')
    expect(largeCss).toContain('overflow:hidden')
    const visualCss = await readFile(join(process.cwd(), 'src/styles/visual-composition.css'), 'utf8')
    expect(visualCss).toContain('.visual-cover-display-art > .artwork')
    const layoutRules = await readFile(join(process.cwd(), 'src/features/visual/layoutPartRules.ts'), 'utf8')
    expect(layoutRules).toContain("'art': '.visual-cover-display-art'")
    const globalCss = await readFile(join(process.cwd(), 'src/styles/global.css'), 'utf8')
    expect(globalCss).toContain('.lyrics-cover{width:min(31vw,390px);aspect-ratio:1;overflow:hidden;border-radius:var(--radius-sheet)')
    expect(globalCss).toContain('.track-row:not(.table-head)::before')
    expect(globalCss).toContain('.library-track::before')
    expect(globalCss).toContain('.queue-list .queue-entry::before')
    expect(globalCss).not.toMatch(/\.library-track\s*\{[^}]*border-bottom\s*:/)
    expect(globalCss).not.toMatch(/\.track-row\s*\{[^}]*border-bottom\s*:/)
    const libraryCss = await readFile(join(process.cwd(), 'src/styles/components/library.css'), 'utf8')
    expect(libraryCss).toContain('.video-part-row::before')
    expect(libraryCss).not.toMatch(/\.video-parts-list \.video-part-row\s*\{[^}]*border-bottom\s*:/)
    const largeLibraryCss = await readFile(join(process.cwd(), 'src/large-screen/large-screen.css'), 'utf8')
    expect(largeLibraryCss).toContain('.large-track { position:relative;')
    expect(largeLibraryCss).toContain('.large-track::before')
    expect(largeLibraryCss).not.toMatch(/\.large-track\s*\{[^}]*border-bottom\s*:/)
    const collectionsCss = await readFile(join(process.cwd(), 'src/styles/collections.css'), 'utf8')
    expect(collectionsCss).not.toContain('.collection-detail .video-part-row:is(.playing-row[data-current-row],:has(+ .playing-row[data-current-row]))::before')
    expect(collectionsCss).not.toContain(':root[data-layout="mobile"] .library-grid .playing-row[data-current-row]::before')
    expect(collectionsCss).toContain('.parts-list .playing-row[data-current-row] .video-part-play { border-top-color:transparent;border-radius:inherit; }')
    expect(collectionsCss).not.toMatch(/\.collection-detail \.video-part-row\s*\{[^}]*border-bottom\s*:/)
    expect(collectionsCss).not.toMatch(/:root\[data-layout="mobile"\] \.library-grid \.library-track\s*\{[^}]*border-bottom\s*:/)
    expect(collectionsCss).toContain(':root[data-layout="mobile"] .linked-folder .result-card::before { content:none; }')
    const mobileCss = await readFile(join(process.cwd(), 'src/styles/mobile.css'), 'utf8')
    expect(mobileCss).toContain('.queue-drawer.queue-sheet .queue-entry::before')
    expect(mobileCss).toContain(':root[data-layout="mobile"] .result-card::before')
    expect(mobileCss).not.toMatch(/:root\[data-layout="mobile"\] \.result-card\s*\{[^}]*border-bottom\s*:/)
    const queueCss = await readFile(join(process.cwd(), 'src/styles/queue.css'), 'utf8')
    expect(queueCss).toContain('.queue-tree .queue-entry::before { content: none; }')
    expect(queueCss).toContain(':root[data-layout="mobile"] .queue-drawer.queue-sheet .queue-tree .queue-entry::before { content: none; }')
    const materialCss = await readFile(join(process.cwd(), 'src/styles/theme-material.css'), 'utf8')
    const offBlocks = [...materialCss.matchAll(/:root\[(?:data-layout="mobile"\]\[)?data-list-divider="off"][^{]*\{[^}]*\}/g)].map(match => match[0])
    expect(offBlocks.length).toBeGreaterThanOrEqual(2)
    for (const block of offBlocks) {
      if (block.includes('border-top-color') || block.includes('border-bottom-color') || block.includes('border-color')) {
        for (const rowClass of ['.track-row', '.library-track', '.video-part-row', '.large-track', '.queue-entry', '.result-card']) expect(block, block).not.toContain(rowClass)
      }
    }
    const dividerOff = offBlocks.find(block => block.includes('display: none')) ?? ''
    expect(dividerOff).toContain('.track-row:not(.table-head)')
    expect(dividerOff).toContain('.library-track')
    expect(dividerOff).toContain('.video-part-row')
    expect(dividerOff).toContain('.large-track')
    expect(dividerOff).toContain('.queue-list .queue-entry')
    expect(dividerOff).toContain('.result-card::before')
    const materialRoles = await readFile(join(process.cwd(), 'src/styles/material-roles.css'), 'utf8')
    expect(materialRoles).toContain("[data-material-role='row'][data-current-row]")
  })
})
