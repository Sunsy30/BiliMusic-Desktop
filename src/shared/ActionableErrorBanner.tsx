import {useState, type ReactNode} from 'react'
import {isTauri} from '@tauri-apps/api/core'
import {ArrowRight, Check, CircleAlert, Cloud, Copy, ExternalLink, FolderOpen, HardDrive, LogIn, MessageSquareText, RefreshCw, Search, X} from './icons'
import {copyText} from './copyText'
import {useOpenFeedback} from './feedbackEntry'
import {currentDisplayVersion} from './version'
import {openBiliVerification} from '../services/biliRequestStatus'
import {formatDiagnosticEnvironment, readDiagnosticEnvironment} from '../services/diagnosticEnvironment'
import {resolveUserError, type ResolvedUserError, type UserErrorActionKind, type UserErrorContext} from '../services/userErrors'

export interface ActionableErrorBannerProps {
  readonly error: unknown
  readonly context?: UserErrorContext
  readonly compact?: boolean
  readonly className?: string
  readonly feedbackTitle?: string
  readonly onRetry?: () => void
  readonly retryDisabled?: boolean
  readonly retryLabel?: string
  readonly onLogin?: () => void
  readonly onLoginNetease?: () => void
  readonly onDisableOfflineOnly?: () => void
  readonly onChooseDownloadDir?: () => void
  readonly onOpenStorageSettings?: () => void
  readonly onFindAlternateSource?: () => void
  readonly onSkip?: () => void
  readonly skipLabel?: string
  readonly onOpenSyncSettings?: () => void
  readonly onOpenBiliVideo?: () => void
  readonly onDismiss?: () => void
  readonly extraActions?: ReactNode
}

type ActionButtonSpec = {
  key: UserErrorActionKind
  label: string
  primary?: boolean
  disabled?: boolean
  icon: ReactNode
  onClick: () => void
}

function buildDiagnosticText(resolved: ResolvedUserError, envText?: string) {
  return [envText || `BiliMusic ${currentDisplayVersion}`, resolved.diagnosticSummary].filter(Boolean).join('\n\n')
}

function buildActionButtons(
  resolved: ResolvedUserError,
  handlers: {
    canOpenFeedback: boolean
    copied: boolean
    onVerify: () => void
    onCopy: () => void
    onFeedback: () => void
    props: ActionableErrorBannerProps
  }
): ActionButtonSpec[] {
  const {props, canOpenFeedback, copied, onVerify, onCopy, onFeedback} = handlers
  const has = (kind: UserErrorActionKind) => resolved.actions.includes(kind)
  const buttons: ActionButtonSpec[] = []
  const add = (key: UserErrorActionKind, label: string, icon: ReactNode, onClick: (() => void) | undefined, preferPrimary = false, disabled = false) => {
    if (!onClick) return
    const primary = preferPrimary || !buttons.some(item => item.primary)
    buttons.push({key, label, primary, disabled, icon, onClick})
  }

  if (has('open_bili_verification')) add('open_bili_verification', '前往 B 站完成验证', <ExternalLink size={14} aria-hidden="true" />, onVerify, true)
  if (has('login_bilibili')) add('login_bilibili', '去登录 B 站', <LogIn size={14} aria-hidden="true" />, props.onLogin, true)
  if (has('login_netease')) add('login_netease', '重新登录网易云', <LogIn size={14} aria-hidden="true" />, props.onLoginNetease, true)
  if (has('disable_offline_only')) add('disable_offline_only', '关闭仅离线模式', <Cloud size={14} aria-hidden="true" />, props.onDisableOfflineOnly, true)
  if (has('choose_download_dir')) add('choose_download_dir', '更换下载目录', <FolderOpen size={14} aria-hidden="true" />, props.onChooseDownloadDir, true)
  if (has('open_storage_settings') && props.onOpenStorageSettings) buttons.push({key: 'open_storage_settings', label: '前往存储管理', icon: <HardDrive size={14} aria-hidden="true" />, onClick: props.onOpenStorageSettings})
  if (has('open_sync_settings')) add('open_sync_settings', '打开同步设置', <Cloud size={14} aria-hidden="true" />, props.onOpenSyncSettings, true)
  if (has('open_bili_video')) add('open_bili_video', '在 B 站打开视频页', <ExternalLink size={14} aria-hidden="true" />, props.onOpenBiliVideo, true)
  if (has('find_alternate_source')) add('find_alternate_source', '查找替代音源', <Search size={14} aria-hidden="true" />, props.onFindAlternateSource)
  if (has('skip_item')) add('skip_item', props.skipLabel || '跳过当前继续', <ArrowRight size={14} aria-hidden="true" />, props.onSkip)
  if (props.onRetry && (has('retry') || resolved.retryable)) {
    const label = props.retryLabel || (has('open_bili_verification') ? '已完成验证，继续' : '重试')
    add('retry', label, <RefreshCw size={14} aria-hidden="true" />, props.onRetry, false, Boolean(props.retryDisabled))
  }
  if (resolved.tier === 'unexpected' && canOpenFeedback) {
    add('submit_feedback', '提交反馈（附诊断信息）', <MessageSquareText size={14} aria-hidden="true" />, onFeedback)
  }
  if (resolved.tier === 'unexpected') {
    buttons.push({
      key: 'copy_diagnostics',
      label: copied ? '已复制诊断' : '复制诊断信息',
      icon: copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />,
      onClick: onCopy
    })
  }
  return buttons
}

