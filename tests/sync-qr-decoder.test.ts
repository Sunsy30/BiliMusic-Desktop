import {readFileSync} from 'node:fs'
import {describe, expect, test} from 'vitest'
import {decodeQr, type QrImageData} from '../src/features/sync/qrDecoder'

type Fixture = {payload: string; level: 'M'; modules: string[]}
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/qr-sync-payloads.json', import.meta.url), 'utf8')) as Record<'typical' | 'longer', Fixture>

/** Renders a QR module matrix as a dark-on-light RGBA frame with a 4-module quiet zone. */
function frame(fixture: Fixture, width = 640, height = 480, scale = 4): QrImageData {
  const modules = fixture.modules.length
  const quiet = 4
  const total = (modules + quiet * 2) * scale
  const left = Math.floor((width - total) / 2)
  const top = Math.floor((height - total) / 2)
  const data = new Uint8ClampedArray(new ArrayBuffer(width * height * 4)).fill(255)
  for (let row = 0; row < modules; row++) {
    for (let column = 0; column < modules; column++) {
      if (fixture.modules[row][column] !== '1') continue
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const index = ((top + (quiet + row) * scale + dy) * width + left + (quiet + column) * scale + dx) * 4
          data[index] = data[index + 1] = data[index + 2] = 0
        }
      }
    }
  }
  return {data, width, height}
}

describe('decodeQr', () => {
  test('decodes a typical sync-config payload frame', () => {
    expect(decodeQr(frame(fixtures.typical))).toBe(fixtures.typical.payload)
  })

  test('decodes a longer payload frame at a narrower module scale', () => {
    expect(decodeQr(frame(fixtures.longer, 640, 480, 4))).toBe(fixtures.longer.payload)
  })

  test('returns null for a blank frame', () => {
    expect(decodeQr({data: new Uint8ClampedArray(new ArrayBuffer(64 * 48 * 4)).fill(255), width: 64, height: 48})).toBeNull()
  })

  test('returns null for noise', () => {
    const width = 160
    const height = 120
    const data = new Uint8ClampedArray(new ArrayBuffer(width * height * 4))
    for (let index = 0; index < data.length; index += 4) {
      const value = (index * 2654435761) % 251
      data[index] = data[index + 1] = data[index + 2] = value
      data[index + 3] = 255
    }
    expect(decodeQr({data, width, height})).toBeNull()
  })
})
