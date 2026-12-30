// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'

const fixture = vi.hoisted(() => ({
  desktopOutput: true,
  audioCommand: vi.fn(),
  nativeListen: vi.fn(),
  unlisten: vi.fn()
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: fixture.nativeListen
}))

vi.mock('../src/features/player/desktopOutput', () => ({
  get desktopOutput() {
    return fixture.desktopOutput
  },
  audioCommand: fixture.audioCommand
}))

describe('OutputSettings', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.resetModules()
    fixture.desktopOutput = true
    fixture.audioCommand.mockReset()
    fixture.nativeListen.mockReset()
    fixture.unlisten.mockReset()
  })

  test('uses documentEvents.listen so pagehide and unmount release the native listener without leaking', async () => {
    vi.stubGlobal('__BM_ENDPOINTS__', true)
    let resolveListen!: (fn: () => void) => void
    fixture.nativeListen.mockImplementation(
      () =>
        new Promise<() => void>(resolve => {
          resolveListen = resolve
        })
    )
    fixture.audioCommand.mockResolvedValue({devices: [{label: 'USB DAC', value: 'usb'}], pin: '', lost: false})

    const {OutputSettings} = await import('../src/features/settings/OutputSettings')
    const view = render(<OutputSettings />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(fixture.nativeListen).toHaveBeenCalledWith('desktop-endpoints-changed', expect.any(Function))

    // Unmount / pagehide BEFORE native listen resolves must still release the late subscription.
    window.dispatchEvent(new Event('pagehide'))
    view.unmount()
    await act(async () => {
      resolveListen(fixture.unlisten)
      await Promise.resolve()
    })
    expect(fixture.unlisten).toHaveBeenCalledTimes(1)
  })

  test('concurrent refresh does not swallow select() failure error and stale refresh does not clobber selected pin', async () => {
    vi.stubGlobal('__BM_ENDPOINTS__', true)
    let emitEndpointsChanged!: () => void
    fixture.nativeListen.mockImplementation(async (_event: string, handler: () => void) => {
      emitEndpointsChanged = handler
      return fixture.unlisten
    })

    const initial = {
      devices: [
        {label: 'USB DAC', value: 'usb'},
        {label: 'Speakers', value: 'spk'}
      ],
      pin: '',
      lost: false
    }
    let rejectSelect!: (err: Error) => void
    let resolveConcurrentRefresh!: (value: typeof initial) => void

    fixture.audioCommand
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSelect = reject
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveConcurrentRefresh = resolve
          })
      )

    const {OutputSettings} = await import('../src/features/settings/OutputSettings')
    render(<OutputSettings />)
    await act(async () => {
      await Promise.resolve()
    })

    const trigger = screen.getByRole('combobox', {name: '音频输出'})
    fireEvent.click(trigger)
    const usbOption = screen.getByRole('option', {name: 'USB DAC'})
    fireEvent.click(usbOption)

    // While select('usb') is in flight, an endpoint change event fires refresh().
    await act(async () => {
      emitEndpointsChanged()
      await Promise.resolve()
    })

    // select('usb') rejects -> error must be displayed even though refresh() ran concurrently.
    await act(async () => {
      rejectSelect(new Error('device busy'))
      await Promise.resolve()
    })
    expect(screen.getByRole('alert').textContent).toBe('切换失败，请检查设备连接')

    // Even when that concurrent refresh resolves afterward, it must not erase the switch failure error.
    await act(async () => {
      resolveConcurrentRefresh(initial)
      await Promise.resolve()
    })
    expect(screen.getByRole('alert').textContent).toBe('切换失败，请检查设备连接')

    // Next select succeeds while a refresh started during select resolves later with stale pin -> must keep new pin.
    let resolveSelectSuccess!: (value: typeof initial) => void
    let resolveStaleRefresh!: (value: typeof initial) => void
    fixture.audioCommand
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveSelectSuccess = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveStaleRefresh = resolve
          })
      )

    fireEvent.click(screen.getByRole('combobox', {name: '音频输出'}))
    fireEvent.click(screen.getByRole('option', {name: 'Speakers'}))
    await act(async () => {
      emitEndpointsChanged()
      await Promise.resolve()
    })
    await act(async () => {
      resolveSelectSuccess({...initial, pin: 'spk'})
      await Promise.resolve()
    })
    await act(async () => {
      resolveStaleRefresh({...initial, pin: ''})
      await Promise.resolve()
    })
    expect(screen.getByRole('combobox', {name: '音频输出'}).textContent).toContain('Speakers')
  })
})
