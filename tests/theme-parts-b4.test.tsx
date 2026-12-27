// @vitest-environment jsdom
import assert from 'node:assert/strict'
import {readdir, readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {cleanup, render} from '@testing-library/react'
import {afterEach, describe, test, vi} from 'vitest'

vi.stubGlobal('matchMedia', (media: string) => ({media, matches: false, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false}))
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}

const {LocateCurrentButton} = await import('../src/shared/LocateCurrentButton')
const {CreatorVideoSort} = await import('../src/features/collections/CreatorVideoSort')
const {VisibilityControls} = await import('../src/shared/VisibilityControls')

afterEach(() => {
  cleanup()
})

const ROOT = process.cwd()
const source = async (path: string) => await readFile(join(ROOT, path), 'utf8')

describe('M1 B4 toolbar button markers', () => {
  test('LocateCurrentButton keeps icon for large-screen defaults and opts into toolbar for reused toolbars', () => {
    const fallback = render(<LocateCurrentButton playingIndex={1} onLocate={() => {}} />)
    const fallbackButton = fallback.container.querySelector('button') as HTMLButtonElement | null
    assert.equal(fallbackButton?.getAttribute('data-theme-part'), 'button')
    assert.equal(fallbackButton?.getAttribute('data-theme-variant'), 'icon')
    cleanup()
    const toolbar = render(<LocateCurrentButton playingIndex={1} onLocate={() => {}} themeVariant="toolbar" />)
    const toolbarButton = toolbar.container.querySelector('button') as HTMLButtonElement | null
    assert.equal(toolbarButton?.getAttribute('data-theme-part'), 'button')
    assert.equal(toolbarButton?.getAttribute('data-theme-variant'), 'toolbar')
  })

  test('CreatorVideoSort remains unmarked by default and marks toolbar buttons when opted in', () => {
    const plain = render(<CreatorVideoSort order="pubdate" onChange={() => {}} />)
    for (const button of Array.from(plain.container.querySelectorAll('button'))) {
      assert.equal(button.getAttribute('data-theme-part'), null)
      assert.equal(button.getAttribute('data-theme-variant'), null)
    }
    cleanup()
    const toolbar = render(<CreatorVideoSort order="pubdate" onChange={() => {}} themeVariant="toolbar" />)
    const buttons = Array.from(toolbar.container.querySelectorAll('button'))
    assert.equal(buttons.length, 2)
    for (const button of buttons) {
      assert.equal(button.getAttribute('data-theme-part'), 'button')
      assert.equal(button.getAttribute('data-theme-variant'), 'toolbar')
    }
    assert.equal(buttons[0].getAttribute('aria-pressed'), 'true')
  })

  test('VisibilityControls remains unmarked by default and marks its toolbar action when opted in', () => {
    const plain = render(<VisibilityControls scope="playlist:sample" rules={[]} shown={false} onShow={() => {}} tracks={[]} />)
    const plainButton = plain.container.querySelector('button') as HTMLButtonElement | null
    assert.equal(plainButton?.getAttribute('data-theme-part'), null)
    cleanup()
    const toolbar = render(<VisibilityControls scope="playlist:sample" rules={[]} shown={false} onShow={() => {}} tracks={[]} themeVariant="toolbar" />)
    const toolbarButton = toolbar.container.querySelector('button') as HTMLButtonElement | null
    assert.equal(toolbarButton?.getAttribute('data-theme-part'), 'button')
    assert.equal(toolbarButton?.getAttribute('data-theme-variant'), 'toolbar')
  })

  test('non-large-screen library, creator and download toolbars use toolbar and primary markers', async () => {
    const library = await source('src/features/library/LibraryView.tsx')
    assert.match(library, /className="collection-primary" data-theme-part="button" data-theme-variant="primary"/)
    assert.match(library, /<ListSort entity=\{sortEntity\} customOrder=\{editable\} themeVariant="toolbar" \/>/)
    const creators = await source('src/features/collections/CreatorsView.tsx')
    assert.match(creators, /className="creator-resume"[^>]*data-theme-part="button" data-theme-variant="primary"/)
    assert.match(creators, /<CreatorVideoSort[^>]*themeVariant="toolbar"/)
    const downloads = await source('src/features/downloads/DownloadsView.tsx')
    assert.equal((downloads.match(/data-theme-variant="toolbar"/g) || []).length, 9)
    const search = await source('src/shared/ListSearch.tsx')
    assert.match(search, /data-theme-part="button" data-theme-variant="toolbar"/)
    const app = await source('src/app/App.tsx')
    assert.equal((app.match(/data-theme-variant="toolbar"/g) || []).length, 4)
  })

  test('large-screen files do not opt into B4 toolbar markers', async () => {
    const files = (await readdir(join(ROOT, 'src/large-screen'))).filter(name => name.endsWith('.tsx'))
    assert.ok(files.length > 0)
    for (const name of files) {
      const content = await source('src/large-screen/' + name)
      assert.equal(/themeVariant/.test(content), false, name)
      assert.equal(/data-theme-variant="toolbar"/.test(content), false, name)
    }
  })

  test('folder cards use plain menus and only the active folder toolbar opts in', async () => {
    const menu = await source('src/features/collections/CollectionFolderControls.tsx')
    assert.ok(menu.includes("themeVariant = 'plain'"))
    assert.ok(menu.includes("triggerAttributes={{'data-theme-variant': themeVariant}}"))
    for (const view of ['CreatorsView', 'CollectionsView']) {
      const code = await source('src/features/collections/' + view + '.tsx')
      assert.match(code, /<FolderMenu\s+themeVariant="toolbar"/)
      assert.doesNotMatch(code, /<FolderMenu[^>]*themeVariant[^>]*contextPosition/)
    }
  })

  test('playlist card and queue row menus stay plain while playlist toolbars opt into toolbar', async () => {
    const playlistEntry = await source('src/features/library/PlaylistEntry.tsx')
    assert.match(playlistEntry, /themeVariant = 'plain'/)
    assert.match(playlistEntry, /triggerAttributes=\{themeVariant === 'toolbar' \? \{'data-theme-variant': 'toolbar'\} : undefined\}/)
    assert.match(playlistEntry, /menu=\{position => <PlaylistMenu playlist=\{playlist\} contextPosition=\{position\} onOpen=\{onOpen\} onRemoved=\{onRemoved\} \/>\}/)
    assert.equal((playlistEntry.match(/themeVariant="toolbar"/g) || []).length, 0)
    const library = await source('src/features/library/LibraryView.tsx')
    assert.match(library, /<PlaylistMenu\s+playlist=\{playlist\}\s+themeVariant="toolbar"/)
    const linkedFolder = await source('src/features/library/LinkedFolderView.tsx')
    assert.match(linkedFolder, /<PlaylistMenu playlist=\{playlist\} onRefresh=\{refresh\} onRemoved=\{onUnlink\} themeVariant="toolbar" \/>/)
    const entryList = await source('src/features/player/EntryList.tsx')
    assert.equal(/data-theme-variant': 'toolbar'/.test(entryList), false)
    const queueList = await source('src/features/player/QueueList.tsx')
    assert.equal(/data-theme-variant': 'toolbar'/.test(queueList), false)
  })
})
