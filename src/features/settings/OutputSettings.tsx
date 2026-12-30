import {useEffect, useRef, useState} from 'react'
import {listen} from '@tauri-apps/api/event'
import {Select, type SelectOption} from '../../shared/Select'
import {Headphones} from '../../shared/icons'
import {audioCommand, desktopOutput} from '../player/desktopOutput'

type Endpoints = {devices: SelectOption[]; pin: string; lost: boolean}
const supported = (globalThis as {__BM_ENDPOINTS__?: boolean}).__BM_ENDPOINTS__ === true
export function OutputSettings() {
  const [state, setState] = useState<Endpoints>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const generation = useRef(0)
  useEffect(() => {
    if (!supported) return
    let active = true
    const refresh = () => {
      if (!active) return
      const request = ++generation.current
      void audioCommand<Endpoints>({action: 'endpoints'})
        .then(value => {
          if (active && request === generation.current) {
            setState(value)
            setError('')
          }
          return value
        })
        .catch(() => {
          if (active && request === generation.current) setError('暂时无法读取输出设备')
        })
    }
    const subscription = listen('desktop-endpoints-changed', refresh).catch(() => undefined)
    window.addEventListener('focus', refresh)
    refresh()
    return () => {
      active = false

      window.removeEventListener('focus', refresh)
      void subscription.then(unlisten => unlisten?.())
    }
  }, [])
  if (!supported || !state || (!state.pin && !state.devices.length)) return null
  async function select(pin: string) {
    if (pin && !desktopOutput) {
      setError('网页音频正在使用系统输出，请先播放原生支持的曲目')
      return
    }
    const request = ++generation.current
    setBusy(true)
    setError('')
    try {
      const value = await audioCommand<Endpoints>({action: 'endpoints', pin, webOutput: !desktopOutput})
      if (request === generation.current) setState(value)
    } catch {
      if (request === generation.current) setError('切换失败，请检查设备连接')
    } finally {
      setBusy(false)
    }
  }
  const options = [{label: '跟随系统', value: ''}, ...state.devices]
  if (state.pin && !options.some(item => item.value === state.pin)) options.push({label: '已断开', value: state.pin, disabled: true})
  return (
    <>
      <div className="settings-card output-setting">
        <div className="settings-icon">
          <Headphones />
        </div>
        <div>
          <strong>音频输出</strong>
          <small>{state.lost ? '设备已断开，请切换后继续播放' : '指定设备断开时暂停播放'}</small>
        </div>
        <Select label="音频输出" value={state.pin} options={options} disabled={busy} onChange={value => void select(value)} />
      </div>
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
    </>
  )
}
