// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {act, cleanup, fireEvent, render, waitFor, within} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import type {VisualExtension, VisualLayoutNode} from '../src/features/visual/index'

const playerFixture = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const state: Record<string, unknown> = {
    current: {id: 'track:1', title: '清梦测试曲', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 120},
    queue: [],
    status: 'playing',
    progressSeconds: 30,
    durationSeconds: 120,
    volume: 0.5,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1
  }
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  return {state, listeners, notify}
})

vi.mock('@tauri-apps/api/core', () => ({invoke: async () => null, isTauri: () => false}))
vi.mock('@tauri-apps/api/event', () => ({listen: async () => () => undefined, emitTo: async () => undefined}))
vi.mock('@tauri-apps/api/window', () => ({getCurrentWindow: () => ({startDragging: async () => undefined})}))
vi.mock('../src/features/player/playerStore', async () => {
  const React = await import('react')
  function usePlayerStore<T>(selector: (state: Record<string, unknown>) => T): T {
    return React.useSyncExternalStore(
      listener => {
        playerFixture.listeners.add(listener)
        return () => playerFixture.listeners.delete(listener)
      },
      () => selector(playerFixture.state),
      () => selector(playerFixture.state)
    )
  }
  usePlayerStore.getState = () => playerFixture.state
  usePlayerStore.setState = (patch: unknown) => {
    const next = typeof patch === 'function' ? (patch as (state: typeof playerFixture.state) => unknown)(playerFixture.state) : patch
    if (next && typeof next === 'object') Object.assign(playerFixture.state, next)
    playerFixture.notify()
  }
  usePlayerStore.subscribe = (listener: () => void) => {
    playerFixture.listeners.add(listener)
    return () => playerFixture.listeners.delete(listener)
  }
  return {
    usePlayerStore,
    logicalPlaybackIdentity: () => 'preview-session',
    getPlayerReadonlyState: () => playerFixture.state,
    playbackClock: () => Number(playerFixture.state.progressSeconds ?? 0),
    playbackRates: [0.5, 1, 1.25, 1.5, 2],
    reloadCurrentAudioSource: () => undefined
  }
})

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: StubResizeObserver})
Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  writable: true,
  value: (query: string) => ({
    media: query,
    matches: query.includes('prefers-reduced-motion'),
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false
  })
})

const {CompositionEditorDialog, PlayerCompositionSettings} = await import('../src/features/settings/PlayerCompositionSettings')
const visual = await import('../src/features/visual/index')
const {dispatchBack, installOverlayBack} = await import('../src/shared/overlayStack')

installOverlayBack()

const ALL_PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
const VISUAL_STATE_KEY = 'bilimusic.visual.state.v2'
const VISUAL_STATE_LOCK_KEY = 'bilimusic.visual.state.v2.lock'

type ParityCase = {
  readonly id: string
  readonly manifest: Record<string, unknown>
  readonly files: Record<string, Record<string, unknown> | string>
}
type Fixture = {readonly cases: readonly ParityCase[]}

const fixture = JSON.parse(await readFile(`${process.cwd()}/tests/fixtures/m13-parity.json`, 'utf8')) as Fixture
const positive = fixture.cases.find(item => item.id === 'options-valid-and-basic-all-types')!
const parityManifest = structuredClone(positive.manifest) as Record<string, unknown>
const paritySourceDocuments = new Map<string, Record<string, unknown>>()
for (const category of ['layouts', 'widgets', 'effects', 'presets'] as const) {
  for (const entry of (parityManifest.contributes as Record<string, {readonly id: string}[]>)[category] ?? []) {
    paritySourceDocuments.set(`${String(parityManifest.id)}/${category}/${entry.id}`, structuredClone(positive.files[`${category}/${entry.id}.json`] as Record<string, unknown>))
  }
}

type PluginPack = {
  readonly extension: VisualExtension
  readonly documents: Map<string, unknown>
}

function buildParityPack(): PluginPack {
  return {
    extension: {
      manifest: structuredClone(parityManifest) as never,
      grants: [],
      digest: 'parity-options-digest'
    },
    documents: new Map([...paritySourceDocuments].map(([key, value]) => [key, structuredClone(value)]))
  }
}

