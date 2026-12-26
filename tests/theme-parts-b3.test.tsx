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
})
