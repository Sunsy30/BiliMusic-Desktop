// @vitest-environment jsdom
import {act, cleanup, fireEvent, render} from '@testing-library/react'
import {useRef, useState} from 'react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import {cancelStageScrollRestore, readStageScroll} from '../src/shared/restoreScroll'
import {StageContent} from '../src/shared/StageContent'
import {stageVisit, useStageState, type StageRestore} from '../src/shared/stageRestore'
import {useVerticalDismiss} from '../src/shared/useVerticalDismiss'
import {GalleryRows} from '../src/shared/WindowedRows'
import {dispatchBack, installOverlayBack} from '../src/shared/overlayStack'
import {useOverlayDismiss} from '../src/shared/useOverlayDismiss'
import {createNavigationVisualController} from '../src/features/motion/navigationRuntime'
import {installNavigationGestureHooks} from '../src/shared/navigationGestureHooks'
import {isNavigationVisualBusy} from '../src/services/visualPriority'
import {VisualFrameScheduler} from '../src/features/visual/sampler'
import {VisualWriterRegistry} from '../src/features/visual/motion'

const trayMocks = vi.hoisted(() => ({
  scope: undefined as {epoch: number; document: string; session: string; revision: number; engine: string; track: string} | undefined,
  epoch: 1,
  parkConfirmed: true
}))

vi.mock('../src/features/player/desktopOutput', async original => ({
  ...(await original<typeof import('../src/features/player/desktopOutput')>()),
  desktopAvailable: true,
  backgroundScope: () => trayMocks.scope,
  audioCommand: vi.fn(async () => trayMocks.parkConfirmed)
}))

vi.mock('../src/services/accountScope', async original => ({
  ...(await original<typeof import('../src/services/accountScope')>()),
  accountEpoch: () => trayMocks.epoch
}))

const {useTrayGrace} = await import('../src/app/useTrayGrace')

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('BUG-5: stage visibility, scroll preservation and mobile swipe-down reveal', () => {
  test('StageContent snapshots scrollTop before hiding, exposes it to readStageScroll, and restores on return', () => {
    function Harness({visible}: {readonly visible: boolean}) {
      return (
        <div className="stage-scroll" data-testid="outer">
          <StageContent active={visible} visible={visible}>
            <div style={{height: 2000}}>
              <div data-virtual-scroll="" data-testid="inner" style={{height: 400}} />
            </div>
          </StageContent>
        </div>
      )
    }

    const view = render(<Harness visible={true} />)
    const outer = view.getByTestId('outer')
    const inner = view.getByTestId('inner')
    outer.scrollTop = 640
    inner.scrollTop = 280

    // Hide stage (lyrics cover > 320ms or miniMode) and simulate browser clamping scrollTop to 0.
    view.rerender(<Harness visible={false} />)
    outer.scrollTop = 0
    inner.scrollTop = 0

    // Navigating from lyrics to a collection still reads the true pre-cover scrollTop.
    expect(readStageScroll(outer)).toBe(640)
    expect(readStageScroll(inner)).toBe(280)

    // Returning from lyrics restores both outer and nested scroll positions.
    view.rerender(<Harness visible={true} />)
    expect(outer.scrollTop).toBe(640)
    expect(inner.scrollTop).toBe(280)

    // Explicit scroll reset cancels any pending stage restore.
    view.rerender(<Harness visible={false} />)
    outer.scrollTop = 0
    cancelStageScrollRestore(outer)
    expect(readStageScroll(outer)).toBe(0)
  })

  test('useVerticalDismiss notifies drag start immediately on pointerdown before vertical movement', () => {
    const changes: boolean[] = []
    const dismiss = vi.fn()
    function Sheet() {
      const panel = useRef<HTMLDivElement>(null)
      const drag = useVerticalDismiss<HTMLButtonElement>(panel, true, dismiss, {
        onDragChange: dragging => changes.push(dragging)
      })
      return (
        <div ref={panel} data-testid="sheet">
          <button type="button" data-testid="handle" {...drag}>
            close
          </button>
        </div>
      )
    }

    const view = render(<Sheet />)
    const handle = view.getByTestId('handle')
    handle.setPointerCapture = vi.fn()

    const pointerEvent = (type: string, y: number) =>
      Object.assign(new MouseEvent(type, {bubbles: true, button: 0, clientX: 100, clientY: y}), {
        pointerId: 1,
        isPrimary: true,
        pointerType: 'touch'
      })

    fireEvent(handle, pointerEvent('pointerdown', 80))
    expect(changes).toEqual([true])

    fireEvent(handle, pointerEvent('pointerup', 85))
    expect(changes).toEqual([true, false])
    expect(dismiss).not.toHaveBeenCalled()
  })
})

