// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react'
import {useRef, useState, type ReactNode} from 'react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import type {Track} from '../src/domain/track'
import {SearchField} from '../src/features/search/SearchField'
import {ScopedSearchField} from '../src/features/search/ScopedSearchField'
import {useTrackSelection} from '../src/features/library/useTrackSelection'
import {useMultipartSelection} from '../src/features/library/useMultipartSelection'
import {TrackActionsHost} from '../src/features/library/TrackActions'
import {useTrackActions} from '../src/features/library/trackActionStore'
import {CollectionDialog} from '../src/shared/CollectionDialog'
import {ListBackToTop} from '../src/shared/ListBackToTop'
import {ListSearch} from '../src/shared/ListSearch'
import {StageContent} from '../src/shared/StageContent'
import {dismissActiveBackMode, dispatchBack, hasActiveOverlay, installOverlayBack, isTopOverlay, registerOverlay} from '../src/shared/overlayStack'
import {restoreStageScrollSnapshot} from '../src/shared/restoreScroll'
import {useLocateCurrentRow} from '../src/shared/useLocateCurrentRow'
import {ListActivity, StageVisible} from '../src/shared/useListMotion'
import {useOrganizer} from '../src/shared/useOrganizer'
import {GalleryRows, WindowedRows} from '../src/shared/WindowedRows'

vi.mock('../src/services/desktopApi', async original => ({
  ...(await original<typeof import('../src/services/desktopApi')>()),
  getSearchSuggestions: vi.fn(async () => ['建议一', '建议二']),
  listDownloads: vi.fn(async () => []),
  listPlaylists: vi.fn(async () => []),
  getListPreferences: vi.fn(async () => ({preferences: []})),
  saveListPreferences: vi.fn(async () => ({preferences: []}))
}))

installOverlayBack()

const sampleTracks: Track[] = [
  {
    id: 'bilibili:BV1a:1',
    title: '第一首',
    artist: '歌手甲',
    durationSeconds: 180,
    liked: false,
    source: {provider: 'bilibili', bvid: 'BV1a', cid: 1, page: 1}
  },
  {
    id: 'bilibili:BV1b:2',
    title: '第二首',
    artist: '歌手乙',
    durationSeconds: 200,
    liked: false,
    source: {provider: 'bilibili', bvid: 'BV1b', cid: 2, page: 1}
  }
]

function withQueryClient(children: ReactNode) {
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}})
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn(() => ({
      matches: true,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false
    }))
  })
})

afterEach(() => {
  useTrackActions.setState({menu: null, adding: null})
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('U-01: search input Escape & IME composition guards', () => {
  test('SearchField collapses suggestions on first Escape and blurs on second Escape without leaking Escape', () => {
    const windowEsc = vi.fn()
    window.addEventListener('keydown', windowEsc)
    try {
      function Harness() {
        const [value, setValue] = useState('')
        const [focused, setFocused] = useState(true)
        return withQueryClient(<SearchField value={value} focused={focused} history={['历史词一', '历史词二']} onChange={setValue} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onSearch={() => {}} onClear={() => setValue('')} onClearHistory={async () => {}} />)
      }
      render(<Harness />)
      const input = screen.getByRole('combobox')
      input.focus()
      expect(screen.getByRole('listbox')).toBeTruthy()

      fireEvent.keyDown(input, {key: 'Escape'})
      expect(screen.queryByRole('listbox')).toBeNull()
      expect(document.activeElement).toBe(input)
      expect(windowEsc).not.toHaveBeenCalled()

      fireEvent.keyDown(input, {key: 'Escape'})
      expect(document.activeElement).not.toBe(input)
      expect(windowEsc).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', windowEsc)
    }
  })

  test('ScopedSearchField ignores IME composing Escape, clears text first, then blurs on second Escape', () => {
    const windowEsc = vi.fn()
    window.addEventListener('keydown', windowEsc)
    try {
      function Harness() {
        const [value, setValue] = useState('初音')
        return <ScopedSearchField value={value} onChange={setValue} />
      }
      render(<Harness />)
      const input = screen.getByRole('searchbox') as HTMLInputElement
      input.focus()

      // IME composition active (isComposing or Safari/WebKit keyCode 229): Escape must not clear or blur
      const imeEsc = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true})
      Object.defineProperty(imeEsc, 'isComposing', {value: true})
      input.dispatchEvent(imeEsc)
      expect(input.value).toBe('初音')
      expect(document.activeElement).toBe(input)

      const webkitImeEsc = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true})
      Object.defineProperty(webkitImeEsc, 'keyCode', {value: 229})
      input.dispatchEvent(webkitImeEsc)
      expect(input.value).toBe('初音')
      expect(document.activeElement).toBe(input)
      windowEsc.mockClear()

      // First non-IME Escape clears the value while keeping focus
      fireEvent.keyDown(input, {key: 'Escape'})
      expect(input.value).toBe('')
      expect(document.activeElement).toBe(input)
      expect(windowEsc).not.toHaveBeenCalled()

      // Second Escape blurs the input without leaking to page back
      fireEvent.keyDown(input, {key: 'Escape'})
      expect(document.activeElement).not.toBe(input)
      expect(windowEsc).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', windowEsc)
    }
  })

  test('ListSearch ignores Escape during IME composition and closes on non-composing Escape', () => {
    const onChange = vi.fn()
    render(<ListSearch query="test" onChange={onChange} count={1} />)
    const input = screen.getByRole('searchbox')
    const imeEsc = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true})
    Object.defineProperty(imeEsc, 'isComposing', {value: true})
    act(() => {
      input.dispatchEvent(imeEsc)
    })
    expect(screen.getByRole('searchbox')).toBeTruthy()
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.keyDown(input, {key: 'Escape'})
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(onChange).toHaveBeenCalledWith('')
  })
})

