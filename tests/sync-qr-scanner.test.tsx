// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {act, cleanup, render, screen, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {SyncQrScanner} from '../src/features/sync/SyncQrScanner'
import {classifyCameraError, scanCameraAvailable, scanFailureMessage, scanFrameSize} from '../src/features/sync/qrScan'

type Fixture = {payload: string; level: 'M'; modules: string[]}
const fixtures = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/qr-sync-payloads.json'), 'utf8')) as Record<'typical' | 'longer', Fixture>

type Frame = {data: Uint8ClampedArray<ArrayBuffer>; width: number; height: number}
function frame(fixture: Fixture, width = 640, height = 480, scale = 4): Frame {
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
const blank: Frame = {data: new Uint8ClampedArray(new ArrayBuffer(64 * 48 * 4)).fill(255), width: 64, height: 48}

const control = {
  frame: blank as Frame,
  mediaDevices: {getUserMedia: vi.fn()} as unknown as MediaDevices | undefined
}

function track() {
  const state = {onended: null as null | (() => void), stop: vi.fn(), kind: 'video', readyState: 'live'}
  return state
}
function streamOf(t = track()) {
  return {t, stream: {getTracks: () => [t]} as unknown as MediaStream}
}

beforeEach(() => {
  control.frame = blank
  const t = track()
  const {stream} = streamOf(t)
  control.mediaDevices = {getUserMedia: vi.fn(async () => stream)} as unknown as MediaDevices
  Object.defineProperty(navigator, 'mediaDevices', {configurable: true, get: () => control.mediaDevices})
  Object.defineProperty(window, 'isSecureContext', {configurable: true, value: true})
  Object.defineProperty(HTMLVideoElement.prototype, 'readyState', {configurable: true, get: () => 4})
  Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', {configurable: true, get: () => 640})
  Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', {configurable: true, get: () => 480})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
    getImageData: () => control.frame
  } as never)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('qrScan helpers', () => {
  test('classifies camera errors into user-facing reasons', () => {
    expect(classifyCameraError({name: 'NotAllowedError'})).toBe('denied')
    expect(classifyCameraError({name: 'SecurityError'})).toBe('denied')
    expect(classifyCameraError({name: 'NotFoundError'})).toBe('no-camera')
    expect(classifyCameraError({name: 'NotReadableError'})).toBe('busy')
    expect(classifyCameraError({name: 'AbortError'})).toBe('cancelled')
    expect(classifyCameraError({name: 'Unknown'})).toBe('stopped')
    expect(scanFailureMessage('denied')).toContain('粘贴导入')
  })

  test('requires getUserMedia and a secure context', () => {
    expect(scanCameraAvailable({getUserMedia: vi.fn()}, true)).toBe(true)
    expect(scanCameraAvailable({getUserMedia: undefined as never}, true)).toBe(false)
    expect(scanCameraAvailable({getUserMedia: vi.fn()}, false)).toBe(false)
  })

  test('caps the decode frame while keeping the aspect ratio', () => {
    expect(scanFrameSize(1280, 720)).toEqual({width: 800, height: 450})
    expect(scanFrameSize(640, 480)).toEqual({width: 640, height: 480})
  })
})

describe('SyncQrScanner', () => {
  test('scans a sync payload once, stops the camera and never renders the decoded text', async () => {
    const t = track()
    const {stream} = streamOf(t)
    ;(control.mediaDevices!.getUserMedia as ReturnType<typeof vi.fn>).mockResolvedValue(stream)
    control.frame = frame(fixtures.typical)
    const onScanned = vi.fn()
    const onClose = vi.fn()
    const onUsePaste = vi.fn()
    render(<SyncQrScanner onScanned={onScanned} onClose={onClose} onUsePaste={onUsePaste} />)
    await waitFor(() => expect(onScanned).toHaveBeenCalledTimes(1))
    expect(onScanned).toHaveBeenCalledWith(fixtures.typical.payload)
    expect(t.stop).toHaveBeenCalled()
    expect(control.mediaDevices!.getUserMedia).toHaveBeenCalledWith({video: expect.objectContaining({facingMode: {ideal: 'environment'}}), audio: false})
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(onScanned).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).not.toContain(fixtures.typical.payload)
    expect(document.body.textContent).not.toContain('password')
  })

  test('reports a denied camera permission and offers paste and retry', async () => {
    ;(control.mediaDevices!.getUserMedia as ReturnType<typeof vi.fn>).mockRejectedValue({name: 'NotAllowedError'})
    const onUsePaste = vi.fn()
    render(<SyncQrScanner onScanned={vi.fn()} onClose={vi.fn()} onUsePaste={onUsePaste} />)
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('未获得相机权限'))
    expect(screen.getByRole('button', {name: '继续扫描'})).toBeTruthy()
    screen.getByRole('button', {name: '改用粘贴导入'}).click()
    expect(onUsePaste).toHaveBeenCalledTimes(1)
  })

  test('reports a missing camera without a retry loop', async () => {
    ;(control.mediaDevices!.getUserMedia as ReturnType<typeof vi.fn>).mockRejectedValue({name: 'NotFoundError'})
    render(<SyncQrScanner onScanned={vi.fn()} onClose={vi.fn()} onUsePaste={vi.fn()} />)
    expect((await screen.findByRole('alert')).textContent).toContain('未检测到可用相机')
    expect(screen.queryByRole('button', {name: '继续扫描'})).toBeNull()
    expect(screen.getByRole('button', {name: '改用粘贴导入'})).toBeTruthy()
  })

  test('stops tracks when the page is hidden and restarts only on retry', async () => {
    const t = track()
    const {stream} = streamOf(t)
    const getUserMedia = control.mediaDevices!.getUserMedia as ReturnType<typeof vi.fn>
    getUserMedia.mockResolvedValue(stream)
    render(<SyncQrScanner onScanned={vi.fn()} onClose={vi.fn()} onUsePaste={vi.fn()} />)
    await screen.findByText('将二维码对准取景框')
    Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => 'hidden'})
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(t.stop).toHaveBeenCalledTimes(1)
    expect((await screen.findByRole('alert')).textContent).toContain('相机已停止')
    Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => 'visible'})
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1))
    screen.getByRole('button', {name: '继续扫描'}).click()
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2))
  })

  test('stops a late camera stream after the dialog closes without reporting a result', async () => {
    let resolveMedia: (stream: MediaStream) => void = () => {}
    ;(control.mediaDevices!.getUserMedia as ReturnType<typeof vi.fn>).mockReturnValue(new Promise(resolve => (resolveMedia = resolve)))
    const onScanned = vi.fn()
    const {unmount} = render(<SyncQrScanner onScanned={onScanned} onClose={vi.fn()} onUsePaste={vi.fn()} />)
    unmount()
    const t = track()
    resolveMedia(streamOf(t).stream)
    await waitFor(() => expect(t.stop).toHaveBeenCalled())
    expect(onScanned).not.toHaveBeenCalled()
  })

  test('stops the camera when the track ends externally', async () => {
    const t = track()
    ;(control.mediaDevices!.getUserMedia as ReturnType<typeof vi.fn>).mockResolvedValue(streamOf(t).stream)
    render(<SyncQrScanner onScanned={vi.fn()} onClose={vi.fn()} onUsePaste={vi.fn()} />)
    await screen.findByText('将二维码对准取景框')
    act(() => {
      t.onended?.()
    })
    expect((await screen.findByRole('alert')).textContent).toContain('相机已停止')
    expect(t.stop).toHaveBeenCalled()
  })

  test('times out when no QR code is recognized', async () => {
    vi.useFakeTimers()
    const t = track()
    ;(control.mediaDevices!.getUserMedia as ReturnType<typeof vi.fn>).mockResolvedValue(streamOf(t).stream)
    render(<SyncQrScanner onScanned={vi.fn()} onClose={vi.fn()} onUsePaste={vi.fn()} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000)
    })
    expect(screen.getByRole('alert').textContent).toContain('未识别到二维码')
    expect(t.stop).toHaveBeenCalled()
    expect(screen.getByRole('button', {name: '继续扫描'})).toBeTruthy()
  })

  test('hides the camera entry when the device has no getUserMedia', async () => {
    control.mediaDevices = undefined
    render(<SyncQrScanner onScanned={vi.fn()} onClose={vi.fn()} onUsePaste={vi.fn()} />)
    expect((await screen.findByRole('alert')).textContent).toContain('当前设备不支持相机扫码')
  })

  test('closing the dialog stops the active camera', async () => {
    const t = track()
    ;(control.mediaDevices!.getUserMedia as ReturnType<typeof vi.fn>).mockResolvedValue(streamOf(t).stream)
    const onClose = vi.fn()
    render(<SyncQrScanner onScanned={vi.fn()} onClose={onClose} onUsePaste={vi.fn()} />)
    await screen.findByText('将二维码对准取景框')
    screen.getByRole('button', {name: '取消'}).click()
    expect(t.stop).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
