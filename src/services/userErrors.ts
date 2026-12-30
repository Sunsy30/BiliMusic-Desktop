import {biliPauseMessage, biliRequestPause} from './biliRequestStatus'

export type ErrorTier = 'self_service' | 'guided' | 'unexpected'

export type UserErrorActionKind = 'open_bili_verification' | 'login_bilibili' | 'login_netease' | 'disable_offline_only' | 'choose_download_dir' | 'open_storage_settings' | 'find_alternate_source' | 'skip_item' | 'open_sync_settings' | 'open_bili_video' | 'retry' | 'submit_feedback' | 'copy_diagnostics'

export interface UserErrorContext {
  feature?: string
  fallback?: string
  domain?: 'default' | 'sync' | 'import' | 'download' | 'update' | 'catalog' | 'library'
  now?: number
  bvid?: string
}

export interface StructuredCommandError {
  code?: string
  message: string
  retryable?: boolean
  retryAt?: number
  httpStatus?: number
  upstreamCode?: number
  stage?: string
  operation?: string
}

export interface ResolvedUserError {
  tier: ErrorTier
  code: string
  title: string
  message: string
  guidance?: string
  retryable: boolean
  retryAt?: number
  httpStatus?: number
  upstreamCode?: number
  stage?: string
  operation?: string
  actions: UserErrorActionKind[]
  diagnosticSummary: string
}

