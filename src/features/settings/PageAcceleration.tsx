import {useEffect, useState} from 'react'
import {invoke} from '@tauri-apps/api/core'
import {Puzzle} from '../../shared/icons'
export function PageAcceleration() {
  const [enabled, setEnabled] = useState<boolean>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    void invoke<boolean>('extension_page_acceleration').then(
      value => active && setEnabled(value),
      () => {
        if (active) setFailed(true)
      }
    )
    return () => {
      active = false
    }
  }, [])
  const toggle = async () => {
    if (busy || enabled === undefined) return
    setBusy(true)
    try {
      setEnabled(await invoke<boolean>('extension_page_acceleration', {enabled: !enabled}))
      setFailed(false)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="settings-card">
      <div className="settings-icon">
        <Puzzle aria-hidden="true" />
      </div>
      <div>
        <strong id="plugin-acceleration">插件页面加速</strong>
        {failed && <small role="alert">暂时无法读取或更改加速设置</small>}
      </div>
      <button className="auto-resume-switch" data-focus="plugin-acceleration" type="button" role="switch" aria-labelledby="plugin-acceleration" aria-checked={enabled ?? false} disabled={busy || enabled === undefined} onClick={() => void toggle()}>
        <span aria-hidden="true" />
      </button>
    </section>
  )
}
