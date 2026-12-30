import {BoundedLruCache, DRAWING_STATIC_GEOMETRY_CACHE_MAX, drawingColorRgba, staticDrawingGeometrySignature, type BoundedLruCacheStats, type DrawingFrame, type DrawingLayerVisual, type DrawingRenderer, type DrawingRendererOptions, type DrawingRendererResizeOptions} from './drawingModel'

type DrawContext = CanvasRenderingContext2D

type CanvasCacheState = {
  readonly paths: BoundedLruCache<Path2D>
  readonly colors: BoundedLruCache<string>
}

export type CanvasDrawingRenderer = DrawingRenderer & {
  cacheStats(): {readonly paths: BoundedLruCacheStats; readonly colors: BoundedLruCacheStats}
}

function resolveColor(colors: BoundedLruCache<string>, color: string, opacity: number): string {
  const key = `${color}\u0000${opacity === 1 ? '1' : opacity.toFixed(4)}`
  const cached = colors.get(key)
  if (cached !== undefined) return cached
  const rgba = drawingColorRgba(color, opacity)
  const resolved = `rgba(${Math.round(rgba.r)}, ${Math.round(rgba.g)}, ${Math.round(rgba.b)}, ${rgba.a})`
  colors.set(key, resolved)
  return resolved
}

function applyColor(ctx: DrawContext, colors: BoundedLruCache<string>, color: string, opacity: number): void {
  const resolved = resolveColor(colors, color, opacity)
  ctx.fillStyle = resolved
  ctx.strokeStyle = resolved
}

function drawStroke(ctx: DrawContext, colors: BoundedLruCache<string>, layer: DrawingLayerVisual, pixelScale: number, cachedPath?: Path2D): void {
  if (!layer.stroke) return
  applyColor(ctx, colors, layer.stroke, 1)
  ctx.lineWidth = Math.max(0.5, layer.strokeWidth * pixelScale)
  if (cachedPath) ctx.stroke(cachedPath)
  else ctx.stroke()
}

function buildPolylinePath2D(layer: DrawingLayerVisual, frame: DrawingFrame): Path2D {
  const path = new Path2D()
  const compiledPath = layer.path
  if (!compiledPath) return path
  for (let index = 0; index < compiledPath.points.length; index++) {
    const point = compiledPath.points[index]
    const px = (point[0] / 100 - 0.5) * frame.width
    const py = (point[1] / 100 - 0.5) * frame.height
    if (index === 0) path.moveTo(px, py)
    else path.lineTo(px, py)
  }
  if (compiledPath.closed) path.closePath()
  return path
}

function buildStaticPath2D(layer: DrawingLayerVisual, frame: DrawingFrame, width: number, height: number, sx: number): Path2D | undefined {
  if (typeof Path2D !== 'function') return undefined
  if (layer.layer.kind === 'path') return buildPolylinePath2D(layer, frame)
  const path = new Path2D()
  if (layer.layer.kind === 'rect') {
    const radius = Math.min(width / 2, height / 2, (layer.layer.radius ?? 0) * sx)
    if (radius > 0.5 && typeof path.roundRect === 'function') path.roundRect(-width / 2, -height / 2, width, height, radius)
    else path.rect(-width / 2, -height / 2, width, height)
    return path
  }
  if (layer.layer.kind === 'ellipse' && typeof path.ellipse === 'function') {
    path.ellipse(0, 0, Math.max(0.1, width / 2), Math.max(0.1, height / 2), 0, 0, Math.PI * 2)
    return path
  }
  return undefined
}

function getOrBuildStaticPath(cache: BoundedLruCache<Path2D>, layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number, width: number, height: number, sx: number): Path2D | undefined {
  if (typeof Path2D !== 'function') return undefined
  const signature = staticDrawingGeometrySignature(layer, frame, pixelScale, {includeStyle: false})
  if (signature === undefined) return undefined
  const existing = cache.get(signature)
  if (existing) return existing
  const built = buildStaticPath2D(layer, frame, width, height, sx)
  if (built) cache.set(signature, built)
  return built
}

