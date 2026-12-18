import assert from 'node:assert/strict'
import {readFile, readdir} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
const {cleanup, fireEvent, render, waitFor, within} = await import('@testing-library/react')
const React = require('react')

globalThis.__r33Player = {
  state: {
    current: {id: 'track:1', title: '清梦测试曲', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>', liked: false},
    status: 'playing',
    progressSeconds: 12,
    durationSeconds: 120,
    volume: 0.5,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1
  },
  hooks: []
}
const playerCode = `
  export const usePlayerStore = selector => {
    globalThis.__r33Player.hooks.push(selector)
    return selector(globalThis.__r33Player.state)
  }
  usePlayerStore.getState = () => globalThis.__r33Player.state
  usePlayerStore.setState = patch => {
    globalThis.__r33Player.state = {...globalThis.__r33Player.state, ...(typeof patch === 'function' ? patch(globalThis.__r33Player.state) : patch)}
  }
`
const selectStub = `
  import {createElement} from 'react'
  export function Select({id, label, value, options, onChange, disabled}) {
    return createElement('select', {id, 'aria-label': label, value, disabled, onChange: event => onChange(event.target.value)}, options.map(option => createElement('option', {key: option.value, value: option.value, disabled: option.disabled}, option.label)))
  }
`
const dialogStub = `
  import {createElement} from 'react'
  export function SharedDialog({title, children, onClose}) {
    return createElement('div', {role: 'dialog', 'aria-label': title}, createElement('button', {type: 'button', 'aria-label': '关闭弹窗', onClick: onClose}, '关闭'), children)
  }
`
const bundle = await build({
  stdin: {
    contents: `
      export {CompositionEditor, CompositionEditorDialog} from './src/features/settings/PlayerCompositionSettings'
      export * as visual from './src/features/visual/index'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom'],
  logLevel: 'silent',
  plugins: [
    {
      name: 'r33-editor-mocks',
      setup(builder) {
        builder.onResolve({filter: /\/playerStore$/}, () => ({path: 'player-store', namespace: 'r33e'}))
        builder.onResolve({filter: /\/SharedDialog$/}, () => ({path: 'shared-dialog', namespace: 'r33e'}))
        builder.onResolve({filter: /\/Select$/}, () => ({path: 'select', namespace: 'r33e'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri', namespace: 'r33e'}))
        builder.onLoad({filter: /.*/, namespace: 'r33e'}, args => {
          if (args.path === 'player-store') return {contents: playerCode, loader: 'js'}
          if (args.path === 'select') return {contents: selectStub, loader: 'js'}
          if (args.path === 'shared-dialog') return {contents: dialogStub, loader: 'js'}
          return {contents: 'export const invoke = async () => null; export const isTauri = () => false', loader: 'js'}
        })
      }
    }
  ]
})
const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))

async function setupHost() {
  const extensions = []
  const documents = new Map()
  for (const dir of await readdir(new URL('../plugins/visual', import.meta.url))) {
    let manifest
    try {
      manifest = await readJson(`../plugins/visual/${dir}/manifest.json`)
    } catch {
      continue
    }
    const grants = (manifest.permissions ?? []).map(permission => ({name: permission.name}))
    const digest = `${dir}-digest`
    extensions.push({manifest, grants, digest})
    for (const category of ['layouts', 'widgets', 'effects', 'presets']) {
      for (const item of manifest.contributes?.[category] ?? []) {
        documents.set(`${manifest.id}/${category}/${item.id}`, {digest, document: await readJson(`../plugins/visual/${dir}/${item.entry}`)})
      }
    }
  }
  const values = new Map()
  const storage = {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key)}
  const stop = api.visual.installVisualHost({
    storage,
    loadDocument: async request => {
      const found = documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(found.document)}
    }
  })
  const stopComposition = api.visual.installVisualComposition({storage})
  await api.visual.refreshVisualExtensions(extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
  await api.visual.whenVisualSelectionSettled()
  await api.visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'clear.dream/presets/player'})
  await api.visual.whenVisualSelectionSettled()
  return {stop, stopComposition, storage, values}
}

test.afterEach(async () => {
  cleanup()
  await new Promise(resolve => setTimeout(resolve, 20))
})
test.after(() => removeDom(dom))

test('composition editor previews regions, edits params, reorders with undo/apply and restores defaults', async t => {
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  assert.ok(view.getByRole('region', {name: '实时预览'}) || view.container.querySelector('.composition-stage'))
  assert.ok(view.container.querySelector('.composition-preview-surface [data-region="player.lyrics"]'))
  assert.ok(view.container.querySelector('.composition-preview-surface .visual-turntable'))
  assert.ok(view.getByLabelText('选择搭配预设').value === 'clear.dream/presets/player')

  const glow = view.getByLabelText('光晕强度')
  fireEvent.change(glow, {target: {value: '0.8'}})
  await waitFor(() => assert.match(view.container.textContent, /glow/))
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.equal(api.visual.getVisualComposition().params.glow, 0.8))
  assert.match(host.values.get('bilimusic.visual.composition.v1'), /"glow":0.8/)
  assert.equal(api.visual.getVisualSelection().byTarget.preset.reference, 'clear.dream/presets/player')

  fireEvent.click(view.getByRole('button', {name: '上移 player.title'}))
  await waitFor(() => assert.match(view.container.textContent, /布局树/))
  fireEvent.click(view.getByRole('button', {name: '撤销上一步搭配修改'}))
  await waitFor(() => assert.equal(view.container.textContent.includes('布局树'), false))
  fireEvent.click(view.getByRole('button', {name: '重做下一步搭配修改'}))
  await waitFor(() => assert.match(view.container.textContent, /布局树/))
  fireEvent.click(view.getByRole('button', {name: '放弃更改'}))

  fireEvent.click(view.getByRole('button', {name: '恢复默认内置搭配'}))
  await waitFor(() => assert.equal(api.visual.getVisualIntents().global.preset, undefined))
  assert.deepEqual(api.visual.getVisualComposition().params, {})
  assert.equal(Object.keys(api.visual.getVisualComposition().layouts).length, 0)
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('composition import reports missing dependencies and applies only usable public parts', async t => {
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  fireEvent.click(view.getByRole('button', {name: '导入搭配 JSON'}))
  const dialog = await view.findByRole('dialog', {name: '导入搭配'})
  const payload = {
    kind: 'bilimusic.composition',
    schema: 1,
    permissions: [{name: 'player.control'}],
    intents: {
      version: 1,
      regions: {'region:player.extra': 'missing.pkg/widgets/turntable'},
      devices: {},
      global: {preset: 'clear.dream/presets/player'}
    },
    composition: {version: 1, params: {accent: '#334455', 'account-id': 'secret'}, layouts: {}}
  }
  fireEvent.change(within(dialog).getByLabelText('导入搭配 JSON 内容'), {target: {value: JSON.stringify(payload)}})
  fireEvent.click(within(dialog).getByRole('button', {name: '解析并检查依赖'}))
  await waitFor(() => assert.match(dialog.textContent, /发现 1 个缺项/))
  assert.match(dialog.textContent, /已忽略权限或私有字段 permissions/)
  assert.match(dialog.textContent, /region:player.extra/)
  assert.match(dialog.textContent, /插件未启用或未安装/)
  fireEvent.click(within(dialog).getByRole('button', {name: '应用可用部分'}))
  await waitFor(() => assert.equal(api.visual.getVisualComposition().params.accent, '#334455'))
  assert.equal(Object.hasOwn(api.visual.getVisualComposition().params, 'account-id'), false)
  assert.match(view.container.textContent, /已导入可用的搭配内容/)
  assert.equal(api.visual.getVisualSelection().byTarget['region:player.extra'].kind, 'builtin')
  assert.equal(api.visual.getVisualSelection().byTarget.preset.reference, 'clear.dream/presets/player')
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('composition editor configures lyrics and mini-player layout surfaces with per-region overrides', async t => {
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  fireEvent.change(view.getByLabelText('选择布局表面'), {target: {value: 'layout:lyrics'}})
  const layoutSelect = view.getByLabelText('选择布局')
  await waitFor(() => assert.ok([...layoutSelect.querySelectorAll('option')].some(option => option.value === 'clear.dream/layouts/lyrics')))
  fireEvent.change(layoutSelect, {target: {value: 'clear.dream/layouts/lyrics'}})
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-surface[data-visual-layout="lyrics"] .composition-region[data-region-id="player.lyrics"]') || view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  fireEvent.click(view.getByRole('button', {name: '上移 player.title'}))
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.ok(api.visual.getVisualComposition().layouts['desktop|layout:lyrics']))
  assert.equal(api.visual.getVisualSelection().byTarget['layout:lyrics'].reference, 'clear.dream/layouts/lyrics')
  fireEvent.change(view.getByLabelText('选择布局表面'), {target: {value: 'layout:mini-player'}})
  const miniLayoutSelect = view.getByLabelText('选择布局')
  await waitFor(() => assert.ok([...miniLayoutSelect.querySelectorAll('option')].some(option => option.value === 'clear.dream/layouts/mini-player')))
  fireEvent.change(miniLayoutSelect, {target: {value: 'clear.dream/layouts/mini-player'}})
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.accessory"]')))
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('composition editor selects, previews and overrides the readonly floating lyrics surface', async t => {
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  fireEvent.change(view.getByLabelText('选择布局表面'), {target: {value: 'layout:floating-lyrics'}})
  const layoutSelect = view.getByLabelText('选择布局')
  await waitFor(() => assert.ok([...layoutSelect.querySelectorAll('option')].some(option => option.value === 'clear.dream/layouts/floating')))
  fireEvent.change(layoutSelect, {target: {value: 'clear.dream/layouts/floating'}})
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-frame[data-preview-target="floating-lyrics"] .floating-layout-surface[data-visual-layout="floating-lyrics"]')))
  assert.equal(view.container.querySelector('.composition-preview-surface .floating-layout-title strong')?.textContent, '清梦测试曲')
  assert.ok(view.container.querySelector('.composition-preview-surface [data-region-role="lyrics"] .floating-lyric-line.current'))
  assert.equal(view.container.querySelector('.composition-preview-surface [data-region-role="translation"]')?.textContent, '测试翻译 · 让歌词陪着你')
  const previewWidget = view.container.querySelector('.composition-preview-surface .floating-layout-widget[role="group"][aria-label="歌词徽标"]')
  assert.ok(previewWidget)
  assert.equal(view.container.querySelector('.composition-preview-surface button, .composition-preview-surface input, .composition-preview-surface [role="slider"]'), null)

  fireEvent.click(view.container.querySelector('.composition-region[data-region-id="lyrics.accessory"] .composition-region-main'))
  const binding = view.getByLabelText('lyrics.accessory 的绑定')
  const bindingValues = [...binding.querySelectorAll('option')].map(option => option.value)
  assert.ok(bindingValues.includes('clear.dream/widgets/lyrics-badge'))
  assert.equal(
    bindingValues.some(value => value.startsWith('host/controls/')),
    false,
    'floating layout editor never offers playback host controls'
  )
  assert.equal(
    bindingValues.some(value => value === 'clear.dream/widgets/turntable'),
    false,
    'widget options respect the floating surface declaration'
  )

  fireEvent.click(view.getByRole('button', {name: '下移 lyrics.title'}))
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.ok(api.visual.getVisualComposition().layouts['desktop|layout:floating-lyrics']))
  assert.equal(api.visual.getVisualSelection().byTarget['layout:floating-lyrics'].reference, 'clear.dream/layouts/floating')
  assert.equal(api.visual.getVisualSelection().byTarget['region:lyrics.accessory'].reference, 'clear.dream/widgets/lyrics-badge')
  await new Promise(resolve => setTimeout(resolve, 20))
})
