// @vitest-environment jsdom
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {createElement} from 'react'
import {act, cleanup, fireEvent, render, within} from '@testing-library/react'
import {afterEach, test, vi} from 'vitest'

vi.mock('../src/features/plugins/standardPages', () => ({useStandardPages: () => [], isDetailHeader: () => false}))
vi.mock('../src/features/plugins/ContentList', () => ({ContentList: () => null}))
vi.mock('../src/features/plugins/StandardDialog', () => ({StandardDialog: () => null}))
vi.mock('../src/shared/ListBackToTop', () => ({ListBackToTop: () => null}))
vi.mock('../src/shared/ListSkeleton', () => ({ListSkeleton: () => null}))
vi.mock('../src/shared/Artwork', () => ({Artwork: () => null}))
vi.mock('../src/shared/useStickyState', () => ({useStickyState: () => false}))
vi.mock('../src/shared/icons', () => ({
  ResourceIcon: () => null,
  MoreHorizontal: () => null,
  X: () => null
}))

window.matchMedia = ((query: string) => ({
  media: query,
  matches: false,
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

const {StandardView} = await import('../src/features/plugins/StandardView')
type ViewPage = Parameters<typeof StandardView>[0]['page']
type Model = {component: string; props: Record<string, unknown>}
type Row = {children: number[]; actions: Record<string, boolean>}
type PageConfig = {
  models?: Record<number, Model>
  rows?: Record<number, Row>
  roots?: number[]
  props?: Record<string, unknown>
  actions?: Record<string, boolean>
  pageId?: string
}

afterEach(cleanup)

function makePage(config: PageConfig = {}) {
  const models: Record<number, Model> = config.models ?? {
    1: {component: 'Stack', props: {direction: 'column'}},
    2: {component: 'Status', props: config.props ?? {state: 'ready'}}
  }
  const rows: Record<number, Row> = config.rows ?? {
    1: {children: [2], actions: {}},
    2: {children: [], actions: config.actions ?? {}}
  }
  const roots: number[] = config.roots ?? [1]
  const listeners = new Map<string | number, Set<() => void>>()
  const calls: {node: number; event: string; value: unknown}[] = []
  const notify = (key: string | number) => {
    for (const callback of [...(listeners.get(key) ?? [])]) callback()
  }
  const tree = {
    roots,
    subscribe(key: string | number, callback: () => void) {
      const group = listeners.get(key) ?? new Set<() => void>()
      group.add(callback)
      listeners.set(key, group)
      return () => group.delete(callback)
    },
    row: (id: number) => rows[id],
    model: (id: number) => models[id],
    notify
  }
  const page = {
    id: config.pageId ?? 'page-test',
    owner: {manifest: {id: 'test.ui'}, iconDocuments: {}},
    declaration: {id: 'progress-status', title: '进度与状态', renderer: 'standard', registration: 'view'},
    memory: {},
    status: () => ({loading: false, error: false, route: 0}),
    event: async (node: number, event: string, value: unknown) => {
      calls.push({node, event, value})
    },
    runtime: {tree}
  } as unknown as ViewPage
  const setProps = (patch: Record<string, unknown>, id = 2) => {
    models[id] = {...models[id], props: {...models[id].props, ...patch}}
    rows[id] = {...rows[id]}
    notify(id)
  }
  return {page, models, rows, roots, tree, calls, notify, setProps}
}

function progressPage(props: Record<string, unknown>) {
  return makePage({
    models: {
      1: {component: 'Stack', props: {direction: 'column'}},
      2: {component: 'Progress', props}
    }
  })
}

function child(root: ParentNode, selector: string): HTMLElement {
  const element = root.querySelector(selector)
  assert.ok(element, `missing ${selector}`)
  return element as HTMLElement
}

function byId(container: HTMLElement, id: string): HTMLElement {
  return child(container, `[id="${id}"]`)
}

function button(container: HTMLElement, name: string): HTMLButtonElement {
  return within(container).getByRole('button', {name}) as HTMLButtonElement
}

function fillOf(bar: Element): HTMLElement {
  const fill = bar.firstElementChild
  assert.ok(fill)
  return fill as HTMLElement
}

test('Status keeps its actions outside the live region and emits retry and refresh from enabled buttons', () => {
  const {page, calls} = makePage({props: {state: 'ready', message: '已完成'}, actions: {retry: true, refresh: true}})
  const view = render(createElement(StandardView, {page}))
  const region = child(view.container, '[role="status"]')
  const status = region.parentElement
  assert.ok(status)
  assert.equal(status.getAttribute('data-state'), 'ready')
  assert.equal(status.hasAttribute('data-busy'), false)
  assert.equal(region.getAttribute('aria-live'), 'polite')
  assert.equal(region.getAttribute('aria-atomic'), 'true')
  assert.equal(region.hasAttribute('aria-busy'), false)
  assert.equal(region.getAttribute('aria-label'), null)
  assert.equal(child(region, 'span:not([aria-hidden="true"])').textContent, '已完成')
  assert.ok(region.querySelector('button') === null, 'live region only carries the announcement')
  const retry = button(view.container, '重试')
  const refresh = button(view.container, '刷新')
  assert.ok(status.contains(retry) && status.contains(refresh))
  assert.equal(retry.getAttribute('data-focus'), 'standard-2')
  assert.equal(refresh.getAttribute('data-focus'), 'standard-2-refresh')
  assert.equal(retry.disabled, false)
  assert.equal(refresh.disabled, false)
  fireEvent.click(retry)
  fireEvent.click(refresh)
  assert.deepEqual(calls, [
    {node: 2, event: 'retry', value: undefined},
    {node: 2, event: 'refresh', value: undefined}
  ])
})

test('Status defaults errors to alert and honors an explicit role override', () => {
  const error = makePage({props: {state: 'error', message: '匹配失败'}})
  const errorView = render(createElement(StandardView, {page: error.page}))
  const errorRegion = child(errorView.container, '[role="alert"]')
  assert.ok(errorRegion)
  assert.equal(errorRegion.getAttribute('aria-live'), 'assertive')
  assert.equal(errorRegion.getAttribute('aria-atomic'), 'true')
  assert.ok(within(errorView.container).queryByRole('status') === null)
  errorView.unmount()

  const overridden = makePage({props: {state: 'error', message: '匹配失败', role: 'status'}})
  const overriddenView = render(createElement(StandardView, {page: overridden.page}))
  const overriddenRegion = child(overriddenView.container, '[role="status"]')
  assert.ok(overriddenRegion)
  assert.equal(overriddenRegion.getAttribute('aria-live'), 'polite')
  assert.ok(within(overriddenView.container).queryByRole('alert') === null)
  overriddenView.unmount()

  const empty = makePage({props: {state: 'empty', message: '暂无匹配'}})
  const emptyView = render(createElement(StandardView, {page: empty.page}))
  const emptyRegion = child(emptyView.container, '[role="status"]')
  assert.ok(emptyRegion)
  assert.equal(emptyRegion.getAttribute('aria-live'), 'polite')
  assert.equal(child(emptyRegion, 'span:not([aria-hidden="true"])').textContent, '暂无匹配')
  emptyView.unmount()

  const stale = makePage({props: {state: 'stale', message: '结果可能过期', role: 'alert'}})
  const staleView = render(createElement(StandardView, {page: stale.page}))
  const staleRegion = child(staleView.container, '[role="alert"]')
  assert.ok(staleRegion)
  assert.equal(staleRegion.getAttribute('aria-live'), 'assertive')
  staleView.unmount()

  const quiet = makePage({props: {state: 'empty'}})
  const quietView = render(createElement(StandardView, {page: quiet.page}))
  const quietRegion = child(quietView.container, '[role="status"]')
  assert.ok(quietRegion)
  assert.ok(quietRegion.querySelector('span:not([aria-hidden="true"])') === null)
  assert.equal(quietRegion.getAttribute('aria-label'), null)
  assert.equal(quietRegion.getAttribute('aria-live'), 'polite')
  quietView.unmount()
})

test('Status keeps legacy loading as a skeleton and shows busy semantics with labelled loading regions', () => {
  const legacy = makePage({props: {state: 'loading'}})
  const legacyView = render(createElement(StandardView, {page: legacy.page}))
  assert.ok(legacyView.container.querySelector('[data-state]') === null)
  assert.ok(legacyView.container.querySelector('[role="status"], [role="alert"]') === null)
  legacyView.unmount()

  const loading = makePage({props: {state: 'loading', message: '正在加载歌曲'}, actions: {retry: true, refresh: true}})
  const loadingView = render(createElement(StandardView, {page: loading.page}))
  const loadingRegion = child(loadingView.container, '[role="status"]')
  const loadingStatus = loadingRegion.parentElement
  assert.ok(loadingStatus)
  assert.ok(loadingStatus && loadingRegion)
  assert.equal(loadingStatus.getAttribute('data-busy'), 'true')
  assert.equal(loadingRegion.getAttribute('aria-busy'), 'true')
  assert.equal(loadingRegion.getAttribute('aria-live'), 'polite')
  assert.ok(loadingRegion.querySelector('span[aria-hidden="true"]'))
  assert.equal(child(loadingRegion, 'span:not([aria-hidden="true"])').textContent, '正在加载歌曲')
  assert.equal(button(loadingView.container, '重试').disabled, true)
  assert.equal(button(loadingView.container, '刷新').disabled, true)
  fireEvent.click(button(loadingView.container, '重试'))
  assert.deepEqual(loading.calls, [])
  loadingView.unmount()

  const labelled = makePage({props: {state: 'loading', role: 'status'}})
  const labelledView = render(createElement(StandardView, {page: labelled.page}))
  const labelledRegion = child(labelledView.container, '[role="status"]')
  assert.ok(labelledRegion)
  assert.equal(labelledRegion.getAttribute('aria-label'), '加载中')
  assert.equal(labelledRegion.getAttribute('aria-busy'), 'true')
  assert.ok(labelledRegion.querySelector('span[aria-hidden="true"]'))
  assert.ok(labelledRegion.querySelector('span:not([aria-hidden="true"])') === null)
  assert.ok(labelledView.container.querySelector('[data-state]') !== null)
  labelledView.unmount()

  const busyLoading = makePage({props: {state: 'loading', busy: true}})
  const busyLoadingView = render(createElement(StandardView, {page: busyLoading.page}))
  const busyRegion = child(busyLoadingView.container, '[role="status"]')
  assert.ok(busyRegion)
  assert.equal(busyRegion.getAttribute('aria-label'), '加载中')
  assert.equal(busyRegion.getAttribute('aria-busy'), 'true')
  assert.ok(busyLoadingView.container.querySelector('[data-state]') !== null)
  busyLoadingView.unmount()

  const explicitAlert = makePage({props: {state: 'loading', message: '正在重试', role: 'alert'}})
  const explicitAlertView = render(createElement(StandardView, {page: explicitAlert.page}))
  const alertRegion = child(explicitAlertView.container, '[role="alert"]')
  assert.ok(alertRegion)
  assert.equal(alertRegion.getAttribute('aria-live'), 'assertive')
  assert.equal(alertRegion.getAttribute('aria-busy'), 'true')
  explicitAlertView.unmount()
})

test('Status busy blocks retry and refresh, and clearing busy restores the actions', () => {
  const {page, calls, setProps} = makePage({props: {state: 'ready', message: '同步中', busy: true}, actions: {retry: true, refresh: true}})
  const view = render(createElement(StandardView, {page}))
  const region = child(view.container, '[role="status"]')
  assert.ok(region)
  const busyRoot = region.parentElement
  assert.ok(busyRoot)
  assert.equal(region.getAttribute('aria-busy'), 'true')
  assert.equal(busyRoot.getAttribute('data-busy'), 'true')
  assert.ok(region.querySelector('span[aria-hidden="true"]'))
  const retry = button(view.container, '重试')
  const refresh = button(view.container, '刷新')
  assert.equal(retry.disabled, true)
  assert.equal(refresh.disabled, true)
  fireEvent.click(retry)
  fireEvent.click(refresh)
  assert.equal(calls.length, 0)

  act(() => setProps({busy: false}))
  assert.equal(region.getAttribute('aria-busy'), null)
  assert.equal(busyRoot.hasAttribute('data-busy'), false)
  assert.ok(region.querySelector('span[aria-hidden="true"]') === null)
  const enabledRetry = button(view.container, '重试')
  const enabledRefresh = button(view.container, '刷新')
  assert.equal(enabledRetry.disabled, false)
  assert.equal(enabledRefresh.disabled, false)
  fireEvent.click(enabledRetry)
  fireEvent.click(enabledRefresh)
  assert.deepEqual(
    calls.map(call => call.event),
    ['retry', 'refresh']
  )
})

test('Status keeps one persistent live region and message node across busy toggles and rerenders', async () => {
  const {page, setProps} = makePage({props: {state: 'ready', message: '匹配完成'}, actions: {retry: true, refresh: true}})
  const view = render(createElement(StandardView, {page}))
  const region = child(view.container, '[role="status"]')
  const message = child(region, 'span:not([aria-hidden="true"])')
  const text = message.firstChild
  assert.ok(text)
  assert.equal(text.nodeType, 3)
  const mutations: MutationRecord[] = []
  const observer = new MutationObserver(records => mutations.push(...records))
  observer.observe(message, {subtree: true, childList: true, characterData: true})

  act(() => setProps({message: '匹配完成'}))
  act(() => setProps({busy: true}))
  await act(async () => {
    await Promise.resolve()
  })
  assert.equal(mutations.length, 0, 'an unchanged message does not rewrite the text node')
  assert.ok(view.container.querySelector('[role="status"]') === region)
  assert.ok(region.querySelector('span:not([aria-hidden="true"])') === message)
  assert.ok(message.firstChild === text)
  assert.equal(message.textContent, '匹配完成')
  assert.ok(region.querySelector('span[aria-hidden="true"]'))

  act(() => setProps({busy: false}))
  await act(async () => {
    await Promise.resolve()
  })
  assert.equal(mutations.length, 0)
  assert.ok(view.container.querySelector('[role="status"]') === region)
  assert.ok(region.querySelector('span:not([aria-hidden="true"])') === message)
  assert.ok(message.firstChild === text)

  act(() => setProps({role: 'alert'}))
  const alertRegion = child(view.container, '[role="alert"]')
  assert.ok(alertRegion === region, 'role changes update the existing region instead of replacing it')
  assert.equal(alertRegion.getAttribute('aria-live'), 'assertive')
  assert.equal(alertRegion.getAttribute('aria-atomic'), 'true')
  assert.ok(alertRegion.querySelector('span:not([aria-hidden="true"])') === message)
  assert.ok(message.firstChild === text)
  assert.equal(message.textContent, '匹配完成')
  assert.equal(view.container.querySelectorAll('[role="status"], [role="alert"]').length, 1)
  observer.disconnect()
})

test('Status announces a changed message in place without duplicating the live region', async () => {
  const {page, setProps} = makePage({props: {state: 'ready', message: '正在匹配'}})
  const view = render(createElement(StandardView, {page}))
  const region = child(view.container, '[role="status"]')
  const message = child(region, 'span:not([aria-hidden="true"])')
  const original = message.firstChild
  assert.ok(original)
  assert.equal(original.nodeValue, '正在匹配')
  act(() => setProps({message: '匹配完成'}))
  await act(async () => {
    await Promise.resolve()
  })
  assert.ok(view.container.querySelector('[role="status"]') === region)
  assert.ok(region.querySelector('span:not([aria-hidden="true"])') === message, 'the message element persists for the new announcement')
  assert.ok(message.firstChild === original, 'the changed announcement updates the existing text node in place')
  assert.equal(message.textContent, '匹配完成')
  assert.equal(view.container.querySelectorAll('[role="status"], [role="alert"]').length, 1)
})

test('Progress determinate exposes progressbar values, label, description and fill ratio', () => {
  const {page} = progressPage({state: 'determinate', completed: 3, total: 10, label: '匹配进度', message: '已完成 3 / 10'})
  const view = render(createElement(StandardView, {page}))
  const bar = view.getByRole('progressbar')
  const labelId = 'page-test-progress-2-label'
  const messageId = 'page-test-progress-2-message'
  assert.equal(bar.getAttribute('aria-labelledby'), labelId)
  assert.equal(bar.getAttribute('aria-label'), null)
  assert.equal(bar.getAttribute('aria-describedby'), messageId)
  assert.equal(byId(view.container, labelId).textContent, '匹配进度')
  assert.equal(byId(view.container, messageId).textContent, '已完成 3 / 10')
  assert.equal(bar.getAttribute('aria-valuemin'), '0')
  assert.equal(bar.getAttribute('aria-valuemax'), '10')
  assert.equal(bar.getAttribute('aria-valuenow'), '3')
  assert.equal(bar.getAttribute('aria-valuetext'), '3 / 10')
  assert.equal(bar.hasAttribute('aria-busy'), false)
  const root = bar.parentElement
  assert.ok(root)
  assert.equal(root.getAttribute('data-state'), 'determinate')
  const fill = fillOf(bar)
  assert.equal(fill.style.getPropertyValue('--standard-progress'), '0.3')
  assert.equal(view.container.querySelectorAll('button').length, 0)
  assert.ok(view.container.querySelector('[aria-live]') === null)
  assert.ok(within(view.container).queryByText('取消') === null)
  view.unmount()

  const zero = progressPage({state: 'determinate', completed: 0, total: 5})
  const zeroView = render(createElement(StandardView, {page: zero.page}))
  const zeroBar = zeroView.getByRole('progressbar')
  assert.equal(zeroBar.getAttribute('aria-label'), '进度')
  assert.equal(zeroBar.getAttribute('aria-labelledby'), null)
  assert.equal(zeroBar.getAttribute('aria-describedby'), null)
  assert.equal(zeroBar.getAttribute('aria-valuenow'), '0')
  assert.equal(zeroBar.getAttribute('aria-valuetext'), '0 / 5')
  assert.equal(fillOf(zeroBar).style.getPropertyValue('--standard-progress'), '0')
  zeroView.unmount()

  const complete = progressPage({state: 'determinate', completed: 4, total: 4})
  const completeView = render(createElement(StandardView, {page: complete.page}))
  const completeBar = completeView.getByRole('progressbar')
  assert.equal(completeBar.getAttribute('aria-valuenow'), '4')
  assert.equal(completeBar.getAttribute('aria-valuetext'), '4 / 4')
  assert.equal(fillOf(completeBar).style.getPropertyValue('--standard-progress'), '1')
  completeView.unmount()
})

test('Progress resolves omitted and idle states from counts and keeps indeterminate free of values', () => {
  const inferred = progressPage({completed: 2, total: 4})
  const inferredView = render(createElement(StandardView, {page: inferred.page}))
  const inferredBar = inferredView.getByRole('progressbar')
  const inferredRoot = inferredBar.parentElement
  assert.ok(inferredRoot)
  assert.equal(inferredRoot.getAttribute('data-state'), 'determinate')
  assert.equal(inferredBar.getAttribute('aria-label'), '进度')
  assert.equal(inferredBar.getAttribute('aria-valuemin'), '0')
  assert.equal(inferredBar.getAttribute('aria-valuemax'), '4')
  assert.equal(inferredBar.getAttribute('aria-valuenow'), '2')
  assert.equal(inferredBar.getAttribute('aria-valuetext'), '2 / 4')
  assert.equal(inferredBar.hasAttribute('aria-busy'), false)
  assert.equal(fillOf(inferredBar).style.getPropertyValue('--standard-progress'), '0.5')
  inferredView.unmount()

  const idleLabel = progressPage({state: 'idle'})
  const idleLabelView = render(createElement(StandardView, {page: idleLabel.page}))
  const idleLabelBar = idleLabelView.getByRole('progressbar')
  const idleLabelRoot = idleLabelBar.parentElement
  assert.ok(idleLabelRoot)
  assert.equal(idleLabelRoot.getAttribute('data-state'), 'idle')
  assert.equal(idleLabelBar.getAttribute('aria-label'), '进度')
  assert.equal(idleLabelBar.hasAttribute('aria-valuenow'), false)
  assert.equal(idleLabelBar.hasAttribute('aria-valuemin'), false)
  assert.equal(idleLabelBar.hasAttribute('aria-valuemax'), false)
  assert.equal(idleLabelBar.hasAttribute('aria-valuetext'), false)
  assert.equal(idleLabelBar.hasAttribute('aria-busy'), false)
  assert.equal(fillOf(idleLabelBar).style.getPropertyValue('--standard-progress'), '')
  idleLabelView.unmount()

  const idleCounted = progressPage({state: 'idle', completed: 1, total: 4, message: '等待开始'})
  const idleCountedView = render(createElement(StandardView, {page: idleCounted.page}))
  const idleCountedBar = idleCountedView.getByRole('progressbar')
  const idleCountedRoot = idleCountedBar.parentElement
  assert.ok(idleCountedRoot)
  assert.equal(idleCountedRoot.getAttribute('data-state'), 'idle')
  assert.equal(idleCountedBar.getAttribute('aria-valuenow'), '1')
  assert.equal(idleCountedBar.getAttribute('aria-valuemax'), '4')
  assert.equal(idleCountedBar.getAttribute('aria-valuetext'), '1 / 4')
  assert.equal(idleCountedBar.hasAttribute('aria-busy'), false)
  assert.equal(idleCountedBar.getAttribute('aria-describedby'), 'page-test-progress-2-message')
  assert.equal(fillOf(idleCountedBar).style.getPropertyValue('--standard-progress'), '0.25')
  idleCountedView.unmount()

  const bare = progressPage({})
  const bareView = render(createElement(StandardView, {page: bare.page}))
  const bareBar = bareView.getByRole('progressbar')
  const bareRoot = bareBar.parentElement
  assert.ok(bareRoot)
  assert.equal(bareRoot.getAttribute('data-state'), 'indeterminate')
  assert.equal(bareBar.getAttribute('aria-label'), '进度')
  assert.equal(bareBar.getAttribute('aria-busy'), 'true')
  assert.equal(bareBar.hasAttribute('aria-valuenow'), false)
  assert.equal(fillOf(bareBar).style.getPropertyValue('--standard-progress'), '')
  bareView.unmount()

  const labelled = progressPage({state: 'indeterminate', label: '准备中'})
  const labelledView = render(createElement(StandardView, {page: labelled.page}))
  const labelledBar = labelledView.getByRole('progressbar')
  const labelledRoot = labelledBar.parentElement
  assert.ok(labelledRoot)
  assert.equal(labelledRoot.getAttribute('data-state'), 'indeterminate')
  assert.equal(labelledBar.getAttribute('aria-labelledby'), 'page-test-progress-2-label')
  assert.equal(labelledBar.getAttribute('aria-label'), null)
  assert.equal(byId(labelledView.container, 'page-test-progress-2-label').textContent, '准备中')
  assert.equal(labelledBar.getAttribute('aria-busy'), 'true')
  assert.equal(labelledBar.hasAttribute('aria-valuetext'), false)
  assert.equal(labelledView.container.querySelectorAll('button').length, 0)
  assert.ok(labelledView.container.querySelector('[aria-live]') === null)
  labelledView.unmount()
})

test('Status and Progress styles stay on semantic tokens, keep 44px targets and disable progress motion when motion is reduced', async () => {
  const css = await readFile(resolve(process.cwd(), 'src/features/plugins/standard.module.css'), 'utf8')
  assert.match(css, /\.status\s*\{[^}]*justify-content:\s*center/)
  assert.match(css, /\.status > button\s*\{[^}]*min-height:\s*var\(--control-touch,\s*44px\)/)
  assert.match(css, /\.statusMessage\s*\{[^}]*display:\s*inline-flex/)
  assert.match(css, /\.statusText\s*\{[^}]*overflow-wrap:\s*anywhere/)
  assert.match(css, /\.progress\s*\{[^}]*color:\s*var\(--ink\)/)
  assert.match(css, /\.progressTrack\s*\{[^}]*height:\s*6px[^}]*background:\s*var\(--panel-raised\)/)
  assert.match(css, /\.progressTrack\s*\{[^}]*box-shadow:\s*inset 0 0 0 1px var\(--line\)/)
  assert.match(css, /\.progressFill\s*\{[^}]*background:\s*var\(--cyan\)[^}]*transform:\s*scaleX\(var\(--standard-progress,\s*0\)\)/)
  assert.match(css, /\.progress\[data-state='idle'\]\s+\.progressFill\s*\{[^}]*background:\s*var\(--muted\)[^}]*opacity:\s*0\.45/)
  assert.match(css, /\.progress\[data-state='indeterminate'\]\s+\.progressFill\s*\{[^}]*animation:\s*standard-progress-indeterminate/)
  assert.match(css, /\.progressMessage\s*\{[^}]*color:\s*var\(--muted\)/)

  const start = css.indexOf('.status {')
  const end = css.indexOf('.skeleton {')
  assert.ok(start > 0 && end > start)
  const blocks = css.slice(start, end)
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(blocks), 'Status and Progress do not use literal hex colors')
  assert.ok(!/\brgba?\(/.test(blocks), 'Status and Progress do not use literal rgb colors')
  assert.ok(!/\b(?:white|black)\b/.test(blocks), 'Status and Progress do not use literal named colors')

  const reducedStart = css.indexOf('@media (prefers-reduced-motion: reduce)')
  assert.ok(reducedStart > 0)
  const reduced = css.slice(reducedStart)
  assert.match(reduced, /\.progressFill\s*\{[^}]*transition:\s*none/)
  assert.match(reduced, /\.progress\[data-state='indeterminate'\]\s+\.progressFill\s*\{[^}]*animation:\s*none/)
})