function buildSimplePack(id: string, title: string, presetId: string, presetTitle: string): PluginPack {
  const layoutRef = `${id}/layouts/player`
  const manifest = {
    id,
    version: '1.0.0',
    hostApiVersion: 2,
    platforms: [...ALL_PLATFORMS],
    permissions: [],
    contributes: {
      layouts: [{id: 'player', title, entry: 'layouts/player.json'}],
      presets: [{id: presetId, title: presetTitle, entry: `presets/${presetId}.json`}]
    }
  }
  const layout = {
    schema: 1,
    surface: 'player',
    platforms: [...ALL_PLATFORMS],
    capabilities: ['visual.layout'],
    root: {
      type: 'column',
      id: 'root',
      children: [
        {type: 'component', ref: 'host/controls/playPause'},
        {type: 'region', id: 'player.accessory', accept: 'widget', optional: true}
      ]
    }
  }
  const preset = {
    schema: 1,
    layout: layoutRef,
    capabilities: ['visual.presets'],
    platforms: [...ALL_PLATFORMS]
  }
  return {
    extension: {manifest, grants: [], digest: `${id}-digest`} as VisualExtension,
    documents: new Map<string, unknown>([
      [layoutRef, layout],
      [`${id}/presets/${presetId}`, preset]
    ])
  }
}

async function setupHost(options: {readonly packs?: readonly PluginPack[]; readonly platform?: string; readonly device?: string} = {}) {
  const packs = options.packs ?? []
  const extensions = packs.map(pack => pack.extension)
  const documents = new Map<string, unknown>()
  for (const pack of packs) for (const [key, doc] of pack.documents) documents.set(key, doc)
  const values = new Map<string, string>()
  const writes: {readonly key: string; readonly value: string}[] = []
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, String(value))
      if (key !== VISUAL_STATE_LOCK_KEY) writes.push({key, value: String(value)})
    },
    removeItem: (key: string) => {
      values.delete(key)
    }
  }
  const stopHost = visual.installVisualHost({
    storage,
    loadDocument: async request => {
      const found = documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (found === undefined) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(found)}
    }
  })
  const stopComposition = visual.installVisualComposition({storage})
  await visual.refreshVisualExtensions(extensions, {platform: options.platform ?? 'macos', device: options.device ?? 'desktop', reducedMotion: false})
  await visual.whenVisualSelectionSettled()
  return {
    values,
    writes,
    stateWrites: () => writes.filter(write => write.key === VISUAL_STATE_KEY),
    stop: () => {
      stopComposition()
      stopHost()
    }
  }
}

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const node = root.querySelector<T>(selector)
  if (!node) throw new Error(`missing ${selector}`)
  return node
}

function paramBlocks(container: ParentNode, label: string): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('.composition-param')].filter(block => block.querySelector('.composition-param-label label')?.textContent === label)
}

function styleText(container: ParentNode) {
  return [...container.querySelectorAll('style')].map(node => node.textContent ?? '').join('\n')
}

async function chooseSelectOption(container: HTMLElement, label: string, optionName: string) {
  const trigger = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')).find(button => button.getAttribute('aria-label') === label)
  if (!trigger) throw new Error(`missing select ${label}`)
  fireEvent.click(trigger)
  let listbox: HTMLElement | undefined
  await waitFor(() => {
    listbox = Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]')).find(element => element.getAttribute('aria-label') === label)
    expect(listbox !== undefined).toBe(true)
  })
  const option = listbox ? Array.from(listbox.querySelectorAll<HTMLButtonElement>('button[role="option"]')).find(button => (button.textContent ?? '').trim() === optionName) : undefined
  if (!option) throw new Error(`missing option ${optionName}`)
  fireEvent.click(option)
  await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'))
}

function persistedOptionOverrides(values: Map<string, string>, scope: string, compositionRef: string) {
  const raw = values.get(VISUAL_STATE_KEY)
  if (!raw) return undefined
  const parsed = JSON.parse(raw) as {composition?: {optionParams?: Record<string, Record<string, Record<string, unknown>>>}}
  return parsed.composition?.optionParams?.[scope]?.[compositionRef]
}

function findRegionHidden(root: VisualLayoutNode | undefined, regionId: string): boolean | undefined {
  if (!root) return undefined
  if (root.type === 'region' && root.id === regionId) return root.hidden === true
  for (const child of root.children ?? []) {
    const found = findRegionHidden(child, regionId)
    if (found !== undefined) return found
  }
  return undefined
}

beforeEach(() => {
  playerFixture.notify()
})

