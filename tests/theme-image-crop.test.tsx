// @vitest-environment jsdom
import assert from 'node:assert/strict'
import {useState} from 'react'
import {cleanup, fireEvent, render} from '@testing-library/react'
import {afterEach, test, vi} from 'vitest'
import {ThemeImageCrop} from '../src/features/settings/ThemeImageCrop'
import {cropBox, importThemeImage, transformCrop, type Crop} from '../src/features/settings/themeImageCropModel'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('the crop stays in bounds, preserving the target aspect and the selected anchor', () => {
  const start = {x: 0.5, y: 0.5, zoom: 1}
  const box = cropBox(2, 1, start)
  assert.deepEqual(box, {left: 0.25, top: 0, width: 0.5, height: 1})
  const zoomed = transformCrop(start, box, 2, 0, 0, 1, 1)
  assert.deepEqual(cropBox(2, 1, zoomed), {left: 0.5, top: 0.5, width: 0.25, height: 0.5})
  assert.deepEqual(transformCrop(start, box, 20, -10, 10), {zoom: 4, x: 0, y: 1})
  assert.deepEqual(cropBox(1, 2, start), {left: 0, top: 0.25, width: 1, height: 0.5})
})

function fixture() {
  function Editor() {
    const [crop, setCrop] = useState<Crop>({x: 0.5, y: 0.5, zoom: 1})
    return <ThemeImageCrop url="blob:photo" aspect={1} crop={crop} onChange={setCrop} />
  }
  const view = render(<Editor />)
  const surface = view.getByRole('button')
  const image = surface.querySelector('img')!
  Object.defineProperties(image, {naturalWidth: {value: 400}, naturalHeight: {value: 200}})
  fireEvent.load(image)
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 200))
  const slider = view.getByRole('slider') as HTMLInputElement
  const frame = surface.querySelector<HTMLElement>('.theme-crop-box')!
  return {frame, slider, surface}
}

test('keyboard positioning releases remote arrows after confirmation and exposes zoom', () => {
  const {frame, slider, surface} = fixture()
  assert.equal(frame.style.left, '25%')
  assert.equal(fireEvent.keyDown(surface, {key: 'ArrowRight'}), true)
  fireEvent.click(surface)
  assert.equal(fireEvent.keyDown(surface, {key: 'ArrowRight'}), false)
  assert.equal(frame.style.left, '27%')
  fireEvent.click(surface)
  assert.equal(fireEvent.keyDown(surface, {key: 'ArrowRight'}), true)
  fireEvent.change(slider, {target: {value: '200'}})
  assert.equal(slider.getAttribute('aria-valuetext'), '200%')
  assert.equal(frame.style.width, '25%')
})

test('a corner resize anchors the opposite corner; a second contact enters pinch mode and releases cleanly', () => {
  const {frame, slider, surface} = fixture()
  vi.stubGlobal(
    'PointerEvent',
    class extends MouseEvent {
      readonly pointerId: number
      constructor(type: string, init: PointerEventInit) {
        super(type, init)
        this.pointerId = init.pointerId ?? 0
      }
    }
  )
  const corner = frame.querySelector<HTMLElement>('[data-corner="se"]')!
  const contact = (pointerId: number, clientX: number, clientY: number) => ({pointerId, clientX, clientY, button: 0, pointerType: 'touch'})
  fireEvent.pointerDown(corner, contact(1, 300, 200))
  fireEvent.pointerMove(surface, contact(1, 200, 100))
  assert.equal(slider.value, '200')
  assert.equal(frame.style.left, '25%')
  assert.equal(frame.style.top, '0%')
  fireEvent.pointerDown(surface, contact(2, 100, 100))
  fireEvent.pointerMove(surface, contact(2, 0, 100))
  assert.equal(slider.value, '400')
  fireEvent.pointerCancel(surface, contact(2, 0, 100))
  fireEvent.pointerMove(surface, contact(1, 400, 200))
  assert.equal(frame.style.left, '68.75%')
  fireEvent.pointerUp(surface, contact(1, 400, 200))
  fireEvent.pointerMove(surface, contact(1, 200, 100))
  assert.equal(frame.style.left, '68.75%')
})

test('reject spoofed SVG and high-pixel-count PNG before any browser decoder runs', async () => {
  const malicious = new File(['<svg xmlns="http://www.w3.org/2000/svg"><image href="x"/></svg>'], 'photo.jpg', {type: 'image/jpeg'})
  await assert.rejects(importThemeImage(malicious), /JPG/)
  const bytes = new Uint8Array(32)
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
  new DataView(bytes.buffer).setUint32(16, 10000)
  new DataView(bytes.buffer).setUint32(20, 10000)
  await assert.rejects(importThemeImage(new File([bytes], 'photo.png')), /尺寸/)
})
