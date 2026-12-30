// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {act, cleanup, fireEvent, render, waitFor, within} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {VisualExtension} from '../src/features/visual/index'

const playerFixture = vi.hoisted(() => {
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
  const listeners = new Set<() => void>()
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

let viewportWidth = 1024
const mediaQueryListeners = new Set<() => void>()

function mediaQueryMatches(query: string) {
  const max = /max-width:\s*(\d+)px/.exec(query)
  if (max) return viewportWidth <= Number(max[1])
  const min = /min-width:\s*(\d+)px/.exec(query)
  if (min) return viewportWidth >= Number(min[1])
  return false
}

function setViewportWidth(width: number) {
  viewportWidth = width
  for (const listener of [...mediaQueryListeners]) listener()
}

Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  writable: true,
  value: (query: string) => {
    const listeners = new Set<() => void>()
    const subscribe = (listener: () => void) => {
      listeners.add(listener)
      const relay = () => listener()
      mediaQueryListeners.add(relay)
      return relay
    }
    const unsubscribe = (relay: (() => void) | undefined) => {
      if (relay) mediaQueryListeners.delete(relay)
    }
    const relays = new Map<() => void, () => void>()
    return {
      media: query,
      get matches() {
        return mediaQueryMatches(query)
      },
      onchange: null,
      addListener: (listener: () => void) => subscribe(listener),
      removeListener: () => undefined,
      addEventListener: (_type: string, listener: () => void) => {
        const relay = subscribe(listener)
        relays.set(listener, relay)
      },
      removeEventListener: (_type: string, listener: () => void) => {
        unsubscribe(relays.get(listener))
        relays.delete(listener)
      },
      dispatchEvent: () => false
    }
  }
})

const {CompositionEditor} = await import('../src/features/settings/PlayerCompositionSettings')
const visual = await import('../src/features/visual/index')
const {advanceAccountEpoch} = await import('../src/services/accountScope')

const VISUAL_STATE_KEY = 'bilimusic.visual.state.v2'
const VISUAL_STATE_LOCK_KEY = 'bilimusic.visual.state.v2.lock'
const PRESET_REF = 'parity.options/presets/player'
const SECOND_PRESET_REF = 'parity.options/presets/second'
const OPTION_SCOPE_KEY = 'desktop'

function addSecondPreset(input: {readonly manifest: Record<string, unknown>; readonly documents: Map<string, Record<string, unknown>>}) {
  const contributes = input.manifest.contributes as {readonly presets: {id: string; title: string; entry: string}[]}
  contributes.presets.push({id: 'second', title: 'Parity second preset', entry: 'presets/second.json'})
  const second = structuredClone(input.documents.get(PRESET_REF)!)
  const options = second.options as {id: string; default?: unknown}[]
  const accent = options.find(option => option.id === 'accent')
  if (accent) accent.default = '#778899'
  input.documents.set(SECOND_PRESET_REF, second)
}

function deriveCompactPlayerSample(input: {readonly manifest: Record<string, unknown>; readonly documents: Map<string, Record<string, unknown>>}) {
  const layout = input.documents.get('parity.options/layouts/player')!
  layout.surface = 'compact-player'
  const widget = input.documents.get('parity.options/widgets/dial')!
  widget.surfaces = ['compact-player']
  const preset = input.documents.get(PRESET_REF)!
  for (const option of preset.options as {readonly bindings?: {target?: string}[]}[]) {
    for (const binding of option.bindings ?? []) if (binding.target === 'layout:player') binding.target = 'layout:compact-player'
  }
}

function instanceEntryKey(compositionRef: string) {
  return `${compositionRef}|layout:player|root/dial_a|parity.options/widgets/dial`
}

type ParityCase = {
  readonly id: string
  readonly manifest: Record<string, unknown>
  readonly files: Record<string, Record<string, unknown> | string>
}
type Fixture = {readonly cases: readonly ParityCase[]}

const fixture = JSON.parse(await readFile(`${process.cwd()}/tests/fixtures/m13-parity.json`, 'utf8')) as Fixture
const positive = fixture.cases.find(item => item.id === 'options-valid-and-basic-all-types')!
const manifest = structuredClone(positive.manifest) as Record<string, unknown>
const sourceDocuments = new Map<string, Record<string, unknown>>()
for (const category of ['layouts', 'widgets', 'effects', 'presets'] as const) {
  for (const entry of (manifest.contributes as Record<string, {readonly id: string}[]>)[category] ?? []) {
    sourceDocuments.set(`${String(manifest.id)}/${category}/${entry.id}`, structuredClone(positive.files[`${category}/${entry.id}.json`] as Record<string, unknown>))
  }
}

function memoryStorage(seed?: Map<string, string>) {
  const values = seed ?? new Map<string, string>()
  const writes: {readonly key: string; readonly value: string}[] = []
  const control = {failWrites: false}
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (control.failWrites) throw new Error('storage write failed')
      values.set(key, String(value))
      if (key !== VISUAL_STATE_LOCK_KEY) writes.push({key, value: String(value)})
    },
    removeItem: (key: string) => {
      values.delete(key)
    }
  }
  return {values, writes, control, storage}
}

type WorldOptions = {
  readonly seed?: Map<string, string>
  readonly platform?: string
  readonly device?: string
  readonly grants?: readonly {readonly name: string}[]
  readonly extend?: (input: {readonly manifest: Record<string, unknown>; readonly documents: Map<string, Record<string, unknown>>}) => void
}

const activeWorlds = new Set<() => void>()
const activeLocks = new Set<LockHolder>()

function createWorld(options: WorldOptions = {}) {
  const tracked = memoryStorage(options.seed)
  const worldManifest = structuredClone(manifest)
  const documents = new Map([...sourceDocuments].map(([key, value]) => [key, structuredClone(value)]))
  options.extend?.({manifest: worldManifest, documents})
  const extensions: VisualExtension[] = [
    {
      manifest: worldManifest as never,
      grants: [...(options.grants ?? [])],
      digest: 'parity-options-digest'
    }
  ]
  const stopHost = visual.installVisualHost({
    storage: tracked.storage,
    loadDocument: async request => {
      const document = documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (document === undefined) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(document)}
    }
  })
  const stopComposition = visual.installVisualComposition({storage: tracked.storage})
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    activeWorlds.delete(stop)
    stopComposition()
    stopHost()
  }
  activeWorlds.add(stop)
  return {
    tracked,
    extensions,
    documents,
    async start() {
      await visual.refreshVisualExtensions(extensions, {platform: options.platform ?? 'macos', device: options.device ?? 'desktop', reducedMotion: false})
      await visual.whenVisualSelectionSettled()
    },
    stop
  }
}

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector)
  if (!element) throw new Error(`missing ${selector}`)
  return element
}

function findButton(root: ParentNode, text: string): HTMLButtonElement {
  const matches = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).filter(button => (button.textContent ?? '').trim() === text)
  if (!matches.length) throw new Error(`missing button ${text}`)
  return matches[0]
}

function openCategory(container: HTMLElement, id: string) {
  const selector = `[data-focus="composition-category-${id}"]`
  const button = requiredElement<HTMLButtonElement>(container, selector)
  if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button)
  expect(container.querySelector(selector)?.getAttribute('aria-expanded')).toBe('true')
}

function paramBlocks(container: HTMLElement, label: string): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('.composition-param')].filter(block => block.querySelector('.composition-param-label label')?.textContent === label)
}

