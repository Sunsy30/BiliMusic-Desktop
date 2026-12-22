// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {cleanup, fireEvent, render, waitFor, within} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {VisualExtension} from '../src/features/visual/index'
import {inspectVisualIntents} from '../src/features/visual/rules'

const prepareControl = vi.hoisted(() => ({
  hold: false,
  gate: undefined as Promise<void> | undefined,
  release: undefined as (() => void) | undefined,
  heldCalls: 0,
  completedHeldCalls: 0
}))

vi.mock('../src/features/visual/index', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/features/visual/index')>()
  return {
    ...actual,
    prepareVisualSelection: async (input?: Parameters<typeof actual.prepareVisualSelection>[0]) => {
      const held = Boolean(prepareControl.hold && input && typeof input === 'object' && 'composition' in input && input.composition !== undefined)
      if (held) {
        prepareControl.heldCalls += 1
        if (prepareControl.gate) await prepareControl.gate
      }
      const outcome = await actual.prepareVisualSelection(input)
      if (held) prepareControl.completedHeldCalls += 1
      return outcome
    }
  }
})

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

Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  writable: true,
  value: (query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query)
    const matches = max ? 1024 <= Number(max[1]) : false
    return {
      media: query,
      matches,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false
    }
  }
})

const {CompositionEditor} = await import('../src/features/settings/PlayerCompositionSettings')
const visual = await import('../src/features/visual/index')

const VISUAL_STATE_KEY = 'bilimusic.visual.state.v2'
const VISUAL_STATE_LOCK_KEY = 'bilimusic.visual.state.v2.lock'
const PRESET_REF = 'parity.options/presets/player'
const OPTION_SCOPE_KEY = 'desktop'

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
  return {
    tracked,
    documents,
    extensions,
    async start() {
      await visual.refreshVisualExtensions(extensions, {platform: options.platform ?? 'macos', device: options.device ?? 'desktop', reducedMotion: false})
      await visual.whenVisualSelectionSettled()
    },
    stop() {
      stopComposition()
      stopHost()
    }
  }
}

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector)
  if (!element) throw new Error(`missing ${selector}`)
  return element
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

async function openImportDialog(container: HTMLElement) {
  fireEvent.click(requiredElement<HTMLButtonElement>(container, '[data-focus="composition-more"]'))
  const menu = await waitFor(() => {
    const element = container.querySelector<HTMLElement>('.composition-more-menu[role="menu"]')
    expect(element).not.toBeNull()
    return element!
  })
  fireEvent.click(within(menu).getByRole('menuitem', {name: '导入搭配 JSON'}))
  return waitFor(() => {
    const element = document.querySelector<HTMLElement>('.composition-import-dialog')
    expect(element).not.toBeNull()
    return element!
  })
}

function importParseButton(dialog: HTMLElement): HTMLButtonElement {
  const button = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(item => {
    const text = (item.textContent ?? '').trim()
    return text === '解析并检查依赖' || text === '解析中…'
  })
  if (!button) throw new Error('missing parse button')
  return button
}

function importConfirmButton(dialog: HTMLElement): HTMLButtonElement | undefined {
  return Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(item => (item.textContent ?? '').trim() === '应用可用部分')
}

function importTextarea(dialog: HTMLElement): HTMLTextAreaElement {
  return requiredElement<HTMLTextAreaElement>(dialog, 'textarea')
}

function importPayload(extra: {readonly optionParams?: unknown; readonly instanceParams?: unknown} = {}) {
  const composition: Record<string, unknown> = {version: 1, params: {}, layouts: {}}
  if (extra.optionParams !== undefined) composition.optionParams = extra.optionParams
  if (extra.instanceParams !== undefined) composition.instanceParams = extra.instanceParams
  return {
    kind: 'bilimusic.composition',
    schema: 1,
    intents: structuredClone(visual.getVisualIntents()),
    composition
  }
}

function optionEntries(count: number, accent: string): Record<string, unknown> {
  const entries: Record<string, unknown> = {accent}
  for (let index = 0; Object.keys(entries).length < count; index++) entries[`k${index}`] = index
  return entries
}

