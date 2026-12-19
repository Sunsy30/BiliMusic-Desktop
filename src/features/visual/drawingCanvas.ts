import {drawingColorRgba, type DrawingFrame, type DrawingLayerVisual, type DrawingRenderer, type DrawingRendererOptions, type DrawingRendererResizeOptions} from './drawingModel'

type DrawContext = CanvasRenderingContext2D

function applyColor(ctx: DrawContext, color: string, opacity: number): void {
  const rgba = drawingColorRgba(color, opacity)
  ctx.fillStyle = `rgba(${Math.round(rgba.r)}, ${Math.round(rgba.g)}, ${Math.round(rgba.b)}, ${rgba.a})`
  ctx.strokeStyle = ctx.fillStyle
}

function drawStroke(ctx: DrawContext, layer: DrawingLayerVisual, pixelScale: number): void {
  if (!layer.stroke) return
  applyColor(ctx, layer.stroke, 1)
  ctx.lineWidth = Math.max(0.5, layer.strokeWidth * pixelScale)
  ctx.stroke()
}

function drawPath(ctx: DrawContext, layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number): void {
  const path = layer.path
  if (!path) return
  ctx.translate(frame.width / 2 + layer.translateX * pixelScale, frame.height / 2 + layer.translateY * pixelScale)
  ctx.rotate((layer.rotate * Math.PI) / 180)
  ctx.scale(layer.scale, layer.scale)
  applyColor(ctx, layer.stroke ?? layer.color, 1)
  ctx.lineWidth = Math.max(0.5, layer.strokeWidth * pixelScale)
  ctx.beginPath()
  for (let index = 0; index < path.points.length; index++) {
    const point = path.points[index]
    const px = (point[0] / 100 - 0.5) * frame.width
    const py = (point[1] / 100 - 0.5) * frame.height
    if (index === 0) ctx.moveTo(px, py)
    else ctx.lineTo(px, py)
  }
  if (path.closed) ctx.closePath()
  ctx.stroke()
}

function drawRect(ctx: DrawContext, layer: DrawingLayerVisual, width: number, height: number, sx: number, pixelScale: number): void {
  const radius = Math.min(width / 2, height / 2, (layer.layer.radius ?? 0) * sx)
  applyColor(ctx, layer.color, 1)
  ctx.beginPath()
  if (radius > 0.5 && typeof ctx.roundRect === 'function') ctx.roundRect(-width / 2, -height / 2, width, height, radius)
  else ctx.rect(-width / 2, -height / 2, width, height)
  ctx.fill()
  drawStroke(ctx, layer, pixelScale)
}

function drawEllipse(ctx: DrawContext, layer: DrawingLayerVisual, width: number, height: number, pixelScale: number): void {
  applyColor(ctx, layer.color, 1)
  ctx.beginPath()
  ctx.ellipse(0, 0, Math.max(0.1, width / 2), Math.max(0.1, height / 2), 0, 0, Math.PI * 2)
  ctx.fill()
  drawStroke(ctx, layer, pixelScale)
}

function drawBars(ctx: DrawContext, layer: DrawingLayerVisual, width: number, height: number): void {
  const count = Math.max(1, layer.count)
  const gap = Math.max(0, Math.min(0.9, layer.gap))
  const step = width / count
  const barWidth = Math.max(0.5, step * (1 - gap))
  applyColor(ctx, layer.color, 1)
  for (let index = 0; index < count; index++) {
    const value = layer.bars[index] ?? 0
    const barHeight = Math.max(0.5, height * value)
    ctx.fillRect(-width / 2 + index * step + (step - barWidth) / 2, height / 2 - barHeight, barWidth, barHeight)
  }
}

function drawParticles(ctx: DrawContext, layer: DrawingLayerVisual, sx: number, sy: number, width: number, height: number): void {
  for (const particle of layer.particles) {
    applyColor(ctx, layer.color, particle.opacity)
    const radius = Math.max(0.3, particle.size * sx * 0.5)
    const px = (particle.x - layer.x) * sx - width / 2
    const py = (particle.y - layer.y) * sy - height / 2
    ctx.beginPath()
    ctx.arc(px, py, radius, 0, Math.PI * 2)
    ctx.fill()
  }
}

function drawLayer(ctx: DrawContext, layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number): void {
  if (layer.opacity <= 0.001) return
  ctx.save()
  ctx.globalAlpha = layer.opacity
  if (layer.layer.kind === 'path') {
    drawPath(ctx, layer, frame, pixelScale)
    ctx.restore()
    return
  }
  const sx = frame.width / 100
  const sy = frame.height / 100
  const x = layer.x * sx
  const y = layer.y * sy
  const width = Math.max(0, layer.width * sx)
  const height = Math.max(0, layer.height * sy)
  ctx.translate(x + width / 2 + layer.translateX * pixelScale, y + height / 2 + layer.translateY * pixelScale)
  ctx.rotate((layer.rotate * Math.PI) / 180)
  ctx.scale(layer.scale, layer.scale)
  if (layer.layer.kind === 'rect') drawRect(ctx, layer, width, height, sx, pixelScale)
  else if (layer.layer.kind === 'ellipse') drawEllipse(ctx, layer, width, height, pixelScale)
  else if (layer.layer.kind === 'bars') drawBars(ctx, layer, width, height)
  else if (layer.layer.kind === 'particles') drawParticles(ctx, layer, sx, sy, width, height)
  ctx.restore()
}

export function createCanvasDrawingRenderer(options: DrawingRendererOptions): DrawingRenderer {
  const canvas = options.canvas
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas 2D is unavailable')
  canvas.width = Math.max(1, Math.floor(options.width))
  canvas.height = Math.max(1, Math.floor(options.height))
  let disposed = false
  return {
    backend: 'canvas2d',
    resize(resize: DrawingRendererResizeOptions) {
      if (disposed) return
      canvas.width = Math.max(1, Math.floor(resize.width))
      canvas.height = Math.max(1, Math.floor(resize.height))
    },
    render(frame, layers) {
      if (disposed) return
      context.clearRect(0, 0, frame.width, frame.height)
      const pixelScale = frame.cssWidth > 0 ? frame.width / frame.cssWidth : 1
      const sorted = [...layers].sort((left, right) => left.z - right.z)
      for (const layer of sorted) drawLayer(context, layer, frame, pixelScale)
    },
    dispose() {
      if (disposed) return
      disposed = true
      try {
        context.clearRect(0, 0, canvas.width, canvas.height)
      } catch {
        // A detached canvas may already have discarded its backing store.
      }
    }
  }
}
