import {describe, expect, test} from 'vitest'
import {commandErrorMessage, extractStructuredError, resolveUserError} from '../src/services/userErrors'

describe('resolveUserError 3-tier classification', () => {
  test('classifies L1 self-service errors with direct recovery actions', () => {
    const verify = resolveUserError({code: 'bili_verification_required', message: 'B 站要求验证', stage: 'search', httpStatus: 412})
    expect(verify.tier).toBe('self_service')
    expect(verify.code).toBe('bili_verification_required')
    expect(verify.stage).toBe('search')
    expect(verify.httpStatus).toBe(412)
    expect(verify.actions).toEqual(['open_bili_verification', 'retry'])

    const auth = resolveUserError({code: 'bili_auth_required', message: '请先登录 B 站账号'})
    expect(auth.tier).toBe('self_service')
    expect(auth.actions).toEqual(['login_bilibili', 'retry'])

    const offline = resolveUserError({code: 'offline_only_blocked', message: '当前已开启仅播放离线内容'})
    expect(offline.tier).toBe('self_service')
    expect(offline.actions).toEqual(['disable_offline_only'])

    const dir = resolveUserError({code: 'download_dir_unavailable', message: '目录不可写'}, {domain: 'download'})
    expect(dir.tier).toBe('self_service')
    expect(dir.actions).toEqual(['choose_download_dir', 'open_storage_settings', 'retry'])

    const expired = resolveUserError({code: 'source_expired', message: 'B 站视频已失效'})
    expect(expired.tier).toBe('self_service')
    expect(expired.actions).toEqual(['find_alternate_source'])

    const syncAuth = resolveUserError('检查坚果云根目录失败：坚果云返回 HTTP 401', {domain: 'sync'})
    expect(syncAuth.tier).toBe('self_service')
    expect(syncAuth.httpStatus).toBe(401)
    expect(syncAuth.actions).toEqual(['open_sync_settings', 'retry'])
  })

  test('classifies L2 guided errors with countdown and human guidance', () => {
    const now = Date.UTC(2026, 0, 1, 10, 0, 0)
    const retryAt = now + 15 * 60 * 1000
    const limited = resolveUserError({code: 'bili_rate_limited', retryAt, message: '请求受限'}, {now})
    expect(limited.tier).toBe('guided')
    expect(limited.retryAt).toBe(retryAt)
    expect(limited.retryable).toBe(true)
    expect(limited.guidance).toBeTruthy()
    expect(limited.actions).toEqual(['retry'])

    const network = resolveUserError({code: 'network_unavailable', message: 'network error: connection refused'})
    expect(network.tier).toBe('guided')
    expect(network.actions).toEqual(['retry'])

    const restricted = resolveUserError({code: 'bili_preview_only', message: '仅试看'})
    expect(restricted.tier).toBe('guided')
    expect(restricted.actions).toEqual(['open_bili_video', 'find_alternate_source'])

    const gateway = resolveUserError({code: 'upstream_unavailable', httpStatus: 503, message: 'HTTP 503'})
    expect(gateway.tier).toBe('guided')
    expect(gateway.httpStatus).toBe(503)
    expect(gateway.actions).toEqual(['retry'])
  })

  test('preserves structured CommandError fields for L3 unexpected errors and strips secrets from summary', () => {
    const op = '550e8400-e29b-41d4-a716-446655440000'
    const credentialUrl = ['https://', 'demo', ':', 'secret', '@evil.test/?email=a@b.com'].join('')
    const raw = {
      code: 'bili_unexpected_response',
      message: `Cookie: SESSDATA=secret123; Bearer tok999; ${credentialUrl}`,
      retryable: true,
      httpStatus: 200,
      upstreamCode: -400,
      stage: 'search',
      operation: op
    }
    const structured = extractStructuredError(raw)
    expect(structured.operation).toBe(op)
    expect(structured.upstreamCode).toBe(-400)

    const resolved = resolveUserError(raw, {feature: '歌单导入', domain: 'import', bvid: 'BV1GJ411x7h7', now: Date.UTC(2026, 0, 1)})
    expect(resolved.tier).toBe('unexpected')
    expect(resolved.code).toBe('bili_unexpected_response')
    expect(resolved.operation).toBe(op)
    expect(resolved.httpStatus).toBe(200)
    expect(resolved.upstreamCode).toBe(-400)
    expect(resolved.stage).toBe('search')
    expect(resolved.actions).toContain('skip_item')
    expect(resolved.actions).toContain('submit_feedback')
    expect(resolved.actions).toContain('copy_diagnostics')
    expect(resolved.diagnosticSummary).toContain(op)
    expect(resolved.diagnosticSummary).toContain('BV1GJ411x7h7')
    for (const forbidden of ['SESSDATA', 'secret123', 'Bearer', 'tok999', 'demo:secret', 'evil.test', 'a@b.com']) {
      expect(resolved.diagnosticSummary).not.toContain(forbidden)
    }

    const syncConflict = resolveUserError('创建同步目录失败：坚果云返回 HTTP 409', {domain: 'sync'})
    expect(syncConflict.tier).toBe('unexpected')
    expect(syncConflict.code).toBe('sync_conflict')
    expect(syncConflict.actions).toContain('submit_feedback')

    expect(commandErrorMessage({code: 'bili_unexpected_response', message: 'raw'})).toBe('B 站返回了意料之外的响应，请重试或提交反馈')
  })
})
