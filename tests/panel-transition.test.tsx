// @vitest-environment jsdom
import {cleanup, render} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import {PanelTransition} from '../src/shared/PanelTransition'
import {popupOrigin} from '../src/shared/uiAdapter'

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
