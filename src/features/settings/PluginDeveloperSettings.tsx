import {useEffect, useRef, useState} from 'react'
import {FolderInput, Monitor, Puzzle} from '../../shared/icons'
import {TrustedSurface} from '../../shared/trustedSurface'
import {connectDevice, deviceTask, disableDevice, disconnect, importDevice, readDevice, useDevice} from './pluginDevice'

export function PluginDeveloperSettings() {
  const {status, connected, busy, error} = useDevice()
  const [pairing, pair] = useState(false)
  const [code, change] = useState('')
  const file = useRef<HTMLInputElement>(null)
  useEffect(() => {
    void readDevice().catch(() => undefined)
  }, [])
  if (!status?.enabled) return null
  const active = status.active
  return (
    <TrustedSurface.Provider value={true}>
      <section className="settings-group" aria-label="开发">
        <h3>开发</h3>
        <div data-host-trusted="" className="settings-group-body" data-material-role="surface" data-surface="group">
          <section className="settings-card plugin-runtime-setting">
            <div className="settings-icon">
              <Puzzle aria-hidden="true" />
            </div>
            <strong>插件开发者模式</strong>
            <small>本地包使用独立授权，关闭后恢复市场版。</small>
            <button type="button" role="switch" className="auto-resume-switch" aria-label="插件开发者模式" aria-checked={true} data-focus="device-mode" disabled={busy} onClick={() => void deviceTask(disableDevice)}>
              <span aria-hidden="true" />
            </button>
          </section>
          <section className="settings-card plugin-runtime-setting">
            <div className="settings-icon">
              <FolderInput aria-hidden="true" />
            </div>
            <strong>本地插件</strong>
            <small className="device-package">{active ? active.id + ' · ' + active.version : '仅安装信任的 .bmplugin 文件'}</small>
            <input
              hidden
              ref={file}
              type="file"
              aria-label="本地插件包"
              onChange={event => {
                const item = event.target.files?.[0]
                event.target.value = ''
                if (item) void deviceTask(() => importDevice(item))
              }}
            />
            <button type="button" className="ui-btn ui-btn-secondary" data-focus="device-import" disabled={busy || !!connected} onClick={() => file.current?.click()}>
              导入插件包
            </button>
          </section>
          <section className="settings-card plugin-runtime-setting">
            <div className="settings-icon">
              <Monitor aria-hidden="true" />
            </div>
            <strong>电脑调试</strong>
            <small className="device-package">{connected ?? '仅本次连接有效，断开后自动关闭。'}</small>
            <button
              type="button"
              role="switch"
              className="auto-resume-switch"
              aria-label="电脑调试"
              aria-checked={!!connected || pairing}
              data-focus="device-connect"
              disabled={busy}
              onClick={() => {
                if (connected) void deviceTask(disconnect)
                else {
                  pair(!pairing)
                  change('')
                }
              }}
            >
              <span aria-hidden="true" />
            </button>
            {pairing && !connected && (
              <form
                className="device-pair"
                onSubmit={event => {
                  event.preventDefault()
                  void deviceTask(async () => {
                    await connectDevice(code)
                    change('')
                    pair(false)
                  })
                }}
              >
                <input data-focus="device-code" type="text" spellCheck={false} autoComplete="off" autoCapitalize="none" autoCorrect="off" maxLength={64} aria-label="配对码" value={code} placeholder="粘贴电脑显示的配对码" onChange={e => change(e.target.value)} />
                <button data-focus="device-pair" type="submit" className="ui-btn ui-btn-primary" disabled={busy || !code.trim()}>
                  配对
                </button>
              </form>
            )}
          </section>
          {error && (
            <p className="device-error" role="alert">
              {error}
            </p>
          )}
        </div>
      </section>
    </TrustedSurface.Provider>
  )
}
