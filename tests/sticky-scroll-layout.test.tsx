// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {act, cleanup, fireEvent, render, screen, within} from '@testing-library/react'
import {useRef, type ReactNode} from 'react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import postcss, {type Declaration, type Rule} from 'postcss'
import {findScrollRoot, measureScrollOcclusion} from '../src/shared/scrollLayout'
import {StickyListToolbar} from '../src/shared/StickyListToolbar'
import {useLocateCurrentRow} from '../src/shared/useLocateCurrentRow'

vi.mock('../src/features/plugins/standardPages', () => ({useStandardPages: () => [], isDetailHeader: () => false}))
vi.mock('../src/features/plugins/ContentList', () => ({
  ContentList: ({model}: {model?: {props?: {snapshot?: string}}}) => <div data-content-list={model?.props?.snapshot ?? ''}>列表</div>
}))
vi.mock('../src/shared/ListBackToTop', () => ({ListBackToTop: () => null}))
vi.mock('../src/shared/ActionMenu', () => ({ActionMenu: () => null}))
vi.mock('../src/shared/ListSkeleton', () => ({ListSkeleton: () => null}))
vi.mock('../src/shared/Artwork', () => ({Artwork: () => <span data-artwork="" />}))
vi.mock('../src/shared/icons', () => ({ResourceIcon: () => null}))

const {StandardView} = await import('../src/features/plugins/StandardView')

function rect(top: number, height: number, width = 320): DOMRect {
  return {x: 0, y: top, top, bottom: top + height, left: 0, right: width, width, height, toJSON: () => ({})} as DOMRect
}

function stubRect(element: Element, top: number, height: number) {
  Object.defineProperty(element, 'getBoundingClientRect', {configurable: true, value: () => rect(top, height)})
}

function stubInline(element: Element, name: string, value: number) {
  Object.defineProperty(element, name, {configurable: true, writable: true, value})
}

function stickyStyle() {
  const style = document.createElement('style')
  style.textContent = '.playlist-sticky-toolbar { position: sticky; top: 0px; }'
  document.head.appendChild(style)
  return style
}

