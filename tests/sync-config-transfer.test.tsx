// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import type {ReactNode} from 'react'
import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {SyncConfigTransfer} from '../src/features/sync/SyncConfigTransfer'

const {exportMock, previewMock, importMock, epoch, writeTextMock} = vi.hoisted(() => ({
  exportMock: vi.fn(),
  previewMock: vi.fn(),
  importMock: vi.fn(),
  epoch: {value: 1},
  writeTextMock: vi.fn()
}))

vi.mock('../src/services/sync', () => ({
  syncConfigExport: (...args: unknown[]) => exportMock(...args),
  syncConfigPreview: (...args: unknown[]) => previewMock(...args),
  syncConfigImport: (...args: unknown[]) => importMock(...args)
}))
vi.mock('../src/services/accountScope', () => ({accountEpoch: () => epoch.value}))
vi.mock('../src/services/userErrors', () => ({syncErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error))}))
vi.mock('../src/shared/icons', () => {
  const Icon = () => null
  return {Check: Icon, Copy: Icon, LoaderCircle: Icon, QrCode: Icon, RefreshCw: Icon, ScanSearch: Icon}
})
vi.mock('../src/shared/CollectionDialog', () => ({
  CollectionDialog: ({title, children, onClose}: {title: string; children: ReactNode; onClose: () => void}) => (
    <div role="dialog" aria-label={title}>
      <button type="button" aria-label="dialog-close" onClick={onClose} />
      {children}
    </div>
  )
}))
vi.mock('qrcode.react', () => ({
  QRCodeSVG: (props: {value: string; level: string; marginSize: number; size: number}) => <svg data-testid="config-qr" data-value={props.value} data-level={props.level} data-margin={props.marginSize} data-size={props.size} />
}))

const payload = JSON.stringify({
  v: 1,
  type: 'bilimusic.sync.webdav',
  provider: 'webdav',
  url: 'https://dav.jianguoyun.com/dav/',
  username: 'me@example.com',
  password: 'secret-app-password',
  history: true,
  statistics: false,
  issuedAt: '2026-12-31T11:30:00Z',
  expiresAt: '2026-12-31T11:40:00Z'
})
const exported = {
  payload,
  url: 'https://dav.jianguoyun.com/dav/',
  username: 'me@example.com',
  history: true,
  statistics: false,
  issuedAt: '2026-12-31T11:30:00Z',
  expiresAt: '2026-12-31T11:40:00Z'
}
const preview = {
  url: 'https://dav.jianguoyun.com/dav/',
  username: 'me@example.com',
  history: true,
  statistics: false,
  issuedAt: '2026-12-31T11:30:00Z',
  expiresAt: '2026-12-31T11:40:00Z',
  replacesExisting: false
}

