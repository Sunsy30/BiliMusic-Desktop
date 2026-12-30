import {useEffect, useState} from 'react'
import {windowControlLabel, windowControlOrder, type WindowControl} from '../domain/windowChrome'
import {copyText} from '../shared/copyText'
import {
  buildRecoverySummary,
  controlRecoveryWindow,
  detectRecoveryDesktopPlatform,
  enablePluginSafeMode,
  fetchStartupBootStatus,
  hasNativeRecoveryWindow,
  isDesktopRecoveryEnvironment,
  isRecoveredPendingRestart,
  readRecoveryWindowMaximized,
  resetExtensionThemeStorage,
  resolveDatabaseStatus,
  retryStartupDatabaseOpen,
  type BootFault,
  type StartupBootStatus
} from './recovery'
import './recovery.css'

function windowControlGlyph(action: WindowControl, expanded: boolean) {
  if (action === 'minimize') {
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <line x1="2" y1="6" x2="10" y2="6" />
      </svg>
    )
  }
  if (action === 'close') {
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <line x1="2.5" y1="2.5" x2="9.5" y2="9.5" />
        <line x1="9.5" y1="2.5" x2="2.5" y2="9.5" />
      </svg>
    )
  }
  if (expanded) {
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2">
        <rect x="2" y="3.5" width="6.5" height="6.5" rx="0.8" />
        <path d="M4 3.5V2.2C4 2.1 4.1 2 4.2 2H9.8C9.9 2 10 2.1 10 2.2V7.8C10 7.9 9.9 8 9.8 8H8.5" />
      </svg>
    )
  }
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2">
      <rect x="2" y="2" width="8" height="8" rx="0.8" />
    </svg>
  )
}

function reloadWithoutRecovery() {
  if (typeof window === 'undefined') return
  const next = new URL(window.location.href)
  next.searchParams.delete('recovery')
  if (next.searchParams.get('mode') === 'recovery') next.searchParams.delete('mode')
  window.location.replace(next.toString())
}

function databaseStatusLabel(status: StartupBootStatus): string {
  const state = resolveDatabaseStatus(status)
  if (state === 'ok') return '正常'
  if (state === 'failed') return `打开失败（${status.code ?? 'database_open_failed'}）`
  const reason = status.statusReadError ?? status.detail ?? status.code
  if (!reason) return '状态读取失败'
  return '状态读取失败（' + reason + '）'
}

function recoveryDescription(state: ReturnType<typeof resolveDatabaseStatus>, status: StartupBootStatus): string {
  if (state === 'ok') {
    if (isRecoveredPendingRestart(status)) return '数据库已恢复，请完全退出后重新打开 BiliMusic 以加载完整功能。当前进程仍处于最小恢复入口，未加载外部主题、插件与可选后台服务。'
    return '当前处于最小恢复入口，未加载外部主题、插件与可选后台服务。'
  }
  if (state === 'failed') return '本机数据库未能正常打开，已进入最小恢复入口。原有数据库文件已原样保留，绝不会自动清理。'
  return '未能读取客户端启动状态，无法确认本机数据库是否正常，已进入最小恢复入口。'
}

