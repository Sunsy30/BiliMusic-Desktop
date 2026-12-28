// @vitest-environment jsdom
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react'
import {afterEach, test, vi} from 'vitest'
import {dispatchBack, installOverlayBack} from '../src/shared/overlayStack'

vi.mock('../src/features/plugins/standardPages', () => ({useStandardPages: () => [], isDetailHeader: () => false}))
vi.mock('../src/features/plugins/ContentList', () => ({ContentList: () => null}))
vi.mock('../src/features/plugins/StandardDialog', () => ({StandardDialog: () => null}))
vi.mock('../src/shared/ListBackToTop', () => ({ListBackToTop: () => null}))
vi.mock('../src/shared/ListSkeleton', () => ({ListSkeleton: () => null}))
vi.mock('../src/shared/Artwork', () => ({Artwork: () => null}))
vi.mock('../src/shared/useStickyState', () => ({useStickyState: () => false}))
vi.mock('../src/shared/icons', () => ({
  ResourceIcon: ({icon, size}: {icon: {kind: string; id: string}; size?: number}) => <span data-resource-icon={`${icon.kind}:${icon.id}`} data-icon-size={size === undefined ? '' : String(size)} />,
  MoreHorizontal: () => <span data-more-horizontal="" />,
  X: () => <span data-close-icon="" />
}))

const {StandardView} = await import('../src/features/plugins/StandardView')
type ViewPage = Parameters<typeof StandardView>[0]['page']
type Model = {component: string; props: Record<string, unknown>}
type Row = {children: number[]; actions: Record<string, string>}

let compactLayout = false
const mediaMatches = (query: string) => (query.includes('max-width: 960px') ? compactLayout : query.includes('prefers-reduced-motion: reduce'))
window.matchMedia = ((query: string) => ({
  media: query,
  get matches() {
    return mediaMatches(query)
  },
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false
})) as unknown as typeof window.matchMedia
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver
installOverlayBack()

afterEach(() => {
  cleanup()
  compactLayout = false
})

function makePage(models: Record<number, Model>, rows: Record<number, Row>, roots = [1]) {
  const events: unknown[][] = []
  let snapshot: {busy: boolean} = {busy: false}
  const listeners = new Set<() => void>()
  const page = {
    id: 1,
    owner: {manifest: {id: 'test.ui'}},
    declaration: {id: 'controls', title: '控件', renderer: 'standard', registration: 'view'},
    memory: {},
    status: () => ({loading: false, error: false, route: 1, exited: false}),
    event: async (...args: unknown[]) => {
      events.push(args)
    },
    subscribeAction: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getActionSnapshot: () => snapshot,
    runtime: {tree: {roots, subscribe: () => () => {}, row: (id: number) => rows[id], model: (id: number) => models[id]}}
  }
  const setBusy = (busy: boolean) => {
    snapshot = {busy}
    for (const listener of [...listeners]) listener()
  }
  return {page: page as unknown as ViewPage, events, setBusy}
}

function menuModels(trigger?: Record<string, unknown>, extra: Record<number, {component: string; props: Record<string, unknown>}> = {}) {
  const models: Record<number, Model> = {
    1: {component: 'Stack', props: {direction: 'column'}},
    2: {
      component: 'Menu',
      props: {
        label: '播放选项',
        title: '播放选项',
        description: '选择播放方式',
        ...(trigger ? {trigger} : {}),
        items: [
          {id: 'play', label: '立即播放', icon: {kind: 'host', id: 'play'}, description: '加入当前队列并播放', tone: 'default', checked: true},
          {id: 'next', label: '下一首播放', description: '稍后播放', tone: 'danger', checked: false},
          {id: 'disabled', label: '禁用项', disabled: true},
          {id: 'plain', label: '普通项'}
        ]
      }
    },
    ...extra
  }
  const rows: Record<number, Row> = {
    1: {children: [2, ...Object.keys(extra).map(Number)], actions: {}},
    2: {children: [], actions: {}}
  }
  for (const id of Object.keys(extra)) rows[Number(id)] = {children: [], actions: {}}
  return {models, rows}
}

function renderMenu(trigger?: Record<string, unknown>) {
  const {models, rows} = menuModels(trigger)
  const fixture = makePage(models, rows)
  const view = render(<StandardView page={fixture.page} />)
  return {...fixture, view}
}

async function openMenu(trigger: HTMLElement) {
  fireEvent.click(trigger)
  const menu = await screen.findByRole('menu', {name: '播放选项'})
  return menu
}

