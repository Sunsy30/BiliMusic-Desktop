// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {StrictMode} from 'react'
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import {PluginStylePreview} from '../src/features/settings/PluginStylePreview'
import {stylePages, type StylePackage} from '../src/features/settings/pluginStylePages'
import {usePlayerStore} from '../src/features/player/playerStore'
import {getSharedVisualScheduler} from '../src/features/visual/sampler'
import {usePluginStore, type InstalledPlugin} from '../src/services/pluginRegistry'

// jsdom has no Canvas 2D context. Keep the actual DOM rendering fallback.
vi.mock('../src/features/visual/drawingCanvas', () => ({
  createCanvasDrawingRenderer() {
    throw new Error('Canvas 2D is unavailable')
  }
}))

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', async original => ({...(await original<typeof import('@tauri-apps/api/core')>()), invoke}))

function example(name: string): StylePackage {
  const dir = join('plugins/desktop', 'bilimusic-examples.' + name)
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8'))
  const manifest: StylePackage['manifest'] = read('manifest.json')
  const documents: StylePackage['documents'] = {}
  for (const [kind, items] of Object.entries(manifest.contributes ?? {})) {
    for (const item of items) {
      const document = read(item.entry)
      documents[[manifest.id, kind, item.id].join('/')] = kind === 'themes' ? {id: item.id, document, assets: {}} : document
    }
  }
  return {manifest, documents}
}

function preview({manifest}: StylePackage) {
  return <PluginStylePreview key={manifest.id} plugin={manifest.id} version={manifest.version} platform="ios" />
}

afterEach(() => {
  cleanup()
  usePluginStore.setState(usePluginStore.getInitialState(), true)
  invoke.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('single icon set renders real vectors without installation or a pager, even under StrictMode', async () => {
  const icons = example('material-icons')
  invoke.mockResolvedValue(icons)
  const {container} = render(<StrictMode>{preview(icons)}</StrictMode>)
  await waitFor(() => expect(container.querySelectorAll('.style-icon-grid svg').length).toBeGreaterThan(5))
  expect(Boolean(container.querySelector('.style-gallery-pager'))).toBe(false)
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(invoke).toHaveBeenCalledWith('extension_style_preview', {pluginId: icons.manifest.id, version: icons.manifest.version}, undefined)
})

test('theme pages use an isolated root, follow appearance order and never persist a boot theme', async () => {
  const theme = example('lantern')
  expect(stylePages(theme, 'ios', true)[0]).toMatchObject({kind: 'theme', mode: 'dark'})
  invoke.mockResolvedValue(theme)
  const original = document.documentElement.outerHTML.split('>')[0]
  const writes = vi.spyOn(Storage.prototype, 'setItem')
  const {container, getByLabelText} = render(preview(theme))
  const root = () => container.querySelector('iframe')?.contentDocument?.documentElement
  await waitFor(() => expect(root()?.dataset.theme).toBe('light'))
  expect(Boolean(root()?.dataset.extensionTheme)).toBe(true)
  fireEvent.click(getByLabelText('切换到音乐库'))
  expect(root()?.textContent).toContain('我的音乐')
  expect(root()?.querySelectorAll('[data-theme-part="track-row"]').length).toBe(3)
  fireEvent.click(getByLabelText('上一页预览'))
  expect(root()?.dataset.theme).toBe('dark')
  expect(root()?.textContent).toContain('我的音乐')
  fireEvent.click(getByLabelText('切换到播放页'))
  expect(Boolean(root()?.querySelector('[data-theme-icon="play"]'))).toBe(true)
  fireEvent.click(getByLabelText('下一页预览'))
  expect(root()?.dataset.theme).toBe('light')
  expect(document.documentElement.outerHTML.split('>')[0]).toBe(original)
  expect(writes).not.toHaveBeenCalled()
  expect(invoke).toHaveBeenCalledTimes(1)
})

test('navigation previews render the declared pages with local playback and no player commands', async () => {
  const pocket = example('pocket')
  expect(stylePages(pocket, 'windows', false)).toHaveLength(0)
  expect(stylePages(pocket, 'ios', false).map(page => page.kind === 'layout' && page.props.page)).toEqual(['track', 'lyrics', 'queue'])
  const before = usePlayerStore.getState()
  invoke.mockResolvedValue(pocket)
  const {container, findByLabelText} = render(preview(pocket))
  const next = await findByLabelText('下一页预览')
  expect(container.textContent).toContain('曲目')
  fireEvent.click(await findByLabelText('暂停演示'))
  expect(Boolean(container.querySelector('[data-preview-device="phone"]'))).toBe(true)
  fireEvent.click(next)
  expect(container.textContent).toContain('星光落在水面')
  fireEvent.click(next)
  expect(container.textContent).toContain('播放队列')
  fireEvent.click(await findByLabelText('继续演示'))
  fireEvent.keyDown(next, {key: 'ArrowRight'})
  expect(container.textContent).toContain('曲目')
  expect(container.querySelectorAll('.style-gallery-canvas').length).toBe(1)
  expect(usePlayerStore.getState() === before).toBe(true)
  expect(invoke).toHaveBeenCalledTimes(1)
})

test('unsupported documents do not hide valid siblings or force a builtin layout', () => {
  const theme = example('lantern')
  const icons = example('material-icons')
  const contributes = {...theme.manifest.contributes, ...icons.manifest.contributes}
  expect(stylePages({...theme, manifest: {...theme.manifest, contributes}}, 'car', false).map(page => page.kind)).toEqual(['theme', 'theme'])
  const dream = example('dream')
  expect(stylePages(dream, 'car', false)[0]).toMatchObject({kind: 'layout', props: {device: 'car'}})
  expect(stylePages({...dream, documents: {}}, 'ios', false)).toHaveLength(0)
})

test('a late previous request or a mismatched version cannot populate another detail', async () => {
  const icons = example('material-icons')
  const theme = example('lantern')
  let finish!: (value: StylePackage) => void
  invoke
    .mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      })
    )
    .mockResolvedValueOnce({...theme, manifest: {...theme.manifest, version: '0.0.1'}})
  const {container, rerender} = render(preview(icons))
  rerender(preview(theme))
  await act(async () => finish(icons))
  expect(container.childElementCount).toBe(0)
})

