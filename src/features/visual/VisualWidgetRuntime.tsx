import {logicalPlaybackIdentity} from '../player/playerStore'
import {accountEpoch} from '../../services/accountScope'
import {visualExtensionForEntry} from '../motion/visualBridge'
import {RatioGestureControl} from '../player/VolumeDialControl'
import {isVisualSelectionCurrent} from './host'
import {useVisualPlayback, useVisualPlaybackSelector} from './visualPlayback'
import {dispatchVisualWidgetAction, widgetControlValue, type VisualWidgetRuntimeProps, type WidgetControl} from './widgetRuntime'

export type VisualWidgetControlMount = {
  readonly control: WidgetControl
  readonly available: boolean
}

type VisualWidgetRuntimeViewProps = VisualWidgetRuntimeProps & {
  readonly guard?: () => boolean
}

function VisualWidgetControl({
  control,
  playback,
  platforms,
  session,
  trust,
  dispatch,
  disabled,
  surface,
  compact,
  params,
  onAvailable
}: Readonly<{
  control: WidgetControl
  playback: ReturnType<typeof useVisualPlayback>
  platforms: readonly string[]
  session: () => string | number | undefined
  trust: () => boolean
  dispatch: (action: string, value?: number | string | boolean) => void
  disabled: boolean
  surface: string
  compact: boolean
  params?: Readonly<Record<string, unknown>>
  onAvailable?: (available: boolean) => void
}>) {
  const value = useVisualPlaybackSelector(state => widgetControlValue(control, state))
  const durationReady = useVisualPlaybackSelector(state => state.durationSeconds > 0)
  return (
    <RatioGestureControl
      action={control.action}
      widget={control.widget}
      manifest={control.manifest}
      platforms={platforms}
      value={value}
      onChange={next => dispatch(control.action, next)}
      onAvailable={onAvailable}
      onAction={dispatch}
      trust={trust}
      session={session}
      compact={compact}
      disabled={disabled || (control.capability === 'seek' && !durationReady)}
      surface={surface}
      showSlider
      dialLabel={control.capability === 'volume' ? undefined : control.label}
      sliderLabel={control.label}
      paramOverrides={params}
      artwork={playback.state.current?.coverUrl}
    />
  )
}

export function VisualWidgetRuntime({entry, snapshot, surface, compact = false, controls, disabled = false, params, callbacks = {}, onAvailable, guard}: VisualWidgetRuntimeViewProps) {
  const playback = useVisualPlayback()
  const preview = playback.preview || controls[0]?.preview
  const session = () => {
    const state = playback.getState?.() ?? playback.state
    if (playback.preview) return `${snapshot.revision}:${state.sessionKey ?? state.current?.id ?? ''}`
    return `${accountEpoch()}:${snapshot.revision}:${state.sessionKey ?? logicalPlaybackIdentity()}`
  }
  const trusted = () => !disabled && (!guard || guard()) && (preview || (isVisualSelectionCurrent(snapshot) && visualExtensionForEntry(entry, snapshot) !== undefined))
  const dispatch = (action: string, value?: number | string | boolean) => {
    if (trusted()) dispatchVisualWidgetAction(action, value, playback, callbacks)
  }
  const sessionKey = session()
  return (
    <>
      {controls.map(control => (
        <VisualWidgetControl key={`${control.action}:${sessionKey}`} control={control} playback={playback} platforms={[snapshot.platform]} session={session} trust={trusted} dispatch={dispatch} disabled={disabled} surface={surface} compact={compact} params={params} onAvailable={onAvailable} />
      ))}
    </>
  )
}