test('desktop Menu anchors the shared ActionMenu, links heading and item descriptions, and exposes checked and danger items', async () => {
  const {events} = renderMenu({icon: {kind: 'host', id: 'more-horizontal'}, label: '选项'})
  const trigger = screen.getByRole('button', {name: '播放选项'})
  assert.match(trigger.className, /\bstandard-menu-trigger\b/)
  assert.equal(trigger.getAttribute('data-focus'), 'standard-2')
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  assert.equal(trigger.getAttribute('data-icon-only'), null)
  assert.equal(trigger.textContent, '选项')
  assert.equal(trigger.querySelector('[data-resource-icon="host:more-horizontal"]')?.getAttribute('data-icon-size'), '18')

  const menu = await openMenu(trigger)
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  assert.equal(menu.closest('.action-menu-portal') !== null, true)
  assert.match(menu.className, /\baction-menu-panel\b/)
  assert.equal(menu.className.includes('action-menu-sheet'), false)
  assert.equal(menu.getAttribute('aria-labelledby') !== null, true)
  assert.equal(document.getElementById(menu.getAttribute('aria-labelledby')!)?.textContent, '播放选项')
  assert.equal(document.getElementById(menu.getAttribute('aria-describedby')!)?.textContent, '选择播放方式')
  assert.equal(within(menu).getByText('播放选项').className, 'action-menu-title')

  const play = within(menu).getByRole('menuitemcheckbox', {name: '立即播放'})
  const next = within(menu).getByRole('menuitemcheckbox', {name: '下一首播放'})
  const disabled = within(menu).getByRole('menuitem', {name: '禁用项'}) as HTMLButtonElement
  const plain = within(menu).getByRole('menuitem', {name: '普通项'})
  assert.equal(play.getAttribute('aria-checked'), 'true')
  assert.equal(next.getAttribute('aria-checked'), 'false')
  assert.equal(play.getAttribute('data-focus'), 'standard-2-play')
  assert.equal(play.getAttribute('data-tone'), 'default')
  assert.equal(next.getAttribute('data-tone'), 'danger')
  assert.match(next.className, /\baction-menu-item-danger\b/)
  assert.equal(document.getElementById(play.getAttribute('aria-describedby')!)?.textContent, '加入当前队列并播放')
  assert.equal(document.getElementById(next.getAttribute('aria-describedby')!)?.textContent, '稍后播放')
  assert.equal(play.querySelector('.action-menu-item-icon [data-resource-icon="host:play"]') !== null, true)
  assert.equal(play.querySelector('.action-menu-item-check [data-resource-icon="host:check"]')?.getAttribute('data-icon-size'), '16')
  assert.equal(play.querySelector('.action-menu-item-check')?.getAttribute('aria-hidden'), 'true')
  assert.equal(next.querySelector('.action-menu-item-check') === null, true)
  assert.equal(disabled.disabled, true)
  assert.equal(plain.getAttribute('aria-describedby'), null)
  assert.equal(plain.getAttribute('data-tone'), null)
  await waitFor(() => assert.ok(document.activeElement === play))

  fireEvent.keyDown(document.activeElement!, {key: 'ArrowDown'})
  assert.ok(document.activeElement === next)
  fireEvent.keyDown(document.activeElement!, {key: 'ArrowDown'})
  assert.ok(document.activeElement === plain)
  fireEvent.keyDown(document.activeElement!, {key: 'ArrowDown'})
  assert.ok(document.activeElement === play)
  fireEvent.keyDown(document.activeElement!, {key: 'ArrowUp'})
  assert.ok(document.activeElement === plain)
  fireEvent.keyDown(document.activeElement!, {key: 'Home'})
  assert.ok(document.activeElement === play)
  fireEvent.keyDown(document.activeElement!, {key: 'End'})
  assert.ok(document.activeElement === plain)

  fireEvent.click(disabled)
  assert.equal(events.length, 0)
  fireEvent.click(next)
  assert.deepEqual(events, [[2, 'select', 'next']])
  await waitFor(() => assert.ok(screen.queryByRole('menu') === null))
  await waitFor(() => assert.ok(document.activeElement === trigger))

  const reopened = await openMenu(trigger)
  await waitFor(() => assert.ok(document.activeElement === within(reopened).getByRole('menuitemcheckbox', {name: '立即播放'})))
  act(() => {
    assert.equal(dispatchBack(), true)
  })
  await waitFor(() => assert.ok(screen.queryByRole('menu') === null))
})

