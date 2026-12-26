// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act, cleanup, fireEvent, render} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {LayoutPresentation} from '../packages/plugin-sdk/contract.mjs'

type PlayerCall = [string, ...unknown[]]

const playerFixture = vi.hoisted(() => {
  const calls: PlayerCall[] = []
  const listeners = new Set<() => void>()
  const state: Record<string, unknown> = {
    current: null,
    queue: [],
    status: 'idle',
    progressSeconds: 0,
    durationSeconds: 0,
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
  const reset = (overrides: Record<string, unknown> = {}) => {
    calls.length = 0
    Object.assign(state, {
      current: {id: 'track:1', title: '测试曲目', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false},
      queue: [{id: 'track:1', title: '测试曲目', artist: '测试歌手', liked: false}],
      status: 'playing',
      progressSeconds: 30,
      durationSeconds: 100,
      volume: 0.5,
      muted: false,
      queueOpen: false,
      shuffled: false,
      repeatMode: 'off',
      rate: 1,
      ...overrides
    })
    notify()
  }
  const replace = (patch: Record<string, unknown>) => {
    Object.assign(state, patch)
    notify()
  }
  const fixture = {state, calls, listeners, notify, reset, replace, session: 0}
  state.toggle = () => {
    calls.push(['toggle'])
    fixture.replace({status: state.status === 'playing' ? 'paused' : 'playing'})
  }
  state.previous = async () => {
    calls.push(['previous'])
  }
  state.next = async () => {
    calls.push(['next'])
  }
  state.seek = (seconds: number) => {
    calls.push(['seek', seconds])
  }
  state.setVolume = (value: number) => {
    calls.push(['setVolume', value])
    fixture.replace({volume: value})
  }
  state.toggleQueue = () => {
    calls.push(['toggleQueue'])
    fixture.replace({queueOpen: !state.queueOpen})
  }
  state.cyclePlaybackMode = () => {
    calls.push(['cyclePlaybackMode'])
  }
  return fixture
})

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
    if (next && typeof next === 'object') playerFixture.replace(next as Record<string, unknown>)
  }
  usePlayerStore.subscribe = (listener: () => void) => {
    playerFixture.listeners.add(listener)
    return () => playerFixture.listeners.delete(listener)
  }
  return {
    usePlayerStore,
    logicalPlaybackIdentity: () => playerFixture.session,
    getPlayerReadonlyState: () => playerFixture.state
  }
})

const {VisualHostControl} = await import('../src/features/player/VisualHostControl')
const {MiniPlayer} = await import('../src/features/player/MiniPlayer')
const {LargeControls} = await import('../src/large-screen/Player')
const {VisualPlaybackContext, useLiveVisualPlayback, usePreviewVisualPlayback} = await import('../src/features/visual/visualPlayback')
const {LayoutPresentationBoundary} = await import('../src/features/visual/LayoutPresentationBoundary')
const {compilePartRules, isSafeVisualStyleValue, normalizeVisualStyleOverride} = await import('../src/features/visual/layoutPartRules')
const {visualLayoutExplicitPalette} = await import('../src/features/visual/layout')
const {renderThemeStyles} = await import('../packages/plugin-sdk/theme-styles.mjs')

function LiveHostPlayControl({authorized}: {readonly authorized?: boolean}) {
  const live = useLiveVisualPlayback()
  return (
    <VisualPlaybackContext.Provider value={live}>
      <VisualHostControl control="playPause" callbacks={{}} compact={false} authorized={authorized} />
    </VisualPlaybackContext.Provider>
  )
}

function PreviewHostPlayControl() {
  const preview = usePreviewVisualPlayback()
  return (
    <VisualPlaybackContext.Provider value={preview}>
      <VisualHostControl control="playPause" callbacks={{}} compact={false} />
    </VisualPlaybackContext.Provider>
  )
}

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('data-extension-theme')
  document.documentElement.removeAttribute('data-theme')
  playerFixture.reset()
})

