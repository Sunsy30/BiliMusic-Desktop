// @vitest-environment jsdom
import {cleanup, render} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import {organizerDrop, moveOrderItem} from '../src/shared/organizerOrder'

afterEach(() => {
  cleanup()
  delete (document as Partial<Document>).elementFromPoint
})
function gallery() {
  const v = render(
    <>
      <div data-gallery-line="" id="overlay" />
      <div id="list">
        <div data-window-spacer="" />
        <div data-gallery-line="">
          <div data-order-row="a" />
          <div data-order-row="b" />
        </div>
        <div data-gallery-line="">
          <div data-order-row="c" />
          <div data-order-row="d" />
        </div>
        <div data-window-spacer="" />
      </div>
    </>
  )
  const list = v.container.querySelector<HTMLElement>('#list')!
  const cards = [...list.querySelectorAll<HTMLElement>('[data-order-row]')]
  cards.forEach((card, i) => (card.getBoundingClientRect = () => new DOMRect((i % 2) * 110, Math.floor(i / 2) * 110, 100, 100)))
  const hit = vi.fn((x: number, y: number) => {
    if (y < 0) return list.firstElementChild!
    if (y >= 210) return list.lastElementChild!
    if (y >= 100 && y < 110) return list
    const n = y < 100 ? 0 : 2
    return x < 100 ? cards[n] : x >= 110 ? cards[n + 1] : cards[n].parentElement!
  })
  document.elementFromPoint = hit
  const drop = (x: number, y: number, source = 2, accepts = () => true) => organizerDrop(list, cards[source], {x, y}, cards[source].getBoundingClientRect(), true, false, accepts)
  return {drop, hit}
}
test('line gap selects adjacent card and preserves unmounted order and group boundaries', () => {
  const {drop, hit} = gallery()
  const target = drop(105, 50)
  expect(target?.id).toBe('a')
  expect(target?.position).toBe('after')
  const rows = ['first', 'a', 'b', 'c', 'd', 'last'].map(id => ({id, name: id}))
  expect(moveOrderItem(rows, 'c', target!.id, target!.position).map(row => row.id)).toEqual(['first', 'a', 'c', 'b', 'd', 'last'])
  expect(drop(105, 50, 2, () => false)).toBeUndefined()
  expect(drop(105, 50, 0)).toBeUndefined()
  hit.mockReturnValueOnce(document.querySelector('#overlay')!)
  expect(drop(105, 50)).toBeUndefined()
})
test('edges skip virtual spacers and line wrappers but stay within the near edge', () => {
  const {drop} = gallery()
  expect(drop(50, -25)?.id).toBe('a')
  expect(drop(50, -25)?.position).toBe('before')
  expect(drop(150, 235)?.id).toBe('d')
  expect(drop(150, 235)?.position).toBe('after')
  expect(drop(150, 270)).toBeUndefined()
  expect(drop(50, -25, 0)).toBeUndefined()
})