test('compact Menu uses the ActionMenu sheet with heading, description, cancel dismissal and enabled-only keyboard navigation', async () => {
  compactLayout = true
  renderMenu({icon: {kind: 'host', id: 'more-horizontal'}, label: '选项'})
  const trigger = screen.getByRole('button', {name: '播放选项'})
  trigger.focus()
  const menu = await openMenu(trigger)
  assert.match(menu.className, /\baction-menu-sheet\b/)
  assert.equal(menu.closest('.action-menu-portal')?.getAttribute('data-sheet-open'), 'true')
  assert.equal(menu.getAttribute('aria-labelledby') !== null, true)
  assert.equal(document.getElementById(menu.getAttribute('aria-labelledby')!)?.textContent, '播放选项')
  assert.equal(document.getElementById(menu.getAttribute('aria-describedby')!)?.className, 'action-menu-description action-menu-sheet-description')
  assert.equal(document.getElementById(menu.getAttribute('aria-describedby')!)?.textContent, '选择播放方式')
  const cancel = within(menu).getByRole('button', {name: '取消'})
  assert.equal(cancel.hasAttribute('data-menu-dismiss'), true)
  const play = within(menu).getByRole('menuitemcheckbox', {name: '立即播放'})
  const disabled = within(menu).getByRole('menuitem', {name: '禁用项'}) as HTMLButtonElement
  const plain = within(menu).getByRole('menuitem', {name: '普通项'})
  assert.equal(disabled.disabled, true)
  await waitFor(() => assert.ok(document.activeElement === play))

  fireEvent.keyDown(document.activeElement!, {key: 'End'})
  assert.ok(document.activeElement === plain)
  fireEvent.keyDown(document.activeElement!, {key: 'ArrowDown'})
  assert.ok(document.activeElement === play)
  fireEvent.keyDown(document.activeElement!, {key: 'ArrowUp'})
  assert.ok(document.activeElement === plain)
  fireEvent.keyDown(document.activeElement!, {key: 'Home'})
  assert.ok(document.activeElement === play)

  fireEvent.click(cancel)
  await waitFor(() => assert.ok(screen.queryByRole('menu') === null))
  await waitFor(() => assert.ok(document.activeElement === trigger))
})

test('Menu trigger variants keep default icons, visible labels and icon-only accessibility', () => {
  const models: Record<number, Model> = {
    1: {component: 'Stack', props: {direction: 'row'}},
    2: {component: 'Menu', props: {label: '仅图标菜单', trigger: {icon: {kind: 'host', id: 'settings'}, label: '设置', iconOnly: true}, items: [{id: 'a', label: '操作'}]}},
    3: {component: 'Menu', props: {label: '旧菜单', items: [{id: 'a', label: '操作'}]}},
    4: {component: 'Menu', props: {label: '文字菜单', trigger: {label: '筛选'}, items: [{id: 'a', label: '操作'}]}}
  }
  const rows: Record<number, Row> = {
    1: {children: [2, 3, 4], actions: {}},
    2: {children: [], actions: {}},
    3: {children: [], actions: {}},
    4: {children: [], actions: {}}
  }
  const {page} = makePage(models, rows)
  render(<StandardView page={page} />)
  const iconOnly = screen.getByRole('button', {name: '仅图标菜单'})
  assert.equal(iconOnly.getAttribute('data-icon-only'), 'true')
  assert.equal(iconOnly.textContent, '')
  assert.equal(iconOnly.querySelector('[data-resource-icon="host:settings"]')?.getAttribute('data-icon-size'), '18')
  const legacy = screen.getByRole('button', {name: '旧菜单'})
  assert.equal(legacy.getAttribute('data-icon-only'), 'true')
  assert.equal(legacy.querySelector('[data-more-horizontal]') !== null, true)
  assert.equal(legacy.querySelector('[data-resource-icon]') === null, true)
  const text = screen.getByRole('button', {name: '文字菜单'})
  assert.equal(text.getAttribute('data-icon-only'), null)
  assert.equal(text.textContent, '筛选')
  assert.equal(text.querySelector('[data-more-horizontal]') === null, true)
})

