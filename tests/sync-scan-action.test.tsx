// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import type {ReactNode} from 'react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {SyncConfigTransfer} from '../src/features/sync/SyncConfigTransfer'
import {SyncScanAction} from '../src/features/sync/SyncScanAction'

const {previewMock, importMock, epoch, platform} = vi.hoisted(() => ({
  previewMock: vi.fn(),
  importMock: vi.fn(),
  epoch: {value: 1},
  platform: {android: true, large: false}
}))

vi.mock('../src/services/sync', () => ({
  syncConfigExport: vi.fn(),
  syncConfigPreview: (...args: unknown[]) => previewMock(...args),
  syncConfigImport: (...args: unknown[]) => importMock(...args)
}))
vi.mock('../src/services/accountScope', () => ({accountEpoch: () => epoch.value}))
vi.mock('../src/services/userErrors', () => ({syncErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error))}))
vi.mock('../src/services/platform', () => ({
  get isAndroid() {
    return platform.android
  },
  get isLargeScreen() {
    return platform.large
  }
}))
vi.mock('../src/shared/icons', () => {
  const Icon = () => null
  return {Check: Icon, Copy: Icon, LoaderCircle: Icon, QrCode: Icon, RefreshCw: Icon, ScanSearch: Icon}
})
vi.mock('../src/shared/CollectionDialog', () => ({
  CollectionDialog: ({title, children, onClose, onRequestClose}: {title: string; children: ReactNode; onClose: () => void; onRequestClose?: () => void}) => (
    <div role="dialog" aria-label={title}>
      <button type="button" aria-label="dialog-close" onClick={onRequestClose ?? onClose} />
      {children}
    </div>
  )
}))

type Fixture = {payload: string; level: 'M'; modules: string[]}
const fixtures = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/qr-sync-payloads.json'), 'utf8')) as Record<'typical' | 'longer', Fixture>

type Frame = {data: Uint8ClampedArray<ArrayBuffer>; width: number; height: number}
function frame(fixture: Fixture, width = 640, height = 480, scale = 4): Frame {
  const modules = fixture.modules.length
  const total = (modules + 8) * scale
  const left = Math.floor((width - total) / 2)
  const top = Math.floor((height - total) / 2)
  const data = new Uint8ClampedArray(new ArrayBuffer(width * height * 4)).fill(255)
  for (let row = 0; row < modules; row++) {
    for (let column = 0; column < modules; column++) {
      if (fixture.modules[row][column] !== '1') continue
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const index = ((top + (4 + row) * scale + dy) * width + left + (4 + column) * scale + dx) * 4
          data[index] = data[index + 1] = data[index + 2] = 0
        }
      }
    }
  }
  return {data, width, height}
}

const control = {
  frame: {data: new Uint8ClampedArray(new ArrayBuffer(64 * 48 * 4)).fill(255), width: 64, height: 48} as Frame,
  mediaDevices: undefined as MediaDevices | undefined,
  tracks: [] as {onended: null | (() => void); stop: ReturnType<typeof vi.fn>}[]
}
function installCamera() {
  const t = {onended: null as null | (() => void), stop: vi.fn()}
  control.tracks.push(t)
  control.mediaDevices = {getUserMedia: vi.fn(async () => ({getTracks: () => [t]}) as unknown as MediaStream)} as unknown as MediaDevices
  Object.defineProperty(navigator, 'mediaDevices', {configurable: true, get: () => control.mediaDevices})
  return t
}

beforeEach(() => {
  previewMock.mockReset()
  importMock.mockReset()
  epoch.value = 1
  platform.android = true
  platform.large = false
  control.tracks = []
  control.frame = {data: new Uint8ClampedArray(new ArrayBuffer(64 * 48 * 4)).fill(255), width: 64, height: 48}
  installCamera()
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
  vi.restoreAllMocks()
})