function drawPath(ctx: DrawContext, cache: CanvasCacheState, layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number): void {
  const path = layer.path
  if (!path) return
  ctx.translate(frame.width / 2 + layer.translateX * pixelScale, frame.height / 2 + layer.translateY * pixelScale)
  ctx.rotate((layer.rotate * Math.PI) / 180)
  ctx.scale(layer.scale, layer.scale)
  applyColor(ctx, cache.colors, layer.stroke ?? layer.color, 1)
  ctx.lineWidth = Math.max(0.5, layer.strokeWidth * pixelScale)
  const cachedPath = getOrBuildStaticPath(cache.paths, layer, frame, pixelScale, 0, 0, 1)
  if (cachedPath) {
    ctx.stroke(cachedPath)
    return
  }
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

function drawRect(ctx: DrawContext, cache: CanvasCacheState, layer: DrawingLayerVisual, frame: DrawingFrame, width: number, height: number, sx: number, pixelScale: number): void {
  applyColor(ctx, cache.colors, layer.color, 1)
  const cachedPath = getOrBuildStaticPath(cache.paths, layer, frame, pixelScale, width, height, sx)
  if (cachedPath) {
    ctx.fill(cachedPath)
    drawStroke(ctx, cache.colors, layer, pixelScale, cachedPath)
    return
  }
  const radius = Math.min(width / 2, height / 2, (layer.layer.radius ?? 0) * sx)
  ctx.beginPath()
  if (radius > 0.5 && typeof ctx.roundRect === 'function') ctx.roundRect(-width / 2, -height / 2, width, height, radius)
  else ctx.rect(-width / 2, -height / 2, width, height)
  ctx.fill()
  drawStroke(ctx, cache.colors, layer, pixelScale)
}

function drawEllipse(ctx: DrawContext, cache: CanvasCacheState, layer: DrawingLayerVisual, frame: DrawingFrame, width: number, height: number, sx: number, pixelScale: number): void {
  applyColor(ctx, cache.colors, layer.color, 1)
  const cachedPath = getOrBuildStaticPath(cache.paths, layer, frame, pixelScale, width, height, sx)
  if (cachedPath) {
    ctx.fill(cachedPath)
    drawStroke(ctx, cache.colors, layer, pixelScale, cachedPath)
    return
  }
  ctx.beginPath()
  ctx.ellipse(0, 0, Math.max(0.1, width / 2), Math.max(0.1, height / 2), 0, 0, Math.PI * 2)
  ctx.fill()
  drawStroke(ctx, cache.colors, layer, pixelScale)
}

function drawBars(ctx: DrawContext, colors: BoundedLruCache<string>, layer: DrawingLayerVisual, width: number, height: number): void {
  const count = Math.max(1, layer.count)
  const gap = Math.max(0, Math.min(0.9, layer.gap))
  const step = width / count
  const barWidth = Math.max(0.5, step * (1 - gap))
  applyColor(ctx, colors, layer.color, 1)
  for (let index = 0; index < count; index++) {
    const value = layer.bars[index] ?? 0
    const barHeight = Math.max(0.5, height * value)
    ctx.fillRect(-width / 2 + index * step + (step - barWidth) / 2, height / 2 - barHeight, barWidth, barHeight)
  }
}

function drawParticles(ctx: DrawContext, colors: BoundedLruCache<string>, layer: DrawingLayerVisual, sx: number, sy: number, width: number, height: number): void {
  for (const particle of layer.particles) {
    applyColor(ctx, colors, layer.color, particle.opacity)
    const radius = Math.max(0.3, particle.size * sx * 0.5)
    const px = (particle.x - layer.x) * sx - width / 2
    const py = (particle.y - layer.y) * sy - height / 2
    ctx.beginPath()
    ctx.arc(px, py, radius, 0, Math.PI * 2)
    ctx.fill()
  }
}

function drawLayer(ctx: DrawContext, cache: CanvasCacheState, layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number): void {
  if (layer.opacity <= 0.001) return
  ctx.save()
  ctx.globalAlpha = layer.opacity
  if (layer.layer.kind === 'path') {
    drawPath(ctx, cache, layer, frame, pixelScale)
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
  if (layer.layer.kind === 'rect') drawRect(ctx, cache, layer, frame, width, height, sx, pixelScale)
  else if (layer.layer.kind === 'ellipse') drawEllipse(ctx, cache, layer, frame, width, height, sx, pixelScale)
  else if (layer.layer.kind === 'bars') drawBars(ctx, cache.colors, layer, width, height)
  else if (layer.layer.kind === 'particles') drawParticles(ctx, cache.colors, layer, sx, sy, width, height)
  ctx.restore()
}

export function createCanvasDrawingRenderer(options: DrawingRendererOptions, config: {readonly maxCacheEntries?: number} = {}): CanvasDrawingRenderer {
  const canvas = options.canvas
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas 2D is unavailable')
  canvas.width = Math.max(1, Math.floor(options.width))
  canvas.height = Math.max(1, Math.floor(options.height))
  const maxEntries = config.maxCacheEntries ?? DRAWING_STATIC_GEOMETRY_CACHE_MAX
  const cache: CanvasCacheState = {
    paths: new BoundedLruCache<Path2D>(maxEntries),
    colors: new BoundedLruCache<string>(maxEntries)
  }
  let disposed = false
  return {
    backend: 'canvas2d',
    resize(resize: DrawingRendererResizeOptions) {
      if (disposed) return
      canvas.width = Math.max(1, Math.floor(resize.width))
      canvas.height = Math.max(1, Math.floor(resize.height))
      cache.paths.clear()
    },
    render(frame, layers) {
      if (disposed) return
      context.clearRect(0, 0, frame.width, frame.height)
      const pixelScale = frame.cssWidth > 0 ? frame.width / frame.cssWidth : 1
      const sorted = [...layers].sort((left, right) => left.z - right.z)
      for (const layer of sorted) drawLayer(context, cache, layer, frame, pixelScale)
    },
    trimCache() {
      if (disposed) return
      cache.paths.clear()
      cache.colors.clear()
    },
    cacheStats() {
      return Object.freeze({paths: cache.paths.stats(), colors: cache.colors.stats()})
    },
    dispose() {
      if (disposed) return
      disposed = true
      cache.paths.clear()
      cache.colors.clear()
      try {
        context.clearRect(0, 0, canvas.width, canvas.height)
      } catch {
        // A detached canvas may already have discarded its backing store.
      }
    }
  }
}