test('standard Menu lock feedback uses local classes through Portal in desktop and compact sheet modes', async () => {
  const standard = readFileSync(resolve(process.cwd(), 'src/features/plugins/standard.module.css'), 'utf8')
  assert.match(standard, /\.menuTrigger\[aria-disabled='true'\],\s*\.menuItem\[data-action-locked\]\s*\{[^}]*opacity:\s*0\.55;[^}]*cursor:\s*default;/)
  assert.equal(standard.includes(':global(.action-menu'), false, 'standard menu lock styles must not escape the standard page surface')

  for (const compact of [false, true]) {
    compactLayout = compact
    const {models, rows} = menuModels({icon: {kind: 'host', id: 'more-horizontal'}, label: '选项'})
    const fixture = makePage(models, rows)
    render(<StandardView page={fixture.page} />)
    const trigger = screen.getByRole('button', {name: '播放选项'})
    const triggerClass = trigger.className
    assert.match(triggerClass, /\bstandard-menu-trigger\b/)
    const menu = await openMenu(trigger)
    assert.equal(menu.closest('.action-menu-portal') !== null, true, 'portal overlay keeps standard lock classes')
    const play = within(menu).getByRole('menuitemcheckbox', {name: '立即播放'})
    assert.match(play.className, /\baction-menu-item\b/)
    const playClass = play.className
    assert.notEqual(playClass, 'action-menu-item')
    if (compact) assert.match(menu.className, /\baction-menu-sheet\b/)
    act(() => {
      fixture.setBusy(true)
    })
    await waitFor(() => assert.equal(trigger.getAttribute('aria-disabled'), 'true'))
    assert.equal(trigger.getAttribute('data-action-locked'), 'true')
    assert.equal(trigger.className, triggerClass)
    assert.equal(play.getAttribute('aria-disabled'), 'true')
    assert.equal(play.getAttribute('data-action-locked'), 'true')
    assert.equal(play.className, playClass)
    fireEvent.click(play)
    assert.equal(fixture.events.length, 0, 'locked menu item ignores activation')
    cleanup()
  }
})

test('control and menu styles keep 44px touch targets, semantic theme variables and reduced motion', () => {
  const standard = readFileSync(resolve(process.cwd(), 'src/features/plugins/standard.module.css'), 'utf8')
  const collections = readFileSync(resolve(process.cwd(), 'src/styles/collections.css'), 'utf8')
  assert.match(standard, /\.button\.button\s*\{[^}]*min-height:\s*var\(--control-touch, 44px\)/)
  assert.match(standard, /\.iconButton\.iconButton\s*\{[^}]*width:\s*var\(--control-touch, 44px\)[^}]*min-height:\s*var\(--control-touch, 44px\)/)
  assert.match(standard, /\.pressable\s*\{[^}]*min-height:\s*var\(--control-touch, 44px\)/)
  assert.match(standard, /\.pressable\[data-disabled\]\s*\{[^}]*opacity:/)
  assert.match(standard, /\.pressable\[data-current\]\s*\{[^}]*var\(--playing-row-surface, var\(--panel-raised\)\)[^}]*var\(--cyan\)/)
  assert.match(standard, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.spinner\s*\{[^}]*animation:\s*none/)
  assert.match(collections, /\.action-menu-trigger\.standard-menu-trigger\s*\{[^}]*min-height:\s*var\(--control-touch, 44px\)/)
  assert.match(collections, /\.action-menu-trigger\.standard-menu-trigger\[data-icon-only\]\s*\{[^}]*width:\s*var\(--control-touch, 44px\)/)
  assert.match(collections, /\.action-menu-panel > button\.action-menu-item,\s*\.touch-sheet-body > button\.action-menu-item\s*\{[^}]*min-height:\s*var\(--control-touch, 44px\)/)
  assert.match(collections, /\.action-menu-item\[data-tone='danger'\]\s*\{[^}]*color:\s*var\(--danger, var\(--coral\)\)/)
  assert.match(collections, /\.action-menu-intro\s*\{[^}]*\}/)
  assert.match(collections, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.action-menu-item,[\s\S]*?transition:\s*none/)
  const standardAdded = standard.slice(standard.lastIndexOf('.button {'))
  const collectionsAdded = collections.slice(collections.indexOf('/* Standard Menu controls reuse'))
  for (const raw of ['#fff', '#ffffff', 'white', 'black']) {
    const strip = (value: string) => value.toLowerCase().replaceAll('white-space', '')
    assert.equal(strip(standardAdded).includes(raw), false, raw)
    assert.equal(strip(collectionsAdded).includes(raw), false, raw)
  }
})
