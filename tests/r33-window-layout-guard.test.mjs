import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const require = createRequire(import.meta.url)
const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

const stageBundle = await build({
  stdin: {
    contents: `
      export {buildHostStageRequest, validateWindowStagePayload, buildWindowStage} from './src/features/lyrics/pluginWindowStage'
      export {buildFloatingLayoutModel, validateFloatingLayoutPayload} from './src/features/lyrics/floatingLyricsLayout'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  logLevel: 'silent',
  plugins: [
    {
      name: 'r33-window-stage-mock',
      setup(builder) {
        builder.onResolve({filter: /^\.\/lyricStageRuntime$/}, () => ({path: 'stage', namespace: 'r33windowguard'}))
        builder.onLoad({filter: /.*/, namespace: 'r33windowguard'}, () => ({
          contents: `
            export const resolveLyricStage = snapshot => ({
              snapshot,
              revision: snapshot.revision,
              effects: snapshot.entries
                .filter(entry => entry.kind === 'plugin' && entry.category === 'effects')
                .map(entry => ({target: entry.target, reference: entry.reference, primary: false})),
              layout: 'horizontal',
              reducedMotion: snapshot.reducedMotion,
              pathAvailable: false,
              errors: []
            })
          `,
          loader: 'js'
        }))
      }
    }
  ]
})
const stageApi = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', stageBundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

const dom = installDom()
const {cleanup, fireEvent, render} = await import('@testing-library/react')
const React = require('react')

const windowBundle = await build({
  stdin: {
    contents: "export {FloatingLyricsSurface} from './src/features/lyrics/FloatingLyricsWindow'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom'],
  logLevel: 'silent',
  plugins: [
    {
      name: 'r33-window-surface-mocks',
      setup(builder) {
        const mocks = {
          '@tauri-apps/api/core': 'export const isTauri = () => false; export const invoke = async () => null',
          '@tauri-apps/api/event': 'export const listen = async () => () => undefined; export const emitTo = async () => undefined',
          '@tauri-apps/api/window': 'export const getCurrentWindow = () => ({startDragging: async () => undefined})',
          './FloatingLyricsColors': "import {createElement} from 'react'; export const FloatingLyricsColors = () => createElement('div', {'data-testid': 'floating-colors'})",
          './WordLyric': "import {createElement} from 'react'; export const WordLyric = ({line}) => createElement('span', null, line?.text ?? '')",
          './FloatingLyricMarquee': "import {createElement} from 'react'; export const FloatingLyricMarquee = ({children}) => createElement('span', null, children)",
          './FloatingCenteredLines': "import {createElement} from 'react'; export const FloatingCenteredLines = () => createElement('div', {'data-testid': 'centered-lines'})",
          './PluginLyricsStage': "import {createElement} from 'react'; export const PluginLyricsStage = () => createElement('div', {'data-testid': 'plugin-stage'})"
        }
        builder.onResolve({filter: /.*/}, args => (Object.hasOwn(mocks, args.path) ? {path: args.path, namespace: 'r33windowsurface'} : undefined))
        builder.onLoad({filter: /.*/, namespace: 'r33windowsurface'}, args => ({contents: mocks[args.path], loader: 'js'}))
      }
    }
  ]
})
const windowApi = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', windowBundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

test.after(() => {
  cleanup()
  removeDom(dom)
})

const effect = {
  target: 'region:player.lyrics',
  kind: 'plugin',
  source: 'preset',
  reference: 'luna.type/effects/bilingual-stagger',
  plugin: 'luna.type',
  category: 'effects',
  id: 'bilingual-stagger',
  title: '双语错峰',
  digest: 'luna-digest-r32',
  document: {schema: 1}
}

const widgetDocument = {
  schema: 1,
  surfaces: ['floating-lyrics'],
  accessibleName: '歌词徽标',
  root: {
    type: 'column',
    gap: 'small',
    children: [{type: 'region', id: 'widget.badge', accept: ['background', 'scene', 'visualizer'], height: 24}]
  }
}

const floatingRoot = {
  type: 'column',
  gap: 'small',
  children: [
    {type: 'region', id: 'lyrics.title', accept: 'title'},
    {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1},
    {type: 'region', id: 'lyrics.translation', accept: 'text.translation', optional: true},
    {type: 'region', id: 'lyrics.background', accept: ['background', 'scene', 'visualizer'], optional: true},
    {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true}
  ]
}

const floatingLayoutDocument = {
  schema: 1,
  surface: 'floating-lyrics',
  root: floatingRoot
}

function floatingSnapshot(overrides = {}) {
  return {
    revision: 8,
    platform: 'macos',
    device: 'desktop',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries: [
      effect,
      {
        target: 'layout:floating-lyrics',
        kind: 'plugin',
        source: 'global',
        reference: 'clear.dream/layouts/floating',
        plugin: 'clear.dream',
        category: 'layouts',
        id: 'floating',
        title: '清梦行舟 · 独立歌词窗',
        digest: 'clear-digest',
        document: floatingLayoutDocument
      },
      {
        target: 'region:lyrics.accessory',
        kind: 'plugin',
        source: 'preset',
        reference: 'clear.dream/widgets/lyrics-badge',
        plugin: 'clear.dream',
        category: 'widgets',
        id: 'lyrics-badge',
        title: '歌词徽标',
        digest: 'clear-digest',
        document: widgetDocument
      },
      {
        target: 'region:lyrics.control',
        kind: 'plugin',
        source: 'preset',
        reference: 'host/controls/playPause',
        hostControl: 'playPause'
      }
    ],
    byTarget: {},
    preset: {reference: 'clear.dream/presets/player', plugin: 'clear.dream', id: 'player', title: '满船清梦', digest: 'clear-digest', params: {accent: '#51dbea', density: 0.6}, bindings: {}},
    conflicts: [],
    ...overrides
  }
}

function safeLayoutPayload(overrides = {}) {
  return {
    target: 'layout:floating-lyrics',
    source: 'global',
    reference: 'clear.dream/layouts/floating',
    plugin: 'clear.dream',
    id: 'floating',
    digest: 'clear-digest',
    root: structuredClone(floatingRoot),
    widgets: [
      {
        target: 'region:lyrics.accessory',
        source: 'preset',
        reference: 'clear.dream/widgets/lyrics-badge',
        plugin: 'clear.dream',
        id: 'lyrics-badge',
        digest: 'clear-digest',
        accessibleName: '歌词徽标',
        root: structuredClone(widgetDocument.root)
      }
    ],
    ...overrides
  }
}

function snapshotWithR33Entries() {
  const entries = [
    {
      target: 'layout:player',
      kind: 'plugin',
      source: 'preset',
      reference: 'clear.dream/layouts/player',
      plugin: 'clear.dream',
      category: 'layouts',
      id: 'player',
      title: '清梦行舟',
      digest: 'clear-digest',
      document: {schema: 1, surface: 'player', root: {type: 'column', children: [{type: 'region', id: 'player.transport', accept: 'control'}]}}
    },
    {
      target: 'region:player.accessory',
      kind: 'plugin',
      source: 'preset',
      reference: 'clear.dream/widgets/turntable',
      plugin: 'clear.dream',
      category: 'widgets',
      id: 'turntable',
      title: '清梦转盘',
      digest: 'clear-digest',
      document: {schema: 1, accessibleName: '清梦转盘', root: {type: 'button', id: 'dial'}}
    },
    {target: 'region:player.transport', kind: 'host', source: 'preset', reference: 'host/controls/playPause', hostControl: 'playPause'},
    {...effect, target: 'region:player.transport', reference: 'luna.type/effects/vertical-columns', id: 'vertical-columns', title: '竖排歌词'}
  ]
  return {
    revision: 7,
    platform: 'macos',
    device: 'desktop',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries: [effect, ...entries],
    byTarget: {},
    preset: {reference: 'clear.dream/presets/player', plugin: 'clear.dream', id: 'player', title: '满船清梦', digest: 'clear-digest', params: {accent: '#51dbea', density: 0.6}, bindings: {}},
    conflicts: []
  }
}

test('independent window stage without a floating layout carries only authorized lyric effects', () => {
  const request = stageApi.buildHostStageRequest(snapshotWithR33Entries())
  assert.deepEqual(
    request.entries.map(entry => entry.reference),
    ['luna.type/effects/bilingual-stagger']
  )
  assert.equal(
    request.entries.every(entry => entry.category === 'effects' && entry.target === 'region:player.lyrics' && entry.reference === 'luna.type/effects/bilingual-stagger'),
    true
  )
  assert.deepEqual(request.params, {accent: '#51dbea', density: 0.6})
  assert.deepEqual(Object.keys(request).sort(), ['device', 'entries', 'params', 'platform', 'reducedMotion', 'revision'])

  const payload = {
    ...request,
    entries: [{...effect}],
    extensions: [{manifest: {id: 'luna.type', version: '1.0.0', platforms: ['macos']}, grants: [], digest: effect.digest}]
  }
  const validated = stageApi.validateWindowStagePayload(payload)
  assert.ok(validated)
  assert.deepEqual(
    stageApi.buildWindowStage(validated).selection.effects.map(item => item.reference),
    [effect.reference]
  )

  const invalid = [
    {...payload, entries: [{...effect, kind: 'host', category: undefined, hostControl: 'playPause', reference: 'host/controls/playPause'}]},
    {...payload, entries: [{...effect, category: 'layouts', reference: 'clear.dream/layouts/player', target: 'layout:player'}]},
    {...payload, entries: [{...effect, category: 'widgets', reference: 'clear.dream/widgets/turntable'}]},
    {...payload, entries: [{...effect, target: 'region:player.transport'}]},
    {...payload, entries: [{...effect, hostControl: 'playPause'}]},
    {...payload, entries: [{...effect, layout: {type: 'column'}}]},
    {...payload, layout: 'clear.dream/layouts/player'},
    {...payload, hostControls: ['playPause']},
    {...payload, params: {account: {id: 1}}},
    {...payload, params: {summary: 'https://example.com'}}
  ]
  for (const value of invalid) assert.equal(stageApi.validateWindowStagePayload(value), null)
})

test('host stage request resolves readonly floating layout references, overrides and widgets without plugin code or controls', () => {
  const snapshot = floatingSnapshot()
  const composition = {version: 1, params: {accent: '#112233'}, layouts: {}}
  const request = stageApi.buildHostStageRequest(snapshot, composition)
  assert.equal(request.layout?.target, 'layout:floating-lyrics')
  assert.equal(request.layout?.reference, 'clear.dream/layouts/floating')
  assert.equal(request.layout?.source, 'global')
  assert.equal(request.layout?.digest, 'clear-digest')
  assert.deepEqual(
    request.layout?.widgets.map(widget => ({target: widget.target, reference: widget.reference})),
    [{target: 'region:lyrics.accessory', reference: 'clear.dream/widgets/lyrics-badge'}]
  )
  assert.equal(request.params?.accent, '#112233')
  assert.deepEqual(
    request.entries.map(entry => entry.reference),
    ['luna.type/effects/bilingual-stagger']
  )
  const serialized = JSON.stringify(request.layout)
  for (const forbidden of ['hostControl', 'playPause', 'script', 'gestures', 'onClick', 'dangerouslySetInnerHTML', '<div', 'https://', 'document']) {
    assert.equal(serialized.includes(forbidden), false, `stage request leaked ${forbidden}`)
  }

  const overrideRoot = {
    type: 'column',
    children: [
      {type: 'region', id: 'lyrics.title', accept: 'title'},
      {type: 'region', id: 'lyrics.content', accept: 'text.line', grow: 1}
    ]
  }
  const overridden = stageApi.buildHostStageRequest(snapshot, {
    version: 1,
    params: {},
    layouts: {'global|layout:floating-lyrics': {layoutRef: 'clear.dream/layouts/floating', root: overrideRoot}}
  })
  assert.deepEqual(overridden.layout?.override, overrideRoot)
  assert.deepEqual(overridden.layout?.widgets, [])

  const badOverride = stageApi.buildHostStageRequest(snapshot, {
    version: 1,
    params: {},
    layouts: {'global|layout:floating-lyrics': {layoutRef: 'clear.dream/layouts/floating', root: {type: 'column', children: [{type: 'region', id: 'lyrics.control', accept: 'control', requiredAction: 'playPause'}]}}}
  })
  assert.equal(badOverride.layout?.override, undefined)

  const model = stageApi.buildFloatingLayoutModel(snapshot, composition)
  assert.equal(model?.root.type, 'column')
  assert.deepEqual(
    model?.widgets.map(widget => widget.accessibleName),
    ['歌词徽标']
  )
  assert.equal(JSON.stringify(model).includes('gestures'), false)

  const missing = floatingSnapshot({entries: floatingSnapshot().entries.filter(entry => entry.target !== 'layout:floating-lyrics')})
  assert.equal(stageApi.buildHostStageRequest(missing).layout, undefined)
  assert.equal(stageApi.buildFloatingLayoutModel(missing)?.reference, 'builtin/floating-lyrics@1')
  assert.equal(stageApi.buildHostStageRequest(missing).entries.length, 1, 'unselected layout falls back to effects/base lyrics')

  const revoked = floatingSnapshot({
    entries: floatingSnapshot().entries.map(entry => (entry.target === 'layout:floating-lyrics' ? {target: entry.target, kind: 'builtin', source: 'builtin', reason: 'inactive'} : entry))
  })
  assert.equal(stageApi.buildHostStageRequest(revoked).layout, undefined)
  const widgetMissing = floatingSnapshot({
    entries: floatingSnapshot().entries.map(entry => (entry.target === 'region:lyrics.accessory' ? {target: entry.target, kind: 'builtin', source: 'builtin', reason: 'reference_missing'} : entry))
  })
  assert.equal(stageApi.buildHostStageRequest(widgetMissing).layout?.widgets.length, 0, 'missing widget leaves the rest of the layout usable')
  assert.equal(stageApi.buildFloatingLayoutModel(widgetMissing)?.widgets.length, 0)
})

test('independent window payload validates readonly layout trees and rejects controls, DOM, scripts and actions', () => {
  const layout = safeLayoutPayload()
  const payload = {
    revision: 8,
    platform: 'macos',
    device: 'desktop',
    reducedMotion: false,
    entries: [{...effect}],
    extensions: [{manifest: {id: 'luna.type', version: '1.0.0', platforms: ['macos']}, grants: [], digest: effect.digest}],
    params: {accent: '#51dbea'},
    layout
  }
  const validated = stageApi.validateWindowStagePayload(payload)
  assert.ok(validated)
  assert.equal(validated.layout?.target, 'layout:floating-lyrics')
  assert.deepEqual(
    validated.layout?.widgets.map(widget => widget.reference),
    ['clear.dream/widgets/lyrics-badge']
  )
  const built = stageApi.buildWindowStage(validated)
  assert.equal(built?.layout?.root.children?.length, 5)
  assert.equal(JSON.stringify(validated.layout).includes('gestures'), false)

  const invalidLayouts = [
    {...layout, target: 'layout:player'},
    {...layout, root: {type: 'column', children: [{type: 'region', id: 'lyrics.control', accept: 'control'}]}},
    {...layout, root: {type: 'column', children: [{type: 'region', id: 'lyrics.title', accept: 'title', requiredAction: 'playPause'}]}},
    {...layout, root: {type: 'column', children: [{type: 'component', ref: 'host/controls/playPause'}]}},
    {...layout, root: {type: 'column', children: [{type: 'widget', ref: 'clear.dream/widgets/lyrics-badge'}]}},
    {...layout, root: {type: 'column', children: [{type: 'region', id: 'lyrics.title', accept: 'title', html: '<div>unsafe</div>'}]}},
    {...layout, root: {type: 'column', children: [{type: 'region', id: 'lyrics.title', accept: 'title', style: 'position:fixed'}]}},
    {...layout, root: {type: 'column', children: [{type: 'region', id: 'lyrics.title', accept: 'title', script: 'alert(1)'}]}},
    {...layout, root: {type: 'column', children: [{type: 'region', id: 'lyrics.title', accept: 'title', action: 'player.toggle'}]}},
    {...layout, root: {type: 'column', children: [{type: 'region', id: 'lyrics.title', accept: 'title', gestures: []}]}},
    {...layout, html: '<div>unsafe</div>'},
    {...layout, hostControls: ['playPause']},
    {...layout, url: 'https://example.com'},
    {...layout, breakpoints: [{minWidth: 0, root: {type: 'column', children: [{type: 'region', id: 'lyrics.control', accept: 'control'}]}}]},
    {...layout, widgets: [...layout.widgets, {...layout.widgets[0]}]},
    {...layout, widgets: [{...layout.widgets[0], target: 'region:lyrics.title'}]},
    {...layout, widgets: [{...layout.widgets[0], root: {type: 'component', ref: 'host/controls/playPause'}}]},
    {...layout, widgets: [{...layout.widgets[0], root: {type: 'column', children: [{type: 'region', id: 'widget.control', accept: 'control'}]}}]},
    {...layout, widgets: [{...layout.widgets[0], root: {type: 'column', children: [{type: 'region', id: 'widget.accessory', accept: 'widget'}]}}]},
    {...layout, widgets: [{...layout.widgets[0], gestures: [{action: 'player.toggle'}]}]},
    {...layout, widgets: [{...layout.widgets[0], actions: ['player.toggle']}]},
    {...layout, widgets: [{...layout.widgets[0], script: 'alert(1)'}]}
  ]
  for (const invalid of invalidLayouts) {
    assert.equal(stageApi.validateWindowStagePayload({...payload, layout: invalid}), null)
  }
  assert.deepEqual(stageApi.validateFloatingLayoutPayload(layout), stageApi.validateFloatingLayoutPayload(JSON.parse(JSON.stringify(layout))))
  assert.equal(stageApi.validateFloatingLayoutPayload({...layout, root: {type: 'column', children: [{type: 'region', id: 'lyrics.title', accept: 'title', requiredAction: 'playPause'}]}}), undefined)
})

test('independent window surface keeps only the close control and exposes no playback controls with the default layout', async () => {
  let controls = 0
  const view = render(
    React.createElement(windowApi.FloatingLyricsSurface, {
      pluginWindow: true,
      frame: {id: 'track-1', title: '测试歌曲', artist: '测试歌手', lines: [], position: 0, rate: 1, playing: true, biasMs: 0, subtitles: false, theme: 'dark'},
      timeMs: 0,
      fontSize: 28,
      locked: false,
      update: () => undefined,
      control: () => controls++,
      onDrag: () => undefined,
      onClose: () => undefined
    })
  )
  const buttons = [...view.container.querySelectorAll('button')]
  assert.deepEqual(
    buttons.map(button => button.getAttribute('aria-label')),
    ['关闭歌词窗口']
  )
  assert.equal(view.container.querySelectorAll('input, select, textarea, [role="slider"]').length, 0)
  assert.equal(view.container.querySelector('.floating-layout-surface')?.getAttribute('data-floating-layout'), 'builtin/floating-lyrics@1')
  assert.deepEqual(
    [...view.container.querySelectorAll('[data-region]')].map(node => node.getAttribute('data-region')),
    ['lyrics.content']
  )
  assert.equal(view.container.querySelector('.floating-drag span')?.textContent, '测试歌曲')
  assert.equal(view.container.querySelectorAll('.floating-layout-title').length, 0)
  assert.equal(view.container.querySelectorAll('.floating-lyric-line').length, 2)
  assert.equal(view.container.querySelector('.floating-lyric-line')?.textContent, '测试歌曲')
  assert.equal(view.container.querySelectorAll('.visual-host-control, .visual-turntable').length, 0)
  assert.equal(controls, 0)
  view.unmount()
})

test('independent window renders authorized readonly floating layout and falls back when unselected', async () => {
  let controls = 0
  let drags = 0
  let closes = 0
  const layout = stageApi.validateFloatingLayoutPayload(safeLayoutPayload())
  assert.ok(layout)
  const frame = {
    id: 'track-1',
    title: '测试歌曲',
    artist: '测试歌手',
    lines: [
      {timeMs: 0, text: '还没开口', translation: 'Before'},
      {timeMs: 1000, text: '你好', translation: 'Hello'}
    ],
    position: 1,
    rate: 1,
    playing: true,
    biasMs: 0,
    subtitles: false,
    theme: 'dark',
    fontSize: 28,
    language: 'bilingual'
  }
  const props = {
    pluginWindow: true,
    frame,
    timeMs: 1000,
    fontSize: 28,
    locked: false,
    update: () => undefined,
    control: () => controls++,
    onDrag: () => drags++,
    onClose: () => closes++
  }
  const view = render(React.createElement(windowApi.FloatingLyricsSurface, {...props, layout, layoutParams: {accent: '#51dbea'}}))
  const surface = view.container.querySelector('.floating-layout-surface')
  assert.ok(surface)
  assert.equal(surface.getAttribute('data-visual-layout'), 'floating-lyrics')
  assert.equal(surface.hasAttribute('data-compact'), false)
  assert.equal(view.container.querySelector('.floating-layout-title strong')?.textContent, '测试歌曲')
  assert.equal(view.container.querySelector('.floating-layout-title small')?.textContent, '测试歌手')
  assert.match(view.container.querySelector('[data-region-role="lyrics"]')?.textContent ?? '', /你好/)
  assert.equal(view.container.querySelector('[data-region-role="translation"]')?.textContent, 'Hello')
  assert.ok(view.container.querySelector('[data-region-role="decoration"] .floating-layout-decoration-mark'))
  const widget = view.container.querySelector('.floating-layout-widget[role="group"][aria-label="歌词徽标"]')
  assert.ok(widget)
  assert.ok(widget.querySelector('[data-region-role="decoration"] .floating-layout-decoration-mark'))
  assert.equal(widget.textContent?.trim(), '')
  assert.equal(view.container.querySelectorAll('.floating-layout-title strong').length, 1)
  assert.equal(view.container.querySelectorAll('.floating-layout-translation').length, 1)
  assert.equal(view.container.querySelectorAll('.floating-lyric-line').length, 2)
  assert.equal(view.container.querySelector('.floating-drag')?.textContent, '')
  assert.equal(view.container.querySelectorAll('.floating-layout-surface button, .floating-layout-surface input, .floating-layout-surface select, .floating-layout-surface textarea, .floating-layout-surface [role="slider"]').length, 0)
  assert.equal(view.container.querySelectorAll('.floating-layout-surface .visual-host-control, .floating-layout-surface .visual-turntable').length, 0)
  assert.deepEqual(
    [...view.container.querySelectorAll('button')].map(button => button.getAttribute('aria-label')),
    ['关闭歌词窗口']
  )
  fireEvent.pointerDown(surface, {button: 0})
  assert.equal(drags, 1)
  fireEvent.click(view.container.querySelector('button[aria-label="关闭歌词窗口"]'))
  assert.equal(closes, 1)
  assert.equal(controls, 0)

  view.rerender(React.createElement(windowApi.FloatingLyricsSurface, props))
  // Compare primitive values only. Formatting a failed DOM equality traverses React's Fiber graph.
  assert.equal(view.container.querySelector('.floating-lyrics-window')?.getAttribute('data-floating-layout-surface'), 'builtin/floating-lyrics@1')
  assert.equal(view.container.querySelectorAll('.floating-layout-surface').length, 1)
  assert.ok(view.container.querySelectorAll('.floating-lyric-line').length >= 2)
  assert.equal(view.container.querySelector('.floating-lyric-line.current')?.textContent, '你好')
  assert.equal(view.container.querySelectorAll('.floating-layout-title').length, 0)
  assert.equal(view.container.querySelector('.floating-drag')?.textContent, '测试歌曲')
  assert.equal(view.container.querySelectorAll('[data-region]').length, 1)
  assert.equal(view.container.querySelector('[data-region]')?.getAttribute('data-region'), 'lyrics.content')
  assert.equal(controls, 0)
  view.unmount()
})

test('readonly window deduplicates repeated title, lyric and translation regions and omits duplicate widget content', async () => {
  const duplicateRoot = {
    type: 'column',
    gap: 'small',
    children: [
      {type: 'region', id: 'lyrics.title', accept: 'title'},
      {type: 'region', id: 'lyrics.title_copy', accept: 'title'},
      {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1},
      {type: 'region', id: 'lyrics.content_copy', accept: ['text.line', 'text.word'], grow: 1},
      {type: 'region', id: 'lyrics.translation', accept: 'text.translation', optional: true},
      {type: 'region', id: 'lyrics.translation_copy', accept: 'text.translation', optional: true},
      {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true}
    ]
  }
  const duplicateWidgetRoot = {
    type: 'column',
    gap: 'small',
    children: [
      {type: 'region', id: 'widget.title', accept: 'title'},
      {type: 'region', id: 'widget.content', accept: 'text.line'},
      {type: 'region', id: 'widget.translation', accept: 'text.translation'},
      {type: 'region', id: 'widget.badge', accept: ['background', 'scene', 'visualizer'], height: 24}
    ]
  }
  const base = safeLayoutPayload()
  const layout = stageApi.validateFloatingLayoutPayload({
    ...base,
    root: duplicateRoot,
    widgets: [{...base.widgets[0], root: duplicateWidgetRoot}]
  })
  assert.ok(layout)
  const frame = {
    id: 'track-dup',
    title: '唯一标题',
    artist: '唯一歌手',
    lines: [
      {timeMs: 0, text: '上一句', translation: 'Previous'},
      {timeMs: 1000, text: '唯一歌词', translation: '唯一翻译'},
      {timeMs: 3000, text: '下一句', translation: 'Next'}
    ],
    position: 1,
    rate: 1,
    playing: true,
    biasMs: 0,
    subtitles: false,
    theme: 'dark',
    fontSize: 28,
    language: 'bilingual'
  }
  const view = render(
    React.createElement(windowApi.FloatingLyricsSurface, {
      pluginWindow: true,
      frame,
      timeMs: 1000,
      fontSize: 28,
      locked: false,
      update: () => undefined,
      control: () => undefined,
      onDrag: () => undefined,
      onClose: () => undefined,
      layout,
      layoutParams: {accent: '#51dbea'}
    })
  )
  const text = view.container.textContent ?? ''
  const occurrences = value => text.split(value).length - 1
  assert.equal(occurrences('唯一标题'), 1)
  assert.equal(occurrences('唯一歌手'), 1)
  assert.equal(occurrences('唯一歌词'), 1)
  assert.equal(occurrences('唯一翻译'), 1)
  assert.equal(view.container.querySelectorAll('[data-region="lyrics.title"]').length, 1)
  assert.equal(view.container.querySelectorAll('[data-region="lyrics.content"]').length, 1)
  assert.equal(view.container.querySelectorAll('[data-region="lyrics.translation"]').length, 1)
  assert.equal(view.container.querySelector('.floating-drag')?.textContent, '')
  const widget = view.container.querySelector('.floating-layout-widget[role="group"][aria-label="歌词徽标"]')
  assert.ok(widget)
  assert.ok(widget.querySelector('[data-region-role="decoration"] .floating-layout-decoration-mark'))
  assert.equal(widget.textContent?.trim(), '')
  view.unmount()
})

test('compact independent window keeps a single current lyric line, one translation and the close control', async () => {
  const previousWidth = window.innerWidth
  Object.defineProperty(window, 'innerWidth', {value: 400, configurable: true, writable: true})
  let view
  try {
    const layout = stageApi.validateFloatingLayoutPayload(safeLayoutPayload())
    assert.ok(layout)
    const frame = {
      id: 'track-compact',
      title: '测试歌曲',
      artist: '测试歌手',
      lines: [
        {timeMs: 0, text: '还没开口', translation: 'Before'},
        {timeMs: 1000, text: '满船清梦压星河', translation: 'Let the song carry the starry river'},
        {timeMs: 3000, text: '让歌词陪着你', translation: 'Lyrics stay with you'}
      ],
      position: 1.6,
      rate: 1,
      playing: true,
      biasMs: 0,
      subtitles: false,
      theme: 'dark',
      fontSize: 28,
      language: 'bilingual'
    }
    view = render(
      React.createElement(windowApi.FloatingLyricsSurface, {
        pluginWindow: true,
        frame,
        timeMs: 1600,
        fontSize: 28,
        locked: false,
        activeColor: '#b4f3e9',
        inactiveColor: '#91a6b5',
        alignment: 'edges',
        language: 'bilingual',
        update: () => undefined,
        control: () => undefined,
        onDrag: () => undefined,
        onClose: () => undefined,
        layout,
        layoutParams: {accent: '#51dbea'}
      })
    )
    const surface = view.container.querySelector('.floating-layout-surface')
    assert.ok(surface)
    assert.equal(surface.getAttribute('data-compact'), 'true')
    const lines = [...view.container.querySelectorAll('.floating-lyric-line')]
    assert.equal(lines.length, 1)
    assert.ok(lines[0].classList.contains('current'))
    assert.match(lines[0].textContent ?? '', /满船清梦压星河/)
    assert.equal(view.container.querySelectorAll('.floating-layout-translation').length, 1)
    assert.equal(view.container.querySelector('.floating-layout-translation')?.textContent, 'Let the song carry the starry river')
    assert.equal(view.container.querySelectorAll('.floating-layout-title strong').length, 1)
    assert.equal(view.container.querySelector('.floating-drag')?.textContent, '')
    assert.equal(view.container.querySelectorAll('.floating-layout-widget').length, 1)
    assert.equal(view.container.querySelector('.floating-layout-widget')?.textContent?.trim(), '')
    assert.deepEqual(
      [...view.container.querySelectorAll('button')].map(button => button.getAttribute('aria-label')),
      ['关闭歌词窗口']
    )
  } finally {
    view?.unmount()
    Object.defineProperty(window, 'innerWidth', {value: previousWidth, configurable: true, writable: true})
  }
})

test('clear.dream floating sample widget uses decoration instead of repeating title or translation', async () => {
  const sample = JSON.parse(await read('plugins/visual/clear.dream/widgets/lyrics-badge.json'))
  const accepts = []
  const visit = node => {
    if (!node) return
    if (node.type === 'region') accepts.push(...(Array.isArray(node.accept) ? node.accept : [node.accept]))
    for (const child of node.children ?? []) visit(child)
  }
  visit(sample.root)
  assert.equal(sample.accessibleName, '歌词徽标')
  assert.ok(accepts.length > 0)
  assert.equal(
    accepts.every(role => ['background', 'scene', 'visualizer'].includes(role)),
    true
  )
})

test('R33 host layout wiring covers app surfaces, readonly window layout and keeps R32 safety boundaries', async () => {
  const app = await read('src/app/App.tsx')
  const host = await read('src/features/lyrics/pluginWindowHost.ts')
  const stage = await read('src/features/lyrics/pluginWindowStage.ts')
  const windowComponent = await read('src/features/lyrics/FloatingLyricsWindow.tsx')
  const stageComponent = await read('src/features/lyrics/PluginLyricsStage.tsx')
  const layoutModel = await read('src/features/lyrics/floatingLyricsLayout.ts')
  const layoutView = await read('src/features/lyrics/FloatingLyricsLayoutView.tsx')
  const rustWindow = await read('src-tauri/src/interface/plugin_window.rs')
  const editorPreview = await read('src/features/settings/CompositionPreview.tsx')
  const editorData = await read('src/features/settings/compositionEditorData.ts')
  assert.ok(app.includes("resolveVisualSurfaceLayout(visualSelection, visualComposition, ['layout:lyrics', 'layout:player']"))
  assert.ok(app.includes("resolveVisualSurfaceLayout(visualSelection, visualComposition, 'compact-player')"))
  assert.ok(app.includes("['layout:mini-player']"))
  assert.ok(app.includes('isBuiltinLayoutSurface'))
  assert.equal(app.includes('isBuiltinSurface('), false)
  assert.equal(app.includes('floating-lyrics'), false)
  assert.match(stage, /const STAGE_TARGET = \/\^region:\(\?:player\\\.lyrics\|lyrics\\\./)
  assert.match(stage, /entry\.kind !== 'plugin' \|\| entry\.category !== 'effects' \|\| !isPluginWindowStageTarget\(entry\.target\)/)
  assert.match(stage, /buildFloatingLayoutRequest/)
  assert.match(stage, /validateFloatingLayoutPayload/)
  assert.match(layoutModel, /FLOATING_LAYOUT_TARGET = 'layout:floating-lyrics'/)
  assert.match(layoutModel, /normalizeFloatingLayoutNode/)
  assert.match(layoutModel, /validateFloatingLayoutPayload/)
  assert.match(layoutView, /floating-layout-widget/)
  assert.match(layoutView, /floating-layout-translation/)
  assert.match(editorPreview, /FloatingLyricsLayoutPreview/)
  assert.match(editorPreview, /buildFloatingLayoutModel/)
  assert.match(editorData, /layout:floating-lyrics/)
  assert.match(rustWindow, /entry\.category != "effects"/)
  assert.match(rustWindow, /resolve_layout_request/)
  assert.match(rustWindow, /sanitize_layout_node/)
  assert.match(rustWindow, /document_surface_allows/)
  assert.match(rustWindow, /add_stage_plugin/)
  assert.match(rustWindow, /floating-lyrics/)
  const readonlyView = await read('src/features/visual/VisualLayoutViewReadOnly.tsx')
  assert.ok(layoutView.includes('<VisualLayoutViewReadOnly'))
  assert.ok(readonlyView.includes('resolveReadOnlyVisualRegionPlan'))
  for (const source of [host, stage, windowComponent, stageComponent, layoutModel, layoutView, readonlyView]) {
    assert.doesNotMatch(source, /['"][^'"]*\/VisualLayoutView(?:\.tsx)?['"]|VisualHostControl|VisualWidgetRuntime|layoutHostCapabilities/)
    assert.doesNotMatch(source, /dangerouslySetInnerHTML/)
  }
  assert.doesNotMatch(layoutView, /<button|<input|<select|<textarea|onClick|role="slider"|VisualHostControl|VisualWidgetRuntime|layoutHostCapabilities/)
  assert.match(windowComponent, /\{!pluginWindow && \(\s*<footer className="floating-controls">/)
  assert.match(windowComponent, /pluginWindow\s*\?\s*'关闭歌词窗口'/)
})
