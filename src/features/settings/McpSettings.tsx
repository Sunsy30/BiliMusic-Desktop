import {useQuery, useQueryClient} from '@tanstack/react-query'
import {useEffect, useRef, useState, useSyncExternalStore} from 'react'
import {commands} from '../../services/bindings.gen'
import {commandErrorMessage, inDesktopShell} from '../../services/desktopApi'
import {clearMcpRestoreState, getMcpPreferences, getMcpRestoreState, setMcpPreferences, subscribeMcpRestoreState} from '../../services/mcp'
import {copyText} from '../../shared/copyText'
import {Copy, Link2, LoaderCircle, RotateCw} from '../../shared/icons'
import {Select} from '../../shared/Select'
import {SettingsDisclosure} from './SettingsDisclosure'
import './mcp-settings.css'

const STATE_LABELS: Record<string, string> = {
  disabled: '已关闭',
  enabling: '启动中',
  listening: '监听中',
  draining: '正在停止',
  stopped: '已停止'
}

const PORT_MIN = 1024
const PORT_MAX = 65535

function summary(state: string | undefined, endpoint: string | null | undefined, tokenInvalidated = false) {
  if (!state) return '仅本机回环，默认关闭'
  if (state === 'listening') {
    if (tokenInvalidated) return '令牌已失效 · 请重新生成'
    return endpoint ? `仅本机回环 · ${endpoint.replace('http://', '')}` : '仅本机回环'
  }
  return STATE_LABELS[state] ?? state
}

