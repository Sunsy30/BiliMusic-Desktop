/* eslint-disable react-hooks/refs -- Gesture model callbacks read the latest props through a stable ref. */
import {SeekPreviewWriter} from '../visual/seekPreview'
import {useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent} from 'react'
import type {CompiledWidget, VisualManifestLike} from '../visual/compiler'
import {Volume2, VolumeX} from '../../shared/icons'
import {Artwork} from '../../shared/Artwork'
import {createRatioGestureModel, findRatioGestures, type VolumeGeometry, type VolumeGestureKind} from './visualVolumeModel'
import {turntableAppearance, turntableSkinStyle, turntableSparkles} from './turntableAppearance'

export type VolumeDialControlProps = {
  readonly widget: CompiledWidget
  readonly manifest?: VisualManifestLike
  readonly platforms?: readonly string[]
  readonly volume: number
  readonly muted?: boolean
  readonly onVolume: (value: number) => void
  readonly onAvailable?: (available: boolean) => void
  readonly onAction?: (action: string, value?: string | number | boolean) => void
  readonly trust?: () => boolean
  readonly session?: () => string | number | undefined
  readonly onRejected?: (result: {readonly action: string; readonly reason: string; readonly message: string}) => void
  readonly surface?: string
  readonly compact?: boolean
  readonly disabled?: boolean
  readonly dialLabel?: string
  readonly sliderLabel?: string
  readonly showSlider?: boolean
  readonly paramOverrides?: Readonly<Record<string, unknown>>
  readonly artwork?: string
}

function percentValue(volume: number, preview: number | undefined): number {
  const value = typeof preview === 'number' && Number.isFinite(preview) ? preview : volume
  return Math.max(0, Math.min(100, Math.round((Number.isFinite(value) ? value : 0) * 100)))
}

