// @vitest-environment jsdom
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {cleanup, render} from '@testing-library/react'
import {afterEach, describe, test, vi} from 'vitest'

vi.stubGlobal('matchMedia', (media: string) => ({media, matches: false, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false}))
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe(): void {}
    disconnect(): void {}
  }
)
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}

const {SegmentedTabs} = await import('../src/shared/SegmentedTabs')
const {LibraryEntry} = await import('../src/features/library/LibraryEntry')
const {LocateCurrentButton} = await import('../src/shared/LocateCurrentButton')

afterEach(() => {
  cleanup()
})

describe('M1 B2 host DOM markers', () => {
  test('SegmentedTabs exposes the requested tabs variant and marks its buttons as tab buttons', () => {
    const view = render(
      <SegmentedTabs
        tabs={[
          {id: 'a', label: 'A'},
          {id: 'b', label: 'B'}
        ]}
        value="a"
        onChange={() => {}}
        idPrefix="sample"
        panelId="sample-panel"
        label="示例页签"
        className="listening-tabs"
        variant="line"
      />
    )
    const root = view.container.querySelector('.segmented-tabs') as HTMLElement | null
    assert.ok(root !== null)
    assert.equal(root?.getAttribute('data-theme-part'), 'tabs')
    assert.equal(root?.getAttribute('data-theme-variant'), 'line')
    const buttons = Array.from(view.container.querySelectorAll('button'))
    assert.equal(buttons.length, 2)
    for (const button of buttons) {
      assert.equal(button.getAttribute('data-theme-part'), 'button')
      assert.equal(button.getAttribute('data-theme-variant'), 'tab')
    }
    assert.equal(buttons[0].getAttribute('aria-selected'), 'true')
  })

  test('SegmentedTabs defaults to the segmented variant', () => {
    const view = render(<SegmentedTabs tabs={[{id: 'a', label: 'A'}]} value="a" onChange={() => {}} idPrefix="sample" panelId="sample-panel" label="示例页签" className="listening-period" />)
    const root = view.container.querySelector('.segmented-tabs') as HTMLElement | null
    assert.equal(root?.getAttribute('data-theme-variant'), 'segmented')
  })

  test('LibraryEntry marks collection cards but leaves sidebar rows unmarked', () => {
    const card = render(<LibraryEntry title="歌单" subtitle="0 首" cover={<span />} onOpen={() => {}} menu={() => null} />)
    const root = card.container.querySelector('.library-entry') as HTMLElement | null
    assert.equal(root?.getAttribute('data-theme-part'), 'card')
    assert.equal(root?.getAttribute('data-theme-variant'), 'collection')
    cleanup()
    const row = render(<LibraryEntry title="歌单" subtitle="0 首" cover={<span />} sidebar onOpen={() => {}} menu={() => null} />)
    const sidebarRoot = row.container.querySelector('.library-entry') as HTMLElement | null
    assert.equal(sidebarRoot?.getAttribute('data-theme-part'), null)
    assert.equal(sidebarRoot?.getAttribute('data-theme-variant'), null)
  })

  test('LocateCurrentButton defaults to the icon button variant for large-screen callers', () => {
    const view = render(<LocateCurrentButton playingIndex={2} onLocate={() => {}} />)
    const button = view.container.querySelector('button') as HTMLButtonElement | null
    assert.equal(button?.getAttribute('data-theme-part'), 'button')
    assert.equal(button?.getAttribute('data-theme-variant'), 'icon')
  })

  test('sidebars, desktop titlebar and toolbar buttons expose their public parts', async () => {
    const root = process.cwd()
    const source = async (path: string) => await readFile(join(root, path), 'utf8')
    const app = await source('src/app/App.tsx')
    assert.match(app, /className="rail"[\s\S]{0,80}data-theme-part="sidebar" data-theme-variant="rail"/)
    assert.match(app, /className="library-panel"[\s\S]{0,120}data-theme-part="sidebar" data-theme-variant="library"/)
    assert.match(app, /className=\{`queue-drawer[^]*?data-theme-part="sidebar"[^]*?data-theme-variant="queue"/)
    const titlebar = await source('src/shared/DesktopTitleBar.tsx')
    assert.match(titlebar, /className="desktop-titlebar"[^>]*data-theme-part="titlebar" data-theme-variant="desktop"/)
    const locate = await source('src/shared/LocateCurrentButton.tsx')
    assert.match(locate, /themeVariant = 'icon'/)
    assert.match(locate, /data-theme-part="button" data-theme-variant=\{themeVariant\}/)
    const downloads = await source('src/features/downloads/DownloadsView.tsx')
    assert.equal((downloads.match(/data-theme-variant="toolbar"/g) || []).length, 9)
    assert.equal((downloads.match(/data-theme-variant="icon"/g) || []).length, 0)
  })
})
