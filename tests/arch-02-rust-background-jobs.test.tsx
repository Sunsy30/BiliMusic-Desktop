// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'

const state = vi.hoisted(() => ({
  calls: [] as {command: string; args: Record<string, unknown>}[],
  importListener: null as ((event: {payload: unknown}) => void) | null,
  downloadListener: null as ((event: {payload: unknown}) => void) | null,
  activeImportJob: null as Record<string, unknown> | null,
  trayScope: {epoch: 1, document: 'doc-1', session: 'sess-1', revision: 1, engine: 'eng-1', track: 'local:1'} as {epoch: number; document: string; session: string; revision: number; engine: string; track: string} | undefined
}))

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    state.calls.push({command, args})
    if (command === 'account_session') return 'session-1'
    if (command === 'playlist_import_scope') return 'profile-1'
    if (command === 'playlist_import_job_status') return state.activeImportJob
    if (command === 'playlist_import_job_start') {
      const request = args.request as {skipCurrent?: boolean}
      if (state.activeImportJob && request?.skipCurrent) {
        const rows = (state.activeImportJob.rows as Record<string, unknown>[]).map((row, idx) => (idx === 1 ? {...row, status: 'missing', message: '已手动跳过'} : row))
        state.activeImportJob = {...state.activeImportJob, state: 'matching', message: '正在匹配歌曲', error: null, rows}
      }
      return state.activeImportJob
    }
    if (command === 'download_queue_status') {
      return {busy: false, activeId: null, queuedCount: 0, pausedCount: 0, batch: null, enqueuedIds: []}
    }
    if (command === 'downloads_list') return []
    return null
  })
}))

vi.mock('@tauri-apps/api/event', () => ({
  emitTo: vi.fn(async () => undefined),
  listen: vi.fn(async (event: string, handler: (payload: {payload: unknown}) => void) => {
    if (event === 'playlist-import-job-changed') state.importListener = handler
    if (event === 'download-queue-changed') state.downloadListener = handler
    return () => undefined
  })
}))

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({label: 'main'})
}))

vi.mock('../src/features/player/desktopOutput', async original => ({
  ...(await original<typeof import('../src/features/player/desktopOutput')>()),
  desktopAvailable: true,
  backgroundScope: () => state.trayScope,
  audioCommand: vi.fn(async () => true)
}))

vi.mock('../src/services/accountScope', async original => ({
  ...(await original<typeof import('../src/services/accountScope')>()),
  accountEpoch: () => 1
}))

vi.mock('../src/services/desktopApi', async original => ({
  ...(await original<typeof import('../src/services/desktopApi')>()),
  inDesktopShell: true
}))

const {ImportFavorites} = await import('../src/features/library/ImportFavorites')
const {usePlaylistImport, snapshotToImportJob} = await import('../src/services/playlistImport')
const {useTrayGrace} = await import('../src/app/useTrayGrace')
const {bootDownloadQueue, useDownloadBatch} = await import('../src/features/downloads/downloadBatch')
const {resolveUserError} = await import('../src/services/userErrors')

