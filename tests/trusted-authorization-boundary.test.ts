import {afterAll, afterEach, test} from 'vitest'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {createElement as h, type ComponentType, type ReactNode} from 'react'
import {cleanup, fireEvent, render, waitFor} from '@testing-library/react'

// @ts-expect-error tests/helpers/jsdom.mjs is plain JavaScript without declarations.
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()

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
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = ResizeObserverStub
;(window as unknown as {ResizeObserver: unknown}).ResizeObserver = ResizeObserverStub
window.HTMLElement.prototype.scrollIntoView = () => {}

type Option = {value: string; label: string}
type BoundaryExports = {
  TrustedSurface: {Provider: ComponentType<{value: boolean; children?: ReactNode}>}
  ExtensionsSettings: ComponentType<{pluginId?: string; onOpenPlugin: (id: string) => void}>
  Select: ComponentType<{label: string; value: string; options: Option[]; onChange: (value: string) => void}>
  ActionMenu: ComponentType<{label: string; children?: (close: () => void) => ReactNode}>
  usePluginStore: {setState: (state: Record<string, unknown>) => void}
  installOverlayBack: () => void
}

const {outputFiles} = await build({
  stdin: {
    contents: `
      export {TrustedSurface} from './src/shared/trustedSurface'
      export {ExtensionsSettings} from './src/features/settings/ExtensionsSettings'
      export {Select} from './src/shared/Select'
      export {ActionMenu} from './src/shared/ActionMenu'
      export {usePluginStore} from './src/services/pluginRegistry'
      export {installOverlayBack} from './src/shared/overlayStack'
    `,
    resolveDir: process.cwd(),
    loader: 'tsx'
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  packages: 'external',
  loader: {'.css': 'empty'},
  define: {'import.meta.env': '{}'}
})
const compiled: {exports: unknown} = {exports: {}}
// eslint-disable-next-line sonarjs/code-eval -- executes the esbuild test bundle, matching other test fixtures.
new Function('module', 'exports', 'require', outputFiles[0].text)(compiled, compiled.exports, createRequire(import.meta.url))
const {TrustedSurface, ExtensionsSettings, Select, ActionMenu, usePluginStore, installOverlayBack} = compiled.exports as BoundaryExports
installOverlayBack()

afterEach(cleanup)
afterAll(() => removeDom(dom))

function Trusted({trusted, children}: {trusted: boolean; children?: ReactNode}) {
  return trusted ? h(TrustedSurface.Provider, {value: true}, children) : children
}

const pluginId = 'bilimusic.daily'
const playPermission = {name: 'player.control', scope: {actions: ['play']}}

function entryWith(permissions: unknown[]) {
  return {
    id: pluginId,
    name: '每日推荐',
    description: '根据每日推荐歌单补充内容。',
    author: 'bilimusic',
    category: 'tool',
    keywords: [],
    screenshots: [],
    releases: [
      {
        version: '1.0.0',
        minAppVersion: '0.1.0',
        platforms: ['macos'],
        permissions,
        changelog: [],
        size: 1,
        format: 'bmplugin/1',
        hostApiVersion: 1
      }
    ]
  }
}

function snapshotFor(entry: unknown, installed: unknown[] = []) {
  return {
    status: 'online',
    platform: 'macos',
    appVersion: '1.0.0',
    executableHost: true,
    executablePermissions: ['player.control'],
    catalog: {expiresAt: Date.now() + 60_000, authors: [{id: 'bilimusic', name: 'BiliMusic'}], plugins: [entry], revoked: []},
    installed
  }
}

function installedFrom(entry: {id: string; releases: {version: string}[]}) {
  return {
    entry,
    package: {id: entry.id, version: entry.releases[0].version, contribution: {kind: 'executable'}},
    enabled: true,
    revoked: false,
    compatible: true,
    trusted: true,
    executable: true,
    grants: []
  }
}

function setSnapshot(snapshot: unknown) {
  usePluginStore.setState({
    snapshot,
    stats: {available: false, counts: {}, ratings: {}, myRatings: {}},
    display: undefined,
    busy: undefined,
    error: undefined,
    updates: new Map(),
    permissionConsent: undefined,
    refresh: async () => true,
    clearError: () => {}
  })
}

function renderSettings(entry: unknown, installed: unknown[] = []) {
  setSnapshot(snapshotFor(entry, installed))
  return render(h(ExtensionsSettings, {pluginId, onOpenPlugin: () => {}}))
}

test('plugin install consent note and confirm action stay inside the host-protected boundary', () => {
  const entry = entryWith([playPermission])
  const view = renderSettings(entry)
  const note = view.container.querySelector('.plugin-permission-note')
  assert.ok(note)
  assert.equal(note.getAttribute('data-host-trusted'), '')
  const confirm = view.getByRole('button', {name: '确认安装'})
  assert.equal(confirm.getAttribute('data-host-trusted'), '')
  assert.equal(confirm.getAttribute('data-theme-part'), 'button')
  const description = view.container.querySelector('.plugin-detail-description')
  assert.ok(description)
  assert.ok(description.closest('[data-host-trusted]') === null)
})

test('ordinary install action without a permission decision remains themeable', () => {
  const entry = entryWith([])
  const view = renderSettings(entry)
  assert.ok(view.container.querySelector('.plugin-permission-note') === null)
  const install = view.getByRole('button', {name: '安装'})
  assert.equal(install.hasAttribute('data-host-trusted'), false)
  assert.ok(install.closest('[data-host-trusted]') === null)
  assert.equal(install.getAttribute('data-theme-part'), 'button')
})

test('installed plugin permissions and removal confirmation are protected while normal actions stay themeable', () => {
  const entry = entryWith([playPermission])
  const installed = installedFrom(entry)
  const view = renderSettings(entry, [installed])
  const permissionSection = view.getByRole('heading', {name: '管理权限'}).closest('section')
  assert.ok(permissionSection)
  assert.equal(permissionSection.getAttribute('data-host-trusted'), '')
  const checkbox = view.getByRole('checkbox')
  assert.ok(checkbox.closest('[data-host-trusted]') === permissionSection)

  const disable = view.getByRole('button', {name: '停用'})
  assert.equal(disable.hasAttribute('data-host-trusted'), false)
  assert.ok(disable.closest('[data-host-trusted]') === null)
  assert.equal(disable.getAttribute('data-theme-part'), 'button')

  const remove = view.getByRole('button', {name: '卸载'})
  assert.equal(remove.hasAttribute('data-host-trusted'), false)
  assert.ok(remove.closest('[data-host-trusted]') === null)
  fireEvent.click(remove)

  const confirmRemove = view.getByRole('button', {name: '确认卸载'})
  assert.equal(confirmRemove.getAttribute('data-host-trusted'), '')
  const clearData = view.container.querySelector('.plugin-remove-data')
  assert.ok(clearData)
  assert.equal(clearData.getAttribute('data-host-trusted'), '')
  const cancel = view.getByRole('button', {name: '取消'})
  assert.equal(cancel.getAttribute('data-host-trusted'), '')
  fireEvent.click(cancel)
  const restored = view.getByRole('button', {name: '卸载'})
  assert.equal(restored.hasAttribute('data-host-trusted'), false)
})

test('selects opened inside a trusted surface keep protection after portaling while ordinary selects stay themeable', async () => {
  const options = [
    {value: 'a', label: '甲'},
    {value: 'b', label: '乙'}
  ]
  for (const trusted of [true, false]) {
    const view = render(h(Trusted, {trusted}, h(Select, {label: '排序', value: 'a', options, onChange: () => {}})))
    fireEvent.click(view.getByRole('combobox'))
    const listbox = await view.findByRole('listbox')
    assert.equal(listbox.hasAttribute('data-host-trusted'), trusted)
    assert.ok(document.body.contains(listbox))
    assert.equal(view.getByRole('option', {name: '甲'}).closest('[data-host-trusted]') === null, !trusted)
    view.unmount()
  }
})

test('action menus opened inside a trusted surface keep protection after portaling while ordinary menus stay themeable', async () => {
  for (const trusted of [true, false]) {
    const view = render(h(Trusted, {trusted}, h(ActionMenu, {label: '更多操作', children: (close: () => void) => h('button', {type: 'button', onClick: close}, '动作')})))
    fireEvent.click(view.getByRole('button', {name: '更多操作'}))
    await waitFor(() => {
      assert.ok(document.querySelector('.action-menu-portal'))
    })
    const portal = document.querySelector('.action-menu-portal')
    assert.ok(portal)
    assert.equal(portal.hasAttribute('data-host-trusted'), trusted)
    assert.ok(document.body.contains(portal))
    assert.equal(view.getByRole('button', {name: '动作'}).closest('[data-host-trusted]') === portal, trusted)
    view.unmount()
  }
})