function boundedVolume(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function supportsTouchActionNone(): boolean {
  if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return false
  try {
    return CSS.supports('touch-action', 'none')
  } catch {
    return false
  }
}

function VolumeReadoutIcon({action, showCover, artwork, muted, preview}: {readonly action: string; readonly showCover: boolean; readonly artwork?: string; readonly muted: boolean; readonly preview?: number}) {
  if (action !== 'player.setVolume' || (showCover && artwork)) return null
  return muted && preview === undefined ? <VolumeX size={18} aria-hidden="true" /> : <Volume2 size={18} aria-hidden="true" />
}

export function VolumeDialControl({volume, onVolume, ...props}: VolumeDialControlProps) {
  return <RatioGestureControl {...props} action="player.setVolume" value={volume} onChange={onVolume} />
}

type RatioGestureProps = Omit<VolumeDialControlProps, 'volume' | 'onVolume'> & {
  readonly action: string
  readonly value: number
  readonly onChange: (value: number) => void
}

export function RatioGestureControl({action, widget, manifest, platforms, value, muted = false, onChange, onAction, onAvailable, trust, session, onRejected, surface, compact = false, disabled = false, dialLabel, sliderLabel, showSlider = true, paramOverrides, artwork}: RatioGestureProps) {
  const dialElement = useRef<HTMLDivElement>(null)
  const sliderElement = useRef<HTMLDivElement>(null)
  const latest = useRef({value, onChange, onAction, trust, session, onRejected, disabled})
  latest.current = {value, onChange, onAction, trust, session, onRejected, disabled}
  const [preview, setPreview] = useState<number | undefined>()
  const [dragPointer, setDragPointer] = useState<{readonly kind: VolumeGestureKind; readonly pointerId: number} | undefined>()
  const writePreview = useContext(SeekPreviewWriter)
  useEffect(() => {
    if (action !== 'player.seek' || !writePreview || disabled || preview === undefined) return
    writePreview(preview)
    return () => writePreview(undefined)
  }, [action, disabled, preview, writePreview])
  const platformKey = platforms?.join(',') ?? ''
  const platformList = useMemo(() => (platformKey ? platformKey.split(',') : undefined), [platformKey])
  const models = useMemo(() => {
    const gestures = findRatioGestures(widget, action)
    if (!gestures.dial && !gestures.bar) return undefined
    return {
      model: createRatioGestureModel({
        widget,
        action,
        manifest,
        platforms: platformList,
        read: () => boundedVolume(latest.current.value),
        commit: next => latest.current.onChange(next),
        onAction: (action, value) => latest.current.onAction?.(action, value),
        trust: () => !latest.current.disabled && (latest.current.trust?.() ?? true),
        session: () => latest.current.session?.(),
        onRejected: result => latest.current.onRejected?.(result),
        onCancel: () => {
          setPreview(undefined)
          setDragPointer(undefined)
        },
        dialGeometry: (): VolumeGeometry | undefined => {
          const element = dialElement.current
          if (!element) return undefined
          const rect = element.getBoundingClientRect()
          return {left: rect.left, top: rect.top, width: rect.width, height: rect.height, center: {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2}, radius: Math.min(rect.width, rect.height) / 2}
        },
        barGeometry: (): VolumeGeometry | undefined => {
          const element = sliderElement.current
          if (!element) return undefined
          const rect = element.getBoundingClientRect()
          return {left: rect.left, top: rect.top, width: rect.width, height: rect.height}
        }
      })
    }
  }, [widget, manifest, platformList, action])
  const model = models?.model
  const gestures = useMemo(() => findRatioGestures(widget, action), [widget, action])
  const appearance = useMemo(() => turntableAppearance(widget, paramOverrides), [widget, paramOverrides])
  const sparkles = useMemo(() => turntableSparkles(appearance.sparkle), [appearance.sparkle])
  const ticks = useMemo(() => Array.from({length: appearance.ticks}, (_, index) => (360 / Math.max(1, appearance.ticks)) * index), [appearance.ticks])
  const hasDial = Boolean(gestures.dial)
  const hasBar = Boolean(gestures.bar)
  useEffect(
    () => () => {
      // StrictMode replays cleanup with the same memoized model. Release the
      // gesture, scheduler and arbiter without permanently disabling the model.
      model?.cancel(undefined, 'unmount')
    },
    [model]
  )
  useEffect(() => {
    if (disabled) model?.cancel(undefined, 'disabled')
  }, [disabled, model])

  const available = Boolean(model)
  useEffect(() => {
    if (!available || !onAvailable) return
    onAvailable(true)
    return () => onAvailable(false)
  }, [available, onAvailable])

  if (!model) return null

  const percent = percentValue(value, preview)
  const focusPrefix = action === 'player.setVolume' ? 'volume' : action
  const dialName = dialLabel ?? widget.accessibleName ?? '音量转盘'
  const barName = sliderLabel ?? (widget.accessibleName ? `${widget.accessibleName}滑杆` : '音量滑杆')
  const pointerTime = (event: PointerEvent<HTMLElement>) => (Number.isFinite(event.timeStamp) ? event.timeStamp : performance.now())

  const start = (kind: VolumeGestureKind, event: PointerEvent<HTMLElement>) => {
    if (disabled || !event.isPrimary || event.button !== 0) return
    event.preventDefault()
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // Pointer capture is optional in test DOMs.
    }
    const started = model.begin(kind, {x: event.clientX, y: event.clientY, time: pointerTime(event)})
    if (!started) return
    setDragPointer({kind, pointerId: event.pointerId})
    setPreview(model.preview)
  }
  const move = (kind: VolumeGestureKind, event: PointerEvent<HTMLElement>) => {
    if (dragPointer?.kind !== kind || dragPointer.pointerId !== event.pointerId) return
    const next = model.move(kind, {x: event.clientX, y: event.clientY, time: pointerTime(event)})
    if (next !== undefined) setPreview(next)
  }
  const finish = (kind: VolumeGestureKind, event: PointerEvent<HTMLElement>, cancelled: boolean) => {
    if (dragPointer?.kind !== kind || dragPointer.pointerId !== event.pointerId) return
    if (cancelled) model.cancel(kind, 'pointer-cancel')
    else model.end(kind, {x: event.clientX, y: event.clientY, time: pointerTime(event)})
    setDragPointer(undefined)
    setPreview(undefined)
  }
  const onKey = (kind: VolumeGestureKind) => (event: KeyboardEvent<HTMLElement>) => {
    if (disabled) return
    const current = boundedVolume(value)
    const binding = gestures[kind]?.bindings.find(item => item.action === action && item.mapping)
    const step = binding?.mapping?.step ?? (binding?.parameter?.type === 'number' ? binding.parameter.step : undefined) ?? 0.01
    let direction: -1 | 1 | undefined
    let times = 1
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') direction = 1
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') direction = -1
    else if (event.key === 'PageUp') direction = 1
    else if (event.key === 'PageDown') direction = -1
    else if (event.key === 'Home') {
      direction = -1
      times = Math.max(1, Math.ceil(current / step))
    } else if (event.key === 'End') {
      direction = 1
      times = Math.max(1, Math.ceil((1 - current) / step))
    }
    if (!direction) return
    if (event.key === 'PageUp' || event.key === 'PageDown') times = 5
    event.preventDefault()
    event.stopPropagation()
    model.step(kind, direction, times)
  }
  const progressStyle = {...turntableSkinStyle(appearance), '--volume-progress': `${percent}%`} as CSSProperties
  const touchActionStyle = supportsTouchActionNone() ? ({touchAction: 'none'} as CSSProperties) : undefined
  return (
    <section
      className={`visual-volume-control visual-turntable${compact ? ' visual-volume-compact' : ''}`}
      data-visual-volume-widget=""
      data-visual-binding={action}
      data-turntable=""
      data-show-cover={appearance.showCover && artwork ? 'true' : undefined}
      data-surface={surface}
      aria-label={dialName}
      style={progressStyle}
    >
      <header className="visual-volume-heading">
        <span>{dialName}</span>
        <small>{percent}%</small>
      </header>
      <div className="visual-volume-body">
        {hasDial && (
          <div
            ref={dialElement}
            className="visual-volume-dial"
            role="slider"
            tabIndex={disabled ? -1 : 0}
            data-focus={focusPrefix + '-dial'}
            aria-label={dialName}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${percent}%`}
            aria-disabled={disabled || undefined}
            style={touchActionStyle}
            onPointerDown={event => start('dial', event)}
            onPointerMove={event => move('dial', event)}
            onPointerUp={event => finish('dial', event, false)}
            onPointerCancel={event => finish('dial', event, true)}
            onLostPointerCapture={event => finish('dial', event, true)}
            onKeyDown={onKey('dial')}
          >
            <span className="visual-volume-dial-ring" aria-hidden="true" />
            {appearance.rimWidth > 0 && <span className="visual-turntable-rim" aria-hidden="true" />}
            {appearance.grooves > 0 && <span className="visual-turntable-grooves" aria-hidden="true" />}
            {ticks.length > 0 && (
              <span className="visual-turntable-ticks" aria-hidden="true">
                {ticks.map((angle, index) => (
                  <i key={index} style={{transform: `rotate(${angle}deg)`}} />
                ))}
              </span>
            )}
            {sparkles.length > 0 && (
              <span className="visual-turntable-sparkles" aria-hidden="true">
                {sparkles.map((sparkle, index) => (
                  <i key={index} style={{left: `${sparkle.left}%`, top: `${sparkle.top}%`, width: `${sparkle.size}px`, height: `${sparkle.size}px`, opacity: sparkle.opacity, animationDelay: `${sparkle.delay}ms`}} />
                ))}
              </span>
            )}
            <span className="visual-volume-dial-center visual-turntable-center">
              {appearance.showCover && artwork ? <Artwork src={artwork} className="visual-turntable-cover" /> : null}
              <span className="visual-turntable-readout">
                <VolumeReadoutIcon action={action} showCover={appearance.showCover} artwork={artwork} muted={muted} preview={preview} />
                <strong>{percent}%</strong>
              </span>
              {appearance.caption && <small className="visual-turntable-caption">{appearance.caption}</small>}
            </span>
          </div>
        )}
        {hasBar && (showSlider || !hasDial) && (
          <div
            ref={sliderElement}
            className="visual-volume-slider"
            role="slider"
            tabIndex={disabled ? -1 : 0}
            data-focus={focusPrefix + '-slider'}
            aria-label={barName}
            aria-orientation="horizontal"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${percent}%`}
            aria-disabled={disabled || undefined}
            style={touchActionStyle}
            onPointerDown={event => start('bar', event)}
            onPointerMove={event => move('bar', event)}
            onPointerUp={event => finish('bar', event, false)}
            onPointerCancel={event => finish('bar', event, true)}
            onLostPointerCapture={event => finish('bar', event, true)}
            onKeyDown={onKey('bar')}
          >
            <span className="visual-volume-slider-track" aria-hidden="true">
              <span className="visual-volume-slider-fill" />
              <span className="visual-volume-slider-thumb" />
            </span>
          </div>
        )}
      </div>
    </section>
  )
}
