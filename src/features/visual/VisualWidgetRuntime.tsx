import {logicalPlaybackIdentity} from '../player/playerStore'
import {accountEpoch} from '../../services/accountScope'
import {visualExtensionForEntry} from '../motion/visualBridge'
import {RatioGestureControl} from '../player/VolumeDialControl'
import {isVisualSelectionCurrent} from './host'
import {useVisualPlayback} from './visualPlayback'
import {dispatchVisualWidgetAction, type VisualWidgetRuntimeProps} from './widgetRuntime'

export function VisualWidgetRuntime({entry, snapshot, surface, compact = false, controls, disabled = false, params, callbacks = {}, onAvailable}: VisualWidgetRuntimeProps) {
  const playback = useVisualPlayback()
  const preview = playback.preview || controls[0]?.preview
  const session = () => (playback.preview ? snapshot.revision : `${accountEpoch()}:${snapshot.revision}:${logicalPlaybackIdentity()}`)
  const trusted = () => !disabled && (preview || (isVisualSelectionCurrent(snapshot) && visualExtensionForEntry(entry, snapshot) !== undefined))
  const dispatch = (action: string, value?: number | string | boolean) => {
    if (trusted()) dispatchVisualWidgetAction(action, value, playback, callbacks)
  }
  return (
    <>
      {controls.map(control => (
        <RatioGestureControl
          key={`${control.action}:${session()}`}
          action={control.action}
          widget={control.widget}
          manifest={control.manifest}
          platforms={[snapshot.platform]}
          value={control.read(playback.state)}
          onChange={value => dispatch(control.action, value)}
          onAvailable={onAvailable}
          onAction={dispatch}
          trust={trusted}
          session={session}
          compact={compact}
          disabled={disabled || (control.capability === 'seek' && playback.state.durationSeconds <= 0)}
          surface={surface}
          showSlider
          dialLabel={control.capability === 'volume' ? undefined : control.label}
          sliderLabel={control.label}
          paramOverrides={params}
          artwork={playback.state.current?.coverUrl}
        />
      ))}
    </>
  )
}