function rawMessage(error: unknown) {
  if (typeof error === 'string') return error.trim()
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message.trim()
  return ''
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function extractStructuredError(error: unknown): StructuredCommandError {
  const message = rawMessage(error)
  if (!error || typeof error !== 'object') return {message}
  const record = error as Record<string, unknown>
  return {
    code: nonEmptyString(record.code),
    message,
    retryable: typeof record.retryable === 'boolean' ? record.retryable : undefined,
    retryAt: finiteNumber(record.retryAt),
    httpStatus: finiteNumber(record.httpStatus),
    upstreamCode: finiteNumber(record.upstreamCode),
    stage: nonEmptyString(record.stage),
    operation: nonEmptyString(record.operation)
  }
}

export function isConnectionError(error: unknown) {
  return /could not connect|cannot connect|network connection|network error|failed to fetch|load failed|network request failed|error sending request|connection (?:refused|reset|closed)|not connected|unable to resolve host|NSURLErrorDomain|MEDIA_ERROR_IO|网络请求失败|无法连接|未能连接|不能连接|网络连接/i.test(
    rawMessage(error)
  )
}

const KNOWN_CODE_MESSAGES: Record<string, string> = {
  database_error: '无法读取或保存本机数据，请重试',
  bili_unexpected_response: 'B 站返回了意料之外的响应，请重试或提交反馈',
  bili_api_error: 'B 站接口返回了异常状态，请重试或提交反馈',
  folder_incomplete: '收藏夹内容返回不完整，请重试或提交反馈',
  offline_only_blocked: '当前已开启「仅播放离线内容」，关闭后可恢复在线请求',
  download_dir_unavailable: '下载目录不可写或不可用，请更换下载目录后重试',
  storage_error: '本机存储读取或写入失败，请检查存储空间后重试',
  network_unavailable: '暂时无法连接服务器，请检查网络后重试',
  upstream_unavailable: '服务暂时不可用，请稍后重试'
}

export function commandErrorMessage(error: unknown, fallback = '请求失败，请稍后重试'): string {
  const pause = biliRequestPause(error)
  if (pause) return biliPauseMessage(pause)
  const message = rawMessage(error)
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined
  if (code && KNOWN_CODE_MESSAGES[code]) return KNOWN_CODE_MESSAGES[code]
  if (/\b(?:412|429)\b|-352|-412|-509|-799/.test(message)) return '服务暂时限制了请求，请稍后重试'
  if (/\b(?:502|503|504)\b/.test(message)) return '服务暂时不可用，请稍后重试'
  if (/timed?\s*out|timeout|超时/i.test(message)) return '连接超时，请重试'
  if (isConnectionError(error)) return '暂时无法连接服务器，请检查网络后重试'
  if (/https?:\/\/|file:\/\/|\b(?:HTTP|SQLITE|Exception|AVFoundationErrorDomain)\b|响应缺少 data|^B站接口错误|^Bilibili 接口返回错误|数据解码失败|^下载失败[:：]/i.test(message)) return fallback
  return /\p{Script=Han}/u.test(message) ? message : fallback
}

// Sync errors retain an actionable status and operation, never a remote URL/body.
export function syncErrorMessage(error: unknown): string {
  const message = rawMessage(error)
  const status = /\bHTTP\s+(\d{3})\b/i.exec(message)?.[1]
  const operation = /^(读取同步目录|读取同步对象|创建同步父目录|创建同步目录|恢复同步目录|上传同步对象|清理同步提交|检查坚果云根目录|检查坚果云服务器地址)(?:失败)?[:：]/.exec(message)?.[1]
  if (!status) {
    const reason = commandErrorMessage(error, '同步失败，请稍后重试')
    return operation && !reason.startsWith(`${operation}失败：`) ? `${operation}失败：${reason}` : reason
  }
  const reasons: Record<string, string> = {
    '401': '坚果云认证失败：请勿填写登录密码，请在坚果云网页版「账户信息 → 安全选项 → 第三方应用管理」中生成专用「应用密码」，并核对坚果云账号后重新连接',
    '403': '坚果云拒绝访问，请检查目录权限、账户状态及流量限制',
    '404': '找不到同步位置，请检查服务器地址及云端目录',
    '405': '服务器不允许此同步操作，请检查 WebDAV 地址与代理设置',
    '409': '云端目录缺失或发生冲突，请重试；持续出现时请反馈此状态码',
    '412': '云端资料已变化，请重新同步',
    '413': '同步文件超出服务器允许的大小',
    '423': '云端文件暂时被锁定，请稍后重试',
    '429': '坚果云请求过于频繁，请等待后重试，避免连续点击',
    '500': '坚果云服务器处理失败，请稍后重试',
    '502': '同步网关异常，请检查代理或稍后重试',
    '503': '坚果云服务暂不可用，请等待后重试',
    '504': '同步网关响应超时，请检查网络或稍后重试',
    '507': '坚果云无法保存文件，请检查剩余空间与账户存储限制'
  }
  const reason = reasons[status] || (status.startsWith('3') ? '同步地址发生重定向，请检查 WebDAV 服务器地址' : '同步服务器返回异常响应，请稍后重试或反馈此状态码')
  const prefix = operation ? `${operation}失败：` : ''
  return `${prefix}${reason}（HTTP ${status}）`
}

export const isExpiredPlaybackSource = (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'source_expired'

function formatRetryTime(retryAt: number, now: number) {
  const date = new Date(retryAt)
  const time = date.toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit'})
  const day = date.toDateString() === new Date(now).toDateString() ? '' : `${date.toLocaleDateString('zh-CN')} `
  return `${day}${time}`
}

function buildDiagnosticSummary(fields: {tier: ErrorTier; code: string; feature?: string; httpStatus?: number; upstreamCode?: number; stage?: string; operation?: string; bvid?: string; now: number}) {
  const lines = [
    fields.feature ? `场景: ${fields.feature}` : undefined,
    `分级: ${fields.tier}`,
    `错误码: ${fields.code}`,
    fields.httpStatus !== undefined ? `HTTP: ${fields.httpStatus}` : undefined,
    fields.upstreamCode !== undefined ? `上游错误码: ${fields.upstreamCode}` : undefined,
    fields.stage ? `阶段: ${fields.stage}` : undefined,
    fields.bvid && /^BV[A-Za-z0-9]{10}$/.test(fields.bvid) ? `视频: ${fields.bvid}` : undefined,
    fields.operation ? `诊断编号: ${fields.operation}` : undefined,
    `时间: ${new Date(fields.now).toISOString()}`
  ].filter(Boolean)
  return lines.join('\n')
}

function finalizeResolved(base: Omit<ResolvedUserError, 'diagnosticSummary'>, context: UserErrorContext | undefined, now: number): ResolvedUserError {
  return {
    ...base,
    diagnosticSummary: buildDiagnosticSummary({
      tier: base.tier,
      code: base.code,
      feature: context?.feature,
      httpStatus: base.httpStatus,
      upstreamCode: base.upstreamCode,
      stage: base.stage,
      operation: base.operation,
      bvid: context?.bvid,
      now
    })
  }
}

function resolveSyncDomain(structured: StructuredCommandError, raw: unknown, context: UserErrorContext, now: number): ResolvedUserError | undefined {
  const statusMatch = /\bHTTP\s+(\d{3})\b/i.exec(structured.message)
  const httpStatus = structured.httpStatus ?? (statusMatch ? Number(statusMatch[1]) : undefined)
  if (!httpStatus) return undefined
  const message = syncErrorMessage(raw)
  const meta = {
    retryAt: structured.retryAt,
    httpStatus,
    upstreamCode: structured.upstreamCode,
    stage: structured.stage,
    operation: structured.operation
  }
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 404 || httpStatus === 405) {
    return finalizeResolved({tier: 'self_service', code: `sync_http_${httpStatus}`, title: '同步配置或授权需要处理', message, retryable: true, ...meta, actions: ['open_sync_settings', 'retry']}, context, now)
  }
  if (httpStatus === 412 || httpStatus === 423 || httpStatus === 429 || httpStatus === 502 || httpStatus === 503 || httpStatus === 504 || httpStatus === 413 || httpStatus === 507) {
    return finalizeResolved({tier: 'guided', code: `sync_http_${httpStatus}`, title: '云同步暂时受限', message, retryable: true, ...meta, actions: ['retry']}, context, now)
  }
  return finalizeResolved(
    {
      tier: 'unexpected',
      code: httpStatus === 409 ? 'sync_conflict' : `sync_http_${httpStatus}`,
      title: '云同步遇到意料之外的响应',
      message,
      guidance: '本机数据未受影响。若问题持续出现，建议提交反馈附带脱敏诊断信息。',
      retryable: true,
      ...meta,
      actions: ['submit_feedback', 'copy_diagnostics', 'retry']
    },
    context,
    now
  )
}

function resolveSelfService(structured: StructuredCommandError, context: UserErrorContext | undefined, now: number): ResolvedUserError | undefined {
  const code = structured.code
  const message = structured.message
  const meta = {
    retryAt: structured.retryAt,
    httpStatus: structured.httpStatus,
    upstreamCode: structured.upstreamCode,
    stage: structured.stage,
    operation: structured.operation
  }

  if (code === 'bili_verification_required' || code === 'verification_required') {
    const actions: UserErrorActionKind[] = context?.domain === 'import' ? ['open_bili_verification', 'retry', 'skip_item'] : ['open_bili_verification', 'retry']
    return finalizeResolved(
      {
        tier: 'self_service',
        code,
        title: 'B 站需要安全验证',
        message: 'B 站触发了安全验证，完成网页验证后即可继续当前操作。',
        retryable: true,
        ...meta,
        actions
      },
      context,
      now
    )
  }
  if (code === 'bili_auth_required' || code === 'auth_required' || code === 'feedback_login_required') {
    const actions: UserErrorActionKind[] = context?.domain === 'import' ? ['login_bilibili', 'retry', 'skip_item'] : ['login_bilibili', 'retry']
    return finalizeResolved(
      {
        tier: 'self_service',
        code,
        title: '需要登录 B 站账号',
        message: '当前账号未登录或登录状态已过期，重新登录后可继续。',
        retryable: true,
        ...meta,
        actions
      },
      context,
      now
    )
  }
  if (code === 'netease_auth_required' || code === 'netease_account_mismatch' || code === 'netease_verification_required') {
    return finalizeResolved(
      {
        tier: 'self_service',
        code,
        title: '需要重新登录网易云',
        message: commandErrorMessage(structured, '网易云登录已失效或需要验证，重新登录后可继续。'),
        retryable: true,
        ...meta,
        actions: ['login_netease', 'retry']
      },
      context,
      now
    )
  }
  if (code === 'offline_only_blocked' || /仅播放离线内容|仅离线模式/.test(message)) {
    return finalizeResolved(
      {
        tier: 'self_service',
        code: code ?? 'offline_only_blocked',
        title: '当前处于仅离线模式',
        message: '当前已开启「仅播放离线内容」，关闭后可恢复在线请求。',
        retryable: false,
        ...meta,
        actions: ['disable_offline_only']
      },
      context,
      now
    )
  }
  if (code === 'download_dir_unavailable' || code === 'permission_denied' || code === 'storage_full' || (context?.domain === 'download' && /目录不可写|存储空间不足|权限|保存位置/.test(message))) {
    return finalizeResolved(
      {
        tier: 'self_service',
        code: code ?? 'download_dir_unavailable',
        title: '下载目录不可用或空间不足',
        message: '下载保存目录不可写或磁盘空间不足，请更换目录或清理空间后重试。',
        retryable: true,
        ...meta,
        actions: ['choose_download_dir', 'open_storage_settings', 'retry']
      },
      context,
      now
    )
  }
  if (code === 'source_expired' || code === 'source_unavailable') {
    return finalizeResolved(
      {
        tier: 'self_service',
        code,
        title: '视频已失效或下架',
        message: '原 B 站视频已下架或失效，可为该歌曲查找其他可用音源。',
        retryable: false,
        ...meta,
        actions: ['find_alternate_source']
      },
      context,
      now
    )
  }
  return undefined
}

function resolveGuided(structured: StructuredCommandError, raw: unknown, context: UserErrorContext | undefined, now: number): ResolvedUserError | undefined {
  const code = structured.code
  const message = structured.message
  const meta = {
    retryAt: structured.retryAt,
    httpStatus: structured.httpStatus,
    upstreamCode: structured.upstreamCode,
    stage: structured.stage,
    operation: structured.operation
  }

  if (code === 'bili_rate_limited' || code === 'rate_limited' || code === 'netease_rate_limited' || code === 'feedback_rate_limited' || /\b(?:412|429)\b|-352|-412|-509|-799/.test(message)) {
    const resumeText = structured.retryAt && structured.retryAt > now ? `预计 ${formatRetryTime(structured.retryAt, now)} 后可恢复。` : '请等待片刻后再试。'
    const actions: UserErrorActionKind[] = context?.domain === 'import' ? ['retry', 'skip_item'] : ['retry']
    return finalizeResolved(
      {
        tier: 'guided',
        code: code ?? 'rate_limited',
        title: '请求较为频繁',
        message: `请求较为频繁，服务暂时开启保护；${resumeText}`,
        guidance: '已保存的进度不会丢失，可先收起窗口或等待冷却后重试。',
        retryable: true,
        ...meta,
        actions
      },
      context,
      now
    )
  }
  if (code === 'bili_access_restricted' || code === 'bili_preview_only') {
    return finalizeResolved(
      {
        tier: 'guided',
        code,
        title: '内容受观看条件限制',
        message: '该内容受 UP 主充电或付费观看条件限制，当前账号无法直接播放完整版。',
        guidance: '可在 B 站原视频页查看解锁条件，或查找其他可用音源。',
        retryable: false,
        ...meta,
        actions: ['open_bili_video', 'find_alternate_source']
      },
      context,
      now
    )
  }
  if (code === 'network_unavailable' || code === 'source_timeout' || code === 'feedback_network' || code === 'update_offline' || /timed?\s*out|timeout|超时/i.test(message) || isConnectionError(raw)) {
    const actions: UserErrorActionKind[] = context?.domain === 'import' ? ['retry', 'skip_item'] : ['retry']
    return finalizeResolved(
      {
        tier: 'guided',
        code: code ?? 'network_unavailable',
        title: '网络连接异常',
        message: '无法连接到服务器，请检查当前网络连接、防火墙或系统代理/VPN 设置。',
        retryable: true,
        ...meta,
        actions
      },
      context,
      now
    )
  }
  if (code === 'upstream_unavailable' || code === 'netease_unavailable' || code === 'feedback_unavailable' || /\b(?:502|503|504)\b/.test(message)) {
    const actions: UserErrorActionKind[] = context?.domain === 'import' ? ['retry', 'skip_item'] : ['retry']
    return finalizeResolved(
      {
        tier: 'guided',
        code: code ?? 'upstream_unavailable',
        title: '上游服务暂时繁忙',
        message: '上游服务暂时繁忙或维护中，本机数据未受影响，建议等待片刻后再试。',
        retryable: true,
        ...meta,
        actions
      },
      context,
      now
    )
  }
  if (code === 'invalid_input' || code === 'unsupported' || code === 'account_changed' || code === 'bili_write_unconfirmed' || code === 'netease_login_cancelled' || code === 'netease_risk_blocked') {
    return finalizeResolved(
      {
        tier: 'guided',
        code,
        title: code === 'unsupported' ? '当前环境暂不支持' : '操作未能完成',
        message: commandErrorMessage(raw, context?.fallback ?? '请检查输入或当前状态后重试'),
        retryable: Boolean(structured.retryable),
        ...meta,
        actions: structured.retryable ? ['retry'] : []
      },
      context,
      now
    )
  }
  return undefined
}

function unexpectedErrorMessage(code: string, error: unknown, fallback?: string): string {
  if (code === 'database_error' || code === 'storage_error') {
    return '无法读取或保存本机数据（已整理脱敏诊断信息），建议重试或提交反馈排查。'
  }
  if (code === 'folder_incomplete') {
    return '收藏夹返回数据不完整（已整理脱敏诊断信息），可尝试重试、改为复制可读取视频或提交反馈。'
  }
  if (code === 'bili_unexpected_response' || code === 'bili_api_error' || code === 'netease_protocol_error') {
    return '上游返回了意料之外的数据结构（已自动整理脱敏诊断信息），建议提交反馈由开发者排查修复。'
  }
  return commandErrorMessage(error, fallback ?? '遇到了意料之外的异常，建议提交反馈由开发者排查修复。')
}

export function resolveUserError(error: unknown, context?: UserErrorContext): ResolvedUserError {
  const now = context?.now ?? Date.now()
  const structured = extractStructuredError(error)

  if (context?.domain === 'sync') {
    const syncResolved = resolveSyncDomain(structured, error, context, now)
    if (syncResolved) return syncResolved
  }

  const selfService = resolveSelfService(structured, context, now)
  if (selfService) return selfService

  const guided = resolveGuided(structured, error, context, now)
  if (guided) return guided

  const code = structured.code ?? 'unexpected_error'
  const featurePrefix = context?.feature ? `${context.feature}遇到意料之外的异常` : '遇到意料之外的异常'
  const actions: UserErrorActionKind[] = context?.domain === 'import' ? ['skip_item', 'submit_feedback', 'copy_diagnostics', 'retry'] : ['submit_feedback', 'copy_diagnostics', 'retry']

  return finalizeResolved(
    {
      tier: 'unexpected',
      code,
      title: featurePrefix,
      message: unexpectedErrorMessage(code, error, context?.fallback),
      guidance: '本机数据与已保存进度不受影响。点击「反馈此问题」将附带脱敏诊断记录。',
      retryable: structured.retryable ?? true,
      retryAt: structured.retryAt,
      httpStatus: structured.httpStatus,
      upstreamCode: structured.upstreamCode,
      stage: structured.stage,
      operation: structured.operation,
      actions
    },
    context,
    now
  )
}