beforeEach(() => {
  state.calls = []
  state.activeImportJob = null
  usePlaylistImport.setState({job: null, scope: 'profile-1'})
  useDownloadBatch.setState({busy: false, batch: null, queued: [], active: null, activeId: null, queuedCount: 0, pausedCount: 0, pausedId: null, controlling: false})
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('ARCH-02 + E-02 batch: Rust persistent playlist import & self-service recovery', () => {
  test('paused job on VerificationRequired exposes verify, resume, and skip-current buttons', async () => {
    const pausedSnapshot = {
      id: 'job-verify',
      scope: 'profile-1',
      session: 'session-1',
      playlistId: 'import:job-verify',
      name: '千首外部歌单',
      source: 'netease',
      state: 'paused',
      message: 'B 站触发了安全验证，完成网页验证后即可继续',
      retries: 1,
      retryAt: null,
      error: {
        code: 'bili_verification_required',
        message: 'B 站触发了安全验证，完成网页验证后即可继续',
        retryable: false,
        stage: 'search',
        httpStatus: 412
      },
      rows: [
        {order: 0, entryId: 'e0', song: {sourceId: '1', title: '晴天', artists: ['周杰伦']}, status: 'saved', trackId: 'bilibili:BV1GJ411x7h7:101'},
        {order: 1, entryId: 'e1', song: {sourceId: '2', title: '夜曲', artists: ['周杰伦']}, status: 'pending'},
        {order: 2, entryId: 'e2', song: {sourceId: '3', title: '红豆', artists: ['王菲']}, status: 'pending'}
      ],
      entries: [
        {entryId: 'e0', playlistId: 'import:job-verify', order: 0, song: {sourceId: '1', title: '晴天', artists: ['周杰伦']}, trackId: 'bilibili:BV1GJ411x7h7:101', revision: '2'},
        {entryId: 'e1', playlistId: 'import:job-verify', order: 1, song: {sourceId: '2', title: '夜曲', artists: ['周杰伦']}, revision: '1'},
        {entryId: 'e2', playlistId: 'import:job-verify', order: 2, song: {sourceId: '3', title: '红豆', artists: ['王菲']}, revision: '1'}
      ]
    }
    state.activeImportJob = pausedSnapshot
    usePlaylistImport.setState({scope: 'profile-1', job: snapshotToImportJob(pausedSnapshot)})

    const client = new QueryClient({defaultOptions: {queries: {retry: false}}})
    render(
      <QueryClientProvider client={client}>
        <ImportFavorites onClose={() => undefined} onImported={() => undefined} onViewCollections={() => undefined} />
      </QueryClientProvider>
    )

    expect(await screen.findByRole('button', {name: '前往 B 站完成验证'})).toBeTruthy()
    const skipButton = screen.getByRole('button', {name: '跳过此首继续'})
    fireEvent.click(skipButton)

    await waitFor(() => {
      expect(state.calls.some(call => call.command === 'playlist_import_job_start' && (call.args.request as {skipCurrent?: boolean})?.skipCurrent === true)).toBe(true)
    })
    client.clear()
  })

  test('completed job with single-song isolated failed row shows 匹配异常 and diagnostic feedback banner', async () => {
    const doneSnapshot = {
      id: 'job-e02',
      scope: 'profile-1',
      session: 'session-1',
      playlistId: 'import:job-e02',
      name: '单曲容错歌单',
      source: 'text',
      state: 'done',
      message: '导入完成，部分歌曲匹配异常，可跳过或重试',
      retries: 0,
      retryAt: null,
      error: null,
      rows: [
        {order: 0, entryId: 'e0', song: {sourceId: '1', title: '晴天', artists: ['周杰伦']}, status: 'saved', trackId: 'bilibili:BV1GJ411x7h7:101'},
        {
          order: 1,
          entryId: 'e1',
          song: {sourceId: '2', title: '异常曲目', artists: ['测试歌手']},
          status: 'failed',
          message: 'B 站返回了无法读取的响应',
          error: {code: 'bili_unexpected_response', message: 'B 站返回了无法读取的响应', retryable: true, operation: 'diag-op-42'}
        }
      ],
      entries: [
        {entryId: 'e0', playlistId: 'import:job-e02', order: 0, song: {sourceId: '1', title: '晴天', artists: ['周杰伦']}, trackId: 'bilibili:BV1GJ411x7h7:101', revision: '2'},
        {entryId: 'e1', playlistId: 'import:job-e02', order: 1, song: {sourceId: '2', title: '异常曲目', artists: ['测试歌手']}, revision: '1'}
      ]
    }
    usePlaylistImport.setState({scope: 'profile-1', job: snapshotToImportJob(doneSnapshot)})

    const client = new QueryClient({defaultOptions: {queries: {retry: false}}})
    render(
      <QueryClientProvider client={client}>
        <ImportFavorites onClose={() => undefined} onImported={() => undefined} onViewCollections={() => undefined} />
      </QueryClientProvider>
    )

    expect(await screen.findByText(/异常 1 首/)).toBeTruthy()
    expect(screen.getByText('匹配异常')).toBeTruthy()
    expect(screen.getByRole('button', {name: '重试异常歌曲'})).toBeTruthy()
    expect(screen.getByRole('button', {name: '提交反馈（附诊断信息）'})).toBeTruthy()
    client.clear()
  })

  test('resolveUserError includes skip_item for import domain pause blockers', () => {
    const verify = resolveUserError({code: 'bili_verification_required', message: '需要验证'}, {domain: 'import'})
    expect(verify.actions).toContain('open_bili_verification')
    expect(verify.actions).toContain('skip_item')
    const auth = resolveUserError({code: 'bili_auth_required', message: '需要登录'}, {domain: 'import'})
    expect(auth.actions).toContain('login_bilibili')
    expect(auth.actions).toContain('skip_item')
    const limited = resolveUserError({code: 'bili_rate_limited', message: '限流', retryAt: Date.now() + 60_000}, {domain: 'import'})
    expect(limited.actions).toContain('skip_item')
  })
})

describe('ARCH-02 + R99: collapsed Rust background import allows tray parking & idle queue creates no timers', () => {
  test('useTrayGrace allows foreground parking while Rust background import job is running', async () => {
    vi.useFakeTimers()
    const win = window as Window & {__BM_DOCUMENT__?: string}
    const prior = win.__BM_DOCUMENT__
    win.__BM_DOCUMENT__ = 'doc-1'
    usePlaylistImport.setState({
      scope: 'profile-1',
      job: {
        id: 'bg-import',
        scope: 'profile-1',
        playlistId: 'import:bg-import',
        name: '后台导入中',
        source: 'netease',
        state: 'matching',
        message: '正在匹配歌曲',
        retries: 0,
        rows: [],
        persisted: true
      }
    })

    let scroller: HTMLDivElement | null = null
    function Harness() {
      const parked = useTrayGrace(true, '此刻', '', () => scroller)
      return parked ? (
        <div data-testid="parked" />
      ) : (
        <div
          data-testid="stage"
          ref={node => {
            scroller = node
          }}
        />
      )
    }

    try {
      const view = render(<Harness />)
      await act(async () => {
        window.dispatchEvent(new CustomEvent('bm-main-tray', {detail: 30}))
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(view.queryByTestId('parked')).not.toBeNull()
    } finally {
      win.__BM_DOCUMENT__ = prior
    }
  })

  test('bootDownloadQueue performs one-shot hydration with zero idle polling timers when empty', async () => {
    vi.useFakeTimers()
    const client = new QueryClient({defaultOptions: {queries: {retry: false}}})
    await bootDownloadQueue(client, true)
    const initialStatusCalls = state.calls.filter(c => c.command === 'download_queue_status').length
    expect(initialStatusCalls).toBe(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.calls.filter(c => c.command === 'download_queue_status').length).toBe(1)
    expect(useDownloadBatch.getState().busy).toBe(false)
    client.clear()
  })
})