export function ActionableErrorBanner(props: ActionableErrorBannerProps) {
  const {error, context, compact = false, className, feedbackTitle, onDismiss, extraActions} = props
  const openFeedback = useOpenFeedback()
  const [feedbackState, setFeedbackState] = useState<{key: unknown; status: string; copied: boolean}>(() => ({key: error, status: '', copied: false}))
  const status = feedbackState.key === error ? feedbackState.status : ''
  const copied = feedbackState.key === error ? feedbackState.copied : false

  if (!error) return null
  const resolved = resolveUserError(error, context)
  const canOpenFeedback = isTauri()
  const effectiveFeedbackTitle = feedbackTitle || (context?.feature ? `${context.feature}异常（${resolved.code}）` : `${resolved.title}（${resolved.code}）`)

  const handleOpenVerification = () => {
    const targetError = error
    setFeedbackState(previous => ({key: targetError, status: '', copied: previous.key === targetError ? previous.copied : false}))
    void openBiliVerification().catch(() => {
      setFeedbackState(previous => ({
        key: targetError,
        status: '无法自动打开验证页面，请手动在浏览器访问 bilibili.com 完成安全验证后重试。',
        copied: previous.key === targetError ? previous.copied : false
      }))
    })
  }

  const handleCopyDiagnostics = async () => {
    const targetError = error
    setFeedbackState(previous => ({key: targetError, status: '', copied: previous.key === targetError ? previous.copied : false}))
    let envText: string | undefined
    if (isTauri()) {
      try {
        envText = formatDiagnosticEnvironment(currentDisplayVersion, await readDiagnosticEnvironment())
      } catch {
        envText = undefined
      }
    }
    try {
      await copyText(buildDiagnosticText(resolved, envText))
      setFeedbackState({key: targetError, copied: true, status: '已复制脱敏诊断摘要'})
    } catch {
      setFeedbackState({key: targetError, copied: false, status: '复制失败，请重试'})
    }
  }

  const handleFeedback = () => {
    openFeedback({title: effectiveFeedbackTitle, operation: resolved.operation})
  }

  const buttons = buildActionButtons(resolved, {
    canOpenFeedback,
    copied,
    onVerify: handleOpenVerification,
    onCopy: () => void handleCopyDiagnostics(),
    onFeedback: handleFeedback,
    props
  })

  return (
    <div role="alert" className={className ? `actionable-error-banner ${className}` : 'actionable-error-banner'} data-tier={resolved.tier} data-code={resolved.code} data-compact={compact ? 'true' : undefined}>
      <div className="actionable-error-header">
        <span className="actionable-error-icon" aria-hidden="true">
          <CircleAlert size={17} />
        </span>
        <div className="actionable-error-body">
          {!compact && <strong className="actionable-error-title">{resolved.title}</strong>}
          <p className="actionable-error-message">{resolved.message}</p>
          {!compact && resolved.guidance && <p className="actionable-error-guidance">{resolved.guidance}</p>}
          {(buttons.length > 0 || extraActions) && (
            <div className="actionable-error-actions">
              {buttons.map(button => (
                <button key={button.key} type="button" disabled={button.disabled} data-focus={`error-action-${button.key}`} className={button.primary ? 'ui-btn actionable-error-btn actionable-error-btn-primary' : 'ui-btn actionable-error-btn'} onClick={button.onClick}>
                  {button.icon}
                  <span>{button.label}</span>
                </button>
              ))}
              {extraActions}
            </div>
          )}
          {status && (
            <small className="actionable-error-status" role="status">
              {status}
            </small>
          )}
        </div>
        {onDismiss && (
          <button type="button" className="actionable-error-dismiss" aria-label="关闭提示" onClick={onDismiss}>
            <X size={15} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  )
}
