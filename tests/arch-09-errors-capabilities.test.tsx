// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {advanceAccountEpoch} from '../src/services/accountScope'
import {FeedbackEntryContext, useOpenFeedback, type FeedbackEntry} from '../src/shared/feedbackEntry'

const invoke = vi.hoisted(() => vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>())
const copyText = vi.hoisted(() => vi.fn<(text: string) => Promise<void>>())
const listen = vi.hoisted(() => vi.fn<() => Promise<() => void>>())

vi.mock('@tauri-apps/api/core', async load => ({
  ...(await load<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => true,
  invoke
}))
vi.mock('../src/shared/copyText', () => ({copyText}))
vi.mock('../src/shared/documentEvents', () => ({listen}))
vi.mock('../src/services/desktopApi', () => ({
  inDesktopShell: true,
  commandErrorMessage: (error: unknown) => (error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error))
}))

const {ActionableErrorBanner} = await import('../src/shared/ActionableErrorBanner')
const {FeedbackProvider} = await import('../src/features/settings/FeedbackSettings')
const {WindowCloseSettings} = await import('../src/features/settings/WindowCloseSettings')
const {SystemTitleLyricsSettings} = await import('../src/features/settings/SystemTitleLyricsSettings')
const {resetHostCapabilitiesCache} = await import('../src/services/hostCapabilities')

beforeEach(() => {
  invoke.mockReset()
  copyText.mockReset()
  copyText.mockResolvedValue(undefined)
  listen.mockReset()
  listen.mockResolvedValue(() => undefined)
  resetHostCapabilitiesCache()
  vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}))
  vi.stubGlobal('localStorage', {getItem: () => null, setItem() {}, removeItem() {}})
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ActionableErrorBanner', () => {
  test('renders L1 verification and retry actions and invokes openBiliVerification', async () => {
    invoke.mockResolvedValueOnce(undefined)
    const onRetry = vi.fn()
    render(<ActionableErrorBanner error={{code: 'bili_verification_required', message: 'B 站要求验证'}} context={{feature: '搜索视频', domain: 'catalog'}} onRetry={onRetry} />)
    const banner = screen.getByRole('alert')
    expect(banner.getAttribute('data-tier')).toBe('self_service')
    fireEvent.click(screen.getByRole('button', {name: '前往 B 站完成验证'}))
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('bili_open_verification_page'))
    fireEvent.click(screen.getByRole('button', {name: '已完成验证，继续'}))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  test('renders L3 unexpected feedback button with correlated operation ID and copies sanitized diagnostics', async () => {
    const operation = '550e8400-e29b-41d4-a716-446655440000'
    invoke.mockImplementation(async command => {
      if (command === 'diagnostic_environment') {
        return {osName: 'Linux', osVersion: '6.8', architecture: 'x86_64', webviewVersion: '120.0'}
      }
      return undefined
    })
    const opened: FeedbackEntry[] = []
    const onSkip = vi.fn()
    render(
      <FeedbackEntryContext.Provider value={entry => opened.push(entry ?? {})}>
        <ActionableErrorBanner
          error={{
            code: 'bili_unexpected_response',
            message: 'SESSDATA=leak_me; email=secret@example.com',
            httpStatus: 200,
            upstreamCode: -400,
            operation
          }}
          context={{feature: '歌单导入', domain: 'import'}}
          onSkip={onSkip}
        />
      </FeedbackEntryContext.Provider>
    )
    const banner = screen.getByRole('alert')
    expect(banner.getAttribute('data-tier')).toBe('unexpected')

    fireEvent.click(screen.getByRole('button', {name: '跳过当前继续'}))
    expect(onSkip).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', {name: '提交反馈（附诊断信息）'}))
    expect(opened).toHaveLength(1)
    expect(opened[0].operation).toBe(operation)
    expect(opened[0].title).toContain('歌单导入')

    fireEvent.click(screen.getByRole('button', {name: '复制诊断信息'}))
    await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1))
    const copied = copyText.mock.calls[0][0]
    expect(copied).toContain(operation)
    expect(copied).not.toContain('SESSDATA')
    expect(copied).not.toContain('leak_me')
    expect(copied).not.toContain('secret@example.com')
  })
})

