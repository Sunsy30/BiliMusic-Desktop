import {useEffect, useRef, useState} from 'react'
import {listen} from '../../shared/documentEvents'
import {Select, type SelectOption} from '../../shared/Select'
import {Headphones} from '../../shared/icons'
import {audioCommand, desktopOutput} from '../player/desktopOutput'

type Endpoints = {devices: SelectOption[]; pin: string; lost: boolean}
const supported = (globalThis as {__BM_ENDPOINTS__?: boolean}).__BM_ENDPOINTS__ === true
export function OutputSettings() {
  const [state, setState] = useState<Endpoints>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(true)
  const refreshGeneration = useRef(0)
  const selectGeneration = useRef(0)
  const selecting = useRef(false)
  useEffect(() => {
    mounted.current = true
    if (!supported)
      return () => {
        mounted.current = false
      }
    let active = true
    const refresh = () => {
      if (!active) return
      const request = ++refreshGeneration.current
      const duringSelect = selecting.current
      void audioCommand<Endpoints>({action: 'endpoints'})
        .then(value => {
          if (active && request === refreshGeneration.current) {
            setState(value)
            if (!duringSelect && !selecting.current) setError('')
          }
          return value
        })
        .catch(() => {
          if (active && request === refreshGeneration.current && !duringSelect && !selecting.current) setError('暂时无法读取输出设备')
        })
    }
    const subscription = listen('desktop-endpoints-changed', refresh).catch(() => undefined)
    window.addEventListener('focus', refresh)
    refresh()
    return () => {
      active = false
      mounted.current = false
      window.removeEventListener('focus', refresh)
      void subscription.then(unlisten => unlisten?.()).catch(() => undefined)
    }
  }, [])
  if (!supported || !state || (!state.pin && !state.devices.length)) return null
  async function select(pin: string) {
    if (pin && !desktopOutput) {
      setError('网页音频正在使用系统输出，请先播放原生支持的曲目')
      return
    }
    const request = ++selectGeneration.current
    refreshGeneration.current++
    selecting.current = true
    setBusy(true)
    setError('')
    try {
      const value = await audioCommand<Endpoints>({action: 'endpoints', pin, webOutput: !desktopOutput})
      if (mounted.current && request === selectGeneration.current) {
        refreshGeneration.current++
        setState(value)
      }
    } catch {
      if (mounted.current && request === selectGeneration.current) setError('切换失败，请检查设备连接')
    } finally {
      if (mounted.current && request === selectGeneration.current) {
        selecting.current = false
        setBusy(false)
      }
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