export function McpSettings() {
  const client = useQueryClient()
  const [mode, setMode] = useState<'auto' | 'fixed'>('auto')
  const [port, setPort] = useState('')
  const [portTouched, setPortTouched] = useState(false)
  const [token, setToken] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const status = useQuery({
    queryKey: ['mcp-status'],
    queryFn: () => commands.mcpStatus(),
    enabled: inDesktopShell,
    networkMode: 'always',
    refetchInterval: 5000,
    retry: false,
    staleTime: 0
  })
  const restore = useSyncExternalStore(subscribeMcpRestoreState, getMcpRestoreState, getMcpRestoreState)
  const restoreFailure = restore.status === 'failed' ? `自动恢复失败：${commandErrorMessage(restore.error)}。服务已保持关闭，请检查端口后手动开启。` : ''
  // A failed startup restore leaves the service stopped even if the settings
  // query still holds an earlier "disabled" snapshot from its first poll.
  const statusState = restore.status === 'failed' ? 'stopped' : status.data?.state
  const endpoint = statusState === 'listening' ? status.data?.endpoint : undefined
  const listening = statusState === 'listening'
  const tokenInvalidated = listening && status.data?.tokenState === 'account_changed'
  const accountChangedAlert = tokenInvalidated ? '账号会话已切换，原有 MCP 访问令牌已失效。请点击“轮换令牌”为当前账号重新生成访问令牌。' : ''
  const busy = status.isPending || statusState === 'enabling' || statusState === 'draining'
  const refresh = () => client.invalidateQueries({queryKey: ['mcp-status']})
  const fail = (cause: unknown) => {
    setMessage('')
    setError(commandErrorMessage(cause))
  }
  const copy = async (value: string, done: string) => {
    try {
      await copyText(value)
      setError('')
      setMessage(done)
    } catch (cause) {
      fail(cause)
    }
  }

  useEffect(() => {
    if (!inDesktopShell) return
    let alive = true
    void (async () => {
      try {
        const preferences = await getMcpPreferences()
        if (!alive) return
        setMode(preferences.port === null ? 'auto' : 'fixed')
        setPort(preferences.port === null ? '' : String(preferences.port))
      } catch {
        /* Defaults stay until the store can be read. */
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  const [pending, setPending] = useState<'start' | 'stop' | 'rotate' | null>(null)
  const saving = pending !== null
  const tokenGeneration = useRef(0)

  function hideToken() {
    tokenGeneration.current++
    setToken(null)
  }

  useEffect(() => {
    if (!inDesktopShell) return
    const onAccountChanged = () => {
      hideToken()
      setMessage('')
      void client.invalidateQueries({queryKey: ['mcp-status']})
    }
    window.addEventListener('bilimusic-account-changing', onAccountChanged)
    window.addEventListener('bilimusic-account-changed', onAccountChanged)
    return () => {
      window.removeEventListener('bilimusic-account-changing', onAccountChanged)
      window.removeEventListener('bilimusic-account-changed', onAccountChanged)
    }
  }, [client])

  useEffect(
    () => () => {
      tokenGeneration.current++
    },
    []
  )

  // Local IPC must work offline. Keep one-time credentials out of the mutation
  // cache, and never redisplay a late reply after the disclosure was closed.
  async function operate(action: NonNullable<typeof pending>, value: number | null = null) {
    if (saving) return
    clearMcpRestoreState()
    hideToken()
    const generation = tokenGeneration.current
    setPending(action)
    setError('')
    setMessage('')
    try {
      if (action === 'rotate') {
        const next = await commands.mcpRotateToken()
        if (generation === tokenGeneration.current) setToken(next)
        setMessage('令牌已轮换，旧令牌立即失效')
      } else {
        if (action === 'start') {
          const result = await commands.mcpStart(value)
          if (generation === tokenGeneration.current) setToken(result.token ?? null)
          setMessage('服务已启动，仅接受携带令牌的本机请求')
        } else {
          await commands.mcpStop()
          setMessage('服务已停止，令牌已失效')
        }
        await setMcpPreferences({enabled: action === 'start'})
      }
    } catch (cause) {
      fail(cause)
    } finally {
      await refresh()
      setPending(null)
    }
  }

  const portNumber = Number(port)
  const portValid = Number.isInteger(portNumber) && portNumber >= PORT_MIN && portNumber <= PORT_MAX
  const portError = mode === 'fixed' && portTouched && !portValid ? `端口需在 ${PORT_MIN}–${PORT_MAX} 之间` : ''
  const alert = portError || error || restoreFailure || accountChangedAlert

  function savePort(nextMode: 'auto' | 'fixed', nextPort: string) {
    const value = Number(nextPort)
    if (nextMode === 'fixed' && !(Number.isInteger(value) && value >= PORT_MIN && value <= PORT_MAX)) return
    void setMcpPreferences({port: nextMode === 'fixed' ? value : null}).catch(() => undefined)
  }

  function toggle() {
    setMessage('')
    setError('')
    if (listening) {
      void operate('stop')
      return
    }
    if (mode === 'fixed' && !portValid) {
      setPortTouched(true)
      return
    }
    void operate('start', mode === 'fixed' ? portNumber : null)
  }

  return (
    <SettingsDisclosure
      onToggle={open => {
        if (!open) hideToken()
      }}
      icon={<Link2 aria-hidden="true" />}
      summaryFocus="settings-mcp"
      title="MCP 服务"
      description={summary(statusState, endpoint, tokenInvalidated)}
    >
      <div className="mcp-settings">
        <div className="mcp-toggle">
          <div>
            <strong id="mcp-enabled-label">允许本机 MCP 客户端连接</strong>
            <small>只绑定 127.0.0.1，所有请求都需要令牌</small>
          </div>
          <button className="auto-resume-switch" type="button" role="switch" aria-labelledby="mcp-enabled-label" aria-checked={listening} disabled={busy || saving} onClick={toggle}>
            <span aria-hidden="true" />
          </button>
        </div>

        <dl className="mcp-facts">
          <div>
            <dt>状态</dt>
            <dd>{tokenInvalidated ? '监听中（令牌已失效，请重新生成）' : (STATE_LABELS[statusState ?? 'disabled'] ?? statusState)}</dd>
          </div>
          {endpoint && (
            <div>
              <dt>端点</dt>
              <dd>
                <code className="mcp-value">{endpoint}</code>
                <button type="button" className="ui-btn ui-btn-ghost" data-focus="mcp-copy-endpoint" onClick={() => void copy(endpoint, '端点已复制')}>
                  <Copy size={15} aria-hidden="true" />
                  复制
                </button>
              </dd>
            </div>
          )}
          <div>
            <dt>端口</dt>
            <dd className="mcp-port">
              <Select
                data-focus="mcp-port-mode"
                label="端口模式"
                value={mode}
                options={[
                  {value: 'auto', label: '自动选择'},
                  {value: 'fixed', label: '固定端口'}
                ]}
                disabled={listening || saving}
                onChange={value => {
                  const next = value === 'fixed' ? 'fixed' : 'auto'
                  setMode(next)
                  setPortTouched(false)
                  setError('')
                  savePort(next, port)
                }}
              />
              {mode === 'fixed' && (
                <input
                  className="mcp-port-input"
                  type="number"
                  inputMode="numeric"
                  min={PORT_MIN}
                  max={PORT_MAX}
                  aria-label="固定端口"
                  placeholder={`${PORT_MIN}–${PORT_MAX}`}
                  aria-invalid={portError ? true : undefined}
                  value={port}
                  disabled={listening || saving}
                  onChange={event => {
                    setPort(event.target.value)
                    setPortTouched(true)
                    setError('')
                    savePort('fixed', event.target.value)
                  }}
                />
              )}
            </dd>
          </div>
          <div>
            <dt>访问令牌</dt>
            <dd className="mcp-token">
              {token ? (
                <>
                  <code className="mcp-value">{token}</code>
                  <button type="button" className="ui-btn ui-btn-ghost" data-focus="mcp-copy-token" onClick={() => void copyText(token).then(() => setMessage('令牌已复制'), fail)}>
                    <Copy size={15} aria-hidden="true" />
                    复制
                  </button>
                  <button type="button" className="ui-btn ui-btn-ghost" onClick={hideToken}>
                    隐藏
                  </button>
                </>
              ) : (
                <small>只在启动或轮换时显示一次，之后保持掩码</small>
              )}
              <button type="button" className="ui-btn" data-focus="mcp-rotate-token" disabled={!listening || busy || saving} onClick={() => void operate('rotate')}>
                {pending === 'rotate' ? <LoaderCircle className="spin" size={15} aria-hidden="true" /> : <RotateCw size={15} aria-hidden="true" />}
                轮换令牌
              </button>
            </dd>
          </div>
        </dl>

        {alert && (
          <p className="inline-error" role="alert">
            {alert}
          </p>
        )}
        <p className="mcp-note">局域网与公网访问不在当前版本范围；访问令牌按账号持久化保存，重启后可继续使用，关闭服务、切换账号或轮换令牌会使旧令牌失效。</p>
        {restore.status === 'restored' && restore.tokenHidden && listening && !token && !tokenInvalidated && (
          <p className="mcp-note" role="status">
            服务已随应用启动自动恢复；本次未显示令牌，需要连接时请轮换令牌。
          </p>
        )}
        {restore.status === 'restored' && !restore.tokenHidden && listening && !token && !tokenInvalidated && (
          <p className="mcp-note" role="status">
            服务已随应用启动自动恢复，已继续使用当前账号的持久化访问令牌。
          </p>
        )}
        {message && (
          <p className="mcp-message" role="status">
            {message}
          </p>
        )}
      </div>
    </SettingsDisclosure>
  )
}