describe('U-02: multi-select and organizer back-stack registration', () => {
  test('useTrackSelection registers visible selection mode without polluting overlay layers', () => {
    function SelectionView() {
      const selection = useTrackSelection(sampleTracks)
      return (
        <div>
          <button type="button" onClick={selection.enter}>
            enter
          </button>
          <span data-testid="selecting">{String(selection.selecting)}</span>
        </div>
      )
    }
    function Inner({stageVisible, listActive}: {readonly stageVisible: boolean; readonly listActive: boolean}) {
      return (
        <StageVisible.Provider value={stageVisible}>
          <ListActivity.Provider value={listActive}>
            <SelectionView />
          </ListActivity.Provider>
        </StageVisible.Provider>
      )
    }

    const view = render(<Inner stageVisible={true} listActive={true} />)
    expect(view.getByTestId('selecting').textContent).toBe('false')
    fireEvent.click(view.getByRole('button', {name: 'enter'}))
    expect(view.getByTestId('selecting').textContent).toBe('true')
    // Must not falsely claim a modal/portal overlay is active
    expect(hasActiveOverlay()).toBe(false)

    // Hidden stage must NOT consume back
    view.rerender(<Inner stageVisible={false} listActive={true} />)
    expect(dismissActiveBackMode()).toBe(false)
    expect(view.getByTestId('selecting').textContent).toBe('true')

    // Visible stage consumes back and exits selection mode
    view.rerender(<Inner stageVisible={true} listActive={true} />)
    act(() => {
      expect(dismissActiveBackMode()).toBe(true)
    })
    expect(view.getByTestId('selecting').textContent).toBe('false')
    expect(dismissActiveBackMode()).toBe(false)
  })

  test('useMultipartSelection exits on back when visible', () => {
    function MultipartView() {
      const selection = useMultipartSelection(sampleTracks)
      return (
        <div>
          <button type="button" onClick={selection.enter}>
            enter-multi
          </button>
          <span data-testid="multi-selecting">{String(selection.selecting)}</span>
        </div>
      )
    }
    render(<MultipartView />)
    fireEvent.click(screen.getByRole('button', {name: 'enter-multi'}))
    expect(screen.getByTestId('multi-selecting').textContent).toBe('true')
    act(() => {
      expect(dismissActiveBackMode()).toBe(true)
    })
    expect(screen.getByTestId('multi-selecting').textContent).toBe('false')
  })

  test('useOrganizer cancels edit mode on back when visible and ignores back when inert/hidden', () => {
    function OrganizerHarness({hidden = false}: {readonly hidden?: boolean}) {
      const organizer = useOrganizer(
        [
          {id: 'a', name: 'A'},
          {id: 'b', name: 'B'}
        ],
        '整理列表',
        {saveOrder: async () => {}}
      )
      return (
        <div hidden={hidden}>
          {organizer.controls}
          <span data-testid="editing">{String(organizer.editing)}</span>
        </div>
      )
    }
    const view = render(withQueryClient(<OrganizerHarness />))
    fireEvent.click(screen.getByRole('button', {name: '整理列表'}))
    expect(screen.getByTestId('editing').textContent).toBe('true')
    expect(hasActiveOverlay()).toBe(false)

    // Hidden container must not consume back
    view.rerender(withQueryClient(<OrganizerHarness hidden={true} />))
    expect(dismissActiveBackMode()).toBe(false)
    expect(screen.getByTestId('editing').textContent).toBe('true')

    // Visible container exits organizer on back
    view.rerender(withQueryClient(<OrganizerHarness hidden={false} />))
    act(() => {
      expect(dismissActiveBackMode()).toBe(true)
    })
    expect(screen.getByTestId('editing').textContent).toBe('false')
  })

  test('queueSorting capture back priority yields to dialogs above queue and exits before closing queue', () => {
    const queueEl = document.createElement('aside')
    const dialogEl = document.createElement('div')
    document.body.append(queueEl, dialogEl)
    const events: string[] = []
    let sorting = true
    const unregisterQueue = registerOverlay(queueEl, () => events.push('close-queue'))
    const exitQueueSorting = (event: Event) => {
      if (event.defaultPrevented || !sorting || !isTopOverlay(queueEl)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      sorting = false
      events.push('exit-sorting')
    }
    window.addEventListener('bilimusic-back', exitQueueSorting, true)
    const unregisterDialog = registerOverlay(dialogEl, () => {
      events.push('close-dialog')
      unregisterDialog()
    })
    try {
      // 1. Dialog above queue closes first
      expect(dispatchBack()).toBe(true)
      expect(events).toEqual(['close-dialog'])
      expect(sorting).toBe(true)

      // 2. Queue sorting exits before closing queue
      expect(dispatchBack()).toBe(true)
      expect(events).toEqual(['close-dialog', 'exit-sorting'])
      expect(sorting).toBe(false)

      // 3. Next back closes queue drawer
      expect(dispatchBack()).toBe(true)
      expect(events).toEqual(['close-dialog', 'exit-sorting', 'close-queue'])
    } finally {
      window.removeEventListener('bilimusic-back', exitQueueSorting, true)
      unregisterDialog()
      unregisterQueue()
      queueEl.remove()
      dialogEl.remove()
    }
  })
})

describe('U-04: CollectionDialog enforces dismissible and closeLocked strictly', () => {
  test('dismissible=false and closeLocked=true block back-stack, backdrop click, and close button without falling through', () => {
    const onClose = vi.fn()
    const behindBack = vi.fn()
    window.addEventListener('bilimusic-back', behindBack)
    try {
      const view = render(
        <CollectionDialog title="提交中" onClose={onClose} dismissible={false}>
          <p>正在提交</p>
        </CollectionDialog>
      )
      expect(screen.queryByRole('button', {name: '关闭'})).toBeNull()
      // Escape / back-stack is consumed by the dialog overlay without closing or falling through
      expect(dispatchBack()).toBe(true)
      expect(onClose).not.toHaveBeenCalled()
      expect(behindBack).not.toHaveBeenCalled()

      // Backdrop click is blocked
      const backdrop = document.querySelector('.collection-dialog-layer')!
      fireEvent.mouseDown(backdrop)
      expect(onClose).not.toHaveBeenCalled()

      // closeLocked=true keeps close button in DOM (aria-disabled) but blocks all dismissal paths
      view.rerender(
        <CollectionDialog title="提交中" onClose={onClose} dismissible={true} closeLocked={true}>
          <p>正在提交</p>
        </CollectionDialog>
      )
      const closeBtn = screen.getByRole('button', {name: '关闭'})
      expect(closeBtn.getAttribute('aria-disabled')).toBe('true')
      fireEvent.click(closeBtn)
      fireEvent.mouseDown(backdrop)
      expect(dispatchBack()).toBe(true)
      expect(onClose).not.toHaveBeenCalled()
      expect(behindBack).not.toHaveBeenCalled()

      // Unlocking restores dismissal
      view.rerender(
        <CollectionDialog title="提交中" onClose={onClose} dismissible={true} closeLocked={false}>
          <p>已完成</p>
        </CollectionDialog>
      )
      fireEvent.click(screen.getByRole('button', {name: '关闭'}))
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('bilimusic-back', behindBack)
    }
  })
})

describe('U-05: TrackActions scrim secondary right-click and Tab/Home/End focus handling', () => {
  test('right-clicking .track-menu-scrim closes old menu and forwards contextmenu to underlying target', () => {
    const secondRow = document.createElement('div')
    secondRow.dataset.testid = 'second-row'
    const forwarded = vi.fn()
    secondRow.addEventListener('contextmenu', forwarded)
    document.body.appendChild(secondRow)

    render(withQueryClient(<TrackActionsHost />))
    act(() => {
      useTrackActions.setState({
        menu: {track: sampleTracks[0], x: 100, y: 120, tracks: sampleTracks}
      })
    })
    const scrim = document.querySelector('.track-menu-scrim') as HTMLElement
    expect(scrim).toBeTruthy()

    const originalElementsFromPoint = document.elementsFromPoint
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      writable: true,
      value: vi.fn(() => [scrim, secondRow, document.body])
    })
    try {
      fireEvent.contextMenu(scrim, {clientX: 240, clientY: 310})
      expect(useTrackActions.getState().menu).toBeNull()
      expect(forwarded).toHaveBeenCalledTimes(1)
      const received = forwarded.mock.calls[0][0] as MouseEvent
      expect(received.clientX).toBe(240)
      expect(received.clientY).toBe(310)
    } finally {
      Object.defineProperty(document, 'elementsFromPoint', {
        configurable: true,
        writable: true,
        value: originalElementsFromPoint
      })
      secondRow.remove()
    }
  })

  test('Tab / Shift+Tab stays trapped inside track context menu and Home/End jump to ends', () => {
    const outsideButton = document.createElement('button')
    outsideButton.textContent = 'outside'
    document.body.appendChild(outsideButton)
    try {
      render(withQueryClient(<TrackActionsHost />))
      act(() => {
        useTrackActions.setState({
          menu: {track: sampleTracks[0], x: 100, y: 120, tracks: sampleTracks}
        })
      })
      const menu = screen.getByRole('menu', {name: '歌曲操作'})
      const items = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      expect(items.length).toBeGreaterThanOrEqual(2)
      expect(document.activeElement).toBe(items[0])

      // End focuses last enabled item
      fireEvent.keyDown(menu, {key: 'End'})
      expect(document.activeElement).toBe(items[items.length - 1])

      // Tab from last wraps back to first instead of escaping to outsideButton
      fireEvent.keyDown(items[items.length - 1], {key: 'Tab'})
      expect(document.activeElement).toBe(items[0])
      expect(document.activeElement).not.toBe(outsideButton)

      // Shift+Tab from first wraps back to last
      fireEvent.keyDown(items[0], {key: 'Tab', shiftKey: true})
      expect(document.activeElement).toBe(items[items.length - 1])

      // Home focuses first enabled item
      fireEvent.keyDown(menu, {key: 'Home'})
      expect(document.activeElement).toBe(items[0])
    } finally {
      outsideButton.remove()
    }
  })
})