beforeEach(() => {
  exportMock.mockReset()
  previewMock.mockReset()
  importMock.mockReset()
  writeTextMock.mockReset()
  epoch.value = 1
  Object.defineProperty(window.navigator, 'clipboard', {value: {writeText: writeTextMock}, configurable: true})
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

test('export shows a summary without the password and copies only when clicked', async () => {
  exportMock.mockResolvedValue(exported)
  render(<SyncConfigTransfer mode="export" onClose={vi.fn()} onImported={vi.fn()} />)
  const qr = await screen.findByTestId('config-qr')
  expect(qr.getAttribute('data-margin')).toBe('4')
  expect(qr.getAttribute('data-size')).toBe('320')
  expect(qr.getAttribute('data-level')).toBe('M')
  expect(qr.getAttribute('data-value')).toBe(payload)
  expect(screen.getByText('https://dav.jianguoyun.com/dav/')).toBeTruthy()
  expect(screen.getByText('me@example.com')).toBeTruthy()
  expect(screen.getByText('不同步')).toBeTruthy()
  expect(document.body.textContent).not.toContain('secret-app-password')
  expect(writeTextMock).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', {name: '复制配置文本'}))
  await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(payload))
  expect(await screen.findByText('已复制配置文本')).toBeTruthy()
})

test('long payloads suggest copying text while short payloads do not', async () => {
  exportMock.mockResolvedValue({...exported, payload: 'x'.repeat(1601)})
  const first = render(<SyncConfigTransfer mode="export" onClose={vi.fn()} onImported={vi.fn()} />)
  expect(await screen.findByText('配置文本较长，建议改用复制文本粘贴')).toBeTruthy()
  first.unmount()
  exportMock.mockResolvedValue({...exported, payload: 'x'.repeat(1600)})
  render(<SyncConfigTransfer mode="export" onClose={vi.fn()} onImported={vi.fn()} />)
  await screen.findByTestId('config-qr')
  expect(screen.queryByText('配置文本较长，建议改用复制文本粘贴')).toBeNull()
})

test('the QR can be zoomed to 380 and restored to 320', async () => {
  exportMock.mockResolvedValue(exported)
  render(<SyncConfigTransfer mode="export" onClose={vi.fn()} onImported={vi.fn()} />)
  await screen.findByTestId('config-qr')
  fireEvent.click(screen.getByRole('button', {name: '放大二维码'}))
  expect(screen.getByTestId('config-qr').getAttribute('data-size')).toBe('380')
  fireEvent.click(screen.getByRole('button', {name: '还原二维码大小'}))
  expect(screen.getByTestId('config-qr').getAttribute('data-size')).toBe('320')
})

test('countdown expires the payload and refresh exports a new one', async () => {
  vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'Date']})
  vi.setSystemTime(new Date('2026-12-31T11:30:00Z'))
  exportMock.mockResolvedValueOnce(exported).mockResolvedValueOnce({...exported, payload: 'fresh-payload', expiresAt: '2026-12-31T11:50:00Z'})
  render(<SyncConfigTransfer mode="export" onClose={vi.fn()} onImported={vi.fn()} />)
  await flush()
  expect(screen.getByTestId('config-qr')).toBeTruthy()
  expect(screen.getByText('有效期剩余 10:00')).toBeTruthy()
  act(() => {
    vi.advanceTimersByTime(61_000)
  })
  expect(screen.getByText('有效期剩余 8:59')).toBeTruthy()
  act(() => {
    vi.advanceTimersByTime(540_000)
  })
  expect(screen.queryByTestId('config-qr')).toBeNull()
  expect(screen.getByText('配置已过期，请在源设备重新生成。')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', {name: '刷新'}))
  await flush()
  expect(exportMock).toHaveBeenCalledTimes(2)
  expect(screen.getByTestId('config-qr').getAttribute('data-value')).toBe('fresh-payload')
})

test('export failure can be retried', async () => {
  exportMock.mockRejectedValueOnce(new Error('尚未连接云同步')).mockResolvedValueOnce(exported)
  render(<SyncConfigTransfer mode="export" onClose={vi.fn()} onImported={vi.fn()} />)
  expect(await screen.findByText('尚未连接云同步')).toBeTruthy()
  expect(screen.queryByTestId('config-qr')).toBeNull()
  fireEvent.click(screen.getByRole('button', {name: '重试'}))
  expect(await screen.findByTestId('config-qr')).toBeTruthy()
})

test('account changes clear the exported payload', async () => {
  exportMock.mockResolvedValue(exported)
  render(<SyncConfigTransfer mode="export" onClose={vi.fn()} onImported={vi.fn()} />)
  await screen.findByTestId('config-qr')
  act(() => {
    window.dispatchEvent(new Event('bilimusic-account-changing'))
  })
  expect(screen.queryByTestId('config-qr')).toBeNull()
  expect(exportMock).toHaveBeenCalledTimes(1)
})

test('import previews the pasted payload and imports without overwrite when unconfigured', async () => {
  previewMock.mockResolvedValue(preview)
  importMock.mockResolvedValue({})
  const onImported = vi.fn().mockResolvedValue(undefined)
  const onClose = vi.fn()
  render(<SyncConfigTransfer mode="import" onClose={onClose} onImported={onImported} />)
  const textarea = screen.getByPlaceholderText('粘贴从其它设备导出的配置文本')
  fireEvent.change(textarea, {target: {value: `  ${payload}  `}})
  fireEvent.click(screen.getByRole('button', {name: '解析'}))
  await waitFor(() => expect(previewMock).toHaveBeenCalledWith(payload))
  expect(await screen.findByText('将导入以下同步配置')).toBeTruthy()
  expect(screen.getByText('https://dav.jianguoyun.com/dav/')).toBeTruthy()
  expect(screen.getByText('me@example.com')).toBeTruthy()
  expect(screen.getByText('将导入以下同步配置').parentElement?.textContent).not.toContain('secret-app-password')
  expect(screen.queryByRole('checkbox')).toBeNull()
  fireEvent.click(screen.getByRole('button', {name: '导入并同步'}))
  await waitFor(() => expect(importMock).toHaveBeenCalledWith(payload, false))
  await waitFor(() => expect(onImported).toHaveBeenCalledTimes(1))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect((textarea as HTMLTextAreaElement).value).toBe('')
})