async function chooseSelectOption(container: HTMLElement, label: string, optionName: string) {
  const trigger = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')).find(button => button.getAttribute('aria-label') === label)
  if (!trigger) throw new Error(`missing select ${label}`)
  fireEvent.click(trigger)
  let listbox: HTMLElement | undefined
  await waitFor(() => {
    listbox = Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]')).find(element => element.getAttribute('aria-label') === label)
    expect(listbox).toBeDefined()
  })
  const option = listbox ? Array.from(listbox.querySelectorAll<HTMLButtonElement>('button[role="option"]')).find(button => (button.textContent ?? '').trim() === optionName) : undefined
  if (!option) throw new Error(`missing option ${optionName}`)
  fireEvent.click(option)
  await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'))
}

function persistedState(values: Map<string, string>) {
  const raw = values.get(VISUAL_STATE_KEY)
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined
}

function optionOverrides(values: Map<string, string>, scope = OPTION_SCOPE_KEY) {
  const state = persistedState(values) as {composition?: {optionParams?: Record<string, Record<string, Record<string, unknown>>>}} | undefined
  return state?.composition?.optionParams?.[scope]?.[PRESET_REF]
}

function styleText(container: HTMLElement) {
  return [...container.querySelectorAll('style')].map(node => node.textContent ?? '').join('\n')
}

type LockHolder = {hold: boolean; gate?: Promise<void>; release?: () => void}

function setNavigatorLocks(holder: LockHolder | undefined) {
  if (!holder) {
    Reflect.deleteProperty(navigator, 'locks')
    return
  }
  activeLocks.add(holder)
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (_name: string, _options: {readonly mode?: string}, callback: () => unknown) => {
        if (holder.hold) await holder.gate
        return callback()
      }
    }
  })
}

function holdLocks(holder: LockHolder) {
  holder.hold = true
  holder.gate = new Promise<void>(resolve => {
    holder.release = resolve
  })
}

function releaseLocks(holder: LockHolder) {
  holder.hold = false
  holder.release?.()
  holder.gate = undefined
  holder.release = undefined
}

afterEach(() => {
  viewportWidth = 1024
  for (const holder of [...activeLocks]) {
    releaseLocks(holder)
    activeLocks.delete(holder)
  }
  setNavigatorLocks(undefined)
  cleanup()
  for (const stop of [...activeWorlds].reverse()) stop()
})

// Multiple full editor mounts and transactions can exceed 5s on Windows CI.
// Keep each waitFor bounded independently and bound composite editor journeys.
const editorJourney = {timeout: 15_000}

function extendWithDialGesture(input: {readonly manifest: Record<string, unknown>; readonly documents: Map<string, Record<string, unknown>>}) {
  input.manifest.permissions = [{name: 'player.control'}]
  const dial = input.documents.get('parity.options/widgets/dial')!
  dial.capabilities = [...(dial.capabilities as string[]), 'visual.gestures', 'input.gesture', 'input.pointer']
  dial.gestures = [
    {
      id: 'dial',
      kind: 'rotation',
      axis: 'angle',
      deadzone: 0.04,
      thresholdPx: 6,
      continuous: true,
      bindings: [
        {
          event: 'update',
          action: 'player.setVolume',
          mapping: {input: 'angle', inMin: -180, inMax: 180, outMin: 0, outMax: 1, clamp: true, step: 0.01}
        }
      ]
    }
  ]
}

