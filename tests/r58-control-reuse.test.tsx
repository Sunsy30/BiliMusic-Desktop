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

  test('MiniPlayer and LargeControls playPause buttons expose plain theme part and keep disabled and click behavior', () => {
    playerFixture.reset({current: null, status: 'idle'})
    const queryClient = new QueryClient({defaultOptions: {queries: {retry: false}}})
    const mini = render(
      <QueryClientProvider client={queryClient}>
        <MiniPlayer busy={false} onRestore={() => {}} onFavorite={() => {}} favoritePending={false} onError={() => {}} />
      </QueryClientProvider>
    )
    const miniButton = mini.container.querySelector('button.mini-play-toggle[data-visual-control="playPause"]') as HTMLButtonElement | null
    expect(miniButton?.getAttribute('data-theme-part')).toBe('button')
    expect(miniButton?.getAttribute('data-theme-variant')).toBe('plain')
    expect(miniButton?.disabled).toBe(true)
    expect(miniButton?.getAttribute('aria-label')).toBe('播放')

    const large = render(<LargeControls />)
    const largeButton = large.container.querySelector('button.large-play[data-visual-control="playPause"]') as HTMLButtonElement | null
    expect(largeButton?.getAttribute('data-theme-part')).toBe('button')
    expect(largeButton?.getAttribute('data-theme-variant')).toBe('plain')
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

  test('App dockPlayButton retains plain theme part, playback hook, aria-label and toggle binding', async () => {
    const source = await readFile(join(process.cwd(), 'src/app/App.tsx'), 'utf8')
    const start = source.indexOf('const dockPlayButton = () => (')
    expect(start).toBeGreaterThan(-1)
    const snippet = source.slice(start, source.indexOf('const dockNextButton', start))
    expect(snippet).toContain('data-theme-part="button"')
    expect(snippet).toContain('data-theme-variant="plain"')
    expect(snippet).toContain('data-visual-control="playPause"')
    expect(snippet).toContain('data-playback-toggle')
    expect(snippet).toContain('aria-label=')
    expect(snippet).toContain('onClick={() => void toggle()}')
  })

  test('playPause part rule matches host buttons inside the controlled layout only and pairs with themed extension selector', () => {
    const themeCss = renderThemeStyles([
      {part: 'button', variant: 'plain', declarations: {color: 'var(--theme-text)', 'background-color': 'var(--theme-surface)'}},
      {part: 'button', variant: 'ghost', declarations: {color: 'var(--theme-text)', 'background-color': 'transparent'}}
    ])
    expect(themeCss).toContain(':not([data-host-trusted]):not([data-host-trusted] *)')
    expect(themeCss).toContain('@media (prefers-reduced-motion: reduce)')
    const themeSelector = themeCss.split('{')[0]

    const compiled = compilePartRules(
      {
        rules: [
          {part: 'playPause', set: {color: '#ffffff', background: '#112233'}},
          {node: 'transport', part: 'playPause', set: {color: '#111111', background: '#eeeeee'}},
          {part: 'status', set: {color: '#222222'}}
        ]
      },
      'scope-a',
      [{node: 'transport', part: 'playPause', property: 'background', value: '#334455'}]
    )
    const [globalInScope, nodeInScope, statusRule, overrideRule] = compiled.split('\n')
    const globalSelector = globalInScope.split('{')[0]
    const nodeSelector = nodeInScope.split('{')[0]
    const statusSelector = statusRule.split('{')[0]
    const overrideSelector = overrideRule.split('{')[0]

    const expectedGlobalThemed = ':root[data-extension-theme] .presentation-boundary[data-presentation="scope-a"] button[data-visual-control="playPause"][data-theme-part="button"][data-theme-variant]'
    const expectedNodeThemed = ':root[data-extension-theme] .presentation-boundary[data-presentation="scope-a"] [data-layout-id="transport"] button[data-visual-control="playPause"][data-theme-part="button"][data-theme-variant]'
    const expectedGlobalControlled = ':root .visual-layout-surface .presentation-boundary[data-presentation="scope-a"] button[data-visual-control="playPause"][data-theme-part="button"][data-theme-variant]'
    const expectedNodeControlled = ':root .visual-layout-surface .presentation-boundary[data-presentation="scope-a"] [data-layout-id="transport"] button[data-visual-control="playPause"][data-theme-part="button"][data-theme-variant]'
    const expectedGlobalPreview = ':root .composition-preview-frame[data-preview-view] .visual-layout-surface .presentation-boundary[data-presentation="scope-a"] button[data-visual-control="playPause"][data-theme-part="button"][data-theme-variant]'
    const expectedNodePreview = ':root .composition-preview-frame[data-preview-view] .visual-layout-surface .presentation-boundary[data-presentation="scope-a"] [data-layout-id="transport"] button[data-visual-control="playPause"][data-theme-part="button"][data-theme-variant]'

    expect(globalSelector).toBe(`[data-presentation="scope-a"] button[data-visual-control="playPause"],${expectedGlobalThemed},${expectedGlobalControlled},${expectedGlobalPreview}`)
    expect(nodeSelector).toBe(`[data-presentation="scope-a"] [data-layout-id="transport"] button[data-visual-control="playPause"],${expectedNodeThemed},${expectedNodeControlled},${expectedNodePreview}`)
    expect(overrideSelector).toBe(nodeSelector)
    expect(statusSelector).toBe('[data-presentation="scope-a"] .presentation-title')
    expect(compiled).not.toContain('[data-presentation="scope-a"][data-presentation="scope-a"]')
    expect(compiled).not.toContain('.visual-host-control')
    expect(compiled).not.toContain('!important')

    const specificity = (selector: string): [number, number, number] => {
      const cleaned = selector.replace(/"[^"]*"/g, '').replace(/>/g, ' ')
      const ids = (cleaned.match(/#[A-Za-z0-9_-]+/g) ?? []).length
      const classes = (cleaned.match(/\.[A-Za-z0-9_-]+/g) ?? []).length
      const attrs = (cleaned.match(/\[[^\]]+\]/g) ?? []).length
      const pseudos = (cleaned.match(/:root\b/g) ?? []).length
      const elements = (cleaned.match(/(?:^|\s)[a-z][a-z0-9-]*/g) ?? []).length
      return [ids, classes + attrs + pseudos, elements]
    }
    const compareSpecificity = (a: [number, number, number], b: [number, number, number]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
    const previewDockOverride = '.composition-preview-frame[data-preview-view=true] .builtin-page-layout .dock-controls > [data-region] > .visual-host-control.visual-host-play'
    const dockSpec = specificity(previewDockOverride)
    expect(dockSpec).toEqual([0, 7, 0])
    expect(compareSpecificity(specificity(expectedGlobalControlled), dockSpec)).toBeGreaterThan(0)
    expect(compareSpecificity(specificity(expectedNodeControlled), dockSpec)).toBeGreaterThan(0)
    expect(compareSpecificity(specificity(expectedGlobalPreview), dockSpec)).toBeGreaterThan(0)
    expect(compareSpecificity(specificity(expectedNodePreview), dockSpec)).toBeGreaterThan(0)

    document.documentElement.setAttribute('data-extension-theme', 'sample')
    const view = render(
      <>
        <div className="presentation-boundary" data-presentation="scope-a">
          <button type="button" data-theme-part="button" data-theme-variant="plain" data-visual-control="playPause" data-case="scope-a-global">
            A Global
          </button>
          <div data-layout-id="transport">
            <button type="button" data-theme-part="button" data-theme-variant="ghost" data-visual-control="playPause" data-case="scope-a-transport">
              A Transport
            </button>
          </div>
          <span className="presentation-title" data-case="scope-a-status">
            Status
          </span>
        </div>
        <div className="presentation-boundary" data-presentation="scope-b">
          <div data-layout-id="transport">
            <button type="button" data-theme-part="button" data-theme-variant="plain" data-visual-control="playPause" data-case="scope-b-transport">
              B Transport
            </button>
          </div>
        </div>
        <div data-layout-id="transport">
          <button type="button" data-theme-part="button" data-theme-variant="plain" data-visual-control="playPause" data-case="host-outside">
            Host
          </button>
        </div>
      </>
    )
    const scopeAGlobal = view.container.querySelector('[data-case="scope-a-global"]') as HTMLButtonElement
    const scopeATransport = view.container.querySelector('[data-case="scope-a-transport"]') as HTMLButtonElement
    const scopeBTransport = view.container.querySelector('[data-case="scope-b-transport"]') as HTMLButtonElement
    const hostOutside = view.container.querySelector('[data-case="host-outside"]') as HTMLButtonElement
    const scopeAStatus = view.container.querySelector('[data-case="scope-a-status"]') as HTMLElement

    expect(scopeAGlobal.matches(themeSelector)).toBe(true)
    expect(scopeATransport.matches(themeSelector)).toBe(false)
    expect(hostOutside.matches(themeSelector)).toBe(true)

    expect(scopeAGlobal.matches(globalSelector)).toBe(true)
    expect(scopeATransport.matches(globalSelector)).toBe(true)
    expect(scopeBTransport.matches(globalSelector)).toBe(false)
    expect(hostOutside.matches(globalSelector)).toBe(false)

    expect(scopeAGlobal.matches(expectedGlobalThemed)).toBe(true)
    expect(scopeATransport.matches(expectedGlobalThemed)).toBe(true)
    expect(scopeBTransport.matches(expectedGlobalThemed)).toBe(false)
    expect(hostOutside.matches(expectedGlobalThemed)).toBe(false)

    expect(scopeAGlobal.matches(nodeSelector)).toBe(false)
    expect(scopeATransport.matches(nodeSelector)).toBe(true)
    expect(scopeBTransport.matches(nodeSelector)).toBe(false)
    expect(hostOutside.matches(nodeSelector)).toBe(false)

    expect(scopeATransport.matches(expectedNodeThemed)).toBe(true)
    expect(scopeAGlobal.matches(expectedNodeThemed)).toBe(false)
    expect(scopeBTransport.matches(expectedNodeThemed)).toBe(false)
    expect(hostOutside.matches(expectedNodeThemed)).toBe(false)

    expect(scopeAStatus.matches(statusSelector)).toBe(true)

    cleanup()
    document.documentElement.removeAttribute('data-extension-theme')
    for (const theme of ['light', 'dark'] as const) {
      document.documentElement.setAttribute('data-theme', theme)
      const previewView = render(
        <>
          <div className="composition-preview-frame" data-preview-view="true" data-preview-device="phone">
            <div className="visual-layout-surface builtin-page-layout">
              <div className="presentation-boundary" data-presentation="scope-a">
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
              <div className="presentation-boundary" data-presentation="scope-b">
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
              <div className="presentation-boundary" data-presentation="scope-a">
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
      expect(previewGlobal.matches(expectedGlobalControlled)).toBe(true)
      expect(previewGlobal.matches(expectedGlobalPreview)).toBe(true)
      expect(previewGlobal.matches(expectedGlobalThemed)).toBe(false)

      expect(previewTransport.matches(previewDockOverride)).toBe(true)
      expect(previewTransport.matches(expectedNodeControlled)).toBe(true)
      expect(previewTransport.matches(expectedNodePreview)).toBe(true)
      expect(previewTransport.matches(expectedNodeThemed)).toBe(false)

      expect(previewOther.matches(expectedGlobalControlled)).toBe(false)
      expect(previewOther.matches(expectedGlobalPreview)).toBe(false)
      expect(previewOther.matches(expectedNodeControlled)).toBe(false)
      expect(previewOther.matches(expectedNodePreview)).toBe(false)

      expect(mobileTransport.matches(expectedNodeControlled)).toBe(true)
      expect(mobileTransport.matches(expectedNodePreview)).toBe(false)
      expect(outside.matches(expectedGlobalControlled)).toBe(false)
      expect(outside.matches(expectedNodeControlled)).toBe(false)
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

    const styleA = boundaries[0]?.querySelector('style')?.textContent ?? ''
    const styleB = boundaries[1]?.querySelector('style')?.textContent ?? ''
    expect(styleA).toContain(`[data-presentation="${scopeA}"]`)
    expect(styleA).not.toContain(`[data-presentation="${scopeB}"]`)
    expect(styleB).toContain(`[data-presentation="${scopeB}"]`)
    expect(styleB).not.toContain(`[data-presentation="${scopeA}"]`)

    expect(isSafeVisualStyleValue('url(https://evil.example/a.png)')).toBe(false)
    expect(isSafeVisualStyleValue('fixed')).toBe(false)
    expect(normalizeVisualStyleOverride({node: 'transport', part: 'playPause', property: 'background', value: 'url(x)'})).toBeUndefined()
  })
})
