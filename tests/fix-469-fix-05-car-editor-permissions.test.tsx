// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import postcss from 'postcss'
import selectorParser from 'postcss-selector-parser'
import {act, cleanup, fireEvent, render, renderHook, waitFor, within} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import {PluginPermissionDialog} from '../src/features/plugins/PluginPermissionDialog'
import {describePluginPermissionScope} from '../src/features/plugins/pluginPermissionScope'
import {CompositionParamsPanel} from '../src/features/settings/CompositionPanels'
import {CompositionPreview} from '../src/features/settings/CompositionPreview'
import {ExtensionsSettings} from '../src/features/settings/ExtensionsSettings'
import {CompositionEditor} from '../src/features/settings/PlayerCompositionSettings'
import {useCompositionEditor} from '../src/features/settings/useCompositionEditor'
import {deriveHostButtonCapabilities} from '../src/features/visual/buttonBindings'
import {
  getVisualComposition,
  getVisualSelection,
  installVisualComposition,
  installVisualHost,
  normalizeVisualComposition,
  refreshVisualExtensions,
  resolveButtonBindings,
  resolveVisualBuiltinLayout,
  selectLayoutRoot,
  setVisualPreference,
  visualCompositionState,
  whenVisualSelectionSettled,
  type VisualExtension,
  type VisualLayoutValue
} from '../src/features/visual/index'
import {installDirectionalFocus} from '../src/large-screen/focus'
import {installViewport} from '../src/shared/viewportRuntime'
import {pluginPermissionRisk, usePluginStore, type InstalledPlugin, type PluginEntry, type PluginPermissionRequest, type PluginSnapshot} from '../src/services/pluginRegistry'
import type {DeclaredParam} from '../src/features/settings/compositionEditorData'

const PRESET_A = 'parity.options/presets/player'
const PRESET_B = 'parity.options/presets/second'

type ParityCase = {
  readonly id: string
  readonly manifest: Record<string, unknown>
  readonly files: Record<string, Record<string, unknown> | string>
}
const parityFixture = JSON.parse(readFileSync(resolve(process.cwd(), 'tests/fixtures/m13-parity.json'), 'utf8')) as {readonly cases: readonly ParityCase[]}
const parityPositive = parityFixture.cases.find(item => item.id === 'options-valid-and-basic-all-types')!

if (typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      media: query,
      matches: false,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false
    })
  })
}
if (typeof globalThis.ResizeObserver !== 'function') {
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: StubResizeObserver})
}

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    values,
    storage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, String(value))
      },
      removeItem: (key: string) => {
        values.delete(key)
      }
    }
  }
}

function setRect(element: HTMLElement, left: number, top: number, width: number, height: number) {
  const rect = {left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({})}
  Object.defineProperty(element, 'getBoundingClientRect', {configurable: true, value: () => rect})
  Object.defineProperty(element, 'getClientRects', {configurable: true, value: () => [rect]})
}

function startEditorWorld(options?: {readonly holdSecondPreset?: () => Promise<void>}) {
  const tracked = memoryStorage()
  const manifest = structuredClone(parityPositive.manifest) as Record<string, unknown>
  const documents = new Map<string, Record<string, unknown>>()
  for (const category of ['layouts', 'widgets', 'effects', 'presets'] as const) {
    for (const entry of (manifest.contributes as Record<string, {readonly id: string}[]>)[category] ?? []) {
      documents.set(`${String(manifest.id)}/${category}/${entry.id}`, structuredClone(parityPositive.files[`${category}/${entry.id}.json`] as Record<string, unknown>))
    }
  }
  const contributes = manifest.contributes as {readonly presets: {id: string; title: string; entry: string}[]}
  contributes.presets.push({id: 'second', title: 'Parity second preset', entry: 'presets/second.json'})
  const second = structuredClone(documents.get(PRESET_A)!)
  const secondAccent = (second.options as {id: string; default?: unknown}[]).find(item => item.id === 'accent')
  if (secondAccent) secondAccent.default = '#778899'
  documents.set(PRESET_B, second)

  const extensions: VisualExtension[] = [
    {
      manifest: manifest as never,
      grants: [],
      digest: 'fix05-digest'
    }
  ]
  const stopHost = installVisualHost({
    storage: tracked.storage,
    loadDocument: async request => {
      const ref = `${request.pluginId}/${request.category}/${request.id}`
      if (ref === PRESET_B && options?.holdSecondPreset) {
        await options.holdSecondPreset()
      }
      const doc = documents.get(ref)
      if (!doc) throw Object.assign(new Error(`missing fixture ${ref}`), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(doc)}
    }
  })
  const stopComposition = installVisualComposition({storage: tracked.storage})
  return {
    extensions,
    stop() {
      stopComposition()
      stopHost()
    }
  }
}

