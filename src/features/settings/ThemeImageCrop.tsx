import {useId, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent} from 'react'
import {cropBox, transformCrop, type Crop} from './themeImageCropModel'
import './theme-image-crop.css'

type Props = Readonly<{url: string; aspect: number; crop: Crop; onChange: (crop: Crop) => void}>
type Point = {x: number; y: number}
type Drag = {crop: Crop; point: Point; distance: number; handle?: string}

function gesture(points: Map<number, Point>) {
  const [first, second] = points.values()
  if (!second) return {point: first, distance: 0}
  const point = {x: (first.x + second.x) / 2, y: (first.y + second.y) / 2}
  return {point, distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y))}
}

function resizeBox(start: Drag, box: ReturnType<typeof cropBox>, width: number, height: number, dx: number, dy: number) {
  const left = start.handle?.includes('w')
  const top = start.handle?.includes('n')
  const w = box.width * width * (left ? -1 : 1)
  const h = box.height * height * (top ? -1 : 1)
  const scale = 1 + (w * dx + h * dy) / (w * w + h * h)
  return transformCrop(start.crop, box, start.crop.zoom / Math.max(0.25, scale), 0, 0, left ? 1 : 0, top ? 1 : 0)
}

function CropSurface({url, aspect, crop, onChange}: Props) {
  const [imageAspect, setImageAspect] = useState(0)
  const [keyboardActive, setKeyboardActive] = useState(false)
  const moved = useRef(false)
  const points = useRef(new Map<number, Point>())
  const drag = useRef<Drag | null>(null)
  const hint = useId()
  const box = cropBox(imageAspect || aspect, aspect, crop)

  function begin(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || points.current.size >= 2) return
    moved.current = points.current.size > 0
    event.currentTarget.setPointerCapture?.(event.pointerId)
    points.current.set(event.pointerId, {x: event.clientX, y: event.clientY})
    const handle = points.current.size === 1 && event.target instanceof HTMLElement ? event.target.dataset.corner : undefined
    drag.current = {crop, ...gesture(points.current), handle}
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const start = drag.current
    if (!start || !points.current.has(event.pointerId)) return
    points.current.set(event.pointerId, {x: event.clientX, y: event.clientY})
    const {width, height} = event.currentTarget.getBoundingClientRect()
    if (!(width && height)) return
    const {point, distance} = gesture(points.current)
    const dx = point.x - start.point.x
    const dy = point.y - start.point.y
    if (Math.hypot(dx, dy) > 2) moved.current = true
    const initial = cropBox(imageAspect, aspect, start.crop)
    if (start.handle) return onChange(resizeBox(start, initial, width, height, dx, dy))
    const zoom = start.crop.zoom * (start.distance ? distance / start.distance : 1)
    onChange(transformCrop(start.crop, initial, zoom, dx / width, dy / height))
  }

  function end(event: PointerEvent<HTMLButtonElement>) {
    if (!points.current.delete(event.pointerId)) return
    drag.current = points.current.size ? {crop, ...gesture(points.current)} : null
  }

  function keyDown(event: KeyboardEvent<HTMLButtonElement>) {
    // The TV remote needs the same arrows to leave this control.
    if (!keyboardActive) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setKeyboardActive(false)
      return
    }
    const step = event.shiftKey ? 0.1 : 0.02
    const dx = Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft')
    const dy = Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp')
    if (!dx && !dy) return
    event.preventDefault()
    event.stopPropagation()
    onChange(transformCrop(crop, box, crop.zoom, dx * step, dy * step))
  }

  const percent = Math.round(crop.zoom * 100)
  return (
    <div className="theme-crop">
      <div className="theme-crop-stage">
        <button
          className="ui-btn ui-btn-ghost theme-crop-image"
          data-focus="theme-crop-position"
          type="button"
          disabled={!imageAspect}
          aria-label="移动裁剪框"
          aria-pressed={keyboardActive}
          onBlur={() => setKeyboardActive(false)}
          aria-describedby={hint}
          onClick={event => {
            if (event.detail === 0) return setKeyboardActive(value => !value)
            if (moved.current) return
            const rect = event.currentTarget.getBoundingClientRect()
            if (rect.width && rect.height) onChange(transformCrop(crop, box, crop.zoom, (event.clientX - rect.left) / rect.width - box.left - box.width / 2, (event.clientY - rect.top) / rect.height - box.top - box.height / 2))
          }}
          onPointerDown={begin}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={end}
          onLostPointerCapture={end}
          onKeyDown={keyDown}
        >
          <img src={url} draggable={false} alt="" onLoad={event => setImageAspect(event.currentTarget.naturalWidth / event.currentTarget.naturalHeight)} />
          {imageAspect > 0 && (
            <span className="theme-crop-box" style={{left: `${box.left * 100}%`, top: `${box.top * 100}%`, width: `${box.width * 100}%`, height: `${box.height * 100}%`}}>
              {['nw', 'ne', 'sw', 'se'].map(corner => (
                <span key={corner} data-corner={corner} />
              ))}
            </span>
          )}
        </button>
      </div>
      <span id={hint} className="theme-crop-hint">
        {keyboardActive ? '方向键移动，按确定键结束' : '拖动选框，拉角或双指缩放。按确定键微调'}
      </span>
      <label className="theme-crop-zoom">
        缩放
        <input type="range" data-focus="theme-crop-zoom" aria-label="裁剪缩放" min={100} max={400} style={{'--range-fill': (percent - 100) / 3 + '%'} as CSSProperties} value={percent} aria-valuetext={`${percent}%`} onChange={event => onChange(transformCrop(crop, box, Number(event.target.value) / 100))} />
        <span>{percent}%</span>
      </label>
    </div>
  )
}

export function ThemeImageCrop(props: Props) {
  return <CropSurface key={props.url + ':' + props.aspect} {...props} />
}
