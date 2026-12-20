// @vitest-environment jsdom
import {cleanup, render} from '@testing-library/react'
import {afterEach, describe, expect, test} from 'vitest'
import {installDirectionalFocus} from '../src/large-screen/focus'
import {renderLargeSharedDialog} from '../src/large-screen/largeSharedDialog'
import {CompositionLyricsPanel} from '../src/features/settings/CompositionEditorPanels'
import {SharedDialog, SharedDialogProvider} from '../src/shared/SharedDialog'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

function bounds(element: HTMLElement, left: number, top: number, width: number, height: number) {
  const rect = {left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({})}
  Object.defineProperty(element, 'getBoundingClientRect', {configurable: true, value: () => rect})
  Object.defineProperty(element, 'getClientRects', {configurable: true, value: () => [rect]})
}

describe('R46 car editor regressions', () => {
  test('100% lyric scale keeps reset available when an explicit override can be cleared', () => {
    const noop = () => undefined
    const view = render(<CompositionLyricsPanel scalePercent={100} disabled={false} resetAvailable={false} onChange={noop} onReset={noop} />)
    expect(view.queryByRole('button', {name: '重置歌词字号'})).toBeNull()
    view.rerender(<CompositionLyricsPanel scalePercent={100} disabled={false} resetAvailable onChange={noop} onReset={noop} />)
    expect(view.getByRole('button', {name: '重置歌词字号'})).not.toBeNull()
  })

  test('large shared dialog forwards layerClassName to the overlay layer', () => {
    const view = render(
      <SharedDialogProvider renderer={renderLargeSharedDialog}>
        <SharedDialog title="搭配编辑器" className="composition-dialog" layerClassName="composition-editor-layer" onClose={() => undefined}>
          <div className="composition-editor">正文</div>
        </SharedDialog>
      </SharedDialogProvider>
    )
    const dialog = view.getByRole('dialog', {name: '搭配编辑器'})
    const layer = dialog.closest('.composition-editor-layer')
    expect(layer).not.toBeNull()
    expect(layer?.classList.contains('large-scrim')).toBe(true)
    expect(layer?.querySelector('.composition-editor')).not.toBeNull()
  })

  test('modal direction keys leave a nested preview player region instead of trapping focus', () => {
    const root = document.createElement('div')
    document.body.appendChild(root)
    const modal = document.createElement('section')
    modal.className = 'large-dialog composition-dialog'
    modal.setAttribute('aria-modal', 'true')
    bounds(modal, 0, 0, 1280, 720)
    root.appendChild(modal)
    const editor = document.createElement('div')
    editor.className = 'composition-editor'
    modal.appendChild(editor)

    const button = (id: string, className: string, left: number, top: number, width: number, height: number, parent: HTMLElement) => {
      const element = document.createElement('button')
      element.type = 'button'
      element.className = className
      element.dataset.focus = id
      element.textContent = id
      bounds(element, left, top, width, height)
      parent.appendChild(element)
      return element
    }
    const lyricsCategory = button('composition-category-lyrics', 'composition-category', 700, 260, 500, 69, editor)
    const slider = document.createElement('input')
    slider.type = 'range'
    slider.dataset.focus = 'composition-lyric-scale'
    bounds(slider, 700, 360, 500, 24)
    editor.appendChild(slider)
    const preview = document.createElement('div')
    preview.className = 'composition-preview-surface'
    editor.appendChild(preview)
    const playerInfo = document.createElement('div')
    playerInfo.className = 'large-player-info'
    preview.appendChild(playerInfo)
    const progress = document.createElement('input')
    progress.type = 'range'
    progress.dataset.focus = 'visual:progress'
    bounds(progress, 90, 430, 240, 13)
    playerInfo.appendChild(progress)
    const play = button('visual:play', 'visual-host-control', 207, 449, 31, 31, playerInfo)
    const widgetsCategory = button('composition-category-widgets', 'composition-category', 700, 440, 500, 69, editor)
    const advancedCategory = button('composition-category-advanced', 'composition-category', 700, 509, 500, 69, editor)

    const stop = installDirectionalFocus()
    const pressDown = () => {
      const target = document.activeElement as HTMLElement | null
      target?.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true, cancelable: true}))
    }
    try {
      lyricsCategory.focus()
      for (let step = 0; step < 5 && document.activeElement !== advancedCategory; step += 1) pressDown()
      expect(document.activeElement).toBe(advancedCategory)
      expect([slider, progress, play, widgetsCategory].some(element => element === document.activeElement)).toBe(false)
    } finally {
      stop()
    }
  })
})