describe('R51 editor options draft and commit chain', () => {
  test('positive R49 sample flows through real editor controls, preview, conditional visibility, cancel and clean reopen', editorJourney, async () => {
    const world = createWorld()
    try {
      await world.start()
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(findButton(view.container, 'Parity options preset')).toBeTruthy())
      const presetButton = findButton(view.container, 'Parity options preset')
      fireEvent.click(presetButton)
      await waitFor(() => expect(presetButton.getAttribute('aria-pressed')).toBe('true'))
      await waitFor(() => expect(view.container.querySelectorAll('.visual-layout-component[data-ref="parity.options/widgets/dial"]').length).toBe(2))
      expect(styleText(view.container)).toMatch(/color:#4fa3a5/)

      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '强调色')).toHaveLength(1))
      expect(paramBlocks(view.container, '主色')).toHaveLength(0)
      expect(paramBlocks(view.container, '强度')).toHaveLength(0)
      for (const label of ['强调色', '刻度', '模式', '短句', '显示附件', '光晕', '透明度', '排列', '显示转盘']) {
        expect(paramBlocks(view.container, label)).toHaveLength(1)
      }
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(0)

      // Continuous draft edits only update preview and draft state, never storage.
      const accentText = within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement
      fireEvent.change(accentText, {target: {value: '#ff0000'}})
      const ticksRange = requiredElement<HTMLInputElement>(paramBlocks(view.container, '刻度')[0], 'input[type="range"]')
      fireEvent.change(ticksRange, {target: {value: '21'}})
      await waitFor(() => expect(styleText(view.container)).toMatch(/color:#ff0000/))
      const captionText = requiredElement<HTMLInputElement>(paramBlocks(view.container, '短句')[0], 'input[type="text"]')
      fireEvent.change(captionText, {target: {value: 'DRAFT'}})
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(0)
      expect(visual.getVisualComposition().optionParams).toBeUndefined()

      // Condition change hides the dependent option and rewires preview.
      await chooseSelectOption(paramBlocks(view.container, '模式')[0], '模式', '乙')
      await waitFor(() => expect(paramBlocks(view.container, '短句')).toHaveLength(0))
      await chooseSelectOption(paramBlocks(view.container, '模式')[0], '模式', '甲')
      await waitFor(() => expect(paramBlocks(view.container, '短句')).toHaveLength(1))
      expect(requiredElement<HTMLInputElement>(paramBlocks(view.container, '短句')[0], 'input[type="text"]').value).toBe('DRAFT')

      // Cancel discards draft only and restores the unselected host state.
      fireEvent.click(findButton(view.container, '放弃更改'))
      await waitFor(() => expect(styleText(view.container)).not.toMatch(/color:#ff0000/))
      expect(paramBlocks(view.container, '强调色')).toHaveLength(0)
      expect(visual.getVisualComposition().optionParams).toBeUndefined()
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(0)

      // Reopen/select starts clean and keeps author options visible with defaults.
      view.unmount()
      const reopened = render(<CompositionEditor />)
      await waitFor(() => expect(findButton(reopened.container, 'Parity options preset')).toBeTruthy())
      fireEvent.click(findButton(reopened.container, 'Parity options preset'))
      await waitFor(() => expect(reopened.container.querySelectorAll('.visual-layout-component[data-ref="parity.options/widgets/dial"]').length).toBe(2))
      openCategory(reopened.container, 'advanced')
      await waitFor(() => expect(paramBlocks(reopened.container, '强调色')).toHaveLength(1))
      expect(requiredElement<HTMLInputElement>(paramBlocks(reopened.container, '刻度')[0], 'input[type="range"]').value).toBe('3')
      reopened.unmount()
    } finally {
      world.stop()
    }
  })

  test('positive R49 sample applies, persists across restart, resets single item, recovers from write failure and reapplies cleanly', editorJourney, async () => {
    const world = createWorld()
    try {
      await world.start()
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(findButton(view.container, 'Parity options preset')).toBeTruthy())
      fireEvent.click(findButton(view.container, 'Parity options preset'))
      await waitFor(() => expect(view.container.querySelectorAll('.visual-layout-component[data-ref="parity.options/widgets/dial"]').length).toBe(2))
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '强调色')).toHaveLength(1))

      fireEvent.change(within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#123456'}})
      fireEvent.change(requiredElement<HTMLInputElement>(paramBlocks(view.container, '刻度')[0], 'input[type="range"]'), {target: {value: '23'}})
      await waitFor(() => expect(styleText(view.container)).toMatch(/color:#123456/))
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values)).toEqual({accent: '#123456', ticks: 23}))
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(1)
      const persisted = persistedState(world.tracked.values) as {composition?: {params?: Record<string, unknown>; instanceParams?: unknown}}
      expect(persisted.composition?.params).toEqual({})
      expect(persisted.composition?.instanceParams).toBeUndefined()

      // Restart from the persisted document: editor reopens with applied values.
      view.unmount()
      world.stop()
      const restarted = createWorld({seed: world.tracked.values})
      try {
        await restarted.start()
        const afterRestart = render(<CompositionEditor />)
        await waitFor(() => expect(afterRestart.container.querySelectorAll('.visual-layout-component[data-ref="parity.options/widgets/dial"]').length).toBe(2))
        openCategory(afterRestart.container, 'advanced')
        await waitFor(() => expect(paramBlocks(afterRestart.container, '强调色')).toHaveLength(1))
        expect((within(paramBlocks(afterRestart.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#123456')
        expect(requiredElement<HTMLInputElement>(paramBlocks(afterRestart.container, '刻度')[0], 'input[type="range"]').value).toBe('23')
        expect(paramBlocks(afterRestart.container, '强调色')[0].querySelector('[aria-label="重置参数 强调色"]')).not.toBeNull()
        expect(styleText(afterRestart.container)).toMatch(/color:#123456/)

        // Single-item reset clears only this scope and falls back to the declaration default.
        fireEvent.click(requiredElement<HTMLButtonElement>(paramBlocks(afterRestart.container, '强调色')[0], '[aria-label="重置参数 强调色"]'))
        await waitFor(() => expect(styleText(afterRestart.container)).toMatch(/color:#4fa3a5/))
        expect((within(paramBlocks(afterRestart.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#4fa3a5')
        expect(paramBlocks(afterRestart.container, '强调色')[0].querySelector('[aria-label="重置参数 强调色"]')).toBeNull()
        expect(requiredElement<HTMLInputElement>(paramBlocks(afterRestart.container, '刻度')[0], 'input[type="range"]').value).toBe('23')
        expect(paramBlocks(afterRestart.container, '刻度')[0].querySelector('[aria-label="重置参数 刻度"]')).not.toBeNull()
        fireEvent.change(within(paramBlocks(afterRestart.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#123456'}})
        await waitFor(() => expect(styleText(afterRestart.container)).toMatch(/color:#123456/))

        // Storage failure retains the draft and a retry writes the newer value without overwriting formal state.
        restarted.tracked.control.failWrites = true
        fireEvent.change(within(paramBlocks(afterRestart.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#abcdef'}})
        fireEvent.click(requiredElement<HTMLButtonElement>(afterRestart.container, '[data-focus="composition-apply"]'))
        await waitFor(() => expect(afterRestart.container.textContent).toMatch(/应用失败：写入本机搭配失败/))
        expect(optionOverrides(restarted.tracked.values)).toEqual({accent: '#123456', ticks: 23})
        expect(restarted.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(0)
        fireEvent.change(requiredElement<HTMLInputElement>(paramBlocks(afterRestart.container, '刻度')[0], 'input[type="range"]'), {target: {value: '31'}})
        restarted.tracked.control.failWrites = false
        fireEvent.click(requiredElement<HTMLButtonElement>(afterRestart.container, '[data-focus="composition-apply"]'))
        await waitFor(() => expect(optionOverrides(restarted.tracked.values)).toEqual({accent: '#abcdef', ticks: 31}))
        expect(restarted.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(1)

        // Reset and immediately reapply the same preset.
        fireEvent.click(findButton(afterRestart.container, '默认'))
        await waitFor(() => expect(findButton(afterRestart.container, '默认').getAttribute('aria-pressed')).toBe('true'))
        fireEvent.click(requiredElement<HTMLButtonElement>(afterRestart.container, '[data-focus="composition-apply"]'))
        await waitFor(() => expect(visual.getVisualComposition().optionParams?.desktop).toBeUndefined())
        await waitFor(() => expect(restarted.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(2))
        fireEvent.click(findButton(afterRestart.container, 'Parity options preset'))
        await waitFor(() => expect(afterRestart.container.querySelectorAll('.visual-layout-component[data-ref="parity.options/widgets/dial"]').length).toBe(2))
        await waitFor(() => expect(styleText(afterRestart.container)).toMatch(/color:#4fa3a5/))
        fireEvent.click(requiredElement<HTMLButtonElement>(afterRestart.container, '[data-focus="composition-apply"]'))
        await waitFor(() => expect(visual.getVisualSelection().byTarget.preset.reference).toBe(PRESET_REF))
        expect(optionOverrides(restarted.tracked.values)).toBeUndefined()
        expect(restarted.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(3)
        afterRestart.unmount()
      } finally {
        restarted.stop()
      }
    } finally {
      world.stop()
    }
  })

  test('platform and active conditions filter options while a preset without options keeps technical parameter editing', editorJourney, async () => {
    const linuxWorld = createWorld({platform: 'linux'})
    try {
      await linuxWorld.start()
      await visual.setVisualPreference({scope: 'global', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '强调色')).toHaveLength(1))
      expect(paramBlocks(view.container, '显示附件')).toHaveLength(0)
      view.unmount()
    } finally {
      linuxWorld.stop()
    }

    const legacyWorld = createWorld({
      extend: ({documents}) => {
        const preset = documents.get(`${PRESET_REF}`)!
        delete preset.options
      }
    })
    try {
      await legacyWorld.start()
      await visual.setVisualPreference({scope: 'global', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      visual.setVisualComposition(visual.normalizeVisualComposition({version: 1, params: {accent: '#010203'}, layouts: {}}))
      const writesBefore = legacyWorld.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY).length
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '主色').length).toBeGreaterThan(0))
      expect(paramBlocks(view.container, '强调色')).toHaveLength(0)
      expect(legacyWorld.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(writesBefore)
      const level = requiredElement<HTMLInputElement>(paramBlocks(view.container, '强度')[0], 'input[type="range"]')
      fireEvent.change(level, {target: {value: '8'}})
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(visual.getVisualComposition().instanceParams?.desktop).toBeDefined())
      expect(visual.getVisualComposition().params).toEqual({accent: '#010203'})
      view.unmount()
    } finally {
      legacyWorld.stop()
    }
  })

  test('other devices and legacy originals survive option edits, import and export', editorJourney, async () => {
    const world = createWorld()
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'global', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const accent = visual.getVisualSelection().preset!.options!.find(option => option.id === 'accent')!
      const seeded = visual.withVisualOptionParam(visual.normalizeVisualComposition({version: 1, params: {accent: '#010101'}, layouts: {}, paramsByScope: {tablet: {accent: '#020202'}, phone: {accent: '#030303'}}}), 'accent', '#04ff04', {
        compositionRef: PRESET_REF,
        scope: 'device',
        device: 'tablet',
        platform: 'macos',
        declaration: accent
      })
      visual.setVisualComposition(seeded)
      const otherScopes = () =>
        JSON.stringify({
          params: visual.getVisualComposition().params,
          paramsByScope: visual.getVisualComposition().paramsByScope,
          tabletOption: visual.getVisualComposition().optionParams?.tablet,
          phoneOption: visual.getVisualComposition().optionParams?.phone
        })
      const beforeOther = otherScopes()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '强调色')).toHaveLength(1))
      fireEvent.change(within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#111111'}})
      // Import an exported-style payload with option params, a private field and an invalid option entry.
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-more"]'))
      const menu = await waitFor(() => {
        const element = view.container.querySelector<HTMLElement>('.composition-more-menu[role="menu"]')
        expect(element).not.toBeNull()
        return element!
      })
      fireEvent.click(within(menu).getByRole('menuitem', {name: '导入搭配 JSON'}))
      const dialog = await waitFor(() => {
        const element = document.querySelector<HTMLElement>('.composition-import-dialog')
        expect(element).not.toBeNull()
        return element!
      })
      const payload = {
        kind: 'bilimusic.composition',
        schema: 1,
        token: 'private-token',
        intents: {version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: PRESET_REF}}},
        composition: {
          version: 1,
          params: {},
          layouts: {},
          optionParams: {desktop: {[PRESET_REF]: {accent: '#00aa00', ticks: {bad: true}, __proto__: {bad: true}}}}
        }
      }
      fireEvent.change(requiredElement<HTMLTextAreaElement>(dialog, 'textarea'), {target: {value: JSON.stringify(payload)}})
      fireEvent.click(within(dialog).getByRole('button', {name: '解析并检查依赖'}))
      await waitFor(() => expect(dialog.textContent).toMatch(/所有引用都可用/))
      expect(dialog.textContent).toMatch(/已忽略无效的选项覆盖/)
      expect(dialog.textContent).toMatch(/已忽略权限或私有字段 token/)
      fireEvent.click(within(dialog).getByRole('button', {name: '应用可用部分'}))
      await waitFor(() => expect(visual.getVisualComposition().optionParams?.desktop?.[PRESET_REF]?.accent).toBe('#00aa00'))
      expect(visual.getVisualComposition().optionParams?.desktop?.[PRESET_REF]?.ticks).toBeUndefined()
      expect(otherScopes()).toBe(beforeOther)

      // Export through the real editor keeps the option values and other scopes only in their own scope.
      const downloads: Blob[] = []
      const createObjectURL = vi.fn((blob: Blob) => {
        downloads.push(blob)
        return 'blob:r51'
      })
      const revokeObjectURL = vi.fn()
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
      Object.defineProperty(URL, 'createObjectURL', {configurable: true, value: createObjectURL})
      Object.defineProperty(URL, 'revokeObjectURL', {configurable: true, value: revokeObjectURL})
      try {
        fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-more"]'))
        const exportMenu = await waitFor(() => {
          const element = view.container.querySelector<HTMLElement>('.composition-more-menu[role="menu"]')
          expect(element).not.toBeNull()
          return element!
        })
        fireEvent.click(within(exportMenu).getByRole('menuitem', {name: '导出当前搭配 JSON'}))
        expect(downloads).toHaveLength(1)
        const exportedText = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result))
          reader.onerror = () => reject(new Error('failed to read export'))
          reader.readAsText(downloads[0])
        })
        const exported = JSON.parse(exportedText) as {composition?: {optionParams?: Record<string, Record<string, Record<string, unknown>>>}; token?: unknown}
        expect(exported.token).toBeUndefined()
        expect(exported.composition?.optionParams?.desktop).toEqual({[PRESET_REF]: {accent: '#00aa00'}})
        expect(exported.composition?.optionParams?.tablet).toBeUndefined()
      } finally {
        click.mockRestore()
      }
      // Re-inheriting the device clears only the current desktop layer.
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-inherit"]'))
      await waitFor(() => expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#4fa3a5'))
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(visual.getVisualComposition().optionParams?.desktop).toBeUndefined())
      expect(visual.getVisualComposition().optionParams?.tablet?.[PRESET_REF]?.accent).toBe('#04ff04')
      expect(otherScopes()).toBe(beforeOther)
      view.unmount()
    } finally {
      world.stop()
    }
  })

  test('pending apply is invalidated by edit, unmount and preview switch while stale results never write', editorJourney, async () => {
    const locks: LockHolder = {hold: false}
    setNavigatorLocks(locks)
    const world = createWorld({
      grants: [{name: 'player.control'}],
      extend: extendWithDialGesture
    })
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'global', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      expect(visual.getVisualSelection().byTarget.preset.reference).toBe(PRESET_REF)
      const writes = () => world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY).length
      const baselineWrites = writes()

      const first = render(<CompositionEditor />)
      openCategory(first.container, 'advanced')
      await waitFor(() => expect(paramBlocks(first.container, '强调色')).toHaveLength(1))
      fireEvent.change(within(paramBlocks(first.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#aaaaaa'}})
      fireEvent.click(requiredElement<HTMLButtonElement>(first.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values)).toEqual({accent: '#aaaaaa'}))
      expect(writes()).toBe(baselineWrites + 1)

      // A newer draft edit invalidates an apply waiting on the storage lock.
      fireEvent.change(within(paramBlocks(first.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#bbbbbb'}})
      holdLocks(locks)
      fireEvent.click(requiredElement<HTMLButtonElement>(first.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(first.container.textContent).toMatch(/正在保存改动/))
      fireEvent.change(requiredElement<HTMLInputElement>(paramBlocks(first.container, '刻度')[0], 'input[type="range"]'), {target: {value: '33'}})
      releaseLocks(locks)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      expect(writes()).toBe(baselineWrites + 1)
      expect(optionOverrides(world.tracked.values)).toEqual({accent: '#aaaaaa'})
      expect(visual.getVisualComposition().optionParams?.desktop?.[PRESET_REF]).toEqual({accent: '#aaaaaa'})
      expect(first.container.querySelector('[data-focus="composition-apply"]')?.hasAttribute('disabled')).toBe(false)
      fireEvent.click(requiredElement<HTMLButtonElement>(first.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values)).toEqual({accent: '#bbbbbb', ticks: 33}))
      expect(writes()).toBe(baselineWrites + 2)

      // Unmounting invalidates a pending apply before the lock is released.
      fireEvent.change(within(paramBlocks(first.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#cccccc'}})
      holdLocks(locks)
      fireEvent.click(requiredElement<HTMLButtonElement>(first.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(first.container.textContent).toMatch(/正在保存改动/))
      first.unmount()
      releaseLocks(locks)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      expect(writes()).toBe(baselineWrites + 2)
      expect(optionOverrides(world.tracked.values)).toEqual({accent: '#bbbbbb', ticks: 33})

      // Switching the preview device invalidates a pending apply.
      const second = render(<CompositionEditor />)
      openCategory(second.container, 'advanced')
      await waitFor(() => expect(paramBlocks(second.container, '强调色')).toHaveLength(1))
      fireEvent.change(within(paramBlocks(second.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#dddddd'}})
      holdLocks(locks)
      fireEvent.click(requiredElement<HTMLButtonElement>(second.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(second.container.textContent).toMatch(/正在保存改动/))
      await chooseSelectOption(second.container.querySelector<HTMLElement>('#composition-panel-advanced')!, '选择预览设备', '手机 · 390px')
      await waitFor(() => expect(second.container.querySelector('.composition-readonly-badge')).not.toBeNull())
      releaseLocks(locks)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      expect(writes()).toBe(baselineWrites + 2)
      expect(optionOverrides(world.tracked.values)).toEqual({accent: '#bbbbbb', ticks: 33})
      second.unmount()
    } finally {
      releaseLocks(locks)
      world.stop()
    }
  })

  test('pending apply is invalidated by permission revocation and plugin disable while restoring recovers saved state', editorJourney, async () => {
    const locks: LockHolder = {hold: false}
    setNavigatorLocks(locks)
    const world = createWorld({
      grants: [{name: 'player.control'}],
      extend: extendWithDialGesture
    })
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'global', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const writes = () => world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY).length
      const baselineWrites = writes()

      const third = render(<CompositionEditor />)
      openCategory(third.container, 'advanced')
      await waitFor(() => expect(paramBlocks(third.container, '强调色')).toHaveLength(1))
      fireEvent.change(within(paramBlocks(third.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#bbbbbb'}})
      fireEvent.change(requiredElement<HTMLInputElement>(paramBlocks(third.container, '刻度')[0], 'input[type="range"]'), {target: {value: '33'}})
      fireEvent.click(requiredElement<HTMLButtonElement>(third.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values)).toEqual({accent: '#bbbbbb', ticks: 33}))
      expect(writes()).toBe(baselineWrites + 1)

      // Permission revocation invalidates pending apply and hides options; restoring the grant recovers the saved state.
      fireEvent.change(within(paramBlocks(third.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#eeeeee'}})
      holdLocks(locks)
      fireEvent.click(requiredElement<HTMLButtonElement>(third.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(third.container.textContent).toMatch(/正在保存改动/))
      const revoked = world.extensions.map(extension => ({...extension, grants: []}))
      await act(async () => {
        await visual.refreshVisualExtensions(revoked, {platform: 'macos', device: 'desktop', reducedMotion: false})
        await visual.whenVisualSelectionSettled()
      })
      releaseLocks(locks)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      expect(writes()).toBe(baselineWrites + 1)
      expect(optionOverrides(world.tracked.values)).toEqual({accent: '#bbbbbb', ticks: 33})
      await waitFor(() => expect(third.container.textContent).toMatch(/权限未授予/))
      expect(third.container.querySelector('.composition-preview-surface')?.className).toContain('builtin-page-layout')
      // Disabling the plugin removes author options; restoring it recovers the saved values through a fresh editor session.
      await act(async () => {
        await visual.refreshVisualExtensions([], {platform: 'macos', device: 'desktop', reducedMotion: false})
        await visual.whenVisualSelectionSettled()
      })
      await waitFor(() => expect(paramBlocks(third.container, '强调色')).toHaveLength(0))
      expect(third.container.textContent).toMatch(/插件未启用或未安装/)
      await act(async () => {
        await visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
        await visual.whenVisualSelectionSettled()
      })
      await waitFor(() => expect(paramBlocks(third.container, '强调色')).toHaveLength(1))
      expect((within(paramBlocks(third.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#eeeeee')
      fireEvent.click(findButton(third.container, '放弃更改'))
      await waitFor(() => expect((within(paramBlocks(third.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#bbbbbb'))
      third.unmount()

      const reopened = render(<CompositionEditor />)
      openCategory(reopened.container, 'advanced')
      await waitFor(() => expect(paramBlocks(reopened.container, '强调色')).toHaveLength(1))
      expect((within(paramBlocks(reopened.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#bbbbbb')
      fireEvent.change(within(paramBlocks(reopened.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#0f0f0f'}})
      fireEvent.click(requiredElement<HTMLButtonElement>(reopened.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values)).toEqual({accent: '#0f0f0f', ticks: 33}))
      expect(writes()).toBe(baselineWrites + 2)
      reopened.unmount()
    } finally {
      releaseLocks(locks)
      world.stop()
    }
  })

  test('account and storage revision changes fail closed without overwriting newer values', editorJourney, async () => {
    const world = createWorld()
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'global', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const writesBefore = world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY).length
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '强调色')).toHaveLength(1))
      fireEvent.change(within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#135724'}})
      advanceAccountEpoch()
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(view.container.textContent).toMatch(/应用失败：搭配状态已变化/))
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(writesBefore)
      expect(visual.getVisualComposition().optionParams?.desktop?.[PRESET_REF]).toBeUndefined()
      // Storage write path failure keeps draft and allows a retry once storage recovers.
      view.unmount()
      advanceAccountEpoch()
      await act(async () => {
        await visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
        await visual.whenVisualSelectionSettled()
      })
      const retry = render(<CompositionEditor />)
      openCategory(retry.container, 'advanced')
      await waitFor(() => expect(paramBlocks(retry.container, '强调色')).toHaveLength(1))
      world.tracked.control.failWrites = true
      fireEvent.change(within(paramBlocks(retry.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#246813'}})
      fireEvent.click(requiredElement<HTMLButtonElement>(retry.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(retry.container.textContent).toMatch(/应用失败：写入本机搭配失败/))
      expect(visual.getVisualComposition().optionParams?.desktop?.[PRESET_REF]).toBeUndefined()
      world.tracked.control.failWrites = false
      fireEvent.click(requiredElement<HTMLButtonElement>(retry.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values)).toEqual({accent: '#246813'}))
      retry.unmount()
    } finally {
      world.stop()
    }
  })

  test('per-composition restore clears only the current composition scope, stays undoable and preserves sibling scopes on reopen', editorJourney, async () => {
    const world = createWorld({extend: addSecondPreset})
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      expect(visual.getVisualSelection().byTarget.preset.reference).toBe(PRESET_REF)
      const declarations = visual.getVisualSelection().preset!.options!
      const accent = declarations.find(option => option.id === 'accent')!
      const ticks = declarations.find(option => option.id === 'ticks')!
      const identity = (compositionRef: string) => ({
        compositionRef,
        target: 'layout:player',
        instancePath: 'root/dial_a',
        contributionRef: 'parity.options/widgets/dial',
        param: 'level'
      })
      const option = (composition: ReturnType<typeof visual.normalizeVisualComposition>, ref: string, id: string, value: string | number, scope: {readonly scope?: 'device' | 'global'; readonly device?: string; readonly window?: string}) =>
        visual.withVisualOptionParam(composition, id, value, {
          compositionRef: ref,
          scope: scope.scope ?? 'device',
          ...(scope.device ? {device: scope.device} : {}),
          ...(scope.window ? {window: scope.window} : {}),
          platform: 'macos',
          declaration: id === 'accent' ? accent : ticks
        })
      const instance = (composition: ReturnType<typeof visual.normalizeVisualComposition>, ref: string, value: number, scope: {readonly device?: string; readonly window?: string}) =>
        visual.withVisualInstanceParam(composition, identity(ref), value, {
          scope: 'device',
          ...(scope.device ? {device: scope.device} : {}),
          ...(scope.window ? {window: scope.window} : {}),
          platform: 'macos'
        })
      let seeded = visual.normalizeVisualComposition({
        version: 1,
        params: {accent: '#010101'},
        paramsByScope: {desktop: {accent: '#020202'}, tablet: {accent: '#030303'}},
        layouts: {}
      })
      seeded = option(seeded, PRESET_REF, 'accent', '#0a0a0a', {scope: 'global'})
      seeded = option(seeded, PRESET_REF, 'accent', '#111111', {device: 'desktop'})
      seeded = option(seeded, PRESET_REF, 'ticks', 23, {device: 'desktop'})
      seeded = option(seeded, SECOND_PRESET_REF, 'accent', '#222222', {device: 'desktop'})
      seeded = option(seeded, PRESET_REF, 'accent', '#333333', {device: 'phone'})
      seeded = option(seeded, PRESET_REF, 'accent', '#444444', {device: 'desktop', window: 'floating'})
      seeded = instance(seeded, PRESET_REF, 8, {device: 'desktop'})
      seeded = instance(seeded, SECOND_PRESET_REF, 9, {device: 'desktop'})
      seeded = instance(seeded, PRESET_REF, 7, {device: 'phone'})
      seeded = instance(seeded, PRESET_REF, 6, {device: 'desktop', window: 'floating'})
      visual.setVisualComposition(seeded)
      const writesBeforeEditor = world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY).length
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '强调色')).toHaveLength(1))
      expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#111111')
      expect(requiredElement<HTMLInputElement>(paramBlocks(view.container, '刻度')[0], 'input[type="range"]').value).toBe('23')
      expect(styleText(view.container)).toMatch(/color:#111111/)
      const restoreButton = requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-reset-composition"]')
      expect(restoreButton.textContent?.trim()).toBe('恢复本搭配')

      fireEvent.click(restoreButton)
      await waitFor(() => expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#0a0a0a'))
      expect(requiredElement<HTMLInputElement>(paramBlocks(view.container, '刻度')[0], 'input[type="range"]').value).toBe('3')
      expect(styleText(view.container)).toMatch(/color:#0a0a0a/)
      expect(view.container.querySelector('[aria-label="重置参数 强调色"]')).toBeNull()
      expect(view.container.querySelector('[aria-label="重置参数 刻度"]')).toBeNull()
      expect(findButton(view.container, 'Parity options preset').getAttribute('aria-pressed')).toBe('true')
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(writesBeforeEditor)

      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-undo"]'))
      await waitFor(() => expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#111111'))
      expect(requiredElement<HTMLInputElement>(paramBlocks(view.container, '刻度')[0], 'input[type="range"]').value).toBe('23')
      expect(view.container.querySelector('[aria-label="重置参数 强调色"]')).not.toBeNull()
      expect(styleText(view.container)).toMatch(/color:#111111/)

      fireEvent.click(restoreButton)
      await waitFor(() => expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#0a0a0a'))
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-discard"]'))
      await waitFor(() => expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#111111'))
      expect(requiredElement<HTMLInputElement>(paramBlocks(view.container, '刻度')[0], 'input[type="range"]').value).toBe('23')
      expect(visual.getVisualComposition().optionParams?.desktop?.[PRESET_REF]).toEqual({accent: '#111111', ticks: 23})
      expect(visual.getVisualComposition().instanceParams?.desktop?.[instanceEntryKey(PRESET_REF)]).toEqual({level: 8})

      fireEvent.click(restoreButton)
      await waitFor(() => expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#0a0a0a'))
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(visual.getVisualComposition().optionParams?.desktop?.[PRESET_REF]).toBeUndefined())
      const applied = visual.getVisualComposition()
      expect(applied.optionParams?.global?.[PRESET_REF]).toEqual({accent: '#0a0a0a'})
      expect(applied.optionParams?.desktop?.[SECOND_PRESET_REF]).toEqual({accent: '#222222'})
      expect(applied.optionParams?.phone?.[PRESET_REF]).toEqual({accent: '#333333'})
      expect(applied.optionParams?.['desktop@floating']?.[PRESET_REF]).toEqual({accent: '#444444'})
      expect(applied.instanceParams?.desktop?.[instanceEntryKey(PRESET_REF)]).toBeUndefined()
      expect(applied.instanceParams?.desktop?.[instanceEntryKey(SECOND_PRESET_REF)]).toEqual({level: 9})
      expect(applied.instanceParams?.phone?.[instanceEntryKey(PRESET_REF)]).toEqual({level: 7})
      expect(applied.instanceParams?.['desktop@floating']?.[instanceEntryKey(PRESET_REF)]).toEqual({level: 6})
      expect(applied.params).toEqual({accent: '#010101'})
      expect(applied.paramsByScope).toEqual({desktop: {accent: '#020202'}, tablet: {accent: '#030303'}})
      expect(visual.getVisualSelection().byTarget.preset.reference).toBe(PRESET_REF)
      expect(findButton(view.container, 'Parity options preset').getAttribute('aria-pressed')).toBe('true')

      view.unmount()
      world.stop()
      const restarted = createWorld({seed: world.tracked.values, extend: addSecondPreset})
      try {
        await restarted.start()
        expect(visual.getVisualComposition().optionParams?.desktop?.[PRESET_REF]).toBeUndefined()
        expect(visual.getVisualComposition().optionParams?.desktop?.[SECOND_PRESET_REF]).toEqual({accent: '#222222'})
        expect(visual.getVisualComposition().instanceParams?.desktop?.[instanceEntryKey(PRESET_REF)]).toBeUndefined()
        expect(visual.getVisualComposition().instanceParams?.desktop?.[instanceEntryKey(SECOND_PRESET_REF)]).toEqual({level: 9})
        const reopened = render(<CompositionEditor />)
        await waitFor(() => expect(findButton(reopened.container, 'Parity options preset').getAttribute('aria-pressed')).toBe('true'))
        openCategory(reopened.container, 'advanced')
        await waitFor(() => expect(paramBlocks(reopened.container, '强调色')).toHaveLength(1))
        expect((within(paramBlocks(reopened.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#0a0a0a')
        expect(requiredElement<HTMLInputElement>(paramBlocks(reopened.container, '刻度')[0], 'input[type="range"]').value).toBe('3')
        expect(reopened.container.querySelector('[aria-label="重置参数 强调色"]')).toBeNull()
        fireEvent.click(findButton(reopened.container, 'Parity second preset'))
        await waitFor(() => expect((within(paramBlocks(reopened.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#222222'))
        expect(paramBlocks(reopened.container, '强调色')[0].querySelector('[aria-label="重置参数 强调色"]')).not.toBeNull()
        reopened.unmount()
      } finally {
        restarted.stop()
      }
    } finally {
      world.stop()
    }
  })

  test('per-composition restore isolates phone and floating-window scopes from desktop main', editorJourney, async () => {
    const phoneWorld = createWorld({platform: 'ios', device: 'phone'})
    try {
      await phoneWorld.start()
      await visual.setVisualPreference({scope: 'device', device: 'phone', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const accent = visual.getVisualSelection().preset!.options!.find(option => option.id === 'accent')!
      const identity = (compositionRef: string) => ({
        compositionRef,
        target: 'layout:player',
        instancePath: 'root/dial_a',
        contributionRef: 'parity.options/widgets/dial',
        param: 'level'
      })
      let composition = visual.normalizeVisualComposition({version: 1, params: {}, layouts: {}})
      composition = visual.withVisualOptionParam(composition, 'accent', '#551155', {compositionRef: PRESET_REF, scope: 'device', device: 'phone', platform: 'ios', declaration: accent})
      composition = visual.withVisualOptionParam(composition, 'accent', '#661166', {compositionRef: PRESET_REF, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent})
      composition = visual.withVisualInstanceParam(composition, identity(PRESET_REF), 7, {scope: 'device', device: 'phone', platform: 'ios'})
      composition = visual.withVisualInstanceParam(composition, identity(PRESET_REF), 9, {scope: 'device', device: 'desktop', platform: 'macos'})
      visual.setVisualComposition(composition)
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '强调色')).toHaveLength(1))
      expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#551155')
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-reset-composition"]'))
      await waitFor(() => expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#4fa3a5'))
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(visual.getVisualComposition().optionParams?.phone?.[PRESET_REF]).toBeUndefined())
      const applied = visual.getVisualComposition()
      expect(applied.optionParams?.desktop?.[PRESET_REF]).toEqual({accent: '#661166'})
      expect(applied.instanceParams?.phone?.[instanceEntryKey(PRESET_REF)]).toBeUndefined()
      expect(applied.instanceParams?.desktop?.[instanceEntryKey(PRESET_REF)]).toEqual({level: 9})
      view.unmount()
    } finally {
      phoneWorld.stop()
    }

    const desktopWorld = createWorld()
    try {
      await desktopWorld.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const accent = visual.getVisualSelection().preset!.options!.find(option => option.id === 'accent')!
      const identity = (compositionRef: string) => ({
        compositionRef,
        target: 'layout:player',
        instancePath: 'root/dial_a',
        contributionRef: 'parity.options/widgets/dial',
        param: 'level'
      })
      let composition = visual.normalizeVisualComposition({version: 1, params: {}, layouts: {}})
      composition = visual.withVisualOptionParam(composition, 'accent', '#661166', {compositionRef: PRESET_REF, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent})
      composition = visual.withVisualOptionParam(composition, 'accent', '#441144', {compositionRef: PRESET_REF, scope: 'device', device: 'desktop', window: 'floating', platform: 'macos', declaration: accent})
      composition = visual.withVisualInstanceParam(composition, identity(PRESET_REF), 9, {scope: 'device', device: 'desktop', platform: 'macos'})
      composition = visual.withVisualInstanceParam(composition, identity(PRESET_REF), 6, {scope: 'device', device: 'desktop', window: 'floating', platform: 'macos'})
      visual.setVisualComposition(composition)
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '强调色')).toHaveLength(1))
      expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#661166')
      await chooseSelectOption(requiredElement<HTMLElement>(view.container, '#composition-panel-advanced'), '选择预览设备', '悬浮窗 · 360×520')
      await waitFor(() => expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#441144'))
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-reset-composition"]'))
      await waitFor(() => expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#661166'))
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(visual.getVisualComposition().optionParams?.['desktop@floating']?.[PRESET_REF]).toBeUndefined())
      const applied = visual.getVisualComposition()
      expect(applied.optionParams?.desktop?.[PRESET_REF]).toEqual({accent: '#661166'})
      expect(applied.instanceParams?.['desktop@floating']?.[instanceEntryKey(PRESET_REF)]).toBeUndefined()
      expect(applied.instanceParams?.desktop?.[instanceEntryKey(PRESET_REF)]).toEqual({level: 9})
      view.unmount()
    } finally {
      desktopWorld.stop()
    }
  })

  test('stale option controls cannot write after composition switch, cancel or permission revocation', editorJourney, async () => {
    const locks: LockHolder = {hold: false}
    setNavigatorLocks(locks)
    const world = createWorld({
      grants: [{name: 'player.control'}],
      extend: input => {
        addSecondPreset(input)
        extendWithDialGesture(input)
      }
    })
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const switched = render(<CompositionEditor />)
      openCategory(switched.container, 'advanced')
      await waitFor(() => expect(paramBlocks(switched.container, '强调色')).toHaveLength(1))
      fireEvent.click(findButton(switched.container, 'Parity second preset'))
      const afterSwitchInput = switched.container.querySelector<HTMLInputElement>('[aria-label="强调色 颜色值"]')
      expect(afterSwitchInput).not.toBeNull()
      fireEvent.change(afterSwitchInput!, {target: {value: '#999999'}})
      await waitFor(() => expect(styleText(switched.container)).toMatch(/color:#778899/))
      fireEvent.click(requiredElement<HTMLButtonElement>(switched.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(visual.getVisualSelection().byTarget.preset.reference).toBe(SECOND_PRESET_REF))
      expect(visual.getVisualComposition().optionParams).toBeUndefined()
      switched.unmount()

      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const accent = visual.getVisualSelection().preset!.options!.find(option => option.id === 'accent')!
      const seeded = visual.withVisualOptionParam(visual.normalizeVisualComposition({version: 1, params: {}, layouts: {}}), 'accent', '#aaaaaa', {
        compositionRef: PRESET_REF,
        scope: 'device',
        device: 'desktop',
        platform: 'macos',
        declaration: accent
      })
      visual.setVisualComposition(seeded)
      const pending = render(<CompositionEditor />)
      openCategory(pending.container, 'advanced')
      await waitFor(() => expect(paramBlocks(pending.container, '强调色')).toHaveLength(1))
      const pendingWrites = () => world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY).length
      expect((within(paramBlocks(pending.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#aaaaaa')

      // Cancelling a pending apply (undo here) must not commit the older draft.
      fireEvent.change(within(paramBlocks(pending.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#bbbbbb'}})
      let writes = pendingWrites()
      holdLocks(locks)
      fireEvent.click(requiredElement<HTMLButtonElement>(pending.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(pending.container.textContent).toMatch(/正在保存改动/))
      fireEvent.click(requiredElement<HTMLButtonElement>(pending.container, '[data-focus="composition-undo"]'))
      await waitFor(() => expect(pending.container.textContent).not.toMatch(/正在保存改动/))
      releaseLocks(locks)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      expect(pendingWrites()).toBe(writes)
      expect(visual.getVisualComposition().optionParams?.desktop?.[PRESET_REF]).toEqual({accent: '#aaaaaa'})

      // Switching composition while apply waits on storage must invalidate it too.
      expect((within(paramBlocks(pending.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#aaaaaa')
      fireEvent.change(within(paramBlocks(pending.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#cccccc'}})
      writes = pendingWrites()
      holdLocks(locks)
      fireEvent.click(requiredElement<HTMLButtonElement>(pending.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(pending.container.textContent).toMatch(/正在保存改动/))
      fireEvent.click(findButton(pending.container, 'Parity second preset'))
      releaseLocks(locks)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      expect(pendingWrites()).toBe(writes)
      expect(visual.getVisualComposition().optionParams?.desktop?.[PRESET_REF]).toEqual({accent: '#aaaaaa'})
      expect(visual.getVisualSelection().byTarget.preset.reference).toBe(PRESET_REF)
      fireEvent.click(requiredElement<HTMLButtonElement>(pending.container, '[data-focus="composition-discard"]'))
      await waitFor(() => expect((within(paramBlocks(pending.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#aaaaaa'))

      // Permission revocation while apply waits on storage must not commit the older option.
      fireEvent.change(within(paramBlocks(pending.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#dddddd'}})
      writes = pendingWrites()
      holdLocks(locks)
      fireEvent.click(requiredElement<HTMLButtonElement>(pending.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(pending.container.textContent).toMatch(/正在保存改动/))
      const revoked = world.extensions.map(extension => ({...extension, grants: []}))
      await act(async () => {
        await visual.refreshVisualExtensions(revoked, {platform: 'macos', device: 'desktop', reducedMotion: false})
        await visual.whenVisualSelectionSettled()
      })
      await waitFor(() => expect(pending.container.textContent).toMatch(/权限未授予/))
      releaseLocks(locks)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      expect(pendingWrites()).toBe(writes)
      expect(visual.getVisualComposition().optionParams?.desktop?.[PRESET_REF]).toEqual({accent: '#aaaaaa'})
      await act(async () => {
        await visual.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
        await visual.whenVisualSelectionSettled()
      })
      await waitFor(() => expect(pending.container.textContent).not.toMatch(/权限未授予/))
      fireEvent.click(requiredElement<HTMLButtonElement>(pending.container, '[data-focus="composition-discard"]'))
      await waitFor(() => expect((within(paramBlocks(pending.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#aaaaaa'))
      pending.unmount()
    } finally {
      releaseLocks(locks)
      world.stop()
    }
  })

  test('compact tablet defaults to compact-player, preserves tablet scope, orientation, explicit target and degradation of a full-page sample', editorJourney, async () => {
    setViewportWidth(820)
    const world = createWorld({platform: 'android', device: 'tablet'})
    try {
      await world.start()
      expect(visual.getVisualSelection().device).toBe('tablet')
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'layout')
      const target = () => requiredElement<HTMLButtonElement>(view.container, 'button[role="combobox"][aria-label="选择布局表面"]')
      await waitFor(() => expect(target().textContent).toContain('紧凑播放页'))
      await waitFor(() => expect(findButton(view.container, 'Parity options preset')).toBeTruthy())
      fireEvent.click(findButton(view.container, 'Parity options preset'))
      await waitFor(() => expect(view.container.querySelector('.composition-preview-frame')?.getAttribute('data-preview-target')).toBe('compact-player'))
      // The original full-page sample only supports the player surface; compact-player degrades instead of leaking player-only widgets.
      expect(view.container.querySelectorAll('.composition-preview-frame[data-preview-target="compact-player"] .visual-layout-component[data-ref="parity.options/widgets/dial"]')).toHaveLength(0)

      // Orientation changes follow the shared compact decision while the target is still automatic.
      act(() => setViewportWidth(1180))
      await waitFor(() => expect(target().textContent).toContain('播放页'))
      expect(target().textContent).not.toContain('紧凑播放页')
      act(() => setViewportWidth(820))
      await waitFor(() => expect(target().textContent).toContain('紧凑播放页'))

      // An explicit target choice is not overwritten by later rotation.
      await chooseSelectOption(view.container, '选择布局表面', '播放页')
      act(() => setViewportWidth(1180))
      act(() => setViewportWidth(820))
      expect(target().textContent).toContain('播放页')
      expect(target().textContent).not.toContain('紧凑播放页')
      await chooseSelectOption(view.container, '选择布局表面', '紧凑播放页')
      await waitFor(() => expect(target().textContent).toContain('紧凑播放页'))

      // Cross-device preview stays read-only without changing the local target or device scope.
      openCategory(view.container, 'advanced')
      await chooseSelectOption(view.container, '选择预览设备', '手机 · 390px')
      await waitFor(() => expect(view.container.querySelector('.composition-readonly-badge')).not.toBeNull())
      expect(target().textContent).toContain('紧凑播放页')
      await chooseSelectOption(view.container, '选择预览设备', '平板 · 768px')
      await waitFor(() => expect(view.container.querySelector('.composition-readonly-badge')).toBeNull())

      await waitFor(() => expect(paramBlocks(view.container, '强调色')).toHaveLength(1))
      fireEvent.change(within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#123456'}})
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values, 'tablet')).toEqual({accent: '#123456'}))
      expect(optionOverrides(world.tracked.values, 'desktop')).toBeUndefined()
      expect(optionOverrides(world.tracked.values, 'phone')).toBeUndefined()
      expect(visual.getVisualSelection().device).toBe('tablet')
      expect(view.container.querySelector('.composition-preview-frame')?.getAttribute('data-preview-target')).toBe('compact-player')
      view.unmount()
    } finally {
      world.stop()
    }
  })

  test('compact tablet renders compact-player sample with two dials and applies tablet scope', editorJourney, async () => {
    setViewportWidth(820)
    const world = createWorld({platform: 'android', device: 'tablet', extend: deriveCompactPlayerSample})
    try {
      await world.start()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'layout')
      const target = () => requiredElement<HTMLButtonElement>(view.container, 'button[role="combobox"][aria-label="选择布局表面"]')
      await waitFor(() => expect(target().textContent).toContain('紧凑播放页'))
      await waitFor(() => expect(findButton(view.container, 'Parity options preset')).toBeTruthy())
      fireEvent.click(findButton(view.container, 'Parity options preset'))
      const dials = () => view.container.querySelectorAll('.composition-preview-frame[data-preview-target="compact-player"] .visual-layout-component[data-ref="parity.options/widgets/dial"]')
      await waitFor(() => expect(dials()).toHaveLength(2))

      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '强调色')).toHaveLength(1))
      fireEvent.change(within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#123456'}})
      fireEvent.change(requiredElement<HTMLInputElement>(paramBlocks(view.container, '刻度')[0], 'input[type="range"]'), {target: {value: '23'}})
      await waitFor(() => expect(styleText(view.container)).toMatch(/color:#123456/))
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values, 'tablet')).toEqual({accent: '#123456', ticks: 23}))
      expect(optionOverrides(world.tracked.values, 'desktop')).toBeUndefined()

      await act(async () => {
        await visual.whenVisualSelectionSettled()
      })
      const resolved = visual.resolveVisualSurfaceLayout(visual.getVisualSelection(), visual.getVisualComposition(), 'compact-player')
      expect(resolved?.target).toBe('layout:compact-player')
      expect(resolved?.surface).toBe('compact-player')
      expect(resolved?.layoutRef).toBe('parity.options/layouts/player')
      expect(JSON.stringify(resolved?.layout).match(/parity\.options\/widgets\/dial/g)).toHaveLength(2)
      view.unmount()
    } finally {
      world.stop()
    }
  })

  test('wide tablet keeps the player default and renders the original full-page sample', editorJourney, async () => {
    setViewportWidth(1180)
    const world = createWorld({platform: 'android', device: 'tablet'})
    try {
      await world.start()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'layout')
      const target = () => requiredElement<HTMLButtonElement>(view.container, 'button[role="combobox"][aria-label="选择布局表面"]')
      await waitFor(() => expect(target().textContent).toContain('播放页'))
      expect(target().textContent).not.toContain('紧凑播放页')
      await waitFor(() => expect(findButton(view.container, 'Parity options preset')).toBeTruthy())
      fireEvent.click(findButton(view.container, 'Parity options preset'))
      await waitFor(() => expect(view.container.querySelectorAll('.composition-preview-frame[data-preview-target="player"] .visual-layout-component[data-ref="parity.options/widgets/dial"]')).toHaveLength(2))
      expect(visual.getVisualSelection().device).toBe('tablet')
      view.unmount()
    } finally {
      world.stop()
    }
  })
})
