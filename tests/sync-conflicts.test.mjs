import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
const {outputFiles} = await build({
  entryPoints: ['src/features/sync/SyncConflicts.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  external: ['react/jsx-runtime'],
  plugins: [
    {
      name: 'boundary',
      setup(b) {
        b.onResolve({filter: /^(react|@tauri-apps\/api\/core)$|services\/desktopApi$|shared\/icons$/}, a => ({path: a.path, namespace: 'mock'}))
        b.onLoad({filter: /.*/, namespace: 'mock'}, ({path}) => ({
          contents:
            path === 'react'
              ? `export const useState=v=>globalThis.conflictTest.state(v);export const useEffect=(f,d)=>globalThis.conflictTest.effect(f,d);`
              : path.endsWith('/icons')
                ? `export const Check=()=>null`
                : path.includes('desktopApi')
                  ? `export const commandErrorMessage=e=>e.message`
                  : `export const invoke=()=>globalThis.conflictTest.invoke()`
        }))
      }
    }
  ]
})
const {outputFiles: labelFiles} = await build({
  entryPoints: ['src/features/sync/syncConflictLabels.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node'
})
const labelModule = {exports: {}}
new Function('require', 'module', 'exports', labelFiles[0].text)(createRequire(import.meta.url), labelModule, labelModule.exports)
function elements(n, p) {
  if (!n || typeof n !== 'object') {
    return []
  }
  if (Array.isArray(n)) {
    return n.flatMap(c => elements(c, p))
  }
  return [...(p(n) ? [n] : []), ...elements(n.props?.children, p)]
}
function setup() {
  let index = 0
  const states = [],
    effects = [],
    pending = [],
    calls = []
  let token = 'a'.repeat(64)
  let conflicts = [
    {key: 'playlist:x', field: 'name'},
    {key: 'collection:up:1', field: 'creatorNote'}
  ]
  const cells = [{type: 'value', value: '本机值'}, {type: 'value', value: '云端值'}, {type: 'missing'}]
  const options = Object.fromEntries(conflicts.map(c => [JSON.stringify([c.key, c.field]), cells.map((cell, i) => ({cell, label: i === 0 ? '本机' : `云端 ${i}`}))]))
  globalThis.conflictTest = {
    state(initial) {
      const i = index++
      if (!(i in states)) {
        states[i] = initial
      }
      return [states[i], v => (states[i] = typeof v === 'function' ? v(states[i]) : v)]
    },
    effect(fn, deps) {
      const i = index++
      if (!effects[i] || effects[i].deps.some((v, j) => v !== deps[j])) {
        effects[i]?.cleanup?.()
        effects[i] = {deps}
        pending.push(() => (effects[i].cleanup = fn()))
      }
    },
    invoke: async () => ({token, options})
  }
  const module = {exports: {}}
  new Function('require', 'module', 'exports', outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  const render = () => {
    index = 0
    const tree = module.exports.SyncConflicts({conflicts, busy: false, onMerge: v => calls.push(JSON.parse(v))})
    pending.splice(0).forEach(f => f())
    return tree
  }
  const button = text => elements(render(), n => n.type === 'button' && n.props.children === text)[0]
  return {
    render,
    button,
    calls,
    cells,
    options,
    change() {
      token = 'b'.repeat(64)
      conflicts = [...conflicts]
    },
    setConflicts(nextConflicts, nextOptions) {
      conflicts = nextConflicts
      Object.keys(options).forEach(k => delete options[k])
      Object.assign(options, nextOptions)
    },
    text: module.exports.conflictText,
    fieldLabel: labelModule.exports.conflictFieldLabel,
    entityLabel: labelModule.exports.conflictEntityLabel,
    objectTitle: labelModule.exports.conflictObjectTitle,
    manualHint: labelModule.exports.conflictManualHint
  }
}
function textContent(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContent).join('')
  return textContent(node.props?.children)
}
test('each field can keep a different candidate; choices need explicit submission and reset on fresh conflicts', async () => {
  const s = setup()
  s.render()
  await new Promise(setImmediate)
  assert.equal(s.button('按选择合并并同步').props.disabled, true)
  assert.equal(s.calls.length, 0)
  s.button('全部保留本机').props.onClick()
  const choices = elements(s.render(), n => n.type === 'button' && n.props['aria-pressed'] !== undefined)
  choices[2].props.onClick()
  s.button('按选择合并并同步').props.onClick()
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].token, 'a'.repeat(64))
  assert.deepEqual(s.calls[0].choices, {'["playlist:x","name"]': s.cells[2], '["collection:up:1","creatorNote"]': s.cells[0]})
  s.change()
  s.render()
  await new Promise(setImmediate)
  assert.equal(s.button('按选择合并并同步').props.disabled, true)
  assert.equal(s.calls.length, 1)
  s.button('全部保留云端').props.onClick()
  assert.equal(s.button('按选择合并并同步').props.disabled, true)
  const cloud = elements(s.render(), n => n.type === 'button' && n.props['aria-pressed'] !== undefined)
  cloud[1].props.onClick()
  cloud[4].props.onClick()
  s.button('按选择合并并同步').props.onClick()
  assert.equal(s.calls[1].token, 'b'.repeat(64))
})
test('missing, explicit null, and deletion have distinct readable descriptions', () => {
  const s = setup()
  assert.equal(s.text({type: 'missing'}, 'name'), '未设置 / 已移除')
  assert.equal(s.text({type: 'value', value: null}, 'name'), '清空此项')
  assert.equal(s.text({type: 'value', value: false}, '__present'), '删除这项资料')
})
test('bulk local selection never submits a cloud-only option', async () => {
  const s = setup()
  s.options['["playlist:x","name"]'].shift()
  s.render()
  await new Promise(setImmediate)
  s.button('全部保留本机').props.onClick()
  assert.equal(s.button('按选择合并并同步').props.disabled, true)
  s.button('全部保留云端').props.onClick()
  assert.equal(s.button('按选择合并并同步').props.disabled, true)
  elements(s.render(), n => n.type === 'button' && n.props['aria-pressed'] !== undefined)[0].props.onClick()
  assert.equal(s.button('按选择合并并同步').props.disabled, false)
})
test('maps all sync protocol field names and readable object titles without leaking raw protocol keys', () => {
  const s = setup()
  const protocolFields = [
    'id',
    'bvid',
    'cid',
    'name',
    'description',
    'coverUrl',
    'displayRank',
    'sortRule',
    'scope',
    'folderId',
    'creatorNote',
    'playlistId',
    'trackId',
    'position',
    'reference',
    'checkpoint',
    'playedAt',
    'resume',
    'overrideTitle',
    'overrideArtist',
    'overrideAlbum',
    'overrideCover',
    'provider',
    'providerLyricId',
    'biasMs',
    'manual',
    'biasSource',
    '__present',
    '__record',
    '__parent',
    '__order'
  ]
  for (const field of protocolFields) {
    const label = s.fieldLabel(field)
    assert.notEqual(label, field, `missing Chinese label for ${field}`)
    assert.ok(label.length > 0)
  }
  assert.equal(s.fieldLabel('overrideTitle'), '自定义歌曲名')
  assert.equal(s.fieldLabel('biasMs'), '歌词偏移')
  assert.equal(s.text({type: 'value', value: -350}, 'biasMs'), '-350 毫秒')
  assert.equal(s.text({type: 'value', value: 0}, 'biasMs'), '0 毫秒（无偏移）')
  assert.equal(s.text({type: 'value', value: 'manual'}, 'biasSource'), '手动校准')
  assert.equal(s.text({type: 'value', value: 'netease'}, 'provider'), '网易云音乐')
  assert.equal(s.text({type: 'value', value: ''}, 'folderId'), '未分组（根目录）')
  assert.equal(s.text({type: 'value', value: 'date:desc'}, 'sortRule'), '按添加时间降序')

  assert.equal(s.objectTitle({key: 'track:bilibili:BV1xx411c7mD:1', field: 'overrideTitle', local: '', remote: ''}), '视频 BV1xx411c7mD')
  assert.equal(s.objectTitle({key: 'lyric:bilibili:BV1xx411c7mD:2', field: 'biasMs', local: 0, remote: 100}), '视频 BV1xx411c7mD（分 P 2）')
  assert.equal(s.objectTitle({key: 'view:favorites', field: 'sortRule', local: 'date:asc', remote: 'date:desc'}), '我喜欢')
  assert.equal(s.objectTitle({key: 'view:saved', field: 'sortRule', local: 'date:asc', remote: 'date:desc'}), '已收藏')
  assert.equal(s.objectTitle({key: 'collection:up:295967580', field: 'creatorNote', local: '', remote: ''}), 'UP 主（UID 295967580）')
  assert.equal(s.objectTitle({key: 'collection:season:42:99', field: 'folderId', local: '', remote: ''}), '合集 #99（UP 主 42）')
  assert.equal(s.objectTitle({key: 'linkedFolder:123456', field: 'name', local: 'A', remote: 'B'}), 'B 站收藏夹 #123456')
  assert.equal(s.objectTitle({key: 'item:import:8076ad4b-2861-4be1-8b08-a6a0fb0b0579|bilibili:BV1xx411c7mD:1', field: '__parent', local: 'playlist:x', remote: null}), '导入歌单 · 视频 BV1xx411c7mD')
  assert.equal(s.objectTitle({key: 'item:8076ad4b-2861-4be1-8b08-a6a0fb0b0579|bilibili:BV1xx411c7mD:2', field: '__parent', local: 'playlist:x', remote: null}), '歌单 8076ad4b · 视频 BV1xx411c7mD（分 P 2）')
  assert.equal(s.objectTitle({key: 'item:8076ad4b-2861-4be1-8b08-a6a0fb0b0579|local:track-42', field: 'position', local: 0, remote: 1}), '歌单 8076ad4b · local:track-42')
  assert.equal(s.objectTitle({key: 'track:bilibili:BV1xx411c7mD:1', field: '__record', local: null, remote: null}, [{cell: {type: 'value', value: {fields: {overrideTitle: '晴天'}}}, label: '云端'}]), '晴天')
})
test('explains unselectable rows and remaining items when bulk keep-local cannot auto-select deleted parent', async () => {
  const s = setup()
  const parentKey = 'item:import:8076ad4b-2861-4be1-8b08-a6a0fb0b0579|bilibili:BV1xx411c7mD:1'
  const trackKey = 'track:bilibili:BV1xx411c7mD:1'
  s.setConflicts(
    [
      {key: parentKey, field: '__parent', local: 'playlist:import:8076ad4b-2861-4be1-8b08-a6a0fb0b0579', remote: null},
      {key: trackKey, field: 'overrideTitle', local: '本机歌名', remote: '云端歌名'}
    ],
    {
      [JSON.stringify([parentKey, '__parent'])]: [{cell: {type: 'missing'}, label: '云端'}],
      [JSON.stringify([trackKey, 'overrideTitle'])]: [
        {cell: {type: 'value', value: '本机歌名'}, label: '本机'},
        {cell: {type: 'value', value: '云端歌名'}, label: '云端'}
      ]
    }
  )
  s.render()
  await new Promise(setImmediate)
  s.button('全部保留本机').props.onClick()
  const tree = s.render()
  const fullText = textContent(tree)
  assert.ok(!fullText.includes('overrideTitle'), 'should not render raw overrideTitle')
  assert.ok(!fullText.includes('bilibili:BV1xx411c7mD:1'), 'should not render raw bilibili: track key')
  assert.ok(fullText.includes('自定义歌曲名'))
  assert.ok(fullText.includes('所属歌单或文件夹已在云端删除且无法恢复'))
  assert.ok(fullText.includes('仍有 1 项无法通过“全部保留本机”自动选中'))
  assert.ok(fullText.includes('还有 1 项冲突未选择'))
  assert.equal(s.button('按选择合并并同步').props.disabled, true)
  // Manually picking the cloud-only removal enables submission and clears the remaining warning.
  elements(tree, n => n.type === 'button' && n.props['aria-pressed'] !== undefined)[0].props.onClick()
  const afterTree = s.render()
  assert.equal(s.button('按选择合并并同步').props.disabled, false)
  assert.ok(!textContent(afterTree).includes('还有 1 项冲突未选择'))
})
