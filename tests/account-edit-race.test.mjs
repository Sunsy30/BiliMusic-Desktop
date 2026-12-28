import assert from 'node:assert/strict'
import test from 'node:test'
import {readFile} from 'node:fs/promises'
import {build, transform} from 'esbuild'
const modelBundle = await build({entryPoints: ['src/features/library/trackActionModel.ts'], bundle: true, write: false, format: 'cjs', platform: 'node'})
const modelModule = {exports: {}}
new Function('exports', 'module', modelBundle.outputFiles[0].text)(modelModule.exports, modelModule)
const {createDownloadRemovalSnapshot, downloadRemovalSnapshotCurrent, selectTrackActions, selectedTrackAction} = modelModule.exports
const original = await readFile('src/features/library/TrackActions.tsx', 'utf8')
const states = [],
  effects = []
let playlistId,
  index = 0,
  resolveSave
const track = {id: 'bilibili:BV1oldAccount:42', source: {provider: 'bilibili', bvid: 'BV1oldAccount', cid: 42, page: 1}, title: '旧账号歌曲'}
const menu = {
  track,
  get playlistId() {
    return playlistId
  },
  x: 0,
  y: 0
}
const scope = {
  useState(initial) {
    const slot = index++
    states[slot] = initial
    return [
      states[slot],
      value => {
        states[slot] = typeof value === 'function' ? value(states[slot]) : value
      }
    ]
  },
  useRef(initial) {
    return {current: initial}
  },
  useEffect(fn) {
    effects.push(fn)
  },
  useLayoutEffect(fn) {
    effects.push(fn)
  },
  useOverlayDismiss() {},
  useVisibilityRules() {
    return []
  },
  useContentVisibility: {getState: () => ({rules: []})},
  saveVisibility: async () => {},
  trackHidden: () => false,
  visibilityChange: () => ({}),
  useOfflinePlayback: Object.assign(() => ({offline: false, library: null}), {getState: () => ({offline: false, library: null})}),
  offlineUnavailable() {
    return false
  },
  useTrackUploader: (_, {onOpen}) => ({openUploader: onOpen, pending: false}),
  useTrackAutoMatch: () => ({matching: new Set(), notice: undefined, dismiss() {}, run: async () => {}}),
  useMemo: factory => factory(),
  useQuery: () => ({data: [], error: null}),
  accountQueryKey: (...args) => ['account', ...args],
  useQueryClient() {
    return {invalidateQueries: async () => {}, getQueryData: () => undefined}
  },
  useDesktopExtensions: Object.assign(selector => selector({extensions: []}), {getState: () => ({extensions: []})}),
  useDownloadBatch: Object.assign(selector => selector({queued: [], active: null, busy: false}), {getState: () => ({queued: [], active: null, busy: false})}),
  visibleDownloadQueue: records => records,
  cancelDownload: async () => {},
  removeQueuedTrack: () => {},
  hasExtensionHost: false,
  executeExtension: async () => {},
  listDownloads: async () => [],
  removeDownloads: async () => ({failed: []}),
  createDownloadRemovalSnapshot,
  downloadRemovalSnapshotCurrent,
  selectTrackActions,
  selectedTrackAction,
  videoDescriptionBvid: () => track.source.bvid,
  FAVORITES_PLAYLIST_ID: 'system:favorites',
  useTrackActions: Object.assign(() => ({menu, adding: null}), {setState() {}, getState: () => ({menu, adding: null})}),
  saveLibraryTrack() {
    return new Promise(resolve => {
      resolveSave = resolve
    })
  },
  createPortal: value => value,
  usePlayerStore: {getState: () => ({})},
  React: {createElement: (type, props, ...children) => ({type, props: props || {}, children}), Fragment: 'fragment'},
  accountEpoch: () => 0,
  window: new EventTarget(),
  document: new EventTarget()
}
const icons = ['Captions', 'Download', 'Eye', 'EyeOff', 'FolderPlus', 'Heart', 'ListMusic', 'ListVideo', 'LoaderCircle', 'MoreHorizontal', 'Pencil', 'Play', 'Puzzle', 'RefreshCw', 'RotateCw', 'Sparkles', 'Trash2', 'UserRound', 'X']
const components = ['PanelTransition', 'ContributionIcon', 'DownloadDialogHost', 'MetadataDialog', 'PlaylistPicker', 'ExtensionCommands', 'TrackTrimDialog']
for (const key of [...icons, ...components]) scope[key] = key
scope.document.body = {}
scope.commandErrorMessage = String
const source =
  original
    .replace(/^import .*$/gm, '')
    .replace(/^export \{.*$/gm, '')
    .replace(/export /g, '') + '\nreturn TrackActionsHost;'
const js = (await transform(source, {loader: 'tsx', jsx: 'transform'})).code
const component = new Function(...Object.keys(scope), js)(...Object.values(scope))
function nodes(v) {
  if (!v || typeof v !== 'object') {
    return []
  }
  if (Array.isArray(v)) {
    return v.flatMap(nodes)
  }
  return [v, ...(v.children || []).flatMap(nodes)]
}
test('a late song edit cannot open after the account changes', async () => {
  const tree = component()
  for (const effect of effects) effect()
  const edit = nodes(tree).find(n => n.type === 'button' && n.children.includes('编辑歌曲信息'))
  assert(edit)
  edit.props.onClick()
  scope.window.dispatchEvent(new Event('bilimusic-account-changing'))
  assert.equal(states[0], null)
  resolveSave(track)
  await new Promise(setImmediate)
  assert.equal(states[0], null)
})

test('track menus keep video actions outside playlists and only offer removal for custom playlists', () => {
  const labels = id => {
    playlistId = id
    index = 0
    return nodes(component({onOpenUploader() {}}))
      .filter(node => node.props?.role === 'menuitem')
      .flatMap(node => node.children.filter(child => typeof child === 'string'))
  }
  const base = labels()
  assert.ok(base.includes('下一首播放'))
  assert.ok(base.includes('收藏到歌单…'))
  assert.ok(base.includes('下载歌曲'))
  assert.ok(base.includes('编辑歌曲信息'))
  assert.ok(!base.includes('播放'))
  assert.ok(!base.includes('查看简介'))
  assert.ok(!base.includes('查看 UP 主'))
  for (const id of ['system:favorites', 'custom']) {
    const items = labels(id)
    assert.ok(items.includes('下一首播放'))
    assert.ok(items.includes('查看 UP 主'))
    assert.equal(items.includes('移出歌单'), id === 'custom')
    assert.ok(!items.some(label => ['播放', '查看简介', '取消喜欢'].includes(label)))
  }
})