test('asset requests are per theme, shared across modes, and keep a usable palette on failure', async () => {
  const bundle = example('lantern')
  const {manifest, documents} = bundle
  const first = manifest.contributes!.themes![0]
  const key = manifest.id + '/themes/'
  const base = documents[key + first.id] as {id: string; document: unknown}
  manifest.contributes!.themes!.push({...first, id: 'extra', title: '另一套配色'})
  documents[key + first.id] = {...base, hasAssets: true}
  documents[key + 'extra'] = {...base, id: 'extra', hasAssets: true}
  const play = readFileSync(join('plugins/desktop', manifest.id, 'assets/play.png')).toString('base64')
  invoke
    .mockResolvedValueOnce(bundle)
    .mockResolvedValueOnce({...base, assets: {'assets/play.png': play}})
    .mockRejectedValueOnce(new Error('offline'))
  const {container, findByLabelText} = render(<StrictMode>{preview(bundle)}</StrictMode>)
  const next = await findByLabelText('下一页预览')
  const root = () => container.querySelector('iframe')?.contentDocument?.documentElement
  await waitFor(() => expect(root()?.dataset.extensionThemeIcons).toBe('play'))
  expect(invoke).toHaveBeenCalledTimes(2)
  expect(invoke).toHaveBeenLastCalledWith('extension_style_preview_theme', {pluginId: manifest.id, version: manifest.version, themeId: first.id}, undefined)
  fireEvent.click(next)
  await waitFor(() => expect(root()?.dataset.extensionThemeIcons).toBe('play'))
  expect(invoke).toHaveBeenCalledTimes(2)
  fireEvent.click(next)
  await waitFor(() => expect(root()?.dataset.extensionTheme).toBe(manifest.id))
  expect(invoke).toHaveBeenLastCalledWith('extension_style_preview_theme', {pluginId: manifest.id, version: manifest.version, themeId: 'extra'}, undefined)
  expect(root()?.dataset.extensionThemeIcons).toBeUndefined()
  fireEvent.click(next)
  fireEvent.click(next)
  await waitFor(() => expect(root()?.dataset.extensionThemeIcons).toBe('play'))
  expect(invoke).toHaveBeenCalledTimes(3)
})

test.each([true, false])('multi-set icon pages preserve scrolling and release cancelled swipes (directional touch-action=%s)', async supported => {
  vi.stubGlobal('CSS', {...globalThis.CSS, supports: (key: string, value: string) => supported && key === 'touch-action' && value === 'pan-y pinch-zoom'})
  const bundle = example('material-icons')
  const {manifest, documents} = bundle
  const first = manifest.contributes!.iconThemes![0]
  const key = manifest.id + '/iconThemes/'
  manifest.contributes!.iconThemes!.push({...first, id: 'extra', title: '第二套图标'})
  documents[key + 'extra'] = documents[key + first.id]
  invoke.mockResolvedValue(bundle)
  const {container, findByLabelText} = render(preview(bundle))
  const next = await findByLabelText('下一页预览')
  const viewport = container.querySelector<HTMLElement>('.style-gallery-viewport')!
  expect(viewport.style.touchAction || '').toBe(supported ? 'pan-y pinch-zoom' : '')
  const touch = (type: string, clientX: number, clientY = 120) => {
    const event = new MouseEvent(type, {clientX, clientY, bubbles: true})
    fireEvent(viewport, Object.assign(event, {pointerId: 7, pointerType: 'touch', isPrimary: true}))
  }
  touch('pointerdown', 180)
  touch('pointermove', 180, 170)
  touch('pointerup', 80)
  expect(container.textContent).toContain(first.title)
  touch('pointerdown', 180)
  touch('pointermove', 80)
  expect(viewport.style.getPropertyValue('--gallery-drag')).not.toBe('')
  touch('pointercancel', 80)
  expect(viewport.style.getPropertyValue('--gallery-drag')).toBe('')
  expect(container.textContent).toContain(first.title)
  touch('pointerdown', 180)
  touch('pointermove', 80)
  touch('pointerup', 80)
  expect(container.textContent).toContain('第二套图标')
  fireEvent.keyDown(next, {key: 'ArrowLeft'})
  expect(container.textContent).toContain(first.title)
  expect(invoke).toHaveBeenCalledTimes(1)
})

