// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {dispatchBack, installOverlayBack} from '../src/shared/overlayStack'

const feedbackMocks = vi.hoisted(() => {
  let resolveSend: ((value: {issueNumber: number; url: string}) => void) | undefined
  const sendFeedback = vi.fn(
    () =>
      new Promise<{issueNumber: number; url: string}>(resolve => {
        resolveSend = resolve
      })
  )
  return {
    sendFeedback,
    finishSend: () => resolveSend?.({issueNumber: 42, url: 'https://example.invalid/42'})
  }
})

vi.mock('@tauri-apps/api/core', () => ({isTauri: () => true}))
vi.mock('../src/services/platform', () => ({isLargeScreen: false, isMobile: false}))
vi.mock('../src/services/diagnosticEnvironment', () => ({
  readDiagnosticEnvironment: async () => ({os: 'macOS', arch: 'aarch64', version: '0.5.0'}),
  formatDiagnosticEnvironment: () => 'macOS aarch64 0.5.0'
}))
vi.mock('../src/services/feedback', () => ({
  openFeedbackLink: vi.fn(async () => {}),
  previewFeedbackDiagnostic: vi.fn(async () => ({summary: '', text: ''})),
  readFeedbackAccount: vi.fn(async () => ({
    uid: 1001,
    name: '测试用户',
    accountSession: 'acc-1001'
  })),
  readFeedbackPolicy: vi.fn(async () => ({
    version: '1',
    updatedAt: '2026-01-01',
    title: '隐私说明',
    summary: '测试说明',
    sections: []
  })),
  sendFeedback: feedbackMocks.sendFeedback
}))
vi.mock('../src/services/feedbackNotifications', () => ({
  feedbackNotificationsEnabled: () => false,
  feedbackNotificationsSupported: () => false,
  setFeedbackNotificationsEnabled: vi.fn()
}))

const {FeedbackProvider, FeedbackSettings} = await import('../src/features/settings/FeedbackSettings')
installOverlayBack()

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn(() => ({
      matches: true,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false
    }))
  })
})

afterEach(() => {
  feedbackMocks.sendFeedback.mockClear()
  cleanup()
  vi.restoreAllMocks()
})

describe('U-04: FeedbackProvider locks SharedDialog dismissal while sending feedback', () => {
  test('backdrop click and Escape/back-stack are blocked while feedback submission is in flight', async () => {
    render(
      <FeedbackProvider onLogin={() => {}}>
        <FeedbackSettings />
      </FeedbackProvider>
    )

    fireEvent.click(screen.getByRole('button', {name: '填写反馈'}))
    const dialog = await screen.findByRole('dialog', {name: '意见反馈'})
    expect(dialog).toBeTruthy()

    // Wait for policy + environment to load so submit button can be enabled
    const consentBox = await screen.findByRole('checkbox', {name: /同意/})
    fireEvent.click(consentBox)

    const titleInput = screen.getByLabelText('标题')
    const messageInput = screen.getByLabelText('描述')
    fireEvent.change(titleInput, {target: {value: '测试反馈标题'}})
    fireEvent.change(messageInput, {target: {value: '这是一段超过十个字符的详细复现步骤说明'}})

    const submitButton = document.querySelector<HTMLButtonElement>('form.feedback-form button[type="submit"]')!
    expect(submitButton).toBeTruthy()
    await waitFor(() => {
      expect(submitButton.disabled).toBe(false)
    })

    // Start submitting -> sending becomes true
    fireEvent.click(submitButton)
    await waitFor(() => {
      expect(feedbackMocks.sendFeedback).toHaveBeenCalledTimes(1)
    })

    // While sending: close button is removed (dismissible=false), backdrop click & Escape/back-stack are blocked
    expect(screen.queryByRole('button', {name: '关闭'})).toBeNull()
    const backdrop = document.querySelector('.collection-dialog-layer')!
    fireEvent.mouseDown(backdrop)
    expect(dispatchBack()).toBe(true)
    expect(screen.getByRole('dialog', {name: '意见反馈'})).toBeTruthy()

    // Resolve submission -> sending returns to false -> dialog can be closed cleanly
    await act(async () => {
      feedbackMocks.finishSend()
    })
    await waitFor(() => {
      expect(screen.getByRole('button', {name: '关闭'})).toBeTruthy()
    })
    expect(dispatchBack()).toBe(true)
    await waitFor(() => {
      expect(screen.queryByRole('dialog', {name: '意见反馈'})).toBeNull()
    })
  })
})