afterEach(() => {
  cleanup()
})

describe('R53 declarative options UI and built-in M13 path', () => {
  test('built-in player declares real M13 options, renders basic tweaks directly, expands more on demand, and applies via the shared appearance pipeline', async () => {
    const host = await setupHost()
    try {
      const initialSnapshot = visual.getVisualSelection()
      expect(visual.isBuiltinCompositionSnapshot(initialSnapshot)).toBe(true)
      expect(visual.visualActiveCompositionRef(initialSnapshot)).toBe(visual.BUILTIN_PLAYER_COMPOSITION_REF)
      expect(visual.visualActivePresetOptions(initialSnapshot).map(option => option.id)).toEqual(['lyric_scale', 'show_cover', 'show_mode', 'lyric_align', 'lyric_opacity'])
      expect(visual.resolveEffectiveVisualParams(initialSnapshot, visual.getVisualComposition())).toEqual({})

      render(<CompositionEditorDialog onClose={() => undefined} />)
      await waitFor(() => expect(document.querySelector('.composition-editor[data-composition-mode="select"]') !== null).toBe(true))
      const editor = requiredElement<HTMLElement>(document, '.composition-editor')
      await waitFor(() => expect(editor.querySelector('.composition-preview-surface [data-region="player.cover"]') !== null).toBe(true))

      const panel = requiredElement<HTMLElement>(editor, '.composition-picker .composition-params-panel')
      expect(panel.getAttribute('aria-label')).toBe('基础微调')
      expect(paramBlocks(panel, '歌词字号')).toHaveLength(1)
      expect(paramBlocks(panel, '显示封面')).toHaveLength(1)
      expect(paramBlocks(panel, '显示播放模式')).toHaveLength(0)
      expect(paramBlocks(panel, '歌词对齐')).toHaveLength(0)
      expect(paramBlocks(panel, '非当前歌词透明度')).toHaveLength(0)

      const moreButton = requiredElement<HTMLButtonElement>(panel, '[data-focus="composition-params-more"]')
      expect(moreButton.getAttribute('aria-expanded')).toBe('false')
      expect(moreButton.textContent).toContain('3 项')

      // Basic tweaks mutate draft and preview immediately without writing formal storage.
      const coverCheckbox = requiredElement<HTMLInputElement>(paramBlocks(panel, '显示封面')[0], 'input[type="checkbox"]')
      expect(coverCheckbox.checked).toBe(true)
      const indicator = requiredElement<HTMLElement>(paramBlocks(panel, '显示封面')[0], '.playback-setting-switch')
      expect(indicator.dataset.enabled).toBe('true')
      fireEvent.click(requiredElement<HTMLElement>(paramBlocks(panel, '显示封面')[0], '.composition-param-label label'))
      await waitFor(() => expect(indicator.dataset.enabled).toBe('false'))
      await waitFor(() => expect(editor.querySelector('.composition-preview-surface [data-region="player.cover"]') === null).toBe(true))
      expect(editor.querySelector('.composition-preview-surface [data-focus="visual:lyrics-toggle"]')).toBeNull()
      fireEvent.click(coverCheckbox)
      await waitFor(() => expect(editor.querySelector('.composition-preview-surface [data-region="player.cover"]') !== null).toBe(true))
      fireEvent.click(coverCheckbox)
      await waitFor(() => expect(editor.querySelector('.composition-preview-surface [data-region="player.cover"]') === null).toBe(true))
      expect(editor.querySelector('.composition-preview-surface [data-focus="visual:lyrics-toggle"]')).toBeNull()
      const lyricRange = requiredElement<HTMLInputElement>(paramBlocks(panel, '歌词字号')[0], 'input[type="range"]')
      fireEvent.change(lyricRange, {target: {value: '1.25'}})
      await waitFor(() => expect(editor.querySelector('.composition-preview-frame')?.getAttribute('data-preview-lyric-scale')).toBe('1.25'))
      expect(host.stateWrites()).toHaveLength(0)

      // Expanding "更多选项" keeps focus on the toggle and reveals advanced built-in options.
      moreButton.focus()
      fireEvent.click(moreButton)
      await waitFor(() => expect(moreButton.getAttribute('aria-expanded')).toBe('true'))
      expect(document.activeElement === moreButton).toBe(true)
      expect(paramBlocks(panel, '显示播放模式')).toHaveLength(1)
      expect(paramBlocks(panel, '歌词对齐')).toHaveLength(1)
      expect(paramBlocks(panel, '非当前歌词透明度')).toHaveLength(1)

      const modeCheckbox = requiredElement<HTMLInputElement>(paramBlocks(panel, '显示播放模式')[0], 'input[type="checkbox"]')
      fireEvent.click(modeCheckbox)
      await waitFor(() => expect(editor.querySelector('.composition-preview-surface [data-region="player.mode"]') === null).toBe(true))

      await chooseSelectOption(paramBlocks(panel, '歌词对齐')[0], '歌词对齐', '左对齐')
      await waitFor(() => expect(styleText(editor)).toContain('text-align:start'))
      expect(editor.querySelector('.builtin-page-layout > .presentation-boundary > [data-layout-id="player.page"]') !== null).toBe(true)

      const opacityRange = requiredElement<HTMLInputElement>(paramBlocks(panel, '非当前歌词透明度')[0], 'input[type="range"]')
      fireEvent.change(opacityRange, {target: {value: '0.4'}})
      await waitFor(() => expect(styleText(editor)).toContain('opacity:0.4'))

      // Collapsing "更多选项" summarizes how many advanced options were changed.
      fireEvent.click(moreButton)
      await waitFor(() => expect(moreButton.getAttribute('aria-expanded')).toBe('false'))
      expect(moreButton.textContent).toContain('3 项 · 3 项已改')
      expect(host.stateWrites()).toHaveLength(0)

      fireEvent.click(requiredElement<HTMLButtonElement>(editor, '[data-focus="composition-apply"]'))
      await waitFor(() =>
        expect(persistedOptionOverrides(host.values, 'desktop', visual.BUILTIN_PLAYER_COMPOSITION_REF)).toEqual({
          lyric_align: 'start',
          lyric_opacity: 0.4,
          lyric_scale: 1.25,
          show_cover: false,
          show_mode: false
        })
      )
      expect(host.stateWrites()).toHaveLength(1)

      // Real playback surface resolution reads the exact same M13 appearance output.
      const resolved = visual.resolveVisualSurfaceLayout(visual.getVisualSelection(), visual.getVisualComposition(), 'player')
      expect(findRegionHidden(resolved?.layout.root, 'player.cover')).toBe(true)
      expect(findRegionHidden(resolved?.layout.root, 'player.mode')).toBe(true)
      expect(visual.visualStyleOverridesForLayout(resolved?.appearance, 'layout:player', resolved?.layoutRef ?? '')).toEqual([
        {node: 'player.lyrics', part: 'lyrics.line', property: 'text-align', value: 'start'},
        {node: 'player.lyrics', part: 'lyrics.inactive', property: 'opacity', value: '0.4'}
      ])
      expect(visual.resolveVisualLyricScale(visual.getVisualSelection(), visual.getVisualComposition())).toBeCloseTo(1.25)
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('car platform gates non-car built-in style options while legacy lyric_scale stays visible and synchronized', async () => {
    const carHost = await setupHost({platform: 'car', device: 'car'})
    try {
      render(<CompositionEditorDialog large onClose={() => undefined} />)
      await waitFor(() => expect(document.querySelector('.composition-editor[data-composition-mode="select"]') !== null).toBe(true))
      const panel = requiredElement<HTMLElement>(document, '.composition-picker .composition-params-panel')
      expect(paramBlocks(panel, '歌词字号')).toHaveLength(1)
      expect(paramBlocks(panel, '显示封面')).toHaveLength(1)
      const more = requiredElement<HTMLButtonElement>(panel, '[data-focus="composition-params-more"]')
      expect(more.textContent).toContain('1 项')
      fireEvent.click(more)
      await waitFor(() => expect(paramBlocks(panel, '显示播放模式')).toHaveLength(1))
      expect(paramBlocks(panel, '歌词对齐')).toHaveLength(0)
      expect(paramBlocks(panel, '非当前歌词透明度')).toHaveLength(0)
    } finally {
      cleanup()
      carHost.stop()
    }

    const legacyHost = await setupHost()
    try {
      visual.setVisualComposition(visual.normalizeVisualComposition({version: 1, params: {}, layouts: {}, paramsByScope: {desktop: {lyric_scale: 1.2}}}))
      await visual.whenVisualSelectionSettled()
      render(<CompositionEditorDialog onClose={() => undefined} />)
      await waitFor(() => expect(document.querySelector('.composition-editor[data-composition-mode="select"]') !== null).toBe(true))
      const panel = requiredElement<HTMLElement>(document, '.composition-picker .composition-params-panel')
      const range = requiredElement<HTMLInputElement>(paramBlocks(panel, '歌词字号')[0], 'input[type="range"]')
      expect(range.value).toBe('1.2')
      expect(paramBlocks(panel, '歌词字号')[0].querySelector('output')?.textContent).toBe('1.2')
      expect(paramBlocks(panel, '歌词字号')[0].querySelector('[aria-label="重置参数 歌词字号"]') === null).toBe(true)

      // Override via the M13 option control, then adjust from the legacy lyrics panel to verify both stay in sync.
      fireEvent.change(range, {target: {value: '1.3'}})
      await waitFor(() => expect(document.querySelector('.composition-preview-frame')?.getAttribute('data-preview-lyric-scale')).toBe('1.3'))
      fireEvent.click(requiredElement<HTMLButtonElement>(document, '[data-focus="composition-open-advanced"]'))
      await waitFor(() => expect(document.querySelector('[data-focus="composition-category-lyrics"]') !== null).toBe(true))
      fireEvent.click(requiredElement<HTMLButtonElement>(document, '[data-focus="composition-category-lyrics"]'))
      const legacySlider = requiredElement<HTMLInputElement>(document, '#composition-lyric-scale')
      expect(legacySlider.value).toBe('130')
      fireEvent.change(legacySlider, {target: {value: '115'}})
      await waitFor(() => expect(document.querySelector('.composition-preview-frame')?.getAttribute('data-preview-lyric-scale')).toBe('1.15'))
      fireEvent.click(requiredElement<HTMLButtonElement>(document, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(visual.getVisualComposition().paramsByScope?.desktop?.lyric_scale).toBeCloseTo(1.15))
      expect(visual.getVisualComposition().optionParams?.desktop?.[visual.BUILTIN_PLAYER_COMPOSITION_REF]).toBeUndefined()
    } finally {
      cleanup()
      legacyHost.stop()
    }
  })

  test('R49 parity preset in select mode shows grouped basic options, collapses advanced options, reacts to conditions, and hides empty forms for optionless presets', async () => {
    const host = await setupHost({packs: [buildParityPack(), buildSimplePack('simple.pkg', '极简布局', 'plain', '无选项搭配')]})
    try {
      render(<CompositionEditorDialog onClose={() => undefined} />)
      await waitFor(() => expect(document.querySelector('[data-focus="composition-choice-0"]') !== null).toBe(true))
      fireEvent.click(requiredElement<HTMLButtonElement>(document, '[data-focus="composition-choice-0"]'))
      await waitFor(() => expect(document.querySelectorAll('.visual-layout-component[data-ref="parity.options/widgets/dial"]').length).toBe(2))

      const panel = requiredElement<HTMLElement>(document, '.composition-picker .composition-params-panel')
      expect(panel.querySelector('[aria-label="外观"]') !== null).toBe(true)
      expect(panel.querySelector('[aria-label="文本"]') !== null).toBe(true)
      for (const label of ['强调色', '刻度', '短句', '显示附件', '光晕', '显示转盘']) expect(paramBlocks(panel, label)).toHaveLength(1)
      expect(paramBlocks(panel, '主色')).toHaveLength(0)
      expect(paramBlocks(panel, '强度')).toHaveLength(0)
      expect(paramBlocks(panel, '模式')).toHaveLength(0)
      expect(paramBlocks(panel, '透明度')).toHaveLength(0)
      expect(paramBlocks(panel, '排列')).toHaveLength(0)

      fireEvent.change(requiredElement<HTMLInputElement>(paramBlocks(panel, '短句')[0], 'input[type="text"]'), {target: {value: 'KEEP'}})
      const more = requiredElement<HTMLButtonElement>(panel, '[data-focus="composition-params-more"]')
      fireEvent.click(more)
      await waitFor(() => expect(paramBlocks(panel, '模式')).toHaveLength(1))
      await chooseSelectOption(paramBlocks(panel, '模式')[0], '模式', '乙')
      await waitFor(() => expect(paramBlocks(panel, '短句')).toHaveLength(0))
      await chooseSelectOption(paramBlocks(panel, '模式')[0], '模式', '甲')
      await waitFor(() => expect(paramBlocks(panel, '短句')).toHaveLength(1))
      expect(requiredElement<HTMLInputElement>(paramBlocks(panel, '短句')[0], 'input[type="text"]').value).toBe('KEEP')

      // Switching to a preset without options removes the options panel completely (no empty form or leaked technical params).
      fireEvent.click(requiredElement<HTMLButtonElement>(document, '[data-focus="composition-choice-1"]'))
      await waitFor(() => expect(document.querySelector('.composition-params-panel') === null).toBe(true))
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('single-item reset restores focus to each control type and per-composition restore stays scoped and undoable', async () => {
    const host = await setupHost({packs: [buildParityPack()]})
    try {
      let seeded = visual.normalizeVisualComposition({version: 1, params: {}, layouts: {}})
      const alignDecl = visual.BUILTIN_PLAYER_OPTIONS.find(option => option.id === 'lyric_align')!
      seeded = visual.withVisualOptionParam(seeded, 'lyric_align', 'end', {
        compositionRef: visual.BUILTIN_PLAYER_COMPOSITION_REF,
        scope: 'device',
        device: 'phone',
        platform: 'ios',
        declaration: alignDecl
      })
      seeded = visual.withVisualOptionParam(seeded, 'lyric_align', 'start', {
        compositionRef: visual.BUILTIN_PLAYER_COMPOSITION_REF,
        scope: 'device',
        device: 'desktop',
        platform: 'macos',
        declaration: alignDecl
      })
      visual.setVisualComposition(seeded)
      await visual.whenVisualSelectionSettled()

      render(<CompositionEditorDialog onClose={() => undefined} />)
      await waitFor(() => expect(document.querySelector('.composition-picker .composition-params-panel') !== null).toBe(true))
      const panel = requiredElement<HTMLElement>(document, '.composition-picker .composition-params-panel')

      // Boolean reset restores focus to the checkbox control.
      const coverCheckbox = requiredElement<HTMLInputElement>(paramBlocks(panel, '显示封面')[0], 'input[type="checkbox"]')
      fireEvent.click(coverCheckbox)
      const resetCover = await waitFor(() => requiredElement<HTMLButtonElement>(paramBlocks(panel, '显示封面')[0], '[aria-label="重置参数 显示封面"]'))
      resetCover.focus()
      fireEvent.click(resetCover)
      await waitFor(() => expect(paramBlocks(panel, '显示封面')[0].querySelector('[aria-label="重置参数 显示封面"]') === null).toBe(true))
      expect(document.activeElement === coverCheckbox).toBe(true)

      // Number range reset restores focus to the slider.
      const lyricRange = requiredElement<HTMLInputElement>(paramBlocks(panel, '歌词字号')[0], 'input[type="range"]')
      fireEvent.change(lyricRange, {target: {value: '1.2'}})
      const resetLyric = await waitFor(() => requiredElement<HTMLButtonElement>(paramBlocks(panel, '歌词字号')[0], '[aria-label="重置参数 歌词字号"]'))
      resetLyric.focus()
      fireEvent.click(resetLyric)
      await waitFor(() => expect(paramBlocks(panel, '歌词字号')[0].querySelector('[aria-label="重置参数 歌词字号"]') === null).toBe(true))
      expect(document.activeElement === lyricRange).toBe(true)

      // Select reset restores focus to the combobox trigger.
      fireEvent.click(requiredElement<HTMLButtonElement>(panel, '[data-focus="composition-params-more"]'))
      const alignTrigger = await waitFor(() => requiredElement<HTMLButtonElement>(paramBlocks(panel, '歌词对齐')[0], 'button[role="combobox"]'))
      expect(alignTrigger.textContent).toContain('左对齐')
      const resetAlign = requiredElement<HTMLButtonElement>(paramBlocks(panel, '歌词对齐')[0], '[aria-label="重置参数 歌词对齐"]')
      resetAlign.focus()
      fireEvent.click(resetAlign)
      await waitFor(() => expect(paramBlocks(panel, '歌词对齐')[0].querySelector('[aria-label="重置参数 歌词对齐"]') === null).toBe(true))
      expect(document.activeElement === alignTrigger).toBe(true)

      // Undo brings back desktop override, then per-composition restore clears only desktop and stays undoable.
      fireEvent.click(requiredElement<HTMLButtonElement>(document, '[data-focus="composition-undo"]'))
      await waitFor(() => expect(paramBlocks(panel, '歌词对齐')[0].querySelector('[aria-label="重置参数 歌词对齐"]') !== null).toBe(true))
      expect(alignTrigger.textContent).toContain('左对齐')
      fireEvent.click(requiredElement<HTMLButtonElement>(panel, '[data-focus="composition-reset-composition"]'))
      await waitFor(() => expect(paramBlocks(panel, '歌词对齐')[0].querySelector('[aria-label="重置参数 歌词对齐"]') === null).toBe(true))
      fireEvent.click(requiredElement<HTMLButtonElement>(document, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(visual.getVisualComposition().optionParams?.desktop?.[visual.BUILTIN_PLAYER_COMPOSITION_REF]).toBeUndefined())
      expect(visual.getVisualComposition().optionParams?.phone?.[visual.BUILTIN_PLAYER_COMPOSITION_REF]).toEqual({lyric_align: 'end'})
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('unsaved exit confirmation layers above the editor, preserves draft on stay, and restores opener focus on discard', async () => {
    const host = await setupHost()
    try {
      const view = render(<PlayerCompositionSettings />)
      const opener = requiredElement<HTMLButtonElement>(view.container, 'button.composition-setting')
      opener.focus()
      fireEvent.click(opener)

      await waitFor(() => expect(document.querySelector('.composition-editor[data-composition-mode="select"]') !== null).toBe(true))
      const coverCheckbox = requiredElement<HTMLInputElement>(paramBlocks(document, '显示封面')[0], 'input[type="checkbox"]')
      fireEvent.click(coverCheckbox)
      await waitFor(() => expect(document.querySelector('.composition-preview-surface [data-region="player.cover"]') === null).toBe(true))
      expect(host.stateWrites()).toHaveLength(0)

      // Cancel button discards draft without closing or writing storage.
      fireEvent.click(requiredElement<HTMLButtonElement>(document, '[data-focus="composition-discard"]'))
      await waitFor(() => expect(document.querySelector('.composition-preview-surface [data-region="player.cover"]') !== null).toBe(true))
      expect(host.stateWrites()).toHaveLength(0)

      // Dirty back/Escape opens the stacked confirmation dialog above the editor layer.
      const nextCoverCheckbox = requiredElement<HTMLInputElement>(paramBlocks(document, '显示封面')[0], 'input[type="checkbox"]')
      nextCoverCheckbox.focus()
      fireEvent.click(nextCoverCheckbox)
      await waitFor(() => expect(document.querySelector('.composition-status-badge')?.textContent).toBe('1 项未应用'))
      act(() => {
        dispatchBack()
      })
      const confirmDialog = await waitFor(() => {
        const node = document.querySelector<HTMLElement>('.composition-confirm-dialog')
        expect(node !== null).toBe(true)
        return node!
      })
      const confirmLayer = confirmDialog.closest('.composition-confirm-layer')
      expect(confirmLayer !== null).toBe(true)
      expect(confirmLayer?.classList.contains('collection-dialog-stacked-layer')).toBe(true)

      // Staying keeps the draft intact and returns focus inside the editor.
      fireEvent.click(within(confirmDialog).getByRole('button', {name: '继续编辑'}))
      await waitFor(() => expect(document.querySelector('.composition-confirm-dialog') === null).toBe(true))
      expect(document.querySelector('.composition-status-badge')?.textContent).toBe('1 项未应用')
      expect(document.querySelector('.composition-editor')?.contains(document.activeElement)).toBe(true)

      // Closing via dialog close button prompts again; discarding closes without writing and returns focus to the settings trigger.
      fireEvent.click(requiredElement<HTMLButtonElement>(document, '.composition-dialog [data-standard-dialog-close]'))
      const confirmAgain = await waitFor(() => requiredElement<HTMLElement>(document, '.composition-confirm-dialog'))
      fireEvent.click(within(confirmAgain).getByRole('button', {name: '放弃修改'}))
      await waitFor(() => expect(document.querySelector('.composition-editor') === null).toBe(true))
      expect(host.stateWrites()).toHaveLength(0)
      expect(document.activeElement === opener).toBe(true)
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('mobile picker removes duplicated device copy, places basic tweaks after the bounded long preset list, and keeps read-only preview locked', async () => {
    const packs = Array.from({length: 11}, (_, index) => buildSimplePack(`pack${index}.pkg`, `布局${index}`, 'main', `搭配 ${index}`))
    const host = await setupHost({packs, platform: 'ios', device: 'phone'})
    try {
      render(<CompositionEditorDialog onClose={() => undefined} />)
      await waitFor(() => expect(document.querySelectorAll('.composition-choice').length).toBe(12))
      const editor = requiredElement<HTMLElement>(document, '.composition-editor')
      expect(editor.querySelector('.composition-device-chip')?.textContent).toBe('当前设备 · 手机')
      const statusText = editor.querySelector('.composition-picker-status')?.textContent ?? ''
      expect(statusText).not.toContain('手机')
      expect(statusText).not.toContain('本机')
      expect(statusText).not.toContain('当前设备')
      expect(editor.querySelector('.composition-picker-count')?.textContent).toBe('12 款可用')

      const grid = requiredElement<HTMLElement>(editor, '.composition-choice-grid')
      const panel = requiredElement<HTMLElement>(editor, '.composition-picker .composition-params-panel')
      expect(Boolean(grid.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
      expect(paramBlocks(panel, '歌词字号')).toHaveLength(1)
      expect(paramBlocks(panel, '显示封面')).toHaveLength(1)

      // Enter advanced editing, verify all 4 panels remain available, then switch to read-only desktop preview.
      fireEvent.click(requiredElement<HTMLButtonElement>(editor, '[data-focus="composition-open-advanced"]'))
      await waitFor(() => expect(editor.querySelectorAll('.composition-category').length).toBe(4))
      fireEvent.click(requiredElement<HTMLButtonElement>(editor, '[data-focus="composition-category-advanced"]'))
      await chooseSelectOption(requiredElement<HTMLElement>(editor, '#composition-panel-advanced'), '选择预览设备', '桌面 · 1280px')
      fireEvent.click(requiredElement<HTMLButtonElement>(editor, '[data-focus="composition-back-to-select"]'))
      await waitFor(() => expect(editor.querySelector('.composition-picker-readonly') !== null).toBe(true))
      const lockedPanel = requiredElement<HTMLElement>(editor, '.composition-picker .composition-params-panel')
      expect(requiredElement<HTMLInputElement>(paramBlocks(lockedPanel, '显示封面')[0], 'input[type="checkbox"]').disabled).toBe(true)
      expect(requiredElement<HTMLInputElement>(paramBlocks(lockedPanel, '歌词字号')[0], 'input[type="range"]').disabled).toBe(true)
      expect(requiredElement<HTMLButtonElement>(lockedPanel, '[data-focus="composition-reset-composition"]').disabled).toBe(true)
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('import dialog labels built-in option diffs with readable author labels', async () => {
    const host = await setupHost()
    try {
      render(<CompositionEditorDialog onClose={() => undefined} />)
      await waitFor(() => expect(document.querySelector('[data-focus="composition-more"]') !== null).toBe(true))
      fireEvent.click(requiredElement<HTMLButtonElement>(document, '[data-focus="composition-more"]'))
      const menu = await waitFor(() => requiredElement<HTMLElement>(document, '.composition-more-menu[role="menu"]'))
      fireEvent.click(within(menu).getByRole('menuitem', {name: '导入搭配 JSON'}))
      const dialog = await waitFor(() => requiredElement<HTMLElement>(document, '.composition-import-dialog'))
      const payload = {
        kind: 'bilimusic.composition',
        schema: 1,
        intents: visual.getVisualIntents(),
        composition: {
          version: 1,
          params: {},
          layouts: {},
          optionParams: {desktop: {[visual.BUILTIN_PLAYER_COMPOSITION_REF]: {show_cover: false, lyric_align: 'start'}}}
        }
      }
      fireEvent.change(requiredElement<HTMLTextAreaElement>(dialog, 'textarea'), {target: {value: JSON.stringify(payload)}})
      fireEvent.click(within(dialog).getByRole('button', {name: '解析并检查依赖'}))
      await waitFor(() => expect(dialog.querySelector('.composition-import-preview') !== null).toBe(true))
      expect(dialog.querySelector('.composition-import-preview')?.textContent).toContain('显示封面')
      expect(dialog.querySelector('.composition-import-preview')?.textContent).toContain('歌词对齐')
    } finally {
      cleanup()
      host.stop()
    }
  })
})