describe('SyncScanAction', () => {
  test('only appears on Android phones and tablets with camera support', () => {
    const first = render(<SyncScanAction accept={vi.fn()} />)
    expect(screen.getByRole('button', {name: '扫码'})).toBeTruthy()
    first.unmount()

    platform.android = false
    const desktop = render(<SyncScanAction accept={vi.fn()} />)
    expect(screen.queryByRole('button', {name: '扫码'})).toBeNull()
    desktop.unmount()
    platform.android = true

    platform.large = true
    const car = render(<SyncScanAction accept={vi.fn()} />)
    expect(screen.queryByRole('button', {name: '扫码'})).toBeNull()
    car.unmount()
    platform.large = false

    control.mediaDevices = undefined
    render(<SyncScanAction accept={vi.fn()} />)
    expect(screen.queryByRole('button', {name: '扫码'})).toBeNull()
  })

  test('passes the decoded payload to the shared accept callback and closes the scanner', async () => {
    control.frame = frame(fixtures.typical)
    const accept = vi.fn()
    render(<SyncScanAction accept={accept} />)
    screen.getByRole('button', {name: '扫码'}).click()
    const scanner = await screen.findByRole('dialog', {name: '扫描配置二维码'})
    expect(scanner).toBeTruthy()
    await waitFor(() => expect(accept).toHaveBeenCalledTimes(1))
    expect(accept).toHaveBeenCalledWith(fixtures.typical.payload)
    expect(control.tracks[0].stop).toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog', {name: '扫描配置二维码'})).toBeNull())
  })

  test('falls back to the paste dialog without calling accept when the camera is denied', async () => {
    ;(control.mediaDevices!.getUserMedia as ReturnType<typeof vi.fn>).mockRejectedValue({name: 'NotAllowedError'})
    const accept = vi.fn()
    render(<SyncScanAction accept={accept} />)
    screen.getByRole('button', {name: '扫码'}).click()
    expect((await screen.findByRole('alert')).textContent).toContain('未获得相机权限')
    fireEvent.click(screen.getByRole('button', {name: '改用粘贴导入'}))
    expect(accept).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', {name: '扫描配置二维码'})).toBeNull()
  })
})

describe('SyncConfigTransfer scan integration', () => {
  test('a scanned payload goes through the same preview and import callbacks as pasted text', async () => {
    const preview = {url: 'https://dav.jianguoyun.com/dav/', username: 'me@example.com', history: true, statistics: false, issuedAt: '2026-12-31T11:30:00Z', expiresAt: '2026-12-31T11:40:00Z', replacesExisting: false}
    previewMock.mockResolvedValue(preview)
    importMock.mockResolvedValue({})
    control.frame = frame(fixtures.typical)
    const onImported = vi.fn(async () => {})
    const onClose = vi.fn()
    render(<SyncConfigTransfer mode="import" onClose={onClose} onImported={onImported} renderScan={accept => <SyncScanAction accept={accept} />} />)
    screen.getByRole('button', {name: '扫码'}).click()
    await waitFor(() => expect(previewMock).toHaveBeenCalledWith(fixtures.typical.payload))
    expect(importMock).not.toHaveBeenCalled()
    await act(async () => {
      screen.getByRole('button', {name: '导入并同步'}).click()
    })
    await waitFor(() => expect(importMock).toHaveBeenCalledWith(fixtures.typical.payload, false))
    expect(onImported).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).not.toContain('password')
  })

  test('keeps the paste textarea available after leaving the scanner', async () => {
    ;(control.mediaDevices!.getUserMedia as ReturnType<typeof vi.fn>).mockRejectedValue({name: 'NotFoundError'})
    render(<SyncConfigTransfer mode="import" onClose={vi.fn()} onImported={vi.fn(async () => {})} renderScan={accept => <SyncScanAction accept={accept} />} />)
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    screen.getByRole('button', {name: '扫码'}).click()
    expect((await screen.findByRole('alert')).textContent).toContain('未检测到可用相机')
    fireEvent.click(screen.getByRole('button', {name: '改用粘贴导入'}))
    expect(screen.queryByRole('dialog', {name: '扫描配置二维码'})).toBeNull()
    expect(screen.getByRole('textbox')).toBe(textarea)
  })
})