describe('BUG-12: GalleryRows fallback without ResizeObserver/container and 16:9 card sizing', () => {
  test('computes initial columns and updates on window resize when ResizeObserver and container are absent', () => {
    const originalRO = globalThis.ResizeObserver
    // @ts-expect-error simulating Safari 13.0 without ResizeObserver
    globalThis.ResizeObserver = undefined
    let hostWidth = 800
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('library-gallery') ? hostWidth : 0
    })
    const originalComputed = window.getComputedStyle
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const base = originalComputed(el)
      if ((el as HTMLElement).classList?.contains('library-gallery')) {
        return {
          ...base,
          display: 'flex',
          columnGap: '18px',
          rowGap: '24px',
          paddingTop: '0px',
          gridTemplateColumns: 'none',
          getPropertyValue: (name: string) => (name === '--library-cover-height' ? '160px' : base.getPropertyValue(name))
        } as CSSStyleDeclaration
      }
      return base
    })

    try {
      const rows = ['a', 'b', 'c', 'd', 'e', 'f']
      const view = render(
        <div className="stage-scroll">
          <GalleryRows rows={rows} identity={id => id} className="library-gallery">
            {id => (
              <div key={id} className="library-gallery-item" style={{'--library-cover-ratio': 1} as React.CSSProperties}>
                {id}
              </div>
            )}
          </GalleryRows>
        </div>
      )
      const lines = view.container.querySelectorAll('[data-gallery-line]')
      // floor((800 + 18) / (160 + 64 + 18)) = floor(818 / 242) = 3 columns -> 2 lines of 3
      expect(lines.length).toBe(2)
      expect(lines[0].children.length).toBe(3)

      hostWidth = 520
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
      const resizedLines = view.container.querySelectorAll('[data-gallery-line]')
      // floor((520 + 18) / 242) = 2 columns -> 3 lines of 2
      expect(resizedLines.length).toBe(3)
      expect(resizedLines[0].children.length).toBe(2)
    } finally {
      globalThis.ResizeObserver = originalRO
    }
  })

  test('estimates 16:9 collection card width accurately instead of 1:1 square width', () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('library-gallery') ? 800 : 0
    })
    const originalComputed = window.getComputedStyle
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const base = originalComputed(el)
      if ((el as HTMLElement).classList?.contains('library-gallery')) {
        return {
          ...base,
          display: 'flex',
          columnGap: '18px',
          rowGap: '24px',
          paddingTop: '0px',
          gridTemplateColumns: 'none',
          getPropertyValue: (name: string) => (name === '--library-cover-height' ? '160px' : base.getPropertyValue(name))
        } as CSSStyleDeclaration
      }
      return base
    })

    const rows = ['v1', 'v2', 'v3', 'v4']
    const view = render(
      <div className="stage-scroll">
        <GalleryRows rows={rows} identity={id => id} className="library-gallery">
          {id => (
            <div key={id} className="library-gallery-item" style={{'--library-cover-ratio': 16 / 9} as React.CSSProperties}>
              {id}
            </div>
          )}
        </GalleryRows>
      </div>
    )
    const lines = view.container.querySelectorAll('[data-gallery-line]')
    // 16:9 card width = 160 * (16/9) + 64 = 348.44px -> floor((800 + 18) / (348.44 + 18)) = 2 columns
    expect(lines.length).toBe(2)
    expect(lines[0].children.length).toBe(2)
  })

  test('recomputes columns when card aspect ratio updates asynchronously after image load', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('library-gallery') ? 800 : 0
    })
    const originalComputed = window.getComputedStyle
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const base = originalComputed(el)
      if ((el as HTMLElement).classList?.contains('library-gallery')) {
        return {
          ...base,
          display: 'flex',
          columnGap: '18px',
          rowGap: '24px',
          paddingTop: '0px',
          gridTemplateColumns: 'none',
          getPropertyValue: (name: string) => (name === '--library-cover-height' ? '160px' : base.getPropertyValue(name))
        } as CSSStyleDeclaration
      }
      return base
    })

    const rows = ['v1', 'v2', 'v3', 'v4', 'v5', 'v6']
    const view = render(
      <div className="stage-scroll">
        <GalleryRows rows={rows} identity={id => id} className="library-gallery">
          {id => (
            <div key={id} className="library-gallery-item" style={{'--library-cover-ratio': 1} as React.CSSProperties}>
              {id}
            </div>
          )}
        </GalleryRows>
      </div>
    )
    expect(view.container.querySelectorAll('[data-gallery-line]')[0].children.length).toBe(3)

    // Simulate cover image loading and setting 16:9 ratio on the first card.
    const firstCard = view.container.querySelector<HTMLElement>('.library-gallery-item')!
    await act(async () => {
      firstCard.style.setProperty('--library-cover-ratio', String(16 / 9))
      await Promise.resolve()
    })
    expect(view.container.querySelectorAll('[data-gallery-line]')[0].children.length).toBe(2)
  })
})