const originalPluginActions = {
  refresh: usePluginStore.getState().refresh,
  grantPermission: usePluginStore.getState().grantPermission
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  usePluginStore.setState({
    permissionConsent: undefined,
    snapshot: undefined,
    busy: undefined,
    error: undefined,
    refresh: originalPluginActions.refresh,
    grantPermission: originalPluginActions.grantPermission
  })
})

describe('U-12: large-screen spatial focus with embedded plugin pages & Chromium 66 CSS', () => {
  test('installDirectionalFocus targets .large-main:not([hidden]) so embedded plugin pages do not deadlock D-pad navigation', () => {
    const shell = document.createElement('div')
    shell.className = 'large-shell'

    const nav = document.createElement('nav')
    nav.className = 'large-nav'
    const navHome = document.createElement('button')
    navHome.textContent = '首页'
    navHome.dataset.focus = 'nav-home'
    nav.appendChild(navHome)

    const hiddenMain = document.createElement('main')
    hiddenMain.className = 'large-main'
    hiddenMain.hidden = true
    const hiddenBtn = document.createElement('button')
    hiddenBtn.textContent = '隐藏页按钮'
    hiddenMain.appendChild(hiddenBtn)

    const embeddedMain = document.createElement('main')
    embeddedMain.className = 'large-main large-extension-page'
    const embeddedBack = document.createElement('button')
    embeddedBack.textContent = '返回'
    embeddedBack.dataset.focus = 'extension-page-back'
    const embeddedAction = document.createElement('button')
    embeddedAction.textContent = '插件操作'
    embeddedMain.append(embeddedBack, embeddedAction)

    const dock = document.createElement('footer')
    dock.className = 'large-dock'
    const dockPlay = document.createElement('button')
    dockPlay.textContent = '播放'
    dock.appendChild(dockPlay)

    shell.append(nav, hiddenMain, embeddedMain, dock)
    document.body.appendChild(shell)

    setRect(nav, 0, 0, 164, 620)
    setRect(navHome, 12, 80, 140, 56)
    setRect(hiddenMain, 0, 0, 0, 0)
    setRect(hiddenBtn, 0, 0, 0, 0)
    setRect(embeddedMain, 164, 0, 900, 620)
    setRect(embeddedBack, 190, 30, 64, 54)
    setRect(embeddedAction, 190, 140, 180, 56)
    setRect(dock, 0, 620, 1064, 96)
    setRect(dockPlay, 480, 640, 64, 56)

    const stop = installDirectionalFocus()
    try {
      navHome.focus()
      expect(document.activeElement).toBe(navHome)

      // ArrowRight from nav must enter the visible embedded plugin page instead of deadlocking on the hidden first .large-main
      fireEvent.keyDown(navHome, {key: 'ArrowRight'})
      expect(document.activeElement).toBe(embeddedBack)

      // ArrowDown moves within the visible embedded page, then down into the dock
      fireEvent.keyDown(embeddedBack, {key: 'ArrowDown'})
      expect(document.activeElement).toBe(embeddedAction)
      fireEvent.keyDown(embeddedAction, {key: 'ArrowDown'})
      expect(document.activeElement).toBe(dockPlay)

      // ArrowUp from dock returns to the remembered embedded plugin page control
      fireEvent.keyDown(dockPlay, {key: 'ArrowUp'})
      expect(document.activeElement).toBe(embeddedAction)

      // ArrowLeft returns from the embedded page back to the nav rail
      fireEvent.keyDown(embeddedAction, {key: 'ArrowLeft'})
      expect(document.activeElement).toBe(navHome)
    } finally {
      stop()
    }
  })

  test('large-screen.css keeps Chromium 66 :focus 3px ring, aria-pressed fallback, and 54px keyboard-bar overlay clearance', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/large-screen/large-screen.css'), 'utf8')
    expect(css).not.toMatch(/\[data-layout="large"\]\s*:is\(button,input,summary,a\):focus-visible/)
    expect(css).toMatch(/\[data-layout="large"\]\s*button:focus[\s\S]*outline:\s*3px solid var\(--cyan\)/)
    expect(css).toMatch(/\[data-layout="large"\]\s*button:focus:not\(:focus-visible\)/)
    expect(css).toMatch(/\[data-layout="large"\]\s*button\[aria-pressed="true"\][^{]*\{[^}]*background:var\(--large-pressed-surface\);background:color-mix\(/)
    for (const overlay of ['.large-scrim', '.dialog-backdrop', '.extension-dialog-backdrop', '.sleep-timer-backdrop', '.playlist-import-backdrop', '.lyric-chooser-backdrop', '.comments-sheet-overlay', '.action-sheet-scrim', '.action-menu-panel.action-menu-sheet']) {
      expect(css).toContain(`[data-layout="large"][data-keyboard-open] ${overlay}`)
    }
  })

  test('54px keyboard-bar clearance beats viewport.css [data-ui-layer] cascade (including .extension-dialog-backdrop) and updates viewportRuntime overlay bounds', async () => {
    const specificity = (selector: string): readonly [number, number, number] => {
      let a = 0
      let b = 0
      let c = 0
      selectorParser(root => {
        root.walk(node => {
          if (node.type === 'id') a += 1
          else if (node.type === 'class' || node.type === 'attribute') b += 1
          else if (node.type === 'pseudo') {
            if (node.value.startsWith('::')) c += 1
            else if (node.value !== ':where') b += 1
          } else if (node.type === 'tag') c += 1
        })
      }).processSync(selector)
      return [a, b, c]
    }
    const compareSpecificity = (left: readonly [number, number, number], right: readonly [number, number, number]) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
    const resolveCascadedProp = (cssText: string, el: Element, prop: string): string | undefined => {
      const parsed = postcss.parse(cssText)
      let best: {spec: readonly [number, number, number]; order: number; value: string} | undefined
      let order = 0
      parsed.walkRules(rule => {
        if (rule.parent?.type === 'atrule') return
        const matchingSpecs: (readonly [number, number, number])[] = []
        for (const raw of rule.selectors) {
          try {
            if (el.matches(raw)) matchingSpecs.push(specificity(raw))
          } catch {
            // ignore unsupported pseudo selectors in jsdom
          }
        }
        if (!matchingSpecs.length) return
        matchingSpecs.sort((x, y) => compareSpecificity(y, x))
        const ruleSpec = matchingSpecs[0]
        rule.walkDecls(prop, decl => {
          order += 1
          if (!best || compareSpecificity(ruleSpec, best.spec) >= 0) {
            best = {spec: ruleSpec, order, value: decl.value.trim()}
          }
        })
      })
      return best?.value
    }

    const largeCss = readFileSync(resolve(process.cwd(), 'src/large-screen/large-screen.css'), 'utf8')
    const viewportCss = readFileSync(resolve(process.cwd(), 'src/shared/viewport.css'), 'utf8')
    // Match production dist-large-screen bundle order: large-screen.css BEFORE viewport.css
    const bundleCss = `${largeCss}\n${viewportCss}`

    const root = document.documentElement
    root.dataset.layout = 'large'
    root.setAttribute('data-keyboard-open', '')
    root.style.setProperty('--visible-top', '0px')
    root.style.setProperty('--visible-height', '400px')

    const probe = document.createElement('div')
    probe.className = 'ui-inset-probe'
    document.body.appendChild(probe)

    const stopViewport = installViewport(probe)
    try {
      // viewportRuntime immediately accounts for the 54px .large-keyboard-bar in --ui-overlay-y / --ui-overlay-height
      expect(root.style.getPropertyValue('--ui-overlay-y')).toBe('54px')
      expect(root.style.getPropertyValue('--ui-overlay-height')).toBe('346px')

      // Every [data-ui-layer] overlay must resolve to large-screen.css 54px clearance over viewport.css in W3C cascade
      for (const className of ['dialog-backdrop', 'extension-dialog-backdrop', 'lyric-chooser-backdrop', 'playlist-import-backdrop', 'comments-sheet-overlay']) {
        const el = document.createElement('div')
        el.className = `${className} ui-frame-layer`
        el.setAttribute('data-ui-layer', 'dialog')
        document.body.appendChild(el)
        expect(resolveCascadedProp(bundleCss, el, 'top')).toBe('calc(var(--visible-top,0px) + 54px)')
        expect(resolveCascadedProp(bundleCss, el, 'height')).toBe('calc(var(--visible-height,100%) - 54px)')
        if (className !== 'comments-sheet-overlay') {
          expect(resolveCascadedProp(bundleCss, el, 'padding')).toBe('8px 24px')
        }
      }

      // Closing the soft keyboard restores --ui-overlay-y to 0px via MutationObserver
      root.removeAttribute('data-keyboard-open')
      await waitFor(() => {
        expect(root.style.getPropertyValue('--ui-overlay-y')).toBe('0px')
        expect(root.style.getPropertyValue('--ui-overlay-height')).toBe('400px')
      })
    } finally {
      stopViewport()
      delete root.dataset.layout
      root.removeAttribute('data-keyboard-open')
      root.style.removeProperty('--visible-top')
      root.style.removeProperty('--visible-height')
    }
  })
})

describe('L-15: composition editor undo coalescing, apply baseline reset, and preview-loading option protection', () => {
  test('continuous slider and color-picker drags coalesce into single undo steps and applyDraft resets history baseline', async () => {
    const world = startEditorWorld()
    try {
      await refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_A})
      await whenVisualSelectionSettled()

      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.previewFresh).toBe(true))
      await waitFor(() => expect(result.current.editorParams.some(item => item.id === 'ticks')).toBe(true))

      const ticksParam = result.current.editorParams.find(item => item.id === 'ticks')!
      const accentParam = result.current.editorParams.find(item => item.id === 'accent')!
      const minTick = ticksParam.min ?? 1
      const maxTick = ticksParam.max ?? 60
      const tickStep = ticksParam.step ?? 1
      const stepsCount = Math.max(2, Math.floor((maxTick - minTick) / tickStep))
      const validMaxTick = minTick + stepsCount * tickStep

      // Step 1: a discrete edit before dragging so we can verify 60 slider ticks do NOT evict it from the 50-step stack
      act(() => result.current.changeParam(accentParam, '#112233'))
      expect(result.current.past).toHaveLength(1)

      // Step 2: 60 continuous slider changes inside a drag gesture coalesce into ONE undo entry
      act(() => {
        result.current.beginGesture(ticksParam.instanceId)
        for (let i = 1; i <= 60; i += 1) {
          const val = minTick + (i % stepsCount) * tickStep
          result.current.changeParam(ticksParam, val, {coalesce: true})
        }
        result.current.changeParam(ticksParam, validMaxTick, {coalesce: true})
        result.current.endGesture()
      })
      expect(result.current.past).toHaveLength(2)
      expect(result.current.editorParamValues[ticksParam.instanceId]).toBe(validMaxTick)

      // Step 3: a second separate drag gesture after pointer release creates a new undo step
      const secondTick = Math.max(minTick, validMaxTick - tickStep * 2)
      act(() => {
        result.current.beginGesture(ticksParam.instanceId)
        result.current.changeParam(ticksParam, Math.max(minTick, validMaxTick - tickStep), {coalesce: true})
        result.current.changeParam(ticksParam, secondTick, {coalesce: true})
        result.current.endGesture()
      })
      expect(result.current.past).toHaveLength(3)
      expect(result.current.editorParamValues[ticksParam.instanceId]).toBe(secondTick)

      // Step 4: continuous color-picker changes also coalesce into ONE undo step
      act(() => {
        for (const hex of ['#220000', '#330000', '#440000', '#550000']) {
          result.current.changeParam(accentParam, hex, {coalesce: true})
        }
      })
      expect(result.current.past).toHaveLength(4)
      expect(result.current.editorParamValues[accentParam.instanceId]).toBe('#550000')

      // Undo once -> reverses entire color-picker drag, then redo stays available until applyDraft
      act(() => result.current.undo())
      expect(result.current.editorParamValues[accentParam.instanceId]).toBe('#112233')
      expect(result.current.future).toHaveLength(1)

      // Apply draft -> MUST reset both past and future baselines so undo/redo cannot cross the applied snapshot
      await act(async () => {
        await result.current.applyDraft()
      })
      expect(result.current.past).toHaveLength(0)
      expect(result.current.future).toHaveLength(0)
      expect(getVisualComposition().optionParams?.desktop?.[PRESET_A]?.accent).toBe('#112233')
      expect(getVisualComposition().optionParams?.desktop?.[PRESET_A]?.ticks).toBe(secondTick)

      // A new edit after applying followed by undo stops cleanly at the applied baseline
      act(() => result.current.changeParam(accentParam, '#998877'))
      expect(result.current.past).toHaveLength(1)
      act(() => result.current.undo())
      expect(result.current.past).toHaveLength(0)
      expect(result.current.editorParamValues[accentParam.instanceId]).toBe('#112233')

      // lyricScaleGestureKey stays aligned with the lyric scale coalesceKey ('lyric-scale' when preset has no lyric_scale option)
      expect(result.current.lyricScaleGestureKey).toBe('lyric-scale')
      act(() => {
        result.current.beginGesture(result.current.lyricScaleGestureKey)
        result.current.changeLyricScale(1.1)
        result.current.changeLyricScale(1.2)
        result.current.changeLyricScale(1.3)
        result.current.endGesture()
      })
      expect(result.current.past).toHaveLength(1)
    } finally {
      world.stop()
    }
  })

  test('option controls disable with aria-busy while !preview.fresh during async preset switching instead of silently swallowing clicks', async () => {
    let holdSwitch = false
    let releaseSecondPreset: (() => void) | undefined
    const secondPresetGate = new Promise<void>(resolveGate => {
      releaseSecondPreset = resolveGate
    })
    const world = startEditorWorld({
      holdSecondPreset: () => (holdSwitch ? secondPresetGate : Promise.resolve())
    })
    try {
      await refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_A})
      await whenVisualSelectionSettled()

      const view = render(<CompositionEditor />)
      const advancedCategory = view.container.querySelector<HTMLButtonElement>('[data-focus="composition-category-advanced"]')
      if (advancedCategory) fireEvent.click(advancedCategory)
      await waitFor(() => expect(view.container.querySelector('[aria-label="强调色 颜色值"]')).not.toBeNull())

      const secondButton = await waitFor(() => {
        const button = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button')).find(btn => btn.textContent?.includes('Parity second preset'))
        expect(button).toBeDefined()
        return button!
      })
      holdSwitch = true
      fireEvent.click(secondButton)

      // While second preset is still preparing (!preview.fresh), option inputs and restore button must be disabled & aria-busy
      await waitFor(() => {
        const panel = view.container.querySelector<HTMLElement>('.composition-params-panel')
        const colorInput = view.container.querySelector<HTMLInputElement>('[aria-label="强调色 颜色值"]')
        const restoreBtn = view.container.querySelector<HTMLButtonElement>('[data-focus="composition-reset-composition"]')
        expect(panel?.getAttribute('aria-busy')).toBe('true')
        expect(colorInput?.disabled).toBe(true)
        expect(restoreBtn?.disabled).toBe(true)
      })

      // Once second preset finishes loading, options become fresh and interactive again
      releaseSecondPreset?.()
      await waitFor(() => {
        const panel = view.container.querySelector<HTMLElement>('.composition-params-panel')
        const colorInput = view.container.querySelector<HTMLInputElement>('[aria-label="强调色 颜色值"]')
        expect(panel?.getAttribute('aria-busy')).toBeNull()
        expect(colorInput?.disabled).toBe(false)
        expect(colorInput?.value).toBe('#778899')
      })
    } finally {
      releaseSecondPreset?.()
      world.stop()
    }
  })
})