describe('U-06: programmatic scrolls cancel active StageScrollPreserver restore', () => {
  test('ListBackToTop cancels active stage scroll restore before scrolling to top', () => {
    const callbacks: ResizeObserverCallback[] = []
    class FakeResizeObserver {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
        callbacks.push(cb)
      }
      observe() {}
      unobserve() {}
      disconnect() {
        const idx = callbacks.indexOf(this.cb)
        if (idx >= 0) callbacks.splice(idx, 1)
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)

    function Harness() {
      return (
        <div className="stage-scroll" data-testid="scroller">
          <ListBackToTop />
        </div>
      )
    }
    const view = render(<Harness />)
    const scroller = view.getByTestId('scroller')
    Object.defineProperty(scroller, 'clientHeight', {configurable: true, value: 400})
    Object.defineProperty(scroller, 'scrollHeight', {configurable: true, value: 2000})
    scroller.getBoundingClientRect = () => ({top: 0, left: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON: () => ({})})

    // Start an active stage scroll restore to 700
    const map = new Map<HTMLElement, number>([[scroller, 700]])
    restoreStageScrollSnapshot(scroller, map)
    expect(scroller.scrollTop).toBe(700)
    fireEvent.scroll(scroller)

    const backToTop = screen.getByRole('button', {name: '回到顶部'})
    fireEvent.click(backToTop)
    expect(scroller.scrollTop).toBe(0)

    // Triggering any remaining ResizeObserver must NOT snap scrollTop back to 700
    for (const cb of [...callbacks]) cb([], {} as ResizeObserver)
    expect(scroller.scrollTop).toBe(0)
  })

  test('useLocateCurrentRow manual locate cancels active stage scroll restore', () => {
    const callbacks: ResizeObserverCallback[] = []
    class FakeResizeObserver {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
        callbacks.push(cb)
      }
      observe() {}
      unobserve() {}
      disconnect() {
        const idx = callbacks.indexOf(this.cb)
        if (idx >= 0) callbacks.splice(idx, 1)
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    vi.stubGlobal('CSS', {escape: (value: string) => value})
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      cb(0)
      return 1
    })

    function Harness() {
      const host = useRef<HTMLDivElement>(null)
      const locate = useLocateCurrentRow(host, false, 'row-2')
      return (
        <div className="stage-scroll" data-testid="scroller">
          <div ref={host}>
            <div data-current-row="row-2" data-testid="row" />
          </div>
          <button type="button" onClick={() => locate()}>
            locate
          </button>
        </div>
      )
    }

    const view = render(<Harness />)
    const scroller = view.getByTestId('scroller')
    const row = view.getByTestId('row')
    Object.defineProperty(scroller, 'clientHeight', {configurable: true, value: 400})
    Object.defineProperty(scroller, 'scrollHeight', {configurable: true, value: 2000})
    Object.defineProperty(row, 'offsetHeight', {configurable: true, value: 50})
    scroller.getBoundingClientRect = () => ({top: 0, left: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON: () => ({})})
    row.getBoundingClientRect = () => ({top: 50, left: 0, right: 800, bottom: 100, width: 800, height: 50, x: 0, y: 50, toJSON: () => ({})})
    row.getClientRects = () => [{top: 50, left: 0, right: 800, bottom: 100, width: 800, height: 50, x: 0, y: 50, toJSON: () => ({})}] as unknown as DOMRectList

    restoreStageScrollSnapshot(scroller, new Map([[scroller, 900]]))
    expect(scroller.scrollTop).toBe(900)

    fireEvent.click(screen.getByRole('button', {name: 'locate'}))
    const locatedTop = scroller.scrollTop
    expect(locatedTop).not.toBe(900)

    for (const cb of [...callbacks]) cb([], {} as ResizeObserver)
    expect(scroller.scrollTop).toBe(locatedTop)
  })
})