describe('BUG-13: tray anchor preservation across track change and StageRestore visit switching', () => {
  test('useTrayGrace restores home scroll anchor after background track/revision/session advance', async () => {
    vi.useFakeTimers()
    const win = window as Window & {__BM_DOCUMENT__?: string}
    const priorDoc = win.__BM_DOCUMENT__
    win.__BM_DOCUMENT__ = 'doc-1'
    trayMocks.epoch = 2
    trayMocks.parkConfirmed = true
    trayMocks.scope = {epoch: 2, document: 'doc-1', session: 'sess-1', revision: 1, engine: 'eng-1', track: 'track-1'}

    let scroller: HTMLDivElement | null = null
    function Harness({route = '此刻', tick}: {readonly route?: string; readonly tick: number}) {
      const parked = useTrayGrace(true, route, '', () => scroller)
      return parked ? (
        <div data-testid="parked" data-tick={tick} />
      ) : (
        <div
          data-testid="stage"
          data-tick={tick}
          ref={node => {
            scroller = node
          }}
        />
      )
    }

    try {
      const view = render(<Harness tick={0} />)
      expect(scroller).not.toBeNull()
      scroller!.scrollTop = 480

      // Close to tray and wait for the 30s grace period to park the foreground.
      await act(async () => {
        window.dispatchEvent(new CustomEvent('bm-main-tray', {detail: 30}))
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(view.queryByTestId('parked')).not.toBeNull()

      // Native playback advances to the next track in the background (new track, revision, session).
      trayMocks.scope = {epoch: 2, document: 'doc-1', session: 'sess-2', revision: 2, engine: 'eng-1', track: 'track-2'}
      view.rerender(<Harness tick={1} />)

      // The stage unparks and MUST restore the saved scroll anchor (480).
      expect(view.queryByTestId('stage')).not.toBeNull()
      expect(scroller!.scrollTop).toBe(480)
    } finally {
      win.__BM_DOCUMENT__ = priorDoc
    }
  })

  test('useStageState switches cleanly to a newer visit without overwriting it with previous visit state', () => {
    function Panel({visit}: {readonly visit: StageRestore}) {
      const [tab, setTab] = useStageState(visit, 'creatorTab', () => 'videos')
      const [search, setSearch] = useStageState(visit, 'creatorSearch', () => '')
      return (
        <div>
          <span data-testid="tab">{tab}</span>
          <span data-testid="search">{search}</span>
          <button type="button" onClick={() => setTab('seasons')}>
            seasons
          </button>
          <button type="button" onClick={() => setSearch('piano')}>
            search
          </button>
        </div>
      )
    }

    const visitA = stageVisit()
    const visitB = stageVisit()
    const visitC = stageVisit()
    visitC.save({creatorTab: 'seasons', creatorSearch: 'violin'})

    const view = render(<Panel visit={visitA} />)
    fireEvent.click(view.getByText('seasons'))
    fireEvent.click(view.getByText('search'))
    expect(visitA.creatorTab).toBe('seasons')
    expect(visitA.creatorSearch).toBe('piano')

    // Switch visit prop on the same mounted component to fresh visitB.
    view.rerender(<Panel visit={visitB} />)
    expect(view.getByTestId('tab').textContent).toBe('videos')
    expect(view.getByTestId('search').textContent).toBe('')
    expect(visitB.creatorTab).toBe('videos')
    expect(visitB.creatorSearch).toBe('')
    expect(visitA.creatorTab).toBe('seasons')
    expect(visitA.creatorSearch).toBe('piano')

    // Switch visit prop to pre-populated visitC.
    view.rerender(<Panel visit={visitC} />)
    expect(view.getByTestId('tab').textContent).toBe('seasons')
    expect(view.getByTestId('search').textContent).toBe('violin')
    expect(visitC.creatorTab).toBe('seasons')
    expect(visitC.creatorSearch).toBe('violin')
  })
})

describe('R-BUG-20: useOverlayDismiss visual busy state and deferred commit', () => {
  test('releases navigation visual busy immediately when no overlay exit visual is active', () => {
    installOverlayBack()
    const scheduler = new VisualFrameScheduler()
    const controller = createNavigationVisualController({scheduler, writerRegistry: new VisualWriterRegistry(), document})
    const uninstallHooks = installNavigationGestureHooks({
      begin: descriptor => controller.begin(descriptor),
      cancelLocal: () => undefined,
      pointerTarget: () => null,
      active: () => controller.active()
    })
    const onDismiss = vi.fn()
    function Dialog() {
      const ref = useRef<HTMLDivElement>(null)
      const [open, setOpen] = useState(true)
      useOverlayDismiss(ref, open, () => {
        onDismiss()
        setOpen(false)
      })
      return open ? <div ref={ref} role="dialog" data-testid="dialog" /> : null
    }

    try {
      const view = render(<Dialog />)
      expect(view.queryByTestId('dialog')).not.toBeNull()
      expect(isNavigationVisualBusy()).toBe(false)

      act(() => {
        dispatchBack()
      })

      expect(onDismiss).toHaveBeenCalledTimes(1)
      expect(view.queryByTestId('dialog')).toBeNull()
      // Must NOT hold visual busy for 180ms after synchronous unmount!
      expect(isNavigationVisualBusy()).toBe(false)
      expect(controller.active()).toBeUndefined()
    } finally {
      uninstallHooks()
      controller.dispose()
    }
  })

  test('defers onCommit until exit animation finishes when visuals exist, and still commits if interrupted', () => {
    let nowMs = 0
    const callbacks = new Map<number, FrameRequestCallback>()
    let nextId = 1
    const scope = {
      performance: {now: () => nowMs},
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        const id = nextId++
        callbacks.set(id, cb)
        return id
      },
      cancelAnimationFrame: (id: number) => {
        callbacks.delete(id)
      },
      matchMedia: () => ({matches: false}) as MediaQueryList
    }
    const runFrame = (nextMs: number) => {
      nowMs = nextMs
      const batch = [...callbacks.entries()]
      callbacks.clear()
      for (const [, cb] of batch) cb(nowMs)
    }

    const scheduler = new VisualFrameScheduler(scope)
    const controller = createNavigationVisualController({scope, scheduler, writerRegistry: new VisualWriterRegistry(), document, now: () => nowMs})
    let commits = 0
    let releases = 0
    const session = controller.begin({
      kind: 'overlay',
      intent: 'close',
      role: 'overlay',
      durationMs: 180,
      reducedMotion: false,
      onCommit: () => {
        commits++
      },
      onRelease: () => {
        releases++
      }
    })
    // Simulate confirming with commitAt: 'end' and zero visuals -> immediate commit & release when durationMs = 0
    session.confirm({durationMs: 0, release: true, commitAt: 'end'})
    expect(commits).toBe(1)
    expect(releases).toBe(1)
    expect(session.released).toBe(true)
    expect(isNavigationVisualBusy()).toBe(false)

    // Interruption during a deferred commit still invokes onRelease so overlays never stick open.
    let interruptedCommit = 0
    let interruptedRelease = 0
    const second = controller.begin({
      kind: 'overlay',
      intent: 'close',
      role: 'overlay',
      durationMs: 180,
      reducedMotion: false,
      onCommit: () => {
        interruptedCommit++
      },
      onRelease: () => {
        interruptedRelease++
      }
    })
    second.confirm({durationMs: 180, easing: 'cubic-out', release: true, commitAt: 'end'})
    expect(interruptedCommit).toBe(0)
    expect(second.released).toBe(false)
    expect(isNavigationVisualBusy()).toBe(true)
    second.cancel({durationMs: 0, release: true})
    expect(interruptedCommit).toBe(0)
    expect(interruptedRelease).toBe(1)
    expect(second.released).toBe(true)
    expect(isNavigationVisualBusy()).toBe(false)
    runFrame(200)
    controller.dispose()
  })
})
