// @vitest-environment jsdom
import {cleanup, render} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import {PanelTransition} from '../src/shared/PanelTransition'
import {placeMenu} from '../src/shared/uiStandard'
import {popupOrigin} from '../src/shared/popupOrigin'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
test('clamped popups grow from the corner nearest the pointer', () => {
  expect(popupOrigin(960, 700, 735, 440, 240, 280)).toBe('right bottom')
  expect(popupOrigin(5, 8, 8, 10, 240, 280)).toBe('left top')
})
test('closing content is inert and reversing the exit reuses the live node', () => {
  vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}))
  const show = (text: string) => <PanelTransition>{text && <button type="button">{text}</button>}</PanelTransition>
  const view = render(show('one'))
  const first = view.getByText('one')
  view.rerender(show('two'))
  expect(view.getByText('two') === first).toBe(true)
  view.rerender(show(''))
  expect(first.closest('[inert]') !== null).toBe(true)
  view.rerender(show('three'))
  expect(view.getByText('three') === first).toBe(true)
  expect(first.closest('[inert]') === null).toBe(true)
})

test('standard floating placement anchors the transition after computing the final position', async () => {
  const trigger = document.createElement('button')
  const panel = document.createElement('div')
  document.body.append(trigger, panel)
  trigger.getBoundingClientRect = () => new DOMRect(400, 100, 40, 40)
  Object.defineProperties(panel, {offsetWidth: {value: 180}, offsetHeight: {value: 120}})
  const release = placeMenu({trigger, panel, anchor: {left: 440, top: 146, anchorTop: 100}, matchWidth: false})
  try {
    await vi.waitFor(() => expect(panel.style.top).not.toBe(''))
    expect(panel.style.transformOrigin).toBe('right top')
  } finally {
    release()
    panel.remove()
    trigger.remove()
  }
})
