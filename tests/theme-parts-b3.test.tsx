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

afterEach(() => {
  cleanup()
})

describe('M1 B3 host DOM markers', () => {
  test('SegmentedTabs marks buttons as tab buttons in both variants', () => {
    for (const variant of ['segmented', 'line'] as const) {
      const view = render(
        <SegmentedTabs
          tabs={[
            {id: 'a', label: 'A'},
            {id: 'b', label: 'B'}
          ]}
          value="b"
          onChange={() => {}}
          idPrefix="sample"
          panelId="sample-panel"
          label="示例页签"
          className="listening-tabs"
          variant={variant}
        />
      )
      const root = view.container.querySelector('.segmented-tabs') as HTMLElement | null
      assert.equal(root?.getAttribute('data-theme-part'), 'tabs')
      assert.equal(root?.getAttribute('data-theme-variant'), variant)
      const buttons = Array.from(view.container.querySelectorAll('button'))
      assert.equal(buttons.length, 2)
      for (const button of buttons) {
        assert.equal(button.getAttribute('data-theme-part'), 'button')
        assert.equal(button.getAttribute('data-theme-variant'), 'tab')
      }
      assert.equal(buttons[0].getAttribute('aria-selected'), 'false')
      assert.equal(buttons[1].getAttribute('aria-selected'), 'true')
      cleanup()
    }
  })

  test('SegmentedTabs does not reuse plain buttons for tabs', async () => {
    const source = await readFile(join(process.cwd(), 'src/shared/SegmentedTabs.tsx'), 'utf8')
    assert.doesNotMatch(source, /data-theme-variant="plain"/)
    assert.match(source, /data-theme-part="button" data-theme-variant="tab"/)
  })

  test('only selected tab fills take over the host indicator', async () => {
    const {createExtensionTheme} = await import('../src/features/plugins/theme')
    const root = document.documentElement
    const controller = createExtensionTheme(root, document)
    const apply = (version: string, declarations: Record<string, string>, states = ['selected']) => {
      const styles = [{part: 'button', variant: 'tab', states, declarations}]
      assert.equal(controller.apply({plugin: 'test.theme', version, theme: {id: 'tabs', document: {light: {accent: '#D8202A'}, styles}, assets: {}}}, false), true)
    }
    const fill = {'background-color': 'var(--theme-accent)'}
    apply('1.0.0', fill, ['selected', 'hover'])
    assert.equal(root.dataset.themeTabFill, undefined)
    apply('1.0.1', fill)
    assert.equal(root.dataset.themeTabFill, '')
    apply('1.0.2', {color: 'var(--theme-text)'})
    assert.equal(root.dataset.themeTabFill, undefined)
    controller.clear()
    const css = await readFile(join(process.cwd(), 'src/styles/material-roles.css'), 'utf8')
    assert.ok(css.includes('[data-theme-tab-fill] .segmented-tabs > .segmented-tab-indicator'))
    const main = await readFile(join(process.cwd(), 'src/main.tsx'), 'utf8')
    const material = main.indexOf("import './styles/material-roles.css'")
    assert.ok(material > main.indexOf("import './styles/mobile-pages.css'"))
    assert.ok(material > main.indexOf("import './styles/tablet.css'"))
    assert.ok(material > main.indexOf("import './styles/theme-material.css'"))
  })
})
