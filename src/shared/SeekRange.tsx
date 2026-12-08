import {useEffect, useRef, useState, type ComponentProps, type PointerEvent} from 'react'
import {progressAtPointerInRect, relativeProgressInRect} from '../domain/playbackProgress'
import {RangeControl} from './RangeControl'

type Props = Omit<ComponentProps<typeof RangeControl>, 'ref' | 'value' | 'onChange' | 'onPointerDown' | 'onPointerMove' | 'onPointerUp'> & {
  value: number
  duration: number
  trackKey?: string
  onSeek: (seconds: number) => void
  onPreview?: (seconds: number | undefined) => void
  onValueChange?: (seconds: number) => void
}

type Drag = {
  pointer: number
  key?: string
  value: number
  anchor?: {value: number; x: number; y: number; moved: boolean; longPress: boolean; startedAt: number}
  holdTimer?: ReturnType<typeof setTimeout>
}

const touchSlop = 4
const longPressMs = 250

// Preview with the pointer; seek once on release. Playback updates cannot pull
// the thumb back during a drag, and a track change invalidates the old gesture.
export function SeekRange({value, duration, trackKey, onSeek, onPreview, onValueChange, ...props}: Props) {
  const input = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<{key?: string; value: number; scrubbing: boolean}>()
  const latestKey = useRef(trackKey)
  latestKey.current = trackKey
  const latestPreview = useRef(onPreview)
  latestPreview.current = onPreview
  const drag = useRef<Drag | null>(null)
  useEffect(() => {
    const range = input.current
    if (!range) return
    const preventNativeDrag = (event: TouchEvent) => {
      // Chromium can apply its own touch seek after the pointer gesture commits.
      if (drag.current && event.cancelable) event.preventDefault()
    }
    range.addEventListener('touchstart', preventNativeDrag, {passive: false})
    return () => {
      range.removeEventListener('touchstart', preventNativeDrag)
      const current = drag.current
      drag.current = null
      clearTimeout(current?.holdTimer)
      if (current && (!current.anchor || current.anchor.moved || current.anchor.longPress)) latestPreview.current?.(undefined)
    }
  }, [])
  const cancel = () => {
    const current = drag.current
    drag.current = null
    clearTimeout(current?.holdTimer)
    setDraft(undefined)
    if (current && (!current.anchor || current.anchor.moved || current.anchor.longPress)) onPreview?.(undefined)
  }
  const cancelPointer = (event: PointerEvent<HTMLInputElement>) => {
    if (drag.current?.pointer === event.pointerId) cancel()
  }
  const preview = (current: Drag) => {
    setDraft({key: current.key, value: current.value, scrubbing: true})
    latestPreview.current?.(current.value)
  }
  const move = (event: PointerEvent<HTMLInputElement>) => {
    const current = drag.current
    if (!current || current.pointer !== event.pointerId || current.key !== latestKey.current) return
    const rect = event.currentTarget.getBoundingClientRect()
    const {clientX: x, clientY: y} = event
    const anchor = current.anchor
    if (anchor) {
      const rotated = rect.height > rect.width
      if (!anchor.moved) {
        const delta = rotated ? y - anchor.y : x - anchor.x
        if (Math.abs(delta) <= touchSlop) return
        clearTimeout(current.holdTimer)
        const offset = Math.sign(delta) * touchSlop
        if (rotated) anchor.y += offset
        else anchor.x += offset
        anchor.moved = true
      }
      current.value = relativeProgressInRect(anchor.value, anchor.x, anchor.y, x, y, rect, duration)
    } else {
      current.value = progressAtPointerInRect(x, y, rect, duration)
    }
    preview(current)
  }
  const activeDraft = draft?.key === trackKey ? draft : undefined
  return (
    <RangeControl
      {...props}
      ref={input}
      data-playback-space-range
      data-scrubbing={activeDraft?.scrubbing ? '' : undefined}
      min={0}
      max={Math.max(1, duration)}
      step={props.step ?? 0.1}
      disabled={props.disabled || duration <= 0}
      value={activeDraft?.value ?? value}
      onPointerDown={event => {
        if (event.button !== 0 || !Number.isFinite(duration) || duration <= 0) return
        event.preventDefault()
        event.stopPropagation()
        if (drag.current) return
        event.currentTarget.focus({preventScroll: true})
        const startValue = Number.isFinite(value) ? Math.max(0, Math.min(value, duration)) : 0
        const anchor = event.pointerType === 'mouse' ? undefined : {value: startValue, x: event.clientX, y: event.clientY, moved: false, longPress: false, startedAt: Date.now()}
        const current: Drag = {pointer: event.pointerId, key: trackKey, value: startValue, anchor}
        drag.current = current
        event.currentTarget.setPointerCapture(event.pointerId)
        if (anchor) {
          setDraft({key: trackKey, value: startValue, scrubbing: false})
          current.holdTimer = setTimeout(() => {
            if (drag.current !== current || current.key !== latestKey.current) return
            anchor.longPress = true
            preview(current)
          }, longPressMs)
        } else {
          move(event)
        }
      }}
      onPointerMove={move}
      onPointerUp={event => {
        const target = drag.current
        if (target?.pointer !== event.pointerId) return
        const anchor = target.anchor
        if (!anchor) move(event)
        cancel()
        if (target.key !== latestKey.current) return
        if (!anchor || anchor.moved) {
          onSeek(target.value)
        } else {
          const held = anchor.longPress || Date.now() - anchor.startedAt >= longPressMs
          if (!held) {
            const rect = event.currentTarget.getBoundingClientRect()
            onSeek(progressAtPointerInRect(event.clientX, event.clientY, rect, duration))
          }
        }
      }}
      onPointerCancel={cancelPointer}
      onLostPointerCapture={cancelPointer}
      onChange={event => {
        if (!drag.current) (onValueChange ?? onSeek)(Number(event.target.value))
      }}
    />
  )
}