describe('U-07: text scale layout guards and virtual list cache invalidation', () => {
  test('WindowedRows invalidates and re-measures row heights across real React <Activity mode="hidden"> via StageContent', () => {
    let rowHeight = 64
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('stage-scroll') ? 300 : rowHeight
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-index') ? rowHeight : 300
    })
    const rows = Array.from({length: 80}, (_, index) => ({id: `row-${index}`, label: `歌曲 ${index}`}))

    function Harness({visible}: {readonly visible: boolean}) {
      return (
        <div
          className="stage-scroll"
          data-testid="scroller"
          ref={node => {
            if (node) node.getBoundingClientRect = () => ({top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300, x: 0, y: 0, toJSON: () => ({})})
          }}
          style={{height: 300, overflowY: 'auto'}}
        >
          <StageContent active={visible} visible={visible}>
            <WindowedRows rows={rows} identity={row => row.id} estimate={64}>
              {(row, _index, measure) => (
                <div
                  {...measure}
                  data-testid={row.id}
                  ref={node => {
                    if (node) {
                      node.getBoundingClientRect = () => ({top: 0, left: 0, right: 400, bottom: rowHeight, width: 400, height: rowHeight, x: 0, y: 0, toJSON: () => ({})})
                      node.getClientRects = () => [{top: 0, left: 0, right: 400, bottom: rowHeight, width: 400, height: rowHeight, x: 0, y: 0, toJSON: () => ({})}] as unknown as DOMRectList
                    }
                    measure.ref?.(node)
                  }}
                >
                  {row.label}
                </div>
              )}
            </WindowedRows>
          </StageContent>
        </div>
      )
    }

    const view = render(<Harness visible={true} />)
    const scroller = view.getByTestId('scroller')
    const host = scroller.firstElementChild as HTMLElement
    host.getBoundingClientRect = () => ({top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300, x: 0, y: 0, toJSON: () => ({})})

    // Confirm initial trailing spacer at 100% scale (rows are 64px)
    const initialAfter = host.querySelector<HTMLElement>('[data-window-spacer]')
    expect(initialAfter).toBeTruthy()
    const initialSpacerHeight = Number.parseFloat(initialAfter!.style.height)
    expect(initialSpacerHeight).toBeGreaterThan(3000)

    // Hide inside real React <Activity mode="hidden"> (tears down component effects!)
    view.rerender(<Harness visible={false} />)
    rowHeight = 110
    document.documentElement.style.setProperty('--text-scale', '1.5')
    act(() => {
      window.dispatchEvent(new Event('bilimusic-text-scale'))
    })

    // Return to <Activity mode="visible">: module-level revision notifies WindowedRows to invalidate & re-measure at 110px
    view.rerender(<Harness visible={true} />)
    const resumedAfter = host.querySelector<HTMLElement>('[data-window-spacer]')
    expect(resumedAfter).toBeTruthy()
    const resumedSpacerHeight = Number.parseFloat(resumedAfter!.style.height)
    // At 150% scale (estimate 96px + measured visible rows 110px), total height jumps by >2000px over initial 100%
    expect(resumedSpacerHeight).toBeGreaterThan(initialSpacerHeight + 2000)

    document.documentElement.style.removeProperty('--text-scale')
  })

  test('GalleryRows recalculates column count after bilimusic-text-scale fires while hidden in <Activity>', () => {
    const rows = Array.from({length: 6}, (_, index) => ({id: `card-${index}`}))
    let coverHeight = '100px'
    const originalGetComputedStyle = window.getComputedStyle
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const base = originalGetComputedStyle(el)
      if (el.classList.contains('gallery-host')) {
        return {
          ...base,
          display: 'flex',
          columnGap: '0px',
          rowGap: '0px',
          paddingTop: '0px',
          gridTemplateColumns: '',
          getPropertyValue: (name: string) => (name === '--library-cover-height' ? coverHeight : base.getPropertyValue(name))
        } as unknown as CSSStyleDeclaration
      }
      return base
    })

    function Harness({visible}: {readonly visible: boolean}) {
      const ref = useRef<HTMLDivElement | null>(null)
      return (
        <div className="stage-scroll" style={{height: 400, overflowY: 'auto'}}>
          <StageContent active={visible} visible={visible}>
            <GalleryRows container={ref} className="gallery-host" rows={rows} identity={row => row.id}>
              {row => <div key={row.id}>{row.id}</div>}
            </GalleryRows>
          </StageContent>
        </div>
      )
    }

    const view = render(<Harness visible={true} />)
    const host = view.container.querySelector('.gallery-host') as HTMLElement
    Object.defineProperty(host, 'clientWidth', {configurable: true, value: 400})
    act(() => {
      window.dispatchEvent(new Event('bilimusic-text-scale'))
    })
    // coverHeight=100 => itemWidth=164 => floor(400/164)=2 columns => 3 lines
    expect(host.querySelectorAll('[data-gallery-line]').length).toBe(3)

    // Hide in <Activity mode="hidden">, fire bilimusic-text-scale while hidden, then resume
    view.rerender(<Harness visible={false} />)
    coverHeight = '220px'
    act(() => {
      window.dispatchEvent(new Event('bilimusic-text-scale'))
    })
    view.rerender(<Harness visible={true} />)
    expect(host.querySelectorAll('[data-gallery-line]').length).toBe(6)
  })

  test('mini-player.css and mobile.css guard 125%-150% text scale against progress bar overlap', () => {
    const miniCss = readFileSync(resolve(process.cwd(), 'src/styles/mini-player.css'), 'utf8')
    const mobileCss = readFileSync(resolve(process.cwd(), 'src/styles/mobile.css'), 'utf8')
    expect(miniCss).toMatch(/\.mini-player-info\s*\{[^}]*max-height:\s*100%[^}]*overflow:\s*hidden/)
    expect(miniCss).toMatch(/\.mini-player-progress\s*\{[^}]*grid-row:\s*2/)
    expect(mobileCss).toMatch(/--phone-dock:\s*calc\(76px \+ 12px \* var\(--text-scale,\s*1\)\)/)
    expect(mobileCss).toMatch(/\.dock-track-group\s*\{[^}]*overflow:\s*hidden/)
  })
})