describe('R58 host control theme parts and controlled layout scoping', () => {
  test('VisualHostControl IconButton exposes ghost theme part and preserves live interaction, aria and disabled states', () => {
    playerFixture.reset({status: 'playing'})
    const view = render(<LiveHostPlayControl />)
    const button = view.container.querySelector('button[data-visual-control="playPause"]') as HTMLButtonElement | null
    expect(button).not.toBeNull()
    expect(button?.getAttribute('data-theme-part')).toBe('button')
    expect(button?.getAttribute('data-theme-variant')).toBe('ghost')
    expect(button?.getAttribute('data-focus')).toBe('visual:play')
    expect(button?.getAttribute('aria-label')).toBe('暂停')
    expect(button?.disabled).toBe(false)

    fireEvent.click(button as HTMLButtonElement)
    expect(playerFixture.calls).toEqual([['toggle']])
    expect(button?.getAttribute('aria-label')).toBe('播放')

    view.rerender(<LiveHostPlayControl authorized={false} />)
    expect(button?.disabled).toBe(true)
    fireEvent.click(button as HTMLButtonElement)
    expect(playerFixture.calls).toEqual([['toggle']])
  })

  test('preview VisualHostControl renders themed button part without dispatching playback commands', () => {
    playerFixture.reset({status: 'paused'})
    const view = render(<PreviewHostPlayControl />)
    const button = view.container.querySelector('button[data-visual-control="playPause"]') as HTMLButtonElement | null
    expect(button).not.toBeNull()
    expect(button?.getAttribute('data-theme-part')).toBe('button')
    expect(button?.getAttribute('data-theme-variant')).toBe('ghost')

    fireEvent.click(button as HTMLButtonElement)
    expect(playerFixture.calls).toEqual([])
  })

  test('MiniPlayer and LargeControls playPause buttons expose playback theme part and keep disabled and click behavior', () => {
    playerFixture.reset({current: null, status: 'idle'})
    const queryClient = new QueryClient({defaultOptions: {queries: {retry: false}}})
    const mini = render(
      <QueryClientProvider client={queryClient}>
        <MiniPlayer busy={false} onRestore={() => {}} onFavorite={() => {}} favoritePending={false} onError={() => {}} />
      </QueryClientProvider>
    )
    const miniButton = mini.container.querySelector('button.mini-play-toggle[data-visual-control="playPause"]') as HTMLButtonElement | null
    expect(miniButton?.getAttribute('data-theme-part')).toBe('button')
    expect(miniButton?.getAttribute('data-theme-variant')).toBe('playback')
    expect(miniButton?.disabled).toBe(true)
    expect(miniButton?.getAttribute('aria-label')).toBe('播放')

    const large = render(<LargeControls />)
    const largeButton = large.container.querySelector('button.large-play[data-visual-control="playPause"]') as HTMLButtonElement | null
    expect(largeButton?.getAttribute('data-theme-part')).toBe('button')
    expect(largeButton?.getAttribute('data-theme-variant')).toBe('playback')
    expect(largeButton?.disabled).toBe(true)
    expect(largeButton?.getAttribute('aria-label')).toBe('播放')

    act(() => {
      playerFixture.reset({status: 'paused'})
    })
    const activeMiniButton = mini.container.querySelector('button.mini-play-toggle[data-visual-control="playPause"]') as HTMLButtonElement | null
    const activeLargeButton = large.container.querySelector('button.large-play[data-visual-control="playPause"]') as HTMLButtonElement | null
    expect(activeMiniButton?.disabled).toBe(false)
    expect(activeLargeButton?.disabled).toBe(false)
    fireEvent.click(activeMiniButton as HTMLButtonElement)
    fireEvent.click(activeLargeButton as HTMLButtonElement)
    expect(playerFixture.calls).toEqual([['toggle'], ['toggle']])
  })

  test('App dockPlayButton retains playback theme part, playback hook, aria-label and toggle binding', async () => {
    const source = await readFile(join(process.cwd(), 'src/app/App.tsx'), 'utf8')
    const start = source.indexOf('const dockPlayButton = () => (')
    expect(start).toBeGreaterThan(-1)
    const snippet = source.slice(start, source.indexOf('const dockNextButton', start))
    expect(snippet).toContain('data-theme-part="button"')
    expect(snippet).toContain('data-theme-variant="playback"')
    expect(snippet).toContain('data-visual-control="playPause"')
    expect(snippet).toContain('data-playback-toggle')
    expect(snippet).toContain('aria-label=')
    expect(snippet).toContain('onClick={() => void toggle()}')
  })

  test('compiled part rules apply uniform scoping specificity across public parts and let overrides win on the same instance', () => {
    const themeCss = renderThemeStyles([
      {part: 'button', variant: 'plain', declarations: {color: 'var(--theme-text)', 'background-color': 'var(--theme-surface)'}},
      {part: 'button', variant: 'ghost', declarations: {color: 'var(--theme-text)', 'background-color': 'transparent'}}
    ])
    expect(themeCss).toContain(':not([data-host-trusted]):not([data-host-trusted] *)')
    expect(themeCss).toContain('@media (prefers-reduced-motion: reduce)')
    const [plainThemeRule, ghostThemeRule] = themeCss.split('}')
    const plainThemeSelector = plainThemeRule.split('{')[0]
    const ghostThemeSelector = ghostThemeRule.split('{')[0]

    const compiled = compilePartRules(
      {
        rules: [
          {part: 'playPause', set: {color: '#ffffff', background: '#112233'}},
          {node: 'transport', part: 'playPause', set: {color: '#111111', background: '#eeeeee'}},
          {node: 'input', part: 'control', set: {color: '#101010', background: 'transparent'}},
          {part: 'status', set: {color: '#222222'}},
          {part: 'background', set: {background: '#f0f0f0'}},
          {node: 'lyrics', part: 'lyrics.text', set: {'text-shadow': '0 1px 2px #000000'}},
          {node: 'lyrics', part: 'lyrics.context', set: {opacity: '0.6'}},
          {node: 'stage', part: 'shape', shape: 'wave', set: {stroke: '#333333'}}
        ]
      },
      'scope-a',
      [
        {node: 'input', part: 'previous', property: 'color', value: '#445566'},
        {node: 'lyrics', part: 'lyrics.text', property: 'color', value: '#778899'},
        {node: 'stage', part: 'shape', property: 'stroke', value: '#990000'},
        {node: 'input', part: 'surface', property: 'color', value: '#123456'}
      ]
    )
    expect(compiled).not.toContain('!important')
    expect(compiled).not.toContain(':root')
    expect(compiled).not.toContain('[data-theme-part="button"]')
    expect(compiled).not.toContain('[data-presentation="scope-a"][data-presentation="scope-a"]')

    const lines = compiled.split('\n').filter(Boolean)
    const ruleSelector = (line: string) => line.split('{')[0]
    const globalPlaySel = ruleSelector(lines[0])
    const nodePlaySel = ruleSelector(lines[1])
    const nodeControlSel = ruleSelector(lines[2])
    const statusSel = ruleSelector(lines[3])
    const backgroundSel = ruleSelector(lines[4])
    const lyricTextRule = lines[5]
    const lyricContextSel = ruleSelector(lines[6])
    const shapeAuthorSel = ruleSelector(lines[7])
    const previousOverrideSel = ruleSelector(lines[8])
    const lyricOverrideSel = ruleSelector(lines[9])
    const shapeOverrideSel = ruleSelector(lines[10])
    const surfaceOverrideSel = ruleSelector(lines[11])

    // No comma-expanded selectors; real boundary ID scopes rules; ::before stays attached to scope element; lyrics word shadow stays scoped.
    expect(globalPlaySel).not.toContain(',')
    expect(nodeControlSel).not.toContain(',')
    expect(backgroundSel).toBe('#visual-layout-scope-a[data-presentation="scope-a"]::before')
    expect(lyricTextRule).toContain('.lyric-original [data-stage-word]{text-shadow:inherit}')

    const previewDockOverride = '.composition-preview-frame[data-preview-view=true] .builtin-page-layout .dock-controls > [data-region] > .visual-host-control.visual-host-play'
    const baseRoot = '#visual-layout-scope-a[data-presentation="scope-a"]'
    const overrideRoot = '#visual-layout-scope-a#visual-layout-scope-a[data-presentation="scope-a"]'
    for (const selector of [globalPlaySel, nodePlaySel, nodeControlSel, statusSel, lyricContextSel, shapeAuthorSel]) {
      expect(selector.startsWith(baseRoot)).toBe(true)
    }
    for (const selector of [previousOverrideSel, lyricOverrideSel, shapeOverrideSel, surfaceOverrideSel]) {
      expect(selector.startsWith(overrideRoot)).toBe(true)
    }

    document.documentElement.setAttribute('data-extension-theme', 'sample')
    const controls = [
      ['previous', 'ghost'],
      ['next', 'ghost'],
      ['favorite', 'ghost'],
      ['mode', 'ghost'],
      ['queue', 'ghost'],
      ['playPause', 'plain']
    ] as const
    const view = render(
      <>
        <div id="visual-layout-scope-a" className="presentation-boundary" data-presentation="scope-a" data-case="scope-a-boundary">
          <button type="button" data-theme-part="button" data-theme-variant="plain" data-visual-control="playPause" data-case="scope-a-global">
            A Global
          </button>
          <div data-layout-id="transport">
            <button type="button" data-theme-part="button" data-theme-variant="ghost" data-visual-control="playPause" data-case="scope-a-transport">
              A Transport
            </button>
          </div>
          <div data-layout-id="input">
            {controls.map(([control, variant]) => (
              <button key={control} type="button" className="visual-host-control ui-btn" data-theme-part="button" data-theme-variant={variant} data-visual-control={control} data-case={`scope-a-input-${control}`}>
                {control}
              </button>
            ))}
          </div>
          <div data-layout-id="lyrics">
            <div className="lyrics-scroll" data-following="true">
              <p data-case="scope-a-lyric-context">
                <span className="lyric-original" data-case="scope-a-lyric-text">
                  Lyric
                </span>
              </p>
            </div>
          </div>
          <div data-layout-id="stage">
            <svg>
              <path className="lyric-stage-path-line" data-stage-path="wave" data-case="scope-a-shape-wave" />
              <path className="lyric-stage-path-line" data-stage-path="arc" data-case="scope-a-shape-arc" />
            </svg>
          </div>
          <span className="presentation-title" data-case="scope-a-status">
            Status
          </span>
        </div>
        <div id="visual-layout-scope-b" className="presentation-boundary" data-presentation="scope-b" data-case="scope-b-boundary">
          <div data-layout-id="input">
            <button type="button" className="visual-host-control ui-btn" data-theme-part="button" data-theme-variant="ghost" data-visual-control="previous" data-case="scope-b-previous">
              B Prev
            </button>
          </div>
          <div data-layout-id="transport">
            <button type="button" data-theme-part="button" data-theme-variant="plain" data-visual-control="playPause" data-case="scope-b-transport">
              B Transport
            </button>
          </div>
          <div data-layout-id="lyrics">
            <div className="lyrics-scroll" data-following="true">
              <p data-case="scope-b-lyric-context">
                <span className="lyric-original" data-case="scope-b-lyric-text">
                  Lyric B
                </span>
              </p>
            </div>
          </div>
          <div data-layout-id="stage">
            <svg>
              <path className="lyric-stage-path-line" data-stage-path="wave" data-case="scope-b-shape-wave" />
            </svg>
          </div>
        </div>
        <div data-layout-id="input">
          <button type="button" className="visual-host-control ui-btn" data-theme-part="button" data-theme-variant="ghost" data-visual-control="previous" data-case="host-outside">
            Host
          </button>
        </div>
      </>
    )
    const scopeABoundary = view.container.querySelector('[data-case="scope-a-boundary"]') as HTMLElement
    const scopeBBoundary = view.container.querySelector('[data-case="scope-b-boundary"]') as HTMLElement
    const scopeAGlobal = view.container.querySelector('[data-case="scope-a-global"]') as HTMLButtonElement
    const scopeATransport = view.container.querySelector('[data-case="scope-a-transport"]') as HTMLButtonElement
    const scopeBPrevious = view.container.querySelector('[data-case="scope-b-previous"]') as HTMLButtonElement
    const scopeBTransport = view.container.querySelector('[data-case="scope-b-transport"]') as HTMLButtonElement
    const hostOutside = view.container.querySelector('[data-case="host-outside"]') as HTMLButtonElement
    const scopeAStatus = view.container.querySelector('[data-case="scope-a-status"]') as HTMLElement
    const scopeALyricText = view.container.querySelector('[data-case="scope-a-lyric-text"]') as HTMLElement
    const scopeALyricContext = view.container.querySelector('[data-case="scope-a-lyric-context"]') as HTMLElement
    const scopeBLyricText = view.container.querySelector('[data-case="scope-b-lyric-text"]') as HTMLElement
    const scopeBLyricContext = view.container.querySelector('[data-case="scope-b-lyric-context"]') as HTMLElement
    const scopeAShapeWave = view.container.querySelector('[data-case="scope-a-shape-wave"]') as SVGPathElement
    const scopeAShapeArc = view.container.querySelector('[data-case="scope-a-shape-arc"]') as SVGPathElement
    const scopeBShapeWave = view.container.querySelector('[data-case="scope-b-shape-wave"]') as SVGPathElement

    expect(scopeAGlobal.matches(plainThemeSelector)).toBe(true)
    expect(scopeATransport.matches(ghostThemeSelector)).toBe(true)
    expect(hostOutside.matches(ghostThemeSelector)).toBe(true)

    expect(scopeAGlobal.matches(globalPlaySel)).toBe(true)
    expect(scopeATransport.matches(globalPlaySel)).toBe(true)
    expect(scopeBTransport.matches(globalPlaySel)).toBe(false)
    expect(hostOutside.matches(globalPlaySel)).toBe(false)

    expect(scopeAGlobal.matches(nodePlaySel)).toBe(false)
    expect(scopeATransport.matches(nodePlaySel)).toBe(true)
    expect(scopeBTransport.matches(nodePlaySel)).toBe(false)
    expect(hostOutside.matches(nodePlaySel)).toBe(false)

    for (const [control, variant] of controls) {
      const btn = view.container.querySelector(`[data-case="scope-a-input-${control}"]`) as HTMLButtonElement
      expect(btn.matches(variant === 'ghost' ? ghostThemeSelector : plainThemeSelector)).toBe(true)
      expect(btn.matches(nodeControlSel)).toBe(true)
      expect(btn.matches(previousOverrideSel)).toBe(control === 'previous')
    }
    expect(scopeBPrevious.matches(nodeControlSel)).toBe(false)
    expect(scopeBPrevious.matches(previousOverrideSel)).toBe(false)
    expect(hostOutside.matches(nodeControlSel)).toBe(false)
    expect(scopeAStatus.matches(statusSel)).toBe(true)

    expect(scopeABoundary.matches(surfaceOverrideSel)).toBe(true)
    expect(scopeBBoundary.matches(surfaceOverrideSel)).toBe(false)
    expect(scopeALyricText.matches(lyricOverrideSel)).toBe(true)
    expect(scopeBLyricText.matches(lyricOverrideSel)).toBe(false)
    expect(scopeALyricContext.matches(lyricContextSel)).toBe(true)
    expect(scopeBLyricContext.matches(lyricContextSel)).toBe(false)
    expect(scopeAShapeWave.matches(shapeAuthorSel)).toBe(true)
    expect(scopeAShapeArc.matches(shapeAuthorSel)).toBe(false)
    expect(scopeBShapeWave.matches(shapeAuthorSel)).toBe(false)
    expect(scopeAShapeWave.matches(shapeOverrideSel)).toBe(true)
    expect(scopeAShapeArc.matches(shapeOverrideSel)).toBe(true)
    expect(scopeBShapeWave.matches(shapeOverrideSel)).toBe(false)

    cleanup()
    document.documentElement.removeAttribute('data-extension-theme')
    for (const theme of ['light', 'dark'] as const) {
      document.documentElement.setAttribute('data-theme', theme)
      const previewView = render(
        <>
          <div className="composition-preview-frame" data-preview-view="true" data-preview-device="phone">
            <div className="visual-layout-surface builtin-page-layout">
              <div id="visual-layout-scope-a" className="presentation-boundary" data-presentation="scope-a">
                <div className="dock-controls">
                  <div data-region="player.play">
                    <button type="button" className="visual-host-control visual-host-play" data-theme-part="button" data-theme-variant="ghost" data-visual-control="playPause" data-case={`preview-${theme}-global`}>
                      Global
                    </button>
                  </div>
                </div>
                <div data-layout-id="transport" className="dock-controls">
                  <div data-region="player.play">
                    <button type="button" className="visual-host-control visual-host-play" data-theme-part="button" data-theme-variant="ghost" data-visual-control="playPause" data-case={`preview-${theme}-transport`}>
                      Transport
                    </button>
                  </div>
                </div>
              </div>
              <div id="visual-layout-scope-b" className="presentation-boundary" data-presentation="scope-b">
                <div data-layout-id="transport" className="dock-controls">
                  <div data-region="player.play">
                    <button type="button" className="visual-host-control visual-host-play" data-theme-part="button" data-theme-variant="ghost" data-visual-control="playPause" data-case={`preview-${theme}-other`}>
                      Other
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div className="mobile-player-surface">
            <div className="visual-layout-surface">
              <div id="visual-layout-scope-a" className="presentation-boundary" data-presentation="scope-a">
                <div data-layout-id="transport">
                  <button type="button" data-theme-part="button" data-theme-variant="plain" data-visual-control="playPause" data-case={`mobile-${theme}-transport`}>
                    Mobile
                  </button>
                </div>
              </div>
            </div>
          </div>
          <div data-layout-id="transport">
            <button type="button" data-theme-part="button" data-theme-variant="plain" data-visual-control="playPause" data-case={`outside-${theme}`}>
              Outside
            </button>
          </div>
        </>
      )
      const previewGlobal = previewView.container.querySelector(`[data-case="preview-${theme}-global"]`) as HTMLButtonElement
      const previewTransport = previewView.container.querySelector(`[data-case="preview-${theme}-transport"]`) as HTMLButtonElement
      const previewOther = previewView.container.querySelector(`[data-case="preview-${theme}-other"]`) as HTMLButtonElement
      const mobileTransport = previewView.container.querySelector(`[data-case="mobile-${theme}-transport"]`) as HTMLButtonElement
      const outside = previewView.container.querySelector(`[data-case="outside-${theme}"]`) as HTMLButtonElement

      expect(previewGlobal.matches(previewDockOverride)).toBe(true)
      expect(previewGlobal.matches(globalPlaySel)).toBe(true)
      expect(previewTransport.matches(previewDockOverride)).toBe(true)
      expect(previewTransport.matches(nodePlaySel)).toBe(true)
      expect(previewOther.matches(globalPlaySel)).toBe(false)
      expect(previewOther.matches(nodePlaySel)).toBe(false)
      expect(mobileTransport.matches(nodePlaySel)).toBe(true)
      expect(outside.matches(globalPlaySel)).toBe(false)
      expect(outside.matches(nodePlaySel)).toBe(false)
      cleanup()
    }
  })

  test('adjacent layouts with identical node IDs remain strictly isolated and reject unsafe CSS values', () => {
    const presentation: LayoutPresentation = {rules: [{node: 'transport', part: 'playPause', set: {background: '#224466'}}]}
    const view = render(
      <>
        <LayoutPresentationBoundary presentation={presentation}>
          <div data-layout-id="transport">
            <button type="button" data-theme-part="button" data-theme-variant="plain" data-visual-control="playPause">
              A
            </button>
          </div>
        </LayoutPresentationBoundary>
        <LayoutPresentationBoundary presentation={presentation}>
          <div data-layout-id="transport">
            <button type="button" data-theme-part="button" data-theme-variant="plain" data-visual-control="playPause">
              B
            </button>
          </div>
        </LayoutPresentationBoundary>
        <div data-layout-id="transport">
          <button type="button" data-theme-part="button" data-theme-variant="plain" data-visual-control="playPause">
            Host
          </button>
        </div>
      </>
    )
    const boundaries = Array.from(view.container.querySelectorAll('.presentation-boundary'))
    expect(boundaries).toHaveLength(2)
    const scopeA = boundaries[0]?.getAttribute('data-presentation')
    const scopeB = boundaries[1]?.getAttribute('data-presentation')
    expect(scopeA).toBeTruthy()
    expect(scopeB).toBeTruthy()
    expect(scopeA).not.toBe(scopeB)
    expect(boundaries[0]?.getAttribute('id')).toBe(`visual-layout-${scopeA}`)
    expect(boundaries[1]?.getAttribute('id')).toBe(`visual-layout-${scopeB}`)

    const styleA = boundaries[0]?.querySelector('style')?.textContent ?? ''
    const styleB = boundaries[1]?.querySelector('style')?.textContent ?? ''
    expect(styleA).toContain(`#visual-layout-${scopeA}[data-presentation="${scopeA}"]`)
    expect(styleA).not.toContain(`#visual-layout-${scopeB}`)
    expect(styleA).not.toContain(`[data-presentation="${scopeB}"]`)
    expect(styleB).toContain(`#visual-layout-${scopeB}[data-presentation="${scopeB}"]`)
    expect(styleB).not.toContain(`#visual-layout-${scopeA}`)
    expect(styleB).not.toContain(`[data-presentation="${scopeA}"]`)

    const selA = styleA.split('{')[0]
    const selB = styleB.split('{')[0]
    const buttonA = boundaries[0]?.querySelector('button') as HTMLButtonElement
    const buttonB = boundaries[1]?.querySelector('button') as HTMLButtonElement
    const outsideButton = view.container.querySelector(':scope > [data-layout-id="transport"] > button') as HTMLButtonElement
    expect(buttonA.matches(selA)).toBe(true)
    expect(buttonA.matches(selB)).toBe(false)
    expect(buttonB.matches(selB)).toBe(true)
    expect(buttonB.matches(selA)).toBe(false)
    expect(outsideButton.matches(selA)).toBe(false)
    expect(outsideButton.matches(selB)).toBe(false)

    expect(isSafeVisualStyleValue('url(https://evil.example/a.png)')).toBe(false)
    expect(isSafeVisualStyleValue('fixed')).toBe(false)
    expect(normalizeVisualStyleOverride({node: 'transport', part: 'playPause', property: 'background', value: 'url(x)'})).toBeUndefined()
  })

  test('explicit face/ink layout palettes emit host marker only for valid colors and preserve cascade order', async () => {
    expect(visualLayoutExplicitPalette()).toBeUndefined()
    expect(visualLayoutExplicitPalette({})).toBeUndefined()
    expect(visualLayoutExplicitPalette({face: 'not-a-color', ink: 'url(https://evil.example/x)'})).toBeUndefined()
    expect(visualLayoutExplicitPalette({face: '#112233'})).toBe('face')
    expect(visualLayoutExplicitPalette({ink: 'var(--ink)'})).toBe('ink')
    expect(visualLayoutExplicitPalette({face: '#112233', ink: '#f8fafc'})).toBe('face ink')

    const css = await readFile(join(process.cwd(), 'src/styles/visual-composition.css'), 'utf8')
    const start = css.indexOf('/* Explicit layout face/ink palettes')
    expect(start).toBeGreaterThan(-1)
    const section = css.slice(start, css.indexOf('.visual-host-row', start))
    expect(section).not.toContain('!important')
    expect(section).not.toContain('width:')
    expect(section).not.toContain('height:')
    expect(section).not.toContain('outline:')
    expect(section).not.toContain('opacity:')
    expect(section).not.toContain('visual-layout-customize')
    expect(section).not.toContain('visual-layout-reset')
    expect(section).toContain('.visual-host-control.visual-host-play')
    expect(section).toContain('.visual-host-control:hover:not(:disabled)')
    expect(section).toContain('.visual-host-control.visual-host-play:hover:not(:disabled)')
    expect(section).toContain('.visual-host-control.visual-host-active')
    expect(section).toContain('.visual-host-control.visual-host-liked')

    expect(section).not.toContain("[data-layout-palette~='face'][data-layout-palette~='face']")
    expect(section).not.toContain("[data-layout-palette~='ink'][data-layout-palette~='ink']")

    const faceSel = ":root[data-extension-theme] .visual-layout-surface[data-visual-layout][data-layout-palette~='face'] button.ui-btn[data-theme-part='button'][data-theme-variant].visual-host-control"
    const inkSel = ":root[data-extension-theme] .visual-layout-surface[data-visual-layout][data-layout-palette~='ink'] button.ui-btn[data-theme-part='button'][data-theme-variant].visual-host-control"
    const playFaceSel = `${faceSel}.visual-host-play`
    const playInkSel = `${inkSel}.visual-host-play`
    const hoverFaceSel = `${faceSel}:hover:not(:disabled)`
    const playHoverFaceSel = `${faceSel}.visual-host-play:hover:not(:disabled)`
    const activeInkSel = `${inkSel}.visual-host-active`
    const likedInkSel = `${inkSel}.visual-host-liked`

    for (const selector of [faceSel, inkSel, playFaceSel, playInkSel, hoverFaceSel, playHoverFaceSel, activeInkSel, likedInkSel]) {
      expect(section).toContain(selector)
    }

    const view = render(
      <>
        <div className="visual-layout-surface" data-visual-layout="sample" data-layout-palette={visualLayoutExplicitPalette({face: '#112233', ink: '#f8fafc'})}>
          <button type="button" className="ui-btn visual-host-control" data-theme-part="button" data-theme-variant="ghost" data-case="palette-both">
            Both
          </button>
          <button type="button" className="ui-btn visual-host-control visual-host-play" data-theme-part="button" data-theme-variant="plain" data-case="palette-play">
            Play
          </button>
          <button type="button" className="ui-btn visual-host-control visual-host-active" data-theme-part="button" data-theme-variant="ghost" data-case="palette-active">
            Active
          </button>
          <button type="button" className="ui-btn visual-host-control visual-host-liked" data-theme-part="button" data-theme-variant="ghost" data-case="palette-liked">
            Liked
          </button>
        </div>
        <div className="visual-layout-surface" data-visual-layout="sample" data-layout-palette={visualLayoutExplicitPalette({face: '#112233'})}>
          <button type="button" className="ui-btn visual-host-control" data-theme-part="button" data-theme-variant="ghost" data-case="palette-face-only">
            Face
          </button>
        </div>
        <div className="visual-layout-surface" data-visual-layout="sample" data-layout-palette={visualLayoutExplicitPalette({})}>
          <button type="button" className="ui-btn visual-host-control" data-theme-part="button" data-theme-variant="ghost" data-case="palette-none">
            None
          </button>
        </div>
        <div className="visual-layout-surface" data-layout-palette={visualLayoutExplicitPalette({face: '#112233', ink: '#f8fafc'})}>
          <button type="button" className="ui-btn visual-host-control" data-theme-part="button" data-theme-variant="ghost" data-case="palette-no-layout">
            No Layout
          </button>
        </div>
      </>
    )

    const both = view.container.querySelector('[data-case="palette-both"]') as HTMLButtonElement
    const play = view.container.querySelector('[data-case="palette-play"]') as HTMLButtonElement
    const active = view.container.querySelector('[data-case="palette-active"]') as HTMLButtonElement
    const liked = view.container.querySelector('[data-case="palette-liked"]') as HTMLButtonElement
    const faceOnly = view.container.querySelector('[data-case="palette-face-only"]') as HTMLButtonElement
    const none = view.container.querySelector('[data-case="palette-none"]') as HTMLButtonElement
    const noLayout = view.container.querySelector('[data-case="palette-no-layout"]') as HTMLButtonElement

    expect(both.matches(faceSel)).toBe(false)
    expect(both.matches(inkSel)).toBe(false)

    document.documentElement.setAttribute('data-extension-theme', 'sample')

    expect(both.matches(faceSel)).toBe(true)
    expect(both.matches(inkSel)).toBe(true)
    expect(play.matches(playFaceSel)).toBe(true)
    expect(play.matches(playInkSel)).toBe(true)
    expect(active.matches(activeInkSel)).toBe(true)
    expect(liked.matches(likedInkSel)).toBe(true)
    expect(faceOnly.matches(faceSel)).toBe(true)
    expect(faceOnly.matches(inkSel)).toBe(false)
    expect(none.matches(faceSel)).toBe(false)
    expect(none.matches(inkSel)).toBe(false)
    expect(noLayout.matches(faceSel)).toBe(false)
    expect(noLayout.matches(inkSel)).toBe(false)
  })
})