test('car arrows keep focus navigation and reduced motion disables demo autoplay without preventing paging', async () => {
  const motion = Object.assign(new EventTarget(), {matches: true})
  vi.stubGlobal('matchMedia', () => motion)
  const {manifest, documents} = example('dream')
  const layout = manifest.contributes!.layouts![0]
  const second = {...layout, id: 'alternate', title: '另一套布局'}
  const bundle = {manifest: {...manifest, contributes: {...manifest.contributes, layouts: [layout, second]}}, documents: {...documents, [manifest.id + '/layouts/alternate']: documents[manifest.id + '/layouts/' + layout.id]}}
  invoke.mockResolvedValue(bundle)
  const {container, findByLabelText} = render(<PluginStylePreview plugin={manifest.id} version={manifest.version} platform="car" />)
  const next = await findByLabelText('下一页预览')
  expect(Boolean(container.querySelector('[data-focus="style-preview-demo"]'))).toBe(false)
  expect(next.dataset.focus).toBe('style-preview-next')
  fireEvent.keyDown(next, {key: 'ArrowRight'})
  expect(container.textContent).not.toContain(second.title)
  fireEvent.click(next)
  expect(container.textContent).toContain(second.title)
  act(() => {
    motion.matches = false
    motion.dispatchEvent(new Event('change'))
  })
  expect(Boolean(container.querySelector('[data-focus="style-preview-demo"]'))).toBe(true)
  expect(invoke).toHaveBeenCalledTimes(1)
})

test('the gallery releases its clock offscreen and keeps manual pauses across scrolling', async () => {
  let report!: (visible: boolean) => void
  const disconnected = vi.fn()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: (entries: {isIntersecting: boolean}[]) => void) {
        report = visible => callback([{isIntersecting: visible}])
      }
      observe() {}
      disconnect = disconnected
    }
  )
  const pocket = example('pocket')
  invoke.mockResolvedValue(pocket)
  const {findByLabelText, unmount} = render(preview(pocket))
  const pause = await findByLabelText('暂停演示')
  const count = () => getSharedVisualScheduler().getStats().subscribers
  expect(count()).toBe(0)
  act(() => report(true))
  expect(count()).toBeGreaterThan(0)
  act(() => report(false))
  expect(count()).toBe(0)
  act(() => report(true))
  fireEvent.click(pause)
  expect(count()).toBe(0)
  act(() => report(false))
  act(() => report(true))
  expect(count()).toBe(0)
  unmount()
  expect(disconnected).toHaveBeenCalled()
})

test('missing preview metadata retains the installed icon selector without fetching an install plan', async () => {
  const icons = example('material-icons')
  const {id, version, contributes} = icons.manifest
  const icon = contributes!.iconThemes![0]
  const installed: InstalledPlugin = {
    entry: {id, name: icon.title, author: 'example', category: 'theme', keywords: [], description: '', screenshots: [], releases: []},
    package: {id, version, contribution: {kind: 'executable'}},
    enabled: true,
    revoked: false,
    trusted: true,
    compatible: true,
    manifest: icons.manifest as InstalledPlugin['manifest']
  }
  const selectIconTheme = vi.fn().mockResolvedValue(true)
  usePluginStore.setState({snapshot: {catalog: null, status: 'cached', platform: 'ios', appVersion: '0.6.4', installed: [installed]}, selectIconTheme})
  invoke.mockRejectedValueOnce(new Error('preview unavailable')).mockResolvedValueOnce(icons.documents[id + '/iconThemes/' + icon.id])
  const {findByRole} = render(preview(icons))
  const apply = await findByRole('button', {name: '使用此图标风格'})
  await waitFor(() => expect(apply.hasAttribute('disabled')).toBe(false))
  expect(invoke).toHaveBeenCalledTimes(2)
  expect(invoke).toHaveBeenLastCalledWith('extension_icon_theme', {pluginId: id, version, themeId: icon.id, preview: true})
  expect(selectIconTheme).not.toHaveBeenCalled()
  fireEvent.click(apply)
  expect(selectIconTheme).toHaveBeenCalledWith({plugin: id, id: icon.id})
})