test('existing configuration requires explicit overwrite confirmation', async () => {
  previewMock.mockResolvedValue({...preview, replacesExisting: true})
  importMock.mockResolvedValue({})
  const onImported = vi.fn().mockResolvedValue(undefined)
  render(<SyncConfigTransfer mode="import" onClose={vi.fn()} onImported={onImported} />)
  fireEvent.change(screen.getByPlaceholderText('粘贴从其它设备导出的配置文本'), {target: {value: payload}})
  fireEvent.click(screen.getByRole('button', {name: '解析'}))
  expect(await screen.findByText(/本机已有同步配置，导入将覆盖当前配置并更换设备标识/)).toBeTruthy()
  const importButton = screen.getByRole('button', {name: '导入并同步'}) as HTMLButtonElement
  expect(importButton.disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox'))
  expect(importButton.disabled).toBe(false)
  fireEvent.click(importButton)
  await waitFor(() => expect(importMock).toHaveBeenCalledWith(payload, true))
})

test('preview failure shows the fixed message and offers no import', async () => {
  previewMock.mockRejectedValue(new Error('配置文本类型不受支持'))
  render(<SyncConfigTransfer mode="import" onClose={vi.fn()} onImported={vi.fn()} />)
  fireEvent.change(screen.getByPlaceholderText('粘贴从其它设备导出的配置文本'), {target: {value: payload}})
  fireEvent.click(screen.getByRole('button', {name: '解析'}))
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '配置文本类型不受支持')
  expect(screen.queryByRole('button', {name: '导入并同步'})).toBeNull()
  expect(importMock).not.toHaveBeenCalled()
})

test('import failure keeps the text and preview and does not report success', async () => {
  previewMock.mockResolvedValue(preview)
  importMock.mockRejectedValue(new Error('读取同步目录失败：认证失败'))
  const onImported = vi.fn().mockResolvedValue(undefined)
  const onClose = vi.fn()
  render(<SyncConfigTransfer mode="import" onClose={onClose} onImported={onImported} />)
  const textarea = screen.getByPlaceholderText('粘贴从其它设备导出的配置文本')
  fireEvent.change(textarea, {target: {value: payload}})
  fireEvent.click(screen.getByRole('button', {name: '解析'}))
  await screen.findByText('将导入以下同步配置')
  fireEvent.click(screen.getByRole('button', {name: '导入并同步'}))
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '读取同步目录失败：认证失败')
  expect((textarea as HTMLTextAreaElement).value).toBe(payload)
  expect(screen.getByText('将导入以下同步配置')).toBeTruthy()
  expect(onImported).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
})

test('scanned text uses the same parse callback as pasted text', async () => {
  previewMock.mockResolvedValue(preview)
  render(
    <SyncConfigTransfer
      mode="import"
      onClose={vi.fn()}
      onImported={vi.fn()}
      renderScan={accept => (
        <button type="button" onClick={() => accept('  scanned-payload  ')}>
          扫码
        </button>
      )}
    />
  )
  fireEvent.click(screen.getByRole('button', {name: '扫码'}))
  await waitFor(() => expect(previewMock).toHaveBeenCalledWith('scanned-payload'))
  expect((screen.getByPlaceholderText('粘贴从其它设备导出的配置文本') as HTMLTextAreaElement).value).toBe('  scanned-payload  ')
  expect(await screen.findByText('将导入以下同步配置')).toBeTruthy()
})

test('account changes clear pasted text and preview', async () => {
  previewMock.mockResolvedValue(preview)
  render(<SyncConfigTransfer mode="import" onClose={vi.fn()} onImported={vi.fn()} />)
  const textarea = screen.getByPlaceholderText('粘贴从其它设备导出的配置文本') as HTMLTextAreaElement
  fireEvent.change(textarea, {target: {value: payload}})
  fireEvent.click(screen.getByRole('button', {name: '解析'}))
  await screen.findByText('将导入以下同步配置')
  act(() => {
    window.dispatchEvent(new Event('bilimusic-account-changing'))
  })
  expect(textarea.value).toBe('')
  expect(screen.queryByText('将导入以下同步配置')).toBeNull()
})