describe('U-14: hex color draft typing & keyboard-focusable dynamically re-measured button-binding preview slots', () => {
  test('ColorParamControl keeps local draft state so users can backspace and type partial hex strings before committing', () => {
    const param: DeclaredParam = {
      id: 'accent',
      optionId: 'accent',
      instanceId: 'option:accent',
      inputId: 'composition-param-accent',
      type: 'color',
      label: '强调色',
      default: '#51dbea',
      option: {
        id: 'accent',
        type: 'color',
        label: '强调色',
        default: '#51dbea',
        bindings: []
      }
    }
    const committed: (VisualLayoutValue | null)[] = []
    let currentValue: VisualLayoutValue = '#51dbea'
    const renderPanel = () => (
      <CompositionParamsPanel
        params={[param]}
        values={{'option:accent': currentValue}}
        overridden={{}}
        onChange={(_, value) => {
          committed.push(value)
          if (value !== null) currentValue = value
        }}
      />
    )
    const view = render(renderPanel())
    const input = view.getByLabelText('强调色 颜色值') as HTMLInputElement
    expect(input.value).toBe('#51dbea')

    // Partial deletion (5-digit incomplete hex) must stay visible in the text field instead of snapping back
    fireEvent.change(input, {target: {value: '#51dbe'}})
    expect(input.value).toBe('#51dbe')
    expect(committed).toEqual([])

    // Completing a valid hex immediately commits
    fireEvent.change(input, {target: {value: '#ff0088'}})
    expect(committed).toEqual(['#ff0088'])
    view.rerender(renderPanel())
    expect(input.value).toBe('#ff0088')

    // Typing bare 6-digit hex and pressing Enter normalizes with '#' and commits
    fireEvent.change(input, {target: {value: 'aabbcc'}})
    expect(input.value).toBe('aabbcc')
    fireEvent.keyDown(input, {key: 'Enter'})
    expect(committed).toEqual(['#ff0088', '#aabbcc'])
    view.rerender(renderPanel())
    expect(input.value).toBe('#aabbcc')

    // Invalid partial draft reverts cleanly on blur
    fireEvent.change(input, {target: {value: '#12'}})
    expect(input.value).toBe('#12')
    fireEvent.blur(input)
    expect(input.value).toBe('#aabbcc')
  })

  test('button-binding preview exposes keyboard-focusable slots and recalculates highlight boxes on ResizeObserver and layout parameter changes', async () => {
    const observers: {callback: ResizeObserverCallback; targets: Element[]}[] = []
    const originalResizeObserver = globalThis.ResizeObserver
    class MockResizeObserver {
      private record: {callback: ResizeObserverCallback; targets: Element[]}
      constructor(callback: ResizeObserverCallback) {
        this.record = {callback, targets: []}
        observers.push(this.record)
      }
      observe(target: Element) {
        this.record.targets.push(target)
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    const world = startEditorWorld()
    try {
      await refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      const snapshot = getVisualSelection()
      const state = visualCompositionState(snapshot.intents, normalizeVisualComposition({version: 1, params: {}, layouts: {}}))
      const resolution = resolveVisualBuiltinLayout('player', {platform: 'macos'})
      if (!resolution.ok) throw new Error(`builtin player layout unavailable: ${resolution.reason}`)
      const layoutRoot = selectLayoutRoot(resolution.layout, 1280)
      const capabilities = deriveHostButtonCapabilities('player', undefined, {preview: true, hasTrack: true})
      const model = resolveButtonBindings({
        surface: 'player',
        layoutRoot,
        layoutRef: resolution.reference,
        compositionRef: 'builtin/player',
        composition: state.composition,
        scope: 'desktop',
        platform: 'macos',
        device: 'desktop',
        window: 'main',
        width: 1280,
        capabilities,
        snapshot,
        isBuiltinLayout: true,
        hostActionsSlotProvided: capabilities.pageMenuSupported
      })
      const targetPos = model.positions[0]
      expect(targetPos).toBeDefined()

      const selected: string[] = []
      const view = render(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" buttonBindingEditing buttonBindings={model} selectedButtonPosition={targetPos.id} onSelectButtonPosition={id => selected.push(id)} />)

      // Accessible keyboard-focusable slot buttons must be rendered in the hit layer
      const slotButton = view.container.querySelector<HTMLButtonElement>(`[data-button-hit-slot="${targetPos.id}"]`)
      expect(slotButton).not.toBeNull()
      expect(slotButton?.getAttribute('aria-label')).toContain('选择按钮位置')
      expect(slotButton?.getAttribute('aria-pressed')).toBe('true')
      slotButton!.focus()
      expect(document.activeElement).toBe(slotButton)
      fireEvent.click(slotButton!)
      expect(selected).toEqual([targetPos.id])

      // Verify highlight box dynamically recalculates when target geometry shifts on ResizeObserver / layout param change
      const stage = view.container.querySelector<HTMLElement>('[data-preview-stage="true"]')!
      const contentNode = view.container.querySelector<HTMLElement>(`[data-button-position="${targetPos.id}"]`)
      expect(contentNode).not.toBeNull()
      setRect(stage, 0, 0, 1280, 800)
      setRect(contentNode!, 100, 200, 48, 48)

      // Trigger ResizeObserver callback -> highlight box updates to (100, 200)
      act(() => {
        for (const observer of observers) observer.callback([], {} as ResizeObserver)
      })
      await waitFor(() => {
        const box = view.container.querySelector<HTMLElement>(`[data-button-highlight-box="${targetPos.id}"]`)
        expect(box?.style.left).toBe('100px')
        expect(box?.style.top).toBe('200px')
      })

      // Move button geometry (simulating a layout parameter / lyric scale shift) and rerender with updated lyricScale
      setRect(contentNode!, 260, 340, 56, 56)
      view.rerender(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" lyricScale={1.2} buttonBindingEditing buttonBindings={model} selectedButtonPosition={targetPos.id} onSelectButtonPosition={id => selected.push(id)} />)
      await waitFor(() => {
        const box = view.container.querySelector<HTMLElement>(`[data-button-highlight-box="${targetPos.id}"]`)
        expect(box?.style.left).toBe('260px')
        expect(box?.style.top).toBe('340px')
      })
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
      world.stop()
    }
  })
})

describe('U-15: plugin permission risk badges, granted scopes, localized renderers, unrestricted notice & required permission denial UX', () => {
  test('describePluginPermissionScope localizes views.open renderers and flags unrestricted scopable permissions', () => {
    expect(describePluginPermissionScope({renderers: ['standard', 'webview']}, 'views.open')).toEqual([{label: '页面渲染方式', value: '标准页面、WebView 页面'}])
    expect(describePluginPermissionScope(undefined, 'library.write')).toEqual([{label: '作用范围', value: '无范围限制', unrestricted: true}])
    expect(describePluginPermissionScope({}, 'files.read')).toEqual([{label: '作用范围', value: '无范围限制', unrestricted: true}])
    expect(describePluginPermissionScope({actions: ['playlist.add']}, 'library.write')).toEqual([{label: '操作', value: '添加歌曲到歌单'}])
    expect(describePluginPermissionScope(undefined, 'workspace.notify')).toEqual([])
    expect(pluginPermissionRisk('files.read')).toBe('high')
    expect(pluginPermissionRisk('clipboard.read')).toBe('high')
    expect(pluginPermissionRisk('audio.capture')).toBe('high')
    expect(pluginPermissionRisk('mcp.serve')).toBe('high')
    expect(pluginPermissionRisk('views.open')).toBe('low')
  })

  test('PluginPermissionDialog displays high-risk badge (preserving danger color on optional permissions), localized renderers, and unrestricted scope notice', () => {
    const contributionsCss = readFileSync(resolve(process.cwd(), 'src/features/plugins/contributions.css'), 'utf8')
    const style = document.createElement('style')
    style.textContent = contributionsCss
    document.head.appendChild(style)
    try {
      const permissions: PluginPermissionRequest[] = [
        {name: 'files.read', required: true},
        {name: 'views.open', required: false, scope: {renderers: ['standard', 'webview']}},
        {name: 'library.write', required: true},
        {name: 'clipboard.read', required: false}
      ]
      usePluginStore.setState({
        permissionConsent: {
          name: '测试插件',
          action: 'install',
          permissions,
          finish: () => undefined
        }
      })
      render(<PluginPermissionDialog />)
      // CollectionDialog portals into document.body
      const items = Array.from(document.querySelectorAll('.plugin-consent-list > li'))
      expect(items).toHaveLength(4)

      // files.read -> high risk badge + unrestricted notice
      expect(items[0].querySelector('.plugin-permission-risk[data-risk="high"]')?.textContent).toBe('高风险')
      expect(items[0].querySelector('.plugin-consent-scope[data-unrestricted="true"]')?.textContent).toContain('无范围限制')

      // views.open -> no high-risk badge + localized renderers (no raw English 'renderers')
      expect(items[1].querySelector('.plugin-permission-risk')).toBeNull()
      expect(items[1].textContent).toContain('页面渲染方式')
      expect(items[1].textContent).toContain('标准页面、WebView 页面')
      expect(items[1].textContent).not.toContain('renderers')

      // library.write -> unrestricted notice
      expect(items[2].querySelector('.plugin-consent-scope[data-unrestricted="true"]')?.textContent).toContain('无范围限制')

      // optional high-risk clipboard.read -> badge inside .plugin-consent-option keeps var(--coral) instead of muted span color
      const optionalRisk = items[3].querySelector<HTMLElement>('.plugin-consent-option > .plugin-permission-risk[data-risk="high"]')
      expect(optionalRisk?.textContent).toBe('高风险')
      expect(getComputedStyle(optionalRisk!).color).toBe('var(--coral)')
    } finally {
      style.remove()
    }
  })

  test('ExtensionsSettings management page shows high-risk badges, granted scopes, and distinguishes missing required permissions from reinstall', () => {
    const grantPermission = vi.fn(async () => true)
    const entry: PluginEntry = {
      id: 'demo.tool',
      name: '示例工具插件',
      description: '用于验证权限透明化与缺失必需权限提示。',
      author: 'bilimusic',
      category: 'tool',
      keywords: [],
      screenshots: [],
      releases: [
        {
          version: '1.0.0',
          minAppVersion: '0.1.0',
          platforms: ['macos'],
          permissions: [
            {name: 'files.read', required: true},
            {name: 'views.open', required: false, scope: {renderers: ['standard']}},
            {name: 'player.control', required: false, scope: {actions: ['play', 'pause']}}
          ],
          changelog: [],
          size: 1024,
          format: 'bmplugin/1',
          hostApiVersion: 1
        }
      ]
    }
    const missingRequiredInstalled: InstalledPlugin = {
      entry,
      package: {id: entry.id, version: '1.0.0', contribution: {kind: 'executable'}},
      enabled: true,
      compatible: true,
      trusted: false,
      revoked: false,
      executable: true,
      grants: [
        {name: 'views.open', scope: {renderers: ['standard']}},
        {name: 'player.control', scope: {actions: ['play']}}
      ]
    }
    const snapshot: PluginSnapshot = {
      status: 'online',
      platform: 'macos',
      appVersion: '0.6.6',
      executableHost: true,
      executablePermissions: ['files.read', 'views.open', 'player.control'],
      catalog: {expiresAt: Date.now() + 60_000, authors: [{id: 'bilimusic', name: 'BiliMusic', description: ''}], plugins: [entry], revoked: []},
      installed: [missingRequiredInstalled]
    }
    usePluginStore.setState({snapshot, grantPermission, refresh: async () => true})

    const view = render(<ExtensionsSettings pluginId={entry.id} onOpenPlugin={() => undefined} />)
    const permSection = view.container.querySelector('.plugin-permission-list')!
    expect(permSection).not.toBeNull()

    // High-risk badge & unrestricted scope notice shown for files.read
    expect(permSection.querySelector('.plugin-permission-risk[data-risk="high"]')?.textContent).toBe('高风险')
    expect(permSection.querySelector('.plugin-permission-scope[data-unrestricted="true"]')?.textContent).toContain('无范围限制')

    // Localized renderers and actual granted scope ('播放指定歌曲' only) shown
    expect(permSection.textContent).toContain('页面渲染方式')
    expect(permSection.textContent).toContain('标准页面')
    expect(permSection.textContent).not.toContain('renderers')
    expect(permSection.textContent).toContain('播放指定歌曲')

    // Guidance notice explains required permission is missing and reinstall is not needed
    const warning = view.container.querySelector('.plugin-permission-warning')
    expect(warning?.textContent).toContain('缺少必需权限')
    expect(warning?.textContent).toContain('无需重新安装')

    // Primary button says '授予必需权限' (NOT '重新安装') and triggers grantPermission directly
    const primary = view.container.querySelector<HTMLButtonElement>('.plugin-detail-actions .plugin-primary')!
    expect(primary.textContent?.trim()).toBe('授予必需权限')
    fireEvent.click(primary)
    expect(grantPermission).toHaveBeenCalledWith(entry.id, expect.objectContaining({name: 'files.read', required: true}))

    // Contrast: when all required permissions ARE granted yet trusted is false (integrity mismatch), primary button stays '重新安装'
    const untrustedIntegrityInstalled: InstalledPlugin = {
      ...missingRequiredInstalled,
      grants: [{name: 'files.read'}, {name: 'views.open', scope: {renderers: ['standard']}}]
    }
    act(() => {
      usePluginStore.setState({snapshot: {...snapshot, installed: [untrustedIntegrityInstalled]}})
    })
    const reinstallPrimary = within(view.container.querySelector('.plugin-detail-actions')!).getByRole('button', {name: '重新安装'})
    expect(reinstallPrimary).toBeDefined()
    expect(view.container.querySelector('.plugin-permission-warning')).toBeNull()

    // Contrast: when plugin is revoked even with missing required permissions, primary button stays '恢复可用版本' (NOT '授予必需权限')
    const newerRelease = {...entry.releases[0], version: '1.1.0'}
    const entryWithRecovery: PluginEntry = {...entry, releases: [entry.releases[0], newerRelease]}
    const revokedInstalled: InstalledPlugin = {
      ...missingRequiredInstalled,
      entry: entryWithRecovery,
      revoked: true
    }
    act(() => {
      usePluginStore.setState({
        snapshot: {
          ...snapshot,
          catalog: {...snapshot.catalog!, plugins: [entryWithRecovery], revoked: [{id: entry.id, version: '1.0.0'}]},
          installed: [revokedInstalled]
        }
      })
    })
    const recoverPrimary = within(view.container.querySelector('.plugin-detail-actions')!).getByRole('button', {name: '恢复可用版本'})
    expect(recoverPrimary).toBeDefined()
    expect(view.container.querySelector('.plugin-permission-warning')).toBeNull()
  })
})
