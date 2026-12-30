import {useEffect, useLayoutEffect, useState, type Dispatch, type SetStateAction} from 'react'
import {accountEpoch} from '../../services/accountScope'
import {isVisualSelectionCurrent, subscribeVisualSelection} from '../visual/host'
import {createVisualPresenter, type VisualPresenter, type VisualRoleMount} from '../visual/presentation'
import {normalizeVisualTarget} from '../visual/rules'
import type {VisualSchedulerScope} from '../visual/motion'
import {visualExtensionForEntry, visualWidgetEntryMatches} from '../motion/visualBridge'
import {usePlayerStore} from './playerStore'
import {VolumeDialControl} from './VolumeDialControl'
import {getVisualComposition, resolveVisualEffectiveAppearance, subscribeVisualComposition, visualEffectiveTargetParams} from '../visual/composition'

export type PlayerVolumeProps = {
  readonly surface: 'compact-player' | 'mini-player'
  readonly setLyrics: Dispatch<SetStateAction<boolean>>
  readonly onAvailable: (available: boolean) => void
  readonly disabled?: boolean
}

export function PlayerVolumeAccessory({surface, setLyrics, onAvailable, disabled}: PlayerVolumeProps) {
  const dispatch = (action: string, value?: string | number | boolean) => {
    if (action === 'display.next' || action === 'display.previous' || action === 'display.toggle') setLyrics(visible => !visible)
    if (action === 'display.set' && (value === 'lyrics' || value === 'stage' || value === 'cover')) setLyrics(value !== 'cover')
  }
  return <VisualVolumeControl surface={surface} compact showSlider={surface === 'mini-player'} onAction={dispatch} onAvailable={onAvailable} disabled={disabled} />
}

export type VisualVolumeControlProps = {
  readonly onAvailable?: (available: boolean) => void
  readonly surface: string
  readonly region?: string
  readonly compact?: boolean
  readonly disabled?: boolean
  readonly showSlider?: boolean
  readonly onAction?: (action: string, value?: string | number | boolean) => void
}

type WidgetBridge = {
  readonly target: string
  readonly presenter: VisualPresenter
  readonly mount: VisualRoleMount
}

function resolveTarget(region: string | undefined): string {
  const raw = region ?? 'player.accessory'
  return normalizeVisualTarget(raw.startsWith('region:') ? raw : `region:${raw}`) ?? `region:${raw}`
}

function createWidgetBridge(target: string): WidgetBridge {
  const presenter = createVisualPresenter({
    ...(typeof window !== 'undefined' ? {scope: window as unknown as VisualSchedulerScope} : {}),
    mode: 'auto'
  })
  const mount = presenter.mount({target})
  return {target, presenter, mount}
}

export function VisualVolumeControl({surface, region, compact, disabled, showSlider, onAction, onAvailable}: VisualVolumeControlProps) {
  const volume = usePlayerStore(state => state.volume)
  const muted = usePlayerStore(state => state.muted)
  const setVolume = usePlayerStore(state => state.setVolume)
  const displayVolume = muted ? 0 : volume
  const artwork = usePlayerStore(state => state.current?.coverUrl)
  const target = resolveTarget(region)
  const [bridge, setBridge] = useState<WidgetBridge | null>(null)
  const [, setVersion] = useState(0)
  useLayoutEffect(() => {
    const created = createWidgetBridge(target)
    // eslint-disable-next-line react-hooks/set-state-in-effect -- create after commit so StrictMode cleanup can dispose the presenter subscription.
    setBridge(created)
    return () => {
      created.mount.dispose()
      created.presenter.destroy()
    }
  }, [target])
  const [composition, setComposition] = useState(() => getVisualComposition())
  useEffect(() => {
    const stopSelection = subscribeVisualSelection(() => setVersion(value => value + 1))
    const stopComposition = subscribeVisualComposition(() => setComposition(getVisualComposition()))
    return () => {
      stopSelection()
      stopComposition()
    }
  }, [])

  if (!bridge) return null
  const snapshot = bridge.presenter.snapshot
  const mount = bridge.mount
  const compiled = mount.compiled
  const entry = mount.entry
  if (mount.status.kind !== 'active' || mount.status.category !== 'widgets' || !compiled || compiled.kind !== 'widget' || !entry) return null
  if (!visualWidgetEntryMatches(entry, {surface, action: 'player.setVolume'})) return null
  const extension = visualExtensionForEntry(entry, snapshot)
  if (!extension) return null
  const appearance = resolveVisualEffectiveAppearance(snapshot, composition)
  const paramOverrides = visualEffectiveTargetParams(appearance, target) ?? appearance.params
  const trusted = () => !disabled && bridge.mount.status.kind === 'active' && isVisualSelectionCurrent(bridge.presenter.snapshot) && visualExtensionForEntry(bridge.mount.entry, bridge.presenter.snapshot) !== undefined
  return (
    <VolumeDialControl
      widget={compiled}
      manifest={extension.manifest}
      platforms={[snapshot.platform]}
      volume={displayVolume}
      muted={muted}
      onVolume={value => setVolume(value)}
      onAvailable={onAvailable}
      onAction={onAction}
      trust={trusted}
      session={() => `${accountEpoch()}:${bridge.presenter.snapshot.revision}`}
      compact={compact}
      disabled={disabled}
      surface={surface}
      showSlider={showSlider}
      paramOverrides={paramOverrides}
      artwork={artwork}
    />
  )
}