describe('FeedbackSettings E-06 draft preservation and guest diagnostic summary', () => {
  test('preserves operation and title across login redirect and allows guest copy of sanitized diagnostic summary', async () => {
    const operation = '660e8400-e29b-41d4-a716-446655440001'
    let loggedIn = false
    const previewCalls: Record<string, unknown>[] = []

    invoke.mockImplementation(async (command, args) => {
      if (command === 'feedback_account') {
        return loggedIn ? {uid: '10086', accountSession: 'sess-1'} : null
      }
      if (command === 'account_session') return 'guest-session'
      if (command === 'diagnostic_environment') {
        return {osName: 'Linux', osVersion: '6.8', architecture: 'x86_64', webviewVersion: '120.0'}
      }
      if (command === 'diagnostics_recent') {
        return [{at: Date.UTC(2026, 0, 1), event: {operation, area: 'import', step: 'import-read', outcome: 'failed', code: 'bili_unexpected_response', http: 200}}]
      }
      if (command === 'get_feedback_policy') {
        return {version: '1', title: '隐私说明', sections: [['说明', '脱敏处理']]}
      }
      if (command === 'preview_feedback_diagnostic') {
        previewCalls.push(args ?? {})
        return {
          schemaVersion: 1,
          operation,
          records: [{at: Date.UTC(2026, 0, 1), event: {operation, area: 'import', step: 'import-read', outcome: 'failed', code: 'bili_unexpected_response'}}]
        }
      }
      return undefined
    })

    function Trigger() {
      const open = useOpenFeedback()
      return (
        <button type="button" onClick={() => open({title: '导入异常', operation})}>
          Open Feedback
        </button>
      )
    }

    const onLogin = vi.fn()
    render(
      <FeedbackProvider onLogin={onLogin}>
        <Trigger />
      </FeedbackProvider>
    )

    fireEvent.click(screen.getByRole('button', {name: 'Open Feedback'}))
    await waitFor(() => expect(screen.getByRole('button', {name: '复制诊断摘要'})).toBeTruthy())

    fireEvent.click(screen.getByRole('button', {name: '复制诊断摘要'}))
    await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1))
    const guestCopied = copyText.mock.calls[0][0]
    expect(guestCopied).toContain(operation)
    expect(guestCopied).toContain('bili_unexpected_response')

    fireEvent.click(screen.getByRole('button', {name: '登录 B 站'}))
    expect(onLogin).toHaveBeenCalledTimes(1)

    loggedIn = true
    advanceAccountEpoch()
    await act(async () => {
      window.dispatchEvent(new Event('bilimusic-account-changed'))
    })

    await waitFor(() => expect(previewCalls.length).toBeGreaterThanOrEqual(1))
    expect(previewCalls[0].operation).toBe(operation)
    expect((screen.getByDisplayValue('导入异常') as HTMLInputElement).value).toBe('导入异常')
  })
})

describe('HostCapabilities dynamic UI gating (D-11 linux tray & D-12 capability)', () => {
  test('exposes close-to-tray setting on desktop Linux when host reports system tray and hides it without tray', async () => {
    invoke.mockImplementation(async command => {
      if (command === 'host_capabilities') {
        return {
          platform: 'linux',
          hasSystemTray: true,
          supportsCloseToTray: true,
          supportsCloseAsk: false,
          supportsSystemTitleLyrics: false,
          supportsDesktopSleep: true,
          supportsMobileAudio: false,
          supportsFloatingLyrics: true,
          supportsGlobalShortcuts: true
        }
      }
      if (command === 'window_close_behavior') return 'exit'
      return undefined
    })

    const {unmount} = render(<WindowCloseSettings />)
    await waitFor(() => expect(screen.getByText('关闭窗口时')).toBeTruthy())
    unmount()

    resetHostCapabilitiesCache()
    invoke.mockImplementation(async command => {
      if (command === 'host_capabilities') {
        return {
          platform: 'linux',
          hasSystemTray: false,
          supportsCloseToTray: false,
          supportsCloseAsk: false,
          supportsSystemTitleLyrics: false,
          supportsDesktopSleep: true,
          supportsMobileAudio: false,
          supportsFloatingLyrics: true,
          supportsGlobalShortcuts: true
        }
      }
      return undefined
    })

    render(<WindowCloseSettings />)
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('host_capabilities', undefined, undefined))
    expect(screen.queryByText('关闭窗口时')).toBeNull()
  })

  test('gates SystemTitleLyricsSettings via host capabilities', async () => {
    invoke.mockImplementation(async command => {
      if (command === 'host_capabilities') {
        return {
          platform: 'linux',
          hasSystemTray: true,
          supportsCloseToTray: true,
          supportsCloseAsk: false,
          supportsSystemTitleLyrics: false,
          supportsDesktopSleep: true,
          supportsMobileAudio: false,
          supportsFloatingLyrics: true,
          supportsGlobalShortcuts: true
        }
      }
      return undefined
    })

    const {unmount} = render(<SystemTitleLyricsSettings />)
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('host_capabilities', undefined, undefined))
    expect(screen.queryByText('系统标题歌词')).toBeNull()
    unmount()

    resetHostCapabilitiesCache()
    invoke.mockImplementation(async command => {
      if (command === 'host_capabilities') {
        return {
          platform: 'android',
          hasSystemTray: false,
          supportsCloseToTray: false,
          supportsCloseAsk: false,
          supportsSystemTitleLyrics: true,
          supportsDesktopSleep: false,
          supportsMobileAudio: true,
          supportsFloatingLyrics: false,
          supportsGlobalShortcuts: false
        }
      }
      return undefined
    })

    render(<SystemTitleLyricsSettings />)
    await waitFor(() => expect(screen.getByText('系统标题歌词')).toBeTruthy())
  })
})