export function RecoveryShell({status, faults = [], onRetry}: {readonly status: StartupBootStatus; readonly faults?: readonly BootFault[]; readonly onRetry?: () => void}) {
  const [currentStatus, setCurrentStatus] = useState(status)
  const {safeMode} = currentStatus
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [isMaximized, setIsMaximized] = useState(false)
  const desktopEnvironment = isDesktopRecoveryEnvironment()
  const desktopOs = detectRecoveryDesktopPlatform()
  const databaseState = resolveDatabaseStatus(currentStatus)

  useEffect(() => {
    if (!desktopEnvironment || desktopOs === 'macos' || !hasNativeRecoveryWindow()) return
    let active = true
    const sync = () => {
      void (async () => {
        try {
          const value = await readRecoveryWindowMaximized()
          if (active) setIsMaximized(value)
        } catch {
          // Ignore maximize query failures in restricted WebViews.
        }
      })()
    }
    sync()
    window.addEventListener('resize', sync)
    return () => {
      active = false
      window.removeEventListener('resize', sync)
    }
  }, [desktopEnvironment, desktopOs])

  const handleExit = async () => {
    try {
      const closed = await controlRecoveryWindow('close')
      if (!closed) setNotice('当前为浏览器预览，请直接关闭页面标签。')
    } catch (cause) {
      setNotice(`退出应用失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  const handleWindowControl = async (action: WindowControl) => {
    if (action === 'close') {
      await handleExit()
      return
    }
    try {
      await controlRecoveryWindow(action)
      if (action === 'toggle-maximize' && hasNativeRecoveryWindow()) {
        const expanded = await readRecoveryWindowMaximized().catch(() => false)
        setIsMaximized(expanded)
      }
    } catch {
      // Ignore window control errors in non-native environments.
    }
  }

  const handleSafeMode = async () => {
    if (busy) return
    setBusy(true)
    setNotice('')
    try {
      const applied = await enablePluginSafeMode()
      if (applied) setCurrentStatus(previous => ({...previous, safeMode: true}))
      setNotice(applied ? '已开启插件安全模式，重启后不会自动加载外部插件。' : '请在客户端中开启插件安全模式。')
    } catch (cause) {
      setNotice(`开启插件安全模式失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBusy(false)
    }
  }

  const handleResetTheme = () => {
    const {preferenceSaved, cacheCleared} = resetExtensionThemeStorage()
    if (preferenceSaved && cacheCleared) {
      setNotice('已清除扩展主题缓存并恢复默认主题，未修改任何曲库与同步数据。')
    } else if (preferenceSaved) {
      setNotice('已保存默认主题，但未能清除启动缓存。请重试。')
    } else if (cacheCleared) {
      setNotice('已清除启动缓存，但未能保存默认主题。请重试。')
    } else {
      setNotice('当前页面已恢复默认外观，但未能重置本地主题数据。请重试。')
    }
  }

  const handleCopySummary = async () => {
    try {
      await copyText(buildRecoverySummary(currentStatus, faults))
      setNotice('恢复摘要已复制到剪贴板，可离线保存用于排查。')
    } catch {
      setNotice('复制失败，请手动记录页面上的数据库路径与错误码。')
    }
  }

  const refreshUnknownBootStatus = async (): Promise<boolean> => {
    const refreshed = await fetchStartupBootStatus()
    const refreshedState = resolveDatabaseStatus(refreshed)
    if (refreshedState === 'unknown') {
      // An unavailable status carries a placeholder safeMode, not a host update.
      setCurrentStatus(previous => ({...refreshed, safeMode: previous.safeMode}))
      const reason = refreshed.statusReadError ?? refreshed.detail
      setNotice('仍未读取到启动状态，未打开数据库。' + (reason ? '原因：' + reason : ''))
      return true
    }
    setCurrentStatus(refreshed)
    if (refreshedState !== 'ok') return false
    if (isRecoveredPendingRestart(refreshed)) {
      setNotice('数据库已恢复，请完全退出后重新打开 BiliMusic 以加载完整功能。')
      return true
    }
    setNotice('启动状态正常，正在返回正常入口…')
    reloadWithoutRecovery()
    return true
  }

  const handleRetry = async () => {
    if (busy) return
    if (onRetry) {
      onRetry()
      return
    }
    setBusy(true)
    setNotice('正在重新检查启动状态…')
    try {
      if (resolveDatabaseStatus(currentStatus) === 'unknown' && (await refreshUnknownBootStatus())) return
      setNotice('正在重新尝试打开本机数据库…')
      const result = await retryStartupDatabaseOpen()
      if (!result) {
        reloadWithoutRecovery()
        return
      }
      setCurrentStatus(result.status)
      if (!result.recovered) {
        const detail = result.status.detail ? '错误摘要：' + result.status.detail : ''
        setNotice('数据库仍无法打开，原文件已保留未修改。' + detail)
        return
      }
      if (result.restartRequired || isRecoveredPendingRestart(result.status)) {
        setNotice('数据库已恢复，请完全退出后重新打开 BiliMusic 以加载完整功能。')
        return
      }
      setNotice('数据库已恢复正常，正在重新启动界面…')
      reloadWithoutRecovery()
    } catch (cause) {
      setNotice(`重新检查数据库失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBusy(false)
    }
  }

  const description = recoveryDescription(databaseState, currentStatus)

  return (
    <div className="recovery-frame" data-recovery-platform={desktopEnvironment ? desktopOs : 'mobile'}>
      {desktopEnvironment && (
        <header className="recovery-titlebar" data-recovery-titlebar="" data-platform={desktopOs}>
          <div className="recovery-titlebar-drag" data-tauri-drag-region aria-hidden="true" />
          {desktopOs !== 'macos' && (
            <div className="recovery-window-controls" role="group" aria-label="窗口控制">
              {windowControlOrder.map(action => {
                const label = windowControlLabel(action, isMaximized)
                return (
                  <button type="button" key={action} className="recovery-window-control" data-window-control={action} aria-label={label} title={label} onClick={() => void handleWindowControl(action)}>
                    <span className="recovery-window-control-glyph" aria-hidden="true">
                      {windowControlGlyph(action, isMaximized)}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </header>
      )}
      <main className="recovery-shell" aria-label="启动恢复模式">
        <section className="recovery-card">
          <header className="recovery-header">
            <span className="recovery-badge">恢复模式</span>
            <h1>BiliMusic 启动恢复</h1>
            <p>{description}</p>
          </header>
          <dl className="recovery-facts">
            <div>
              <dt>数据库状态</dt>
              <dd>{databaseStatusLabel(currentStatus)}</dd>
            </div>
            <div>
              <dt>插件安全模式</dt>
              <dd>{safeMode ? '已开启（不启动外部插件）' : '未开启'}</dd>
            </div>
            {currentStatus.preservedDatabasePath && (
              <div>
                <dt>已保留数据文件</dt>
                <dd>
                  <code>{currentStatus.preservedDatabasePath}</code>
                </dd>
              </div>
            )}
            {currentStatus.detail && databaseState !== 'unknown' && (
              <div>
                <dt>错误摘要</dt>
                <dd>{currentStatus.detail}</dd>
              </div>
            )}
          </dl>
          {faults.length > 0 && (
            <ul className="recovery-faults" aria-label="启动隔离异常">
              {faults.map(fault => (
                <li key={fault.module}>
                  <strong>{fault.module}</strong>：{fault.message}
                </li>
              ))}
            </ul>
          )}
          <div className="recovery-actions">
            <button type="button" className="ui-btn ui-btn-primary" disabled={busy || safeMode} onClick={() => void handleSafeMode()}>
              {safeMode ? '已开启插件安全模式' : '开启插件安全模式'}
            </button>
            <button type="button" className="ui-btn" disabled={busy} onClick={handleResetTheme}>
              重置扩展主题
            </button>
            <button type="button" className="ui-btn" disabled={busy} onClick={() => void handleCopySummary()}>
              复制恢复摘要
            </button>
            <button type="button" className="ui-btn" disabled={busy} onClick={() => void handleRetry()}>
              重新尝试启动
            </button>
            {desktopEnvironment && (
              <button type="button" className="ui-btn" disabled={busy} onClick={() => void handleExit()}>
                退出应用
              </button>
            )}
          </div>
          {notice && (
            <p className="recovery-notice" role="status">
              {notice}
            </p>
          )}
        </section>
      </main>
    </div>
  )
}