function queuedFrames() {
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback)
    return frames.length
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  return () => {
    for (const callback of frames.splice(0)) callback(0)
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stickyHarness(root: ReactNode) {
  return <div className="stage-scroll library-stage-pager">{root}</div>
}

describe('shared sticky scroll root', () => {
  test.each([
    [
      'data-virtual-scroll',
      <div key="root" data-virtual-scroll="">
        <StickyListToolbar>
          <button type="button">工具</button>
        </StickyListToolbar>
        <div>列表</div>
      </div>
    ],
    [
      'collection-dialog',
      <div key="root" className="collection-dialog">
        <StickyListToolbar>
          <button type="button">工具</button>
        </StickyListToolbar>
        <div>列表</div>
      </div>
    ],
    [
      'swipe-pane-content',
      <div key="root" className="swipe-pages-fill">
        <div className="swipe-pane-content">
          <StickyListToolbar>
            <button type="button">工具</button>
          </StickyListToolbar>
          <div>列表</div>
        </div>
      </div>
    ],
    [
      'mobile-page-content',
      <div key="root" className="mobile-page-content">
        <StickyListToolbar>
          <button type="button">工具</button>
        </StickyListToolbar>
        <div>列表</div>
      </div>
    ]
  ])('tracks the real scroll root for %s', (rootName, root) => {
    const style = stickyStyle()
    const flush = queuedFrames()
    const {container} = render(stickyHarness(root))
    const scroller = container.querySelector(`[class="${rootName}"], [${rootName}=""]`) as HTMLElement
    const toolbar = container.querySelector('.playlist-sticky-toolbar') as HTMLElement
    const wrapper = container.querySelector('.library-stage-pager') as HTMLElement
    expect(findScrollRoot(toolbar)).not.toBe(wrapper)
    stubRect(scroller, 40, 600)
    stubInline(scroller, 'clientHeight', 600)
    stubInline(scroller, 'scrollTop', 120)
    stubRect(toolbar, 40, 48)
    fireEvent.scroll(scroller)
    act(flush)
    expect(toolbar.dataset.stuck).toBe('true')
    stubInline(scroller, 'scrollTop', 0)
    stubRect(toolbar, 80, 48)
    fireEvent.scroll(scroller)
    act(flush)
    expect(toolbar.dataset.stuck).toBeUndefined()
    style.remove()
  })

  test('measures the variable bottom of a stuck toolbar and ignores content above it', () => {
    const style = stickyStyle()
    const {container} = render(
      stickyHarness(
        <div data-virtual-scroll="">
          <StickyListToolbar>
            <button type="button">工具</button>
          </StickyListToolbar>
          <div>列表</div>
        </div>
      )
    )
    const scroller = container.querySelector('[data-virtual-scroll]') as HTMLElement
    const toolbar = container.querySelector('.playlist-sticky-toolbar') as HTMLElement
    stubRect(scroller, 100, 500)
    stubInline(scroller, 'clientHeight', 500)
    stubInline(scroller, 'scrollTop', 40)
    stubRect(toolbar, 100, 64)
    const first = measureScrollOcclusion(scroller)
    expect(first.top).toBe(164)
    expect(first.height).toBe(64)
    stubRect(toolbar, 100, 92)
    expect(measureScrollOcclusion(scroller).height).toBe(92)
    stubInline(scroller, 'scrollTop', 0)
    stubRect(toolbar, 260, 92)
    expect(measureScrollOcclusion(scroller).height).toBe(0)
    style.remove()
  })
})

function LocateHarness() {
  const root = useRef<HTMLDivElement>(null)
  const locate = useLocateCurrentRow(root, false, 'current')
  return (
    <div data-virtual-scroll="" ref={root}>
      <StickyListToolbar>
        <button type="button" onClick={() => locate()}>
          定位
        </button>
      </StickyListToolbar>
      <div data-current-row="current">当前歌曲</div>
    </div>
  )
}

test('locate current row centers inside the space left by the current toolbar height', () => {
  const style = stickyStyle()
  const flush = queuedFrames()
  vi.stubGlobal('CSS', {escape: (value: string) => value})
  vi.stubGlobal('matchMedia', () => ({matches: true}))
  const {container} = render(<LocateHarness />)
  const scroller = container.querySelector('[data-virtual-scroll]') as HTMLElement
  const toolbar = container.querySelector('.playlist-sticky-toolbar') as HTMLElement
  const row = container.querySelector('[data-current-row="current"]') as HTMLElement
  stubRect(scroller, 100, 400)
  stubInline(scroller, 'clientHeight', 400)
  stubInline(scroller, 'scrollTop', 100)
  stubRect(toolbar, 100, 50)
  let rowTop = 300
  Object.defineProperty(row, 'getBoundingClientRect', {configurable: true, value: () => rect(rowTop, 40)})
  stubInline(row, 'offsetHeight', 40)
  stubInline(row, 'offsetWidth', 280)
  Object.defineProperty(row, 'getClientRects', {configurable: true, value: () => [{}]})

  fireEvent.click(screen.getByRole('button', {name: '定位'}))
  act(flush)
  expect(scroller.scrollTop).toBe(95)

  stubRect(toolbar, 100, 100)
  stubInline(scroller, 'scrollTop', 100)
  rowTop = 400
  fireEvent.click(screen.getByRole('button', {name: '定位'}))
  act(flush)
  expect(scroller.scrollTop).toBe(170)
  style.remove()
})

type TestModel = {component: string; props: Record<string, unknown>}
type TestRow = {children: number[]; actions: Record<string, string>}

function standardPage(models: Record<number, TestModel>, rows: Record<number, TestRow>, roots: number[], anchor = 0) {
  return {
    id: 'sticky-test',
    owner: {manifest: {id: 'test.ui'}, iconDocuments: {}},
    declaration: {id: 'sticky', title: '标准页样本', renderer: 'standard', registration: 'view'},
    memory: {input: new Map(), anchor},
    hasParent: false,
    visible: true,
    session: {artworkRequest: () => ({}), providerArtwork: () => ({})},
    inputKey: (node: number, label: string) => `${label}:${node}`,
    status: () => ({loading: false, error: false, route: 0}),
    event: async () => {},
    runtime: {
      tree: {
        roots,
        subscribe: () => () => {},
        row: (id: number) => rows[id],
        model: (id: number) => models[id]
      }
    }
  }
}

function standardTree(roots: number[], models: Record<number, TestModel>, children: Record<number, number[]>) {
  const rows = Object.fromEntries(Object.keys(models).map(id => [id, {children: children[Number(id)] ?? [], actions: {}}])) as Record<number, TestRow>
  return standardPage(models, rows, roots)
}

function interactivePage(config: {models: Record<number, TestModel>; rows: Record<number, TestRow>; roots: number[]; anchor?: number; title?: string; directory?: string}) {
  const listeners = new Map<number | 'commit', Set<() => void>>()
  const models = config.models
  const rows = config.rows
  const tree: {roots: number[]; subscribe: (key: number | 'commit', callback: () => void) => () => void; row: (id: number) => TestRow; model: (id: number) => TestModel} = {
    roots: config.roots,
    subscribe(key, callback) {
      const group = listeners.get(key) ?? new Set()
      group.add(callback)
      listeners.set(key, group)
      return () => {
        group.delete(callback)
        if (!group.size && listeners.get(key) === group) listeners.delete(key)
      }
    },
    row: id => rows[id],
    model: id => models[id]
  }
  let status = {loading: false, error: false, route: 0}
  const page = {
    id: 'sticky-interactive',
    owner: {manifest: {id: 'test.ui'}, iconDocuments: {}},
    declaration: {
      id: 'sticky',
      title: config.title ?? '标准页样本',
      renderer: 'standard',
      registration: 'view',
      ...(config.directory === undefined ? {} : {directory: config.directory, ranked: true})
    } as Record<string, unknown>,
    memory: {input: new Map<string, string>(), ...(config.anchor === undefined ? {} : {anchor: config.anchor})} as {input: Map<string, string>; anchor?: number},
    hasParent: false,
    visible: true,
    session: {artworkRequest: () => ({}), providerArtwork: () => ({})},
    inputKey: (node: number, label: string) => `${label}:${node}`,
    status: () => status,
    event: async () => {},
    runtime: {tree}
  }
  const notify = (key: number | 'commit') => {
    for (const callback of [...(listeners.get(key) ?? [])]) callback()
  }
  const replace = (next: {models: Record<number, TestModel>; rows: Record<number, TestRow>; roots: number[]}) => {
    for (const key of Object.keys(models)) delete models[Number(key)]
    for (const key of Object.keys(rows)) delete rows[Number(key)]
    Object.assign(models, next.models)
    Object.assign(rows, next.rows)
    tree.roots = next.roots
    notify(0)
    notify('commit')
  }
  const setRoute = (route: number, memory: {anchor?: number; input?: Map<string, string>}) => {
    status = {...status, route}
    page.memory = {input: memory.input ?? new Map<string, string>(), ...(memory.anchor === undefined ? {} : {anchor: memory.anchor})}
  }
  return {page, tree, models, rows, notify, replace, setRoute}
}

describe('standard page chrome and scroll root', () => {
  test('keeps both tab groups fixed when a chart adds subcategories while scrolled', () => {
    const tabs = (names: string[]) => ({component: 'Tabs', props: {items: names.map(label => ({label, id: label})), selected: names[0]}})
    const {page, rows, notify} = interactivePage({
      roots: [1],
      models: {1: {component: 'Stack', props: {direction: 'column'}}, 2: tabs(['其他', '歌手']), 3: {component: 'Text', props: {value: '歌曲行'}}, 4: tabs(['ACG', '原创', 'Billboard'])},
      rows: {1: {children: [2, 3], actions: {}}, 2: {children: [], actions: {}}, 3: {children: [], actions: {}}, 4: {children: [], actions: {}}}
    })
    const {container} = render(<StandardView page={page as never} />)
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    scroll.scrollTop = 240
    act(() => {
      rows[1].children = [2, 4, 3]
      notify('commit')
    })
    const header = container.querySelector('.standard-sticky-header') as HTMLElement
    expect(header.querySelectorAll('[role="group"]')).toHaveLength(2)
    expect(header.textContent).toContain('Billboard')
    expect(scroll.contains(header)).toBe(false)
    expect(scroll.textContent).toContain('歌曲行')
    expect((container.querySelector('[data-virtual-scroll]') as HTMLElement).scrollTop).toBe(240)
  })

  test('keeps a leading wrapper toolbar outside the scroll area and restores its scroll anchor', () => {
    const page = standardTree(
      [1],
      {
        1: {component: 'Stack', props: {direction: 'column'}},
        2: {
          component: 'Tabs',
          props: {
            items: [
              {id: 'all', label: '全部'},
              {id: 'other', label: '其他'}
            ],
            selected: 'all'
          }
        },
        3: {component: 'Text', props: {value: '歌曲行'}}
      },
      {1: [2, 3]}
    )
    page.memory.anchor = 240
    const {container} = render(<StandardView page={page as never} />)
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    const header = container.querySelector('.standard-sticky-header') as HTMLElement
    expect(header.dataset.stickyMode).toBe('persistent')
    expect(scroll.contains(header)).toBe(false)
    const tabs = header.querySelector('[role="group"]')
    expect(tabs).not.toBeNull()
    expect(tabs?.hasAttribute('data-material-role')).toBe(false)
    expect(tabs?.querySelector('[data-material-role]')).toBeNull()
    expect(scroll.contains(tabs)).toBe(false)
    expect(scroll.textContent).toContain('歌曲行')
    expect(scroll.scrollTop).toBe(240)
  })

  test('keeps the header inside the scroll root when a cover header scrolls above the toolbar', () => {
    const page = standardTree(
      [1, 3, 4],
      {
        1: {component: 'Stack', props: {direction: 'row'}},
        2: {component: 'Artwork', props: {shape: 'avatar', label: '封面'}},
        3: {component: 'Tabs', props: {items: [{id: 'one', label: '一'}], selected: 'one'}},
        4: {component: 'Text', props: {value: '内容'}},
        5: {component: 'Stack', props: {direction: 'column'}},
        6: {component: 'Text', props: {tone: 'primary', value: '专辑'}},
        7: {component: 'Text', props: {tone: 'secondary', value: '歌手'}}
      },
      {1: [2, 5], 5: [6, 7]}
    )
    const {container} = render(<StandardView page={page as never} />)
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    const header = container.querySelector('.standard-sticky-header') as HTMLElement
    expect(header.dataset.stickyMode).toBe('sticky')
    expect(scroll.contains(header)).toBe(true)
    expect(scroll.contains(header.querySelector('[role="group"]'))).toBe(true)
  })

  test('supports a nested column Stack whose leading tabs stay fixed above its scrolling body', () => {
    const page = standardTree(
      [1],
      {
        1: {component: 'Stack', props: {direction: 'column', gap: 'small'}},
        2: {component: 'Tabs', props: {items: [{id: 'one', label: '一'}], selected: 'one'}},
        3: {component: 'Text', props: {value: '榜单行'}}
      },
      {1: [2, 3]}
    )
    const {container} = render(<StandardView page={page as never} />)
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    const header = container.querySelector('.standard-sticky-header') as HTMLElement
    expect(header.dataset.stickyMode).toBe('persistent')
    expect(scroll.contains(header)).toBe(false)
    expect(scroll.textContent).toContain('榜单行')
  })

  test.each([
    [
      'stack-persistent',
      () =>
        interactivePage({
          roots: [1],
          models: {
            1: {component: 'Stack', props: {direction: 'column'}},
            2: {component: 'Tabs', props: {items: [{id: 'one', label: '一'}], selected: 'one'}},
            3: {component: 'TrackList', props: {snapshot: 'tree:list'}}
          },
          rows: {1: {children: [2, 3], actions: {}}, 2: {children: [], actions: {}}, 3: {children: [], actions: {}}},
          directory: 'dir:main'
        }),
      'persistent',
      false
    ],
    [
      'stack-sticky',
      () =>
        interactivePage({
          roots: [1],
          models: {
            1: {component: 'Stack', props: {direction: 'column'}},
            2: {component: 'Text', props: {value: '页头'}},
            3: {component: 'Tabs', props: {items: [{id: 'one', label: '一'}], selected: 'one'}},
            4: {component: 'TrackList', props: {snapshot: 'tree:list'}}
          },
          rows: {1: {children: [2, 3, 4], actions: {}}, 2: {children: [], actions: {}}, 3: {children: [], actions: {}}, 4: {children: [], actions: {}}},
          directory: 'dir:main'
        }),
      'sticky',
      true
    ],
    [
      'persistent',
      () =>
        interactivePage({
          roots: [1, 2],
          models: {
            1: {component: 'Tabs', props: {items: [{id: 'one', label: '一'}], selected: 'one'}},
            2: {component: 'TrackList', props: {snapshot: 'tree:list'}}
          },
          rows: {1: {children: [], actions: {}}, 2: {children: [], actions: {}}},
          directory: 'dir:main'
        }),
      'persistent',
      false
    ],
    [
      'sticky',
      () =>
        interactivePage({
          roots: [1, 2, 3],
          models: {
            1: {component: 'Text', props: {value: '页头'}},
            2: {component: 'Tabs', props: {items: [{id: 'one', label: '一'}], selected: 'one'}},
            3: {component: 'TrackList', props: {snapshot: 'tree:list'}}
          },
          rows: {1: {children: [], actions: {}}, 2: {children: [], actions: {}}, 3: {children: [], actions: {}}},
          directory: 'dir:main'
        }),
      'sticky',
      true
    ],
    [
      'plain',
      () =>
        interactivePage({
          roots: [1],
          models: {1: {component: 'TrackList', props: {snapshot: 'tree:list'}}},
          rows: {1: {children: [], actions: {}}},
          directory: 'dir:main'
        }),
      undefined,
      undefined
    ]
  ])('renders declaration directory once in the real scroll root for %s', (_name, build, headerMode, headerInsideScroll) => {
    const {page} = build()
    const {container} = render(<StandardView page={page as never} />)
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    const lists = [...scroll.querySelectorAll('[data-content-list]')]
    expect(lists.map(list => list.getAttribute('data-content-list'))).toEqual(['dir:main', 'tree:list'])
    expect(scroll.querySelectorAll('[data-content-list="dir:main"]').length).toBe(1)
    const header = container.querySelector('.standard-sticky-header')
    if (headerMode === undefined) expect(header).toBeNull()
    else {
      expect(header?.getAttribute('data-sticky-mode')).toBe(headerMode)
      expect(scroll.contains(header)).toBe(headerInsideScroll)
    }
  })

  test('keeps a row Stack whose controls are not Tabs or Input in scroll content instead of splitting it into a toolbar', () => {
    const page = standardTree(
      [1, 2, 5],
      {
        1: {component: 'Text', props: {value: '今日推荐'}},
        2: {component: 'Stack', props: {direction: 'row', gap: 'small'}},
        3: {component: 'Button', props: {label: '刷新'}},
        4: {component: 'Button', props: {label: '管理'}},
        5: {component: 'TrackList', props: {snapshot: 'daily:list'}}
      },
      {2: [3, 4], 3: [], 4: [], 5: []}
    )
    const {container} = render(<StandardView page={page as never} />)
    expect(container.querySelector('.standard-sticky-header')).toBeNull()
    expect(container.querySelector('[data-chrome-mode="persistent"]')).toBeNull()
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    expect(within(scroll).getByRole('button', {name: '刷新'})).toBeTruthy()
    expect(within(scroll).getByRole('button', {name: '管理'})).toBeTruthy()
  })

  test.each([
    ['cover', 'cover'],
    ['default', undefined]
  ])('keeps a %s artwork header in scroll content above a sticky toolbar', (_name, shape) => {
    const page = standardTree(
      [1],
      {
        1: {component: 'Stack', props: {direction: 'column'}},
        2: {component: 'Stack', props: {direction: 'row'}},
        3: {component: 'Artwork', props: {artwork: 'cover', label: '封面', ...(shape === undefined ? {} : {shape})}},
        4: {component: 'Stack', props: {direction: 'column'}},
        5: {component: 'Text', props: {tone: 'primary', value: '专辑'}},
        6: {component: 'Text', props: {tone: 'secondary', value: '歌手'}},
        7: {component: 'Tabs', props: {items: [{id: 'one', label: '一'}], selected: 'one'}},
        8: {component: 'TrackList', props: {snapshot: 'tree:list'}}
      },
      {1: [2, 7, 8], 2: [3, 4], 4: [5, 6]}
    )
    const {container} = render(<StandardView page={page as never} />)
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    const header = container.querySelector('.standard-sticky-header') as HTMLElement
    expect(header.dataset.stickyMode).toBe('sticky')
    expect(header.textContent).not.toContain('专辑')
    expect(header.textContent).toContain('一')
    expect(scroll.contains(header)).toBe(true)
    expect(scroll.contains(screen.getByText('专辑'))).toBe(true)
    expect(header.contains(screen.getByText('专辑'))).toBe(false)
  })

  test('keeps artwork rows and labeled action rows after the toolbar in the scrolling body', () => {
    const page = standardTree(
      [1],
      {
        1: {component: 'Stack', props: {direction: 'column'}},
        2: {component: 'Tabs', props: {items: [{id: 'one', label: '一'}], selected: 'one'}},
        3: {component: 'Stack', props: {direction: 'row'}},
        4: {component: 'Artwork', props: {artwork: 'cover', label: '封面', shape: 'cover'}},
        5: {component: 'Stack', props: {direction: 'column'}},
        6: {component: 'Text', props: {tone: 'primary', value: '专辑'}},
        7: {component: 'Text', props: {tone: 'secondary', value: '歌手'}},
        8: {component: 'Stack', props: {direction: 'row'}},
        9: {component: 'Text', props: {value: '排序'}},
        10: {component: 'Button', props: {label: '更改'}},
        11: {component: 'TrackList', props: {snapshot: 'tree:list'}}
      },
      {1: [2, 3, 8, 11], 3: [4, 5], 5: [6, 7], 8: [9, 10]}
    )
    const {container} = render(<StandardView page={page as never} />)
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    const header = container.querySelector('.standard-sticky-header') as HTMLElement
    expect(header.dataset.stickyMode).toBe('persistent')
    expect(header.textContent).toContain('一')
    expect(header.textContent).not.toContain('专辑')
    expect(header.textContent).not.toContain('更改')
    expect(scroll.contains(header)).toBe(false)
    expect(within(scroll).getByText('专辑')).toBeTruthy()
    expect(within(scroll).getByRole('button', {name: '更改'})).toBeTruthy()
    expect(within(header).queryByRole('button', {name: '更改'})).toBeNull()
  })
})

describe('standard page scroll root accessibility and anchor tracking', () => {
  test('names the real scroll root, reuses stage-scroll semantics and follows title changes', () => {
    const harness = interactivePage({
      roots: [1],
      models: {1: {component: 'Text', props: {value: '内容'}}},
      rows: {1: {children: [], actions: {}}},
      title: '当前标题'
    })
    const {page} = harness
    const {container, rerender} = render(<StandardView page={page as never} />)
    const outer = container.firstElementChild as HTMLElement
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    expect(outer.classList.contains('stage-scroll')).toBe(true)
    expect(scroll.classList.contains('stage-scroll')).toBe(true)
    expect(scroll.getAttribute('aria-label')).toBe('当前标题')
    page.declaration.title = '更新标题'
    rerender(<StandardView page={page as never} />)
    expect((container.querySelector('[data-virtual-scroll]') as HTMLElement).getAttribute('aria-label')).toBe('更新标题')
    act(() => {
      page.declaration.title = '通知标题'
      harness.notify('commit')
    })
    expect((container.querySelector('[data-virtual-scroll]') as HTMLElement).getAttribute('aria-label')).toBe('通知标题')
  })

  test('restores the anchor on a new scroll host when the shell structure replaces it', async () => {
    const harness = interactivePage({
      roots: [1],
      models: {
        1: {component: 'Stack', props: {direction: 'column'}},
        2: {component: 'Tabs', props: {items: [{id: 'one', label: '一'}], selected: 'one'}},
        3: {component: 'Text', props: {value: '内容'}}
      },
      rows: {1: {children: [2, 3], actions: {}}, 2: {children: [], actions: {}}, 3: {children: [], actions: {}}},
      anchor: 120
    })
    const {container} = render(<StandardView page={harness.page as never} />)
    const oldScroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    expect(oldScroll.scrollTop).toBe(120)
    await Promise.resolve()
    oldScroll.scrollTop = 260
    fireEvent.scroll(oldScroll)
    expect(harness.page.memory.anchor).toBe(260)
    act(() => {
      harness.replace({
        models: {1: {component: 'Text', props: {value: '普通内容'}}},
        rows: {1: {children: [], actions: {}}},
        roots: [1]
      })
    })
    const newScroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    expect(newScroll).not.toBe(oldScroll)
    expect(newScroll.scrollTop).toBe(260)
    await Promise.resolve()
    newScroll.scrollTop = 80
    fireEvent.scroll(newScroll)
    expect(harness.page.memory.anchor).toBe(80)
  })

  test('restores the route anchor after navigation and keeps the listener on the route memory', async () => {
    const harness = interactivePage({
      roots: [1],
      models: {1: {component: 'Text', props: {value: '内容'}}},
      rows: {1: {children: [], actions: {}}},
      anchor: 40
    })
    const {container, rerender} = render(<StandardView page={harness.page as never} />)
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    expect(scroll.scrollTop).toBe(40)
    const previousMemory = harness.page.memory
    act(() => {
      harness.setRoute(1, {anchor: 320, input: new Map()})
    })
    rerender(<StandardView page={harness.page as never} />)
    expect(scroll.scrollTop).toBe(320)
    await Promise.resolve()
    scroll.scrollTop = 200
    fireEvent.scroll(scroll)
    expect(harness.page.memory.anchor).toBe(200)
    expect(previousMemory.anchor).toBe(40)
  })

  test('restores the remembered position when the page becomes active again', () => {
    const harness = interactivePage({
      roots: [1],
      models: {1: {component: 'Text', props: {value: '内容'}}},
      rows: {1: {children: [], actions: {}}}
    })
    const {container, rerender} = render(<StandardView page={harness.page as never} />)
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    scroll.scrollTop = 150
    fireEvent.scroll(scroll)
    expect(harness.page.memory.anchor).toBe(150)
    rerender(<StandardView page={harness.page as never} active={false} />)
    scroll.scrollTop = 0
    fireEvent.scroll(scroll)
    expect(harness.page.memory.anchor).toBe(150)
    rerender(<StandardView page={harness.page as never} active />)
    expect(scroll.scrollTop).toBe(150)
  })

  test('keeps outer page focus handling when the persistent toolbar moves an autofocus input outside the scroll root', () => {
    const {page} = interactivePage({
      roots: [1],
      models: {
        1: {component: 'Stack', props: {direction: 'column'}},
        2: {component: 'Input', props: {label: '搜索', value: '', autofocus: true}},
        3: {component: 'Tabs', props: {items: [{id: 'one', label: '一'}], selected: 'one'}},
        4: {component: 'Text', props: {value: '内容'}}
      },
      rows: {1: {children: [2, 3, 4], actions: {}}, 2: {children: [], actions: {}}, 3: {children: [], actions: {}}, 4: {children: [], actions: {}}}
    })
    const {container} = render(<StandardView page={page as never} />)
    const scroll = container.querySelector('[data-virtual-scroll]') as HTMLElement
    const header = container.querySelector('.standard-sticky-header') as HTMLElement
    const input = screen.getByRole('textbox', {name: '搜索'})
    expect(scroll.contains(header)).toBe(false)
    expect(scroll.contains(input)).toBe(false)
    expect(document.activeElement).toBe(input)
  })
})

describe('sticky material contracts', () => {
  const geometry = new Set([
    'position',
    'top',
    'right',
    'bottom',
    'left',
    'inset',
    'margin',
    'margin-top',
    'margin-right',
    'margin-bottom',
    'margin-left',
    'padding',
    'padding-top',
    'padding-right',
    'padding-bottom',
    'padding-left',
    'width',
    'min-width',
    'max-width',
    'height',
    'min-height',
    'max-height',
    'display',
    'flex',
    'flex-basis',
    'align-items',
    'border-radius'
  ])

  function ruleValues(source: string, selector: string) {
    const values: Record<string, string> = {}
    postcss.parse(source).walkRules(rule => {
      if (
        !rule.selector
          .split(',')
          .map(part => part.trim())
          .includes(selector)
      )
        return
      rule.walkDecls(declaration => {
        values[declaration.prop] = declaration.value
      })
    })
    return values
  }

  function stickyGeometry(source: string, classes: string[]) {
    const found: string[] = []
    postcss.parse(source).walkRules(rule => {
      const positive = rule.selector
        .split(',')
        .map(part => part.trim())
        .filter(part => !part.includes(':not(') && classes.some(name => part.includes('.' + name)))
      if (!positive.length) return
      rule.walkDecls(declaration => {
        if (geometry.has(declaration.prop)) found.push(`${declaration.prop}: ${declaration.value}`)
      })
    })
    return found
  }

  test('sticky geometry belongs to layout while material roles and paint keep readable fallbacks', () => {
    const roles = readFileSync('src/styles/material-roles.css', 'utf8')
    expect(roles).toContain(':not(.playlist-sticky-toolbar):not(.downloads-toolbar):not(.standard-sticky-header):not(.track-selection-toolbar)')
    const stickyClasses = ['playlist-sticky-toolbar', 'downloads-toolbar', 'standard-sticky-header', 'track-selection-toolbar']
    for (const part of postcss.parse(roles).nodes) {
      if (part.type !== 'atrule') continue
      part.walkRules(rule => {
        const positive = rule.selector
          .split(',')
          .map(value => value.trim())
          .filter(value => !value.includes(':not(') && !value.includes('::before') && stickyClasses.some(name => value.includes('.' + name)))
        if (!positive.length) return
        rule.walkDecls(declaration => {
          expect(geometry.has(declaration.prop), `material-roles.css ${rule.selector} sets ${declaration.prop}`).toBe(false)
        })
      })
    }

    const material = readFileSync('src/styles/theme-material.css', 'utf8')
    expect(stickyGeometry(material, ['playlist-sticky-toolbar', 'standard-sticky-header'])).toEqual([])
    expect(material).not.toContain('var(--playlist-toolbar-top, 0px) + 6px')
    expect(material).not.toContain('top: calc(var(--playlist-toolbar-top')
    expect(material).not.toContain('--playlist-toolbar-background: transparent')
    expect(material).toContain('.playlist-sticky-toolbar[data-stuck="true"]')
    expect(ruleValues(material, ':root[data-theme-material~="chrome"] .standard-sticky-header[data-sticky-mode="persistent"]').background).toBe('var(--material-chrome)')
    expect(material).not.toContain('.standard-sticky-header[data-sticky-mode="persistent"]::after')
    expect(material).toContain('@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))')
    expect(material).toContain('background: var(--panel)')
    expect(material).toContain('-webkit-backdrop-filter: var(--bm-overlay-filter')

    const toolbar = readFileSync('src/styles/list-toolbar.css', 'utf8')
    expect(toolbar).not.toMatch(/(^|\})\s*\.downloads-toolbar\s*\{[^}]*position:sticky/)
    const stickyToolbar = ruleValues(toolbar, '.playlist-sticky-toolbar')
    expect(stickyToolbar.position).toBe('sticky')
    expect(stickyToolbar.top).toBe('calc(var(--playlist-toolbar-top,0px) - var(--list-scroll-inset,0px))')
    expect(stickyToolbar.margin).toBe('0 -6px 10px')
    expect(stickyToolbar.padding).toBe('6px')
    expect(stickyToolbar['border-radius']).toBe('var(--playlist-toolbar-radius)')
    expect(stickyToolbar.background).toBe('transparent')
    expect(ruleValues(toolbar, '.playlist-sticky-toolbar::after').background).toBe('var(--playlist-toolbar-background,var(--base))')
    const downloads = ruleValues(toolbar, '.playlist-sticky-toolbar.downloads-toolbar')
    expect(downloads.display).toBe('flex')
    expect(downloads.height).toBe('auto')
    expect(downloads['min-height']).toBe('44px')
    expect(downloads.padding).toBe('6px')
    expect(ruleValues(toolbar, '.swipe-pages .playlist-sticky-toolbar')['margin-left']).toBe('0')
    const toolbarChild = ruleValues(toolbar, '.playlist-sticky-toolbar .library-list-toolbar')
    expect(toolbarChild['margin-top']).toBe('0')
    expect(toolbarChild['margin-bottom']).toBe('0')

    const standard = readFileSync('src/features/plugins/standard.module.css', 'utf8')
    expect(stickyGeometry(standard, ['stickyHeader', 'persistentHeader'])).not.toEqual([])
    const stickyHeader = ruleValues(standard, '.stickyHeader')
    expect(stickyHeader.position).toBe('sticky')
    expect(stickyHeader.top).toBe('calc(var(--playlist-toolbar-top, 0px) - var(--list-scroll-inset, 0px))')
    expect(stickyHeader.margin).toBe('0 -6px 8px')
    expect(stickyHeader.padding).toBe('6px')
    expect(stickyHeader['border-radius']).toBe('var(--playlist-toolbar-radius)')
    expect(stickyHeader.background).toBe('transparent')
    expect(ruleValues(standard, '.stickyHeader::after').background).toBe('var(--playlist-toolbar-background, var(--base))')
    const afterHeader = ruleValues(standard, '.stickyHeader[data-after-header]')
    expect(afterHeader['margin-top']).toBe('6px')
    expect(afterHeader['padding-top']).toBe('0')
    expect(ruleValues(standard, '.stickyHeader[data-nested]')['margin-left']).toBe('0')
    expect(ruleValues(standard, '.stickyHeader > .tabs').padding).toBe('2px 0')
    const persistent = ruleValues(standard, '.persistentHeader')
    expect(persistent.padding).toBe('10px 16px 6px')
    expect(persistent.background).toBe('transparent')
    const materialModule: Rule[] = []
    postcss.parse(standard).walkRules(rule => {
      if (rule.selector.includes('[data-theme-material') && (rule.selector.includes('.stickyHeader') || rule.selector.includes('.persistentHeader'))) materialModule.push(rule)
    })
    for (const rule of materialModule) {
      rule.walkDecls((declaration: Declaration) => {
        expect(geometry.has(declaration.prop), `standard.module.css ${rule.selector} sets ${declaration.prop}`).toBe(false)
      })
    }
  })
})
