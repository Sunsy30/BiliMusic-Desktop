import {useMemo} from 'react'
import {accountEpoch} from '../../services/accountScope'
import {visualExtensionForEntry} from '../motion/visualBridge'
import {VolumeDialControl} from '../player/VolumeDialControl'
import {isVisualSelectionCurrent} from './host'
import {findVolumeGestures} from '../player/visualVolumeModel'
import {useVisualPlayback} from './visualPlayback'
import {compileRuntimeWidget, dispatchVisualWidgetAction, visualWidgetManifest, type VisualWidgetRuntimeProps} from './widgetRuntime'

export function VisualWidgetRuntime({entry, snapshot, surface, compact = false, showSlider = false, disabled = false, params, callbacks = {}, onAvailable, previewManifest}: VisualWidgetRuntimeProps) {
  const playback = useVisualPlayback()
  const volume = playback.state.volume
  const artwork = playback.state.current?.coverUrl
  const manifest = visualWidgetManifest(entry, snapshot, previewManifest)
  const widget = useMemo(() => compileRuntimeWidget(entry, snapshot, params, previewManifest), [entry, snapshot, params, previewManifest])
  const isPreview = playback.preview || (!visualExtensionForEntry(entry, snapshot) && Boolean(previewManifest))
  if (!manifest || !widget) return null
  const gestures = findVolumeGestures(widget)
  if (!gestures.dial && !gestures.bar) return null
  const trusted = () => !disabled && (isPreview || (isVisualSelectionCurrent(snapshot) && visualExtensionForEntry(entry, snapshot) !== undefined))
  return (
    <VolumeDialControl
      widget={widget}
      manifest={manifest}
      platforms={[snapshot.platform]}
      volume={volume}
      onVolume={value => {
        if (trusted()) playback.actions.setVolume(value)
      }}
      onAvailable={onAvailable}
      onAction={(action, value) => {
        if (trusted()) dispatchVisualWidgetAction(action, value, playback, callbacks)
      }}
      trust={trusted}
      session={isPreview ? undefined : () => `${accountEpoch()}:${snapshot.revision}`}
      compact={compact}
      disabled={disabled}
      surface={surface}
      showSlider={showSlider}
      paramOverrides={params}
      artwork={artwork}
    />
  )
}
