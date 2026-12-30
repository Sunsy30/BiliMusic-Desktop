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
  resetPlaybackAppearanceStorage,
  resolveDatabaseStatus,
  retryStartupDatabaseOpen,
  type BootFault,
  type PlaybackAppearanceResetResult,
  type StartupBootStatus
} from './recovery'
import './recovery.css'

function windowControlGlyphName(action: WindowControl, expanded: boolean): 'minimize' | 'maximize' | 'restore' | 'close' {
  if (action === 'toggle-maximize') return expanded ? 'restore' : 'maximize'
  return action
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

function appearanceResetNotice(result: PlaybackAppearanceResetResult): string {
  const {compositionCleared, preferenceSaved, cacheCleared, iconThemeStatus} = result
  const themeOk = preferenceSaved && cacheCleared
  const iconOk = iconThemeStatus !== 'failed'
  if (compositionCleared && themeOk && iconOk) {
    return iconThemeStatus === 'reset' ? '已重置播放搭配、扩展主题与图标主题，未修改任何曲库与同步数据。' : '已重置播放搭配与扩展主题，未修改任何曲库与同步数据。'
  }
  const issues: string[] = []
  if (!compositionCleared) issues.push('播放搭配')
  if (!themeOk) issues.push('扩展主题缓存')
  if (!iconOk) issues.push('图标主题')
  return `已清理可恢复的外观项，但未能重置${issues.join('、')}。请重试。`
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
      setNotice(applied ? '已开启插件安全模式并清除主题启动缓存，重启后不会自动加载外部插件。' : '请在客户端中开启插件安全模式。')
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

  const handleResetAppearance = async () => {
    if (busy) return
    setBusy(true)
    setNotice('')
    try {
      const result = await resetPlaybackAppearanceStorage()
      setNotice(appearanceResetNotice(result))
    } catch (cause) {
      setNotice(`重置播放搭配与外观失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBusy(false)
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
                    <span className="recovery-window-control-glyph" data-glyph={windowControlGlyphName(action, isMaximized)} aria-hidden="true" />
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
            <button type="button" className="ui-btn" disabled={busy} onClick={() => void handleResetAppearance()}>
              重置播放搭配与外观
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
