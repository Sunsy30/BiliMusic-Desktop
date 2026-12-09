import {useState} from 'react'
import {Layers} from '../../shared/icons'
import {useAudioFocusSettings, setMixWithOthersPreference} from '../../services/audioFocus'
import {applyAudioFocusSetting} from '../player/playerStore'
import {commandErrorMessage} from '../../services/userErrors'

export function AudioFocusSettings() {
  const enabled = useAudioFocusSettings(state => state.mixWithOthers)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const toggle = async () => {
    setBusy(true)
    setError('')
    try {
      setMixWithOthersPreference(!enabled)
      await applyAudioFocusSetting()
    } catch (cause) {
      setError(commandErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="settings-card loudness-setting">
      <div className="settings-icon">
        <Layers />
      </div>
      <div>
        <strong id="mix-with-others-label">允许与其他应用同时播放</strong>
        <small>开启后打开游戏或短视频不会暂停音乐，来电与拔出耳机仍会自动暂停</small>
        {error && <small role="alert">{error}</small>}
      </div>
      <button className="auto-resume-switch" type="button" role="switch" aria-labelledby="mix-with-others-label" aria-checked={enabled} disabled={busy} onClick={() => void toggle()}>
        <span aria-hidden="true" />
      </button>
    </section>
  )
}