function instanceKey(index: number) {
  return `${PRESET_REF}|layout:player|root/n${index}|parity.options/widgets/dial`
}

function instanceEntries(start: number, count: number): Record<string, unknown> {
  return Object.fromEntries(Array.from({length: count}, (_, index) => [instanceKey(start + index), {level: (start + index) % 10}]))
}

function releasePreparedGate() {
  prepareControl.hold = false
  const release = prepareControl.release
  prepareControl.release = undefined
  prepareControl.gate = undefined
  release?.()
}

function blockCompositionPrepare() {
  prepareControl.hold = true
  prepareControl.gate = new Promise<void>(resolve => {
    prepareControl.release = resolve
  })
  prepareControl.heldCalls = 0
  prepareControl.completedHeldCalls = 0
}

afterEach(() => {
  releasePreparedGate()
  cleanup()
})

describe('R51 review 319 regressions', () => {
  test('legacy global params are checked together before device normalization', async () => {
    const world = createWorld({platform: 'ios', device: 'phone'})
    try {
      await world.start()
      visual.setVisualComposition(visual.normalizeVisualComposition({version: 1, params: {}, layouts: {}, paramsByScope: {phone: {ticks: 3}, desktop: {other: 2}}}))
      await visual.whenVisualSelectionSettled()
      const before = world.tracked.values.get(VISUAL_STATE_KEY)
      const view = render(<CompositionEditor />)
      const dialog = await openImportDialog(view.container)
      const parse = (count: number) => {
        const payload = {...importPayload(), intents: {version: 1, regions: {}, global: {}, devices: {}}, composition: {version: 1, params: optionEntries(count, '#112233'), layouts: {}, paramsByScope: {global: {extra: 1}}}}
        fireEvent.change(importTextarea(dialog), {target: {value: JSON.stringify(payload)}})
        fireEvent.click(importParseButton(dialog))
      }
      parse(64)
      await waitFor(() => expect(dialog.querySelector('[role="alert"]')?.textContent).toMatch(/超出预算/))
      expect(dialog.querySelector('.composition-import-preview')).toBeNull()
      expect(world.tracked.values.get(VISUAL_STATE_KEY)).toBe(before)
      expect(visual.getVisualComposition().paramsByScope?.phone).toEqual({ticks: 3})
      parse(63)
      await waitFor(() => expect(importConfirmButton(dialog)?.disabled).toBe(false))
      fireEvent.click(importConfirmButton(dialog)!)
      await waitFor(() => expect(visual.getVisualComposition().paramsByScope?.phone).toEqual({...optionEntries(63, '#112233'), extra: 1}))
      expect(visual.getVisualComposition().paramsByScope?.desktop).toEqual({other: 2})
    } finally {
      cleanup()
      world.stop()
    }
  })

  test('over-budget option import is rejected before a candidate and keeps draft, formal values and persisted data; a fitting re-import succeeds', async () => {
    const world = createWorld({platform: 'ios', device: 'phone'})
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'phone', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const seeded = visual.normalizeVisualComposition({
        version: 1,
        params: {},
        layouts: {},
        optionParams: {
          desktop: {[PRESET_REF]: optionEntries(64, '#111111')},
          tablet: {[PRESET_REF]: optionEntries(63, '#222222')}
        }
      })
      visual.setVisualComposition(seeded)
      await visual.whenVisualSelectionSettled()
      const formalBefore = JSON.stringify(visual.getVisualComposition())
      const writesBefore = world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY).length
      const persistedBefore = world.tracked.values.get(VISUAL_STATE_KEY)

      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '强调色')).toHaveLength(1))
      fireEvent.change(within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值'), {target: {value: '#112233'}})
      expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#112233')

      const dialog = await openImportDialog(view.container)
      fireEvent.change(importTextarea(dialog), {
        target: {
          value: JSON.stringify(
            importPayload({
              optionParams: {phone: {[PRESET_REF]: {accent: '#00aa00', ticks: 41}}}
            })
          )
        }
      })
      fireEvent.click(importParseButton(dialog))
      await waitFor(() => {
        const alert = dialog.querySelector<HTMLElement>('[role="alert"]')
        expect(alert?.textContent ?? '').toMatch(/上限|超出|超过|超预算|超限|预算|过多|限制|容量|合并失败|无法导入|无法合并/)
      })
      const blockedConfirm = importConfirmButton(dialog)
      expect(blockedConfirm === undefined || blockedConfirm.disabled).toBe(true)
      expect(dialog.querySelector('.composition-import-preview')).toBeNull()
      expect((within(paramBlocks(view.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#112233')
      expect(JSON.stringify(visual.getVisualComposition())).toBe(formalBefore)
      expect(world.tracked.values.get(VISUAL_STATE_KEY)).toBe(persistedBefore)
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(writesBefore)

      fireEvent.change(importTextarea(dialog), {
        target: {
          value: JSON.stringify(
            importPayload({
              optionParams: {phone: {[PRESET_REF]: {accent: '#00aa00'}}}
            })
          )
        }
      })
      fireEvent.click(importParseButton(dialog))
      await waitFor(() => expect(dialog.textContent).toMatch(/所有引用都可用/))
      const confirm = importConfirmButton(dialog)
      expect(confirm?.disabled).toBe(false)
      fireEvent.click(confirm!)
      await waitFor(() => expect(visual.getVisualComposition().optionParams?.phone?.[PRESET_REF]?.accent).toBe('#00aa00'))
      const applied = visual.getVisualComposition()
      expect(applied.optionParams?.phone?.[PRESET_REF]).toEqual({accent: '#00aa00'})
      expect(applied.optionParams?.desktop?.[PRESET_REF]).toEqual(optionEntries(64, '#111111'))
      expect(applied.optionParams?.tablet?.[PRESET_REF]).toEqual(optionEntries(63, '#222222'))
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(writesBefore + 1)
      expect(optionOverrides(world.tracked.values, 'phone')).toEqual({accent: '#00aa00'})
      const persisted = persistedState(world.tracked.values) as {
        composition?: {optionParams?: Record<string, Record<string, Record<string, unknown>>>}
      }
      expect(persisted.composition?.optionParams?.desktop?.[PRESET_REF]).toEqual(optionEntries(64, '#111111'))
      expect(persisted.composition?.optionParams?.tablet?.[PRESET_REF]).toEqual(optionEntries(63, '#222222'))

      view.unmount()
      const reopened = render(<CompositionEditor />)
      openCategory(reopened.container, 'advanced')
      await waitFor(() => expect(paramBlocks(reopened.container, '强调色')).toHaveLength(1))
      expect((within(paramBlocks(reopened.container, '强调色')[0]).getByLabelText('强调色 颜色值') as HTMLInputElement).value).toBe('#00aa00')
    } finally {
      cleanup()
      world.stop()
    }
  })

  test('over-budget instance-param import is rejected before a candidate and keeps other device tables intact; a fitting re-import succeeds', async () => {
    const world = createWorld({platform: 'ios', device: 'phone'})
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'phone', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const seeded = visual.normalizeVisualComposition({
        version: 1,
        params: {},
        layouts: {},
        instanceParams: {
          desktop: instanceEntries(0, 64),
          tablet: instanceEntries(64, 63)
        }
      })
      visual.setVisualComposition(seeded)
      await visual.whenVisualSelectionSettled()
      const formalBefore = JSON.stringify(visual.getVisualComposition())
      const writesBefore = world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY).length
      const persistedBefore = world.tracked.values.get(VISUAL_STATE_KEY)

      const view = render(<CompositionEditor />)
      const dialog = await openImportDialog(view.container)
      fireEvent.change(importTextarea(dialog), {
        target: {
          value: JSON.stringify(
            importPayload({
              instanceParams: {phone: {...instanceEntries(2000, 2)}}
            })
          )
        }
      })
      fireEvent.click(importParseButton(dialog))
      await waitFor(() => {
        const alert = dialog.querySelector<HTMLElement>('[role="alert"]')
        expect(alert?.textContent ?? '').toMatch(/上限|超出|超过|超预算|超限|预算|过多|限制|容量|合并失败|无法导入|无法合并/)
      })
      const blockedConfirm = importConfirmButton(dialog)
      expect(blockedConfirm === undefined || blockedConfirm.disabled).toBe(true)
      expect(dialog.querySelector('.composition-import-preview')).toBeNull()
      expect(JSON.stringify(visual.getVisualComposition())).toBe(formalBefore)
      expect(world.tracked.values.get(VISUAL_STATE_KEY)).toBe(persistedBefore)
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(writesBefore)

      fireEvent.change(importTextarea(dialog), {
        target: {
          value: JSON.stringify(
            importPayload({
              instanceParams: {phone: {...instanceEntries(2000, 1)}}
            })
          )
        }
      })
      fireEvent.click(importParseButton(dialog))
      await waitFor(() => expect(dialog.textContent).toMatch(/所有引用都可用/))
      const confirm = importConfirmButton(dialog)
      expect(confirm?.disabled).toBe(false)
      fireEvent.click(confirm!)
      await waitFor(() => expect(visual.getVisualComposition().instanceParams?.phone?.[instanceKey(2000)]).toEqual({level: 0}))
      const applied = visual.getVisualComposition()
      expect(applied.instanceParams?.desktop).toEqual(seeded.instanceParams?.desktop)
      expect(applied.instanceParams?.tablet).toEqual(seeded.instanceParams?.tablet)
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(writesBefore + 1)
      const persisted = persistedState(world.tracked.values) as {
        composition?: {instanceParams?: Record<string, Record<string, Record<string, unknown>>>}
      }
      expect(persisted.composition?.instanceParams?.desktop).toEqual(seeded.instanceParams?.desktop)
      expect(persisted.composition?.instanceParams?.tablet).toEqual(seeded.instanceParams?.tablet)
      expect(persisted.composition?.instanceParams?.phone?.[instanceKey(2000)]).toEqual({level: 0})
    } finally {
      cleanup()
      world.stop()
    }
  })

  test('switching preview device clears an existing import candidate before it can be applied', async () => {
    const world = createWorld()
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      const dialog = await openImportDialog(view.container)
      fireEvent.change(importTextarea(dialog), {
        target: {
          value: JSON.stringify(
            importPayload({
              optionParams: {desktop: {[PRESET_REF]: {accent: '#101010'}}}
            })
          )
        }
      })
      fireEvent.click(importParseButton(dialog))
      await waitFor(() => expect(dialog.querySelector('.composition-import-preview')).not.toBeNull())
      expect(importConfirmButton(dialog)?.disabled).toBe(false)

      await chooseSelectOption(view.container, '选择预览设备', '悬浮窗 · 360×520')
      await waitFor(() => expect(dialog.querySelector('.composition-import-preview')).toBeNull())
      expect(importConfirmButton(dialog)).toBeUndefined()
      expect(JSON.stringify(visual.getVisualComposition().optionParams ?? {})).not.toContain('#101010')
    } finally {
      cleanup()
      world.stop()
    }
  })

  test('switching preview device while import preparation is pending releases the old result, resets busy and allows a fresh import', async () => {
    const world = createWorld()
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const writesBefore = world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY).length
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      const dialog = await openImportDialog(view.container)
      fireEvent.change(importTextarea(dialog), {
        target: {
          value: JSON.stringify(
            importPayload({
              optionParams: {desktop: {[PRESET_REF]: {accent: '#121212'}}}
            })
          )
        }
      })
      blockCompositionPrepare()
      fireEvent.click(importParseButton(dialog))
      await waitFor(() => {
        const button = importParseButton(dialog)
        expect(button.disabled).toBe(true)
        expect(button.textContent?.trim()).toBe('解析中…')
      })
      await waitFor(() => expect(prepareControl.heldCalls).toBe(1))

      await chooseSelectOption(view.container, '选择预览设备', '悬浮窗 · 360×520')
      releasePreparedGate()
      await waitFor(() => expect(prepareControl.completedHeldCalls).toBe(1))
      await waitFor(() => {
        const button = importParseButton(dialog)
        expect(button.disabled).toBe(false)
        expect(button.textContent?.trim()).toBe('解析并检查依赖')
      })
      expect(dialog.querySelector('.composition-import-preview')).toBeNull()
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(writesBefore)

      fireEvent.change(importTextarea(dialog), {
        target: {
          value: JSON.stringify(
            importPayload({
              optionParams: {floating: {[PRESET_REF]: {accent: '#343434'}}}
            })
          )
        }
      })
      fireEvent.click(importParseButton(dialog))
      await waitFor(() => expect(dialog.querySelector('.composition-import-preview')).not.toBeNull())
      expect(dialog.querySelector('.composition-import-preview')?.textContent).not.toMatch(/#121212/)
      const confirm = importConfirmButton(dialog)
      expect(confirm?.disabled).toBe(false)
      fireEvent.click(confirm!)
      await waitFor(() => expect(JSON.stringify(visual.getVisualComposition().optionParams ?? {})).toContain('#343434'))
      const applied = visual.getVisualComposition()
      expect(JSON.stringify(applied.optionParams ?? {})).not.toContain('#121212')
      expect(world.tracked.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(writesBefore + 1)
    } finally {
      cleanup()
      world.stop()
    }
  })

  test('numeric option range with min=1 and step=2 accepts 1, 3 and 5, applies and reopens with the same value', async () => {
    const world = createWorld({
      extend: ({documents}) => {
        const preset = documents.get(PRESET_REF)!
        const option = (preset.options as {id: string; min?: number; max?: number; step?: number; default?: number}[]).find(item => item.id === 'ticks')!
        option.min = 1
        option.max = 48
        option.step = 2
        option.default = 3
        const dial = documents.get('parity.options/widgets/dial')!
        const param = (dial.params as {id: string; min?: number; max?: number; step?: number; default?: number}[]).find(item => item.id === 'ticks')!
        param.min = 1
        param.max = 48
        param.step = 2
        param.default = 3
      }
    })
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '刻度')).toHaveLength(1))
      const range = requiredElement<HTMLInputElement>(paramBlocks(view.container, '刻度')[0], 'input[type="range"]')
      expect(range.getAttribute('min')).toBe('1')
      expect(range.getAttribute('max')).toBe('48')
      expect(range.getAttribute('step')).toBe('2')
      expect(range.value).toBe('3')

      for (const value of [1, 3, 5]) {
        fireEvent.change(range, {target: {value: String(value)}})
        await waitFor(() => expect(paramBlocks(view.container, '刻度')[0].querySelector('output')?.textContent).toBe(String(value)))
        expect(range.value).toBe(String(value))
      }
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values)).toEqual({ticks: 5}))

      view.unmount()
      const reopened = render(<CompositionEditor />)
      openCategory(reopened.container, 'advanced')
      await waitFor(() => expect(paramBlocks(reopened.container, '刻度')).toHaveLength(1))
      const reopenedRange = requiredElement<HTMLInputElement>(paramBlocks(reopened.container, '刻度')[0], 'input[type="range"]')
      expect(reopenedRange.value).toBe('5')
      expect(paramBlocks(reopened.container, '刻度')[0].querySelector('output')?.textContent).toBe('5')
      expect(optionOverrides(world.tracked.values)).toEqual({ticks: 5})
    } finally {
      cleanup()
      world.stop()
    }
  })

  test('legitimate unbounded numeric option uses a number control and preserves a value outside 0..1 after apply and reopen', async () => {
    const world = createWorld({
      extend: ({documents}) => {
        const preset = documents.get(PRESET_REF)!
        const option = (preset.options as {id: string; min?: number; max?: number; step?: number; default?: number}[]).find(item => item.id === 'ticks')!
        delete option.min
        delete option.max
        delete option.step
        option.default = 12
        const dial = documents.get('parity.options/widgets/dial')!
        const param = (dial.params as {id: string; min?: number; max?: number; step?: number; default?: number}[]).find(item => item.id === 'ticks')!
        delete param.min
        delete param.max
        delete param.step
        param.default = 12
      }
    })
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '刻度')).toHaveLength(1))
      const block = paramBlocks(view.container, '刻度')[0]
      expect(block.querySelector('input[type="range"]')).toBeNull()
      const number = requiredElement<HTMLInputElement>(block, 'input[type="number"]')
      expect(number.value).toBe('12')

      fireEvent.change(number, {target: {value: '57'}})
      await waitFor(() => expect(block.querySelector('output')?.textContent).toBe('57'))
      expect(number.value).toBe('57')
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values)).toEqual({ticks: 57}))

      view.unmount()
      const reopened = render(<CompositionEditor />)
      openCategory(reopened.container, 'advanced')
      await waitFor(() => expect(paramBlocks(reopened.container, '刻度')).toHaveLength(1))
      const reopenedNumber = requiredElement<HTMLInputElement>(paramBlocks(reopened.container, '刻度')[0], 'input[type="number"]')
      expect(reopenedNumber.value).toBe('57')
      expect(paramBlocks(reopened.container, '刻度')[0].querySelector('output')?.textContent).toBe('57')
      expect(optionOverrides(world.tracked.values)).toEqual({ticks: 57})
    } finally {
      cleanup()
      world.stop()
    }
  })

  test('a stale import preparation cannot replace a newer candidate or busy state after preview switch', async () => {
    const world = createWorld()
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      const dialog = await openImportDialog(view.container)
      fireEvent.change(importTextarea(dialog), {
        target: {
          value: JSON.stringify(
            importPayload({
              optionParams: {desktop: {[PRESET_REF]: {accent: '#121212'}}}
            })
          )
        }
      })
      blockCompositionPrepare()
      fireEvent.click(importParseButton(dialog))
      await waitFor(() => expect(prepareControl.heldCalls).toBe(1))
      await waitFor(() => expect(importParseButton(dialog).disabled).toBe(true))

      await chooseSelectOption(view.container, '选择预览设备', '悬浮窗 · 360×520')
      prepareControl.hold = false
      fireEvent.change(importTextarea(dialog), {
        target: {
          value: JSON.stringify(
            importPayload({
              optionParams: {floating: {[PRESET_REF]: {accent: '#343434'}}}
            })
          )
        }
      })
      fireEvent.click(importParseButton(dialog))
      await waitFor(() => expect(dialog.querySelector('.composition-import-preview')).not.toBeNull())
      expect(dialog.querySelector('.composition-import-preview')?.textContent).toContain('#343434')
      expect(importParseButton(dialog).disabled).toBe(false)

      releasePreparedGate()
      await waitFor(() => expect(prepareControl.completedHeldCalls).toBe(1))
      await waitFor(() => {
        expect(dialog.querySelector('.composition-import-preview')?.textContent).toContain('#343434')
        expect(dialog.querySelector('.composition-import-preview')?.textContent).not.toContain('#121212')
        expect(importParseButton(dialog).disabled).toBe(false)
        expect(importParseButton(dialog).textContent?.trim()).toBe('解析并检查依赖')
      })
      expect(importConfirmButton(dialog)?.disabled).toBe(false)
    } finally {
      cleanup()
      world.stop()
    }
  })

  test('over-budget imported intents are rejected atomically instead of silently truncating device scopes', () => {
    const devices: Record<string, unknown> = {}
    for (let index = 0; index < 300; index++) devices[`device${index}`] = {preset: {kind: 'plugin', ref: PRESET_REF}}
    const parsed = visual.parseVisualCompositionImport(
      JSON.stringify({
        kind: 'bilimusic.composition',
        schema: 1,
        intents: {version: 1, regions: {}, devices, global: {}},
        composition: {version: 1, params: {}, layouts: {}}
      })
    )
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toMatch(/预算|上限|超出|限制/)

    const nested: Record<string, unknown> = {}
    for (let index = 0; index < 300; index++) nested[`region:region${'x'.repeat(index % 5)}${index}`] = 'builtin'
    const parsedNested = visual.parseVisualCompositionImport(
      JSON.stringify({
        kind: 'bilimusic.composition',
        schema: 1,
        intents: {version: 1, regions: {}, devices: {desktop: nested}, global: {}},
        composition: {version: 1, params: {}, layouts: {}}
      })
    )
    expect(parsedNested.ok).toBe(false)
    if (!parsedNested.ok) expect(parsedNested.reason).toMatch(/预算|上限|超出|限制/)
  })

  test('numeric option without bounds does not silently use an unrelated 0..1 range instead of its bounded target', async () => {
    const world = createWorld({
      extend: ({documents}) => {
        const preset = documents.get(PRESET_REF)!
        const option = (preset.options as {id: string; min?: number; max?: number; step?: number}[]).find(item => item.id === 'ticks')!
        delete option.min
        delete option.max
        delete option.step
      }
    })
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => {
        const snapshot = visual.getVisualSelection()
        expect(snapshot.preset?.reference === PRESET_REF || snapshot.byTarget.preset?.reason !== undefined).toBe(true)
      })
      const ranges = paramBlocks(view.container, '刻度')
        .map(block => block.querySelector<HTMLInputElement>('input[type="range"]'))
        .filter((range): range is HTMLInputElement => range !== null)
      for (const range of ranges) {
        expect({
          min: range.getAttribute('min'),
          max: range.getAttribute('max'),
          step: range.getAttribute('step')
        }).toEqual({min: '0', max: '48', step: '1'})
      }
      if (ranges.length) expect(ranges[0].value).toBe('12')
    } finally {
      cleanup()
      world.stop()
    }
  })

  test('intent inspection rejects over-budget nested device choice maps without letting dangerous keys hide overflow', () => {
    const choiceMap = (prefix: string): Record<string, unknown> => {
      const map: Record<string, unknown> = {}
      for (let index = 0; index < 257; index++) map[`region:${prefix}${index}`] = 'builtin'
      return map
    }
    for (const field of ['devices', 'inheritedDevices'] as const) {
      const overBudget = inspectVisualIntents({version: 1, regions: {}, global: {}, [field]: {desktop: choiceMap('safe')}})
      expect(overBudget.ok).toBe(false)
      if (!overBudget.ok) expect(overBudget.reason).toBe('budget')

      const dangerousInner: Record<string, unknown> = {}
      Object.defineProperty(dangerousInner, '__proto__', {value: 'builtin', enumerable: true, configurable: true, writable: true})
      for (let index = 0; index < 257; index++) dangerousInner[`region:after${index}`] = 'builtin'
      const dangerous = inspectVisualIntents({version: 1, regions: {}, global: {}, [field]: {desktop: dangerousInner}})
      expect(dangerous.ok).toBe(false)
    }
  })

  test('unbounded number input keeps intermediate empty and minus text editable, commits only valid values, and drops drafts on restore and switch', async () => {
    const world = createWorld({
      extend: ({documents}) => {
        const preset = documents.get(PRESET_REF)!
        const option = (preset.options as {id: string; min?: number; max?: number; step?: number; default?: number}[]).find(item => item.id === 'ticks')!
        delete option.min
        delete option.max
        delete option.step
        option.default = 12
        const dial = documents.get('parity.options/widgets/dial')!
        const param = (dial.params as {id: string; min?: number; max?: number; step?: number; default?: number}[]).find(item => item.id === 'ticks')!
        delete param.min
        delete param.max
        delete param.step
        param.default = 12
      }
    })
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '刻度')).toHaveLength(1))
      const number = () => requiredElement<HTMLInputElement>(paramBlocks(view.container, '刻度')[0], 'input[type="number"]')
      const output = () => paramBlocks(view.container, '刻度')[0].querySelector('output')?.textContent ?? ''
      expect(number().value).toBe('12')

      fireEvent.change(number(), {target: {value: ''}})
      expect(number().value).toBe('')
      expect(output()).toBe('12')
      fireEvent.change(number(), {target: {value: '-'}})
      expect(number().value).toBe('')
      expect(output()).toBe('12')

      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-reset-composition"]'))
      await waitFor(() => expect(number().value).toBe('12'))
      expect(output()).toBe('12')

      fireEvent.change(number(), {target: {value: '-'}})
      expect(number().value).toBe('')
      await chooseSelectOption(requiredElement<HTMLElement>(view.container, '#composition-panel-advanced'), '选择预览设备', '悬浮窗 · 360×520')
      await waitFor(() => expect(number().value).toBe('12'))
      await chooseSelectOption(requiredElement<HTMLElement>(view.container, '#composition-panel-advanced'), '选择预览设备', '桌面 · 1280px')
      await waitFor(() => expect(number().value).toBe('12'))

      fireEvent.change(number(), {target: {value: '-5'}})
      await waitFor(() => expect(output()).toBe('-5'))
      expect(number().value).toBe('-5')
      expect(optionOverrides(world.tracked.values)).toBeUndefined()
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values)).toEqual({ticks: -5}))

      fireEvent.change(number(), {target: {value: ''}})
      expect(number().value).toBe('')
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[aria-label="重置参数 刻度"]'))
      await waitFor(() => expect(number().value).toBe('12'))
      expect(output()).toBe('12')
    } finally {
      cleanup()
      world.stop()
    }
  })

  test('number input with step 2 keeps an off-grid 15 editable without submitting it, then commits a valid grid value', async () => {
    const world = createWorld({
      extend: ({documents}) => {
        const preset = documents.get(PRESET_REF)!
        const option = (preset.options as {id: string; min?: number; max?: number; step?: number; default?: number}[]).find(item => item.id === 'ticks')!
        delete option.min
        delete option.max
        option.step = 2
        option.default = 2
        const dial = documents.get('parity.options/widgets/dial')!
        const param = (dial.params as {id: string; min?: number; max?: number; step?: number; default?: number}[]).find(item => item.id === 'ticks')!
        delete param.min
        delete param.max
        param.step = 2
        param.default = 2
        const conditional = (preset.options as {id: string; when?: {option: string; equals: unknown}}[]).find(item => item.id === 'show_extra')!
        conditional.when!.equals = 2
      }
    })
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '刻度')).toHaveLength(1))
      const block = paramBlocks(view.container, '刻度')[0]
      const number = requiredElement<HTMLInputElement>(block, 'input[type="number"]')
      expect(number.getAttribute('step')).toBe('2')
      expect(number.value).toBe('2')

      fireEvent.change(number, {target: {value: '15'}})
      expect(number.value).toBe('15')
      expect(block.querySelector('output')?.textContent).toBe('2')
      expect(optionOverrides(world.tracked.values)).toBeUndefined()
      expect(visual.getVisualComposition().optionParams).toBeUndefined()

      fireEvent.change(number, {target: {value: '16'}})
      await waitFor(() => expect(block.querySelector('output')?.textContent).toBe('16'))
      expect(number.value).toBe('16')
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values)).toEqual({ticks: 16}))
    } finally {
      cleanup()
      world.stop()
    }
  })

  test('bounded numeric option without step uses step any so a 0.001 range can select intermediate values', async () => {
    const world = createWorld({
      extend: ({documents}) => {
        const preset = documents.get(PRESET_REF)!
        const option = (preset.options as {id: string; min?: number; max?: number; step?: number; default?: number}[]).find(item => item.id === 'ticks')!
        option.min = 0
        option.max = 0.001
        delete option.step
        option.default = 0
        const dial = documents.get('parity.options/widgets/dial')!
        const param = (dial.params as {id: string; min?: number; max?: number; step?: number; default?: number}[]).find(item => item.id === 'ticks')!
        param.min = 0
        param.max = 0.001
        delete param.step
        param.default = 0
        const conditional = (preset.options as {id: string; when?: {option: string; equals: unknown}}[]).find(item => item.id === 'show_extra')!
        conditional.when!.equals = 0
      }
    })
    try {
      await world.start()
      await visual.setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await visual.whenVisualSelectionSettled()
      const view = render(<CompositionEditor />)
      openCategory(view.container, 'advanced')
      await waitFor(() => expect(paramBlocks(view.container, '刻度')).toHaveLength(1))
      const block = paramBlocks(view.container, '刻度')[0]
      const range = requiredElement<HTMLInputElement>(block, 'input[type="range"]')
      expect(range.getAttribute('step')).toBe('any')
      expect(range.value).toBe('0')

      fireEvent.change(range, {target: {value: '0.0005'}})
      await waitFor(() => expect(block.querySelector('output')?.textContent).toBe('0.0005'))
      expect(range.value).toBe('0.0005')
      expect(optionOverrides(world.tracked.values)).toBeUndefined()
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(optionOverrides(world.tracked.values)).toEqual({ticks: 0.0005}))
    } finally {
      cleanup()
      world.stop()
    }
  })
})
