// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {act, cleanup, render} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import {ListBackToTop} from '../src/shared/ListBackToTop'
import {lyricLineFontSize} from '../src/features/visual/lyricScale'
import {compilePartRules} from '../src/features/visual/layoutPartRules'
import {nodeStyle, resetFlexGapSupportCacheForTest} from '../src/features/visual/layoutViewHelpers'
import {renderLayoutTree} from '../src/features/visual/layoutViewTree'
import {usePreviewVisualPlayback} from '../src/features/visual/visualPlayback'
import type {VisualLayoutNode} from '../src/features/visual/layout'

afterEach(() => {
  cleanup()
  resetFlexGapSupportCacheForTest()
  vi.restoreAllMocks()
})

describe('PR-03 legacy engine & large-screen compatibility regressions', () => {
  test('R-BUG-1: ListBackToTop mounts and reacts to window resize when ResizeObserver is unavailable (Safari 13.0)', () => {
    const originalRO = globalThis.ResizeObserver
    // @ts-expect-error simulating Safari 13.0 without ResizeObserver
    delete globalThis.ResizeObserver
    try {
      const {container} = render(
        <div className="stage-scroll">
          <ListBackToTop />
        </div>
      )
      const host = container.firstElementChild as HTMLElement
      Object.defineProperty(host, 'scrollTop', {configurable: true, value: 900})
      Object.defineProperty(host, 'clientHeight', {configurable: true, value: 400})
      host.getBoundingClientRect = () => ({top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({})})
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
      expect(document.body.querySelector('button.playlist-back-top')).not.toBeNull()
    } finally {
      globalThis.ResizeObserver = originalRO
    }
  })

  test('R-BUG-7: large-screen.css preserves builtin grid passthrough with .presentation-boundary and defines LayoutNavigator + turntable styles', () => {
    const css = readFileSync('src/large-screen/large-screen.css', 'utf8')
    expect(css).toMatch(/\.builtin-large-layout\s*>\s*\.presentation-boundary\s*,[\s\S]*?display\s*:\s*contents/)
    expect(css).toMatch(/\.builtin-large-layout\s*>\s*\.presentation-boundary\s*>\s*\[data-layout-id='large\.player'\]/)
    expect(css).toMatch(/\.builtin-large-dock-layout\s*>\s*\.presentation-boundary\s*,[\s\S]*?display\s*:\s*contents/)
    expect(css).toMatch(/\.builtin-large-dock-layout\s*>\s*\.presentation-boundary\s*>\s*\.visual-layout-node/)
    for (const selector of ['.presentation-boundary {', '.presentation-lyrics,.presentation-track,.presentation-list', '.presentation-keys', '.presentation-picker', '.visual-volume-control', '.visual-turntable', '.visual-turntable-rim']) {
      expect(css).toContain(selector)
    }
  })

  test('R-BUG-12: layoutPartRules avoids :focus-visible in lyrics.context and dream layouts avoid inset shorthand', () => {
    const compiled = compilePartRules({rules: [{node: 'stage', part: 'lyrics.context', set: {opacity: '0'}}]}, 'car-scope')
    expect(compiled).not.toContain(':focus-visible')
    expect(compiled).toContain('#visual-layout-car-scope[data-presentation="car-scope"] [data-layout-id="stage"] .lyrics-scroll[data-following] p:not(.active):not(:focus){opacity:0}')

    for (const file of ['plugins/desktop/bilimusic-examples.dream/layouts/player.json', 'plugins/desktop/bilimusic-examples.dream/layouts/lyrics.json']) {
      const doc = JSON.parse(readFileSync(file, 'utf8')) as {presentation: {rules: {part: string; set: Record<string, string>}[]}}
      for (const rule of doc.presentation.rules) {
        expect(rule.set.inset).toBeUndefined()
      }
      const decoration = doc.presentation.rules.find(rule => rule.part === 'decoration')
      const background = doc.presentation.rules.find(rule => rule.part === 'background')
      for (const layer of [decoration, background]) {
        expect(layer?.set).toMatchObject({position: 'absolute', top: '0', right: '0', bottom: '0', left: '0'})
      }
    }
  })

  test('R-BUG-12: layoutViewHelpers & layoutViewTree provide gridGap and legacy Flexbox gap fallback without nested variable collision', () => {
    const gridStyle = nodeStyle({type: 'grid', columns: 2, gap: 'small'})
    expect(gridStyle.gap).toBe('8px')
    expect(gridStyle.gridGap).toBe('8px')

    // Simulate Chrome 66 / Safari 13 where flex rowGap yields scrollHeight 0 while explicit height yields 1.
    const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.style.height === '1px' ? 1 : 0
      }
    })
    try {
      resetFlexGapSupportCacheForTest()
      const tree: VisualLayoutNode = {
        type: 'column',
        id: 'outer',
        gap: 'large',
        children: [
          {type: 'region', id: 'hidden.first', hidden: true},
          {type: 'region', id: 'first.visible'},
          {
            type: 'column',
            id: 'inner',
            gap: 'small',
            children: [
              {type: 'region', id: 'inner.a'},
              {type: 'region', id: 'inner.b'}
            ]
          },
          {
            type: 'row',
            id: 'row.wrap',
            gap: 'medium',
            wrap: true,
            children: [
              {type: 'region', id: 'row.a'},
              {type: 'region', id: 'row.b'}
            ]
          }
        ]
      }
      const {container} = render(
        <>
          {renderLayoutTree(tree, 0, 'root', {
            container: ({node, key, className, style, children}) => (
              <div key={key} data-id={node.id} className={className} style={style}>
                {children}
              </div>
            ),
            region: (node, key) => <div key={key} data-id={node.id} style={nodeStyle(node)} />,
            component: () => null
          })}
        </>
      )
      const outer = container.querySelector<HTMLElement>('[data-id="outer"]')!
      const firstVisible = container.querySelector<HTMLElement>('[data-id="first.visible"]')!
      const inner = container.querySelector<HTMLElement>('[data-id="inner"]')!
      const innerA = container.querySelector<HTMLElement>('[data-id="inner.a"]')!
      const innerB = container.querySelector<HTMLElement>('[data-id="inner.b"]')!
      const rowWrap = container.querySelector<HTMLElement>('[data-id="row.wrap"]')!
      const rowA = container.querySelector<HTMLElement>('[data-id="row.a"]')!
      const rowB = container.querySelector<HTMLElement>('[data-id="row.b"]')!

      expect(outer.classList.contains('visual-layout-gap-fallback')).toBe(true)
      expect(firstVisible.style.getPropertyValue('--visual-layout-gap-y')).toBe('0px')
      expect(inner.style.getPropertyValue('--visual-layout-gap-y')).toBe('22px')
      // Inner column resets first child to 0px and uses its own 8px gap for second child (no outer 22px leak).
      expect(innerA.style.getPropertyValue('--visual-layout-gap-y')).toBe('0px')
      expect(innerB.style.getPropertyValue('--visual-layout-gap-y')).toBe('8px')
      expect(rowWrap.classList.contains('visual-layout-wrap')).toBe(true)
      expect(rowA.style.getPropertyValue('--visual-layout-gap-x')).toBe('0px')
      expect(rowB.style.getPropertyValue('--visual-layout-gap-x')).toBe('14px')
      expect(rowB.style.getPropertyValue('--visual-layout-gap-y')).toBe('14px')
    } finally {
      if (originalScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight)
      else delete (HTMLElement.prototype as {scrollHeight?: number}).scrollHeight
    }
  })

  test('R-BUG-23: visual-composition.css has clamp() fallback, lyricLineFontSize degrades for Safari 13.0 / Chrome 66, and useGalleryClock supports MediaQueryList.addListener', () => {
    const css = readFileSync('src/styles/visual-composition.css', 'utf8')
    expect(css).toMatch(/padding:\s*4px 24px calc\(4px \+ var\(--safe-area-bottom\)\) 24px;\s*padding:\s*4px clamp\(24px, 8vw, 40px\) calc\(4px \+ var\(--safe-area-bottom\)\) clamp\(24px, 8vw, 40px\);/)

    const originalCSS = globalThis.CSS
    try {
      // Modern engine supporting clamp()
      globalThis.CSS = {supports: (_prop: string, value: string) => value.includes('clamp(')} as unknown as typeof CSS
      expect(lyricLineFontSize(1.25, false, false)).toBe('calc(clamp(20px, 2.3vw, 30px) * 1.25)')
      expect(lyricLineFontSize(1.25, true, false)).toBe('calc(clamp(20px, 2.3vw, 29px) * 1.25)')
      expect(lyricLineFontSize(1.25, true, true)).toBe('calc(19px * 1.25)')
      expect(lyricLineFontSize(1, false, false)).toBeUndefined()

      // Safari 13.0: no clamp(), supports min()/max()
      globalThis.CSS = {supports: (_prop: string, value: string) => value.includes('min(max(')} as unknown as typeof CSS
      expect(lyricLineFontSize(1.25, false, false)).toBe('calc(min(max(20px, 2.3vw), 30px) * 1.25)')
      expect(lyricLineFontSize(1.25, true, false)).toBe('calc(min(max(20px, 2.3vw), 29px) * 1.25)')

      // Chrome 66: no clamp() or min()/max()
      globalThis.CSS = {supports: () => false} as unknown as typeof CSS
      Object.defineProperty(window, 'innerWidth', {configurable: true, value: 1000})
      expect(lyricLineFontSize(1.2, false, false)).toBe('27.6px')
    } finally {
      globalThis.CSS = originalCSS
    }

    // MediaQueryList without addEventListener (Safari 13) uses addListener / removeListener.
    const listeners = new Set<() => void>()
    const legacyMedia = {
      matches: false,
      addListener: vi.fn((fn: () => void) => listeners.add(fn)),
      removeListener: vi.fn((fn: () => void) => listeners.delete(fn))
    }
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn(() => legacyMedia as unknown as MediaQueryList)
    try {
      const sampleQueue = [{id: 'sample:1', title: 'S', durationSeconds: 180}]
      let latestStatus = ''
      function Probe() {
        const playback = usePreviewVisualPlayback(sampleQueue, true)
        latestStatus = playback.state.status
        return <span data-status={latestStatus} />
      }
      const view = render(<Probe />)
      expect(legacyMedia.addListener).toHaveBeenCalledTimes(1)
      expect(latestStatus).toBe('playing')

      legacyMedia.matches = true
      act(() => {
        for (const fn of [...listeners]) fn()
      })
      expect(latestStatus).toBe('paused')

      view.unmount()
      expect(legacyMedia.removeListener).toHaveBeenCalledTimes(1)
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })
})
