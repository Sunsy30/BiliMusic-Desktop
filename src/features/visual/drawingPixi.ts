/* PixiJS adapter maps the same bounded layers to batched WebGL graphics with bounded static geometry caching. */
import {autoDetectRenderer, Container, Graphics, GraphicsContext, type Renderer} from 'pixi.js'
import {BoundedLruCache, DRAWING_STATIC_GEOMETRY_CACHE_MAX, drawingColorRgba, staticDrawingGeometrySignature, type BoundedLruCacheStats, type DrawingFrame, type DrawingLayerVisual, type DrawingRenderer, type DrawingRendererOptions, type DrawingRendererResizeOptions} from './drawingModel'

type PixiDrawTarget = GraphicsContext | Graphics

type PixiLayerEntry = {
  readonly graphics: Graphics
  staticSignature?: string
  ownsContext: boolean
}

export type PixiDrawingPipelineOptions = {
  readonly maxCacheEntries?: number
  readonly createContext?: () => GraphicsContext
  readonly createGraphics?: (context?: GraphicsContext) => Graphics
}

export type PixiDrawingPipeline = {
  render(frame: DrawingFrame, layers: readonly DrawingLayerVisual[]): void
  trimCache(): void
  dispose(): void
  cacheStats(): BoundedLruCacheStats
  activeLayers(): number
}

function rgbaOf(color: string, opacity: number): {readonly color: number; readonly alpha: number} {
  const rgba = drawingColorRgba(color, opacity)
  return {color: (Math.round(rgba.r) << 16) | (Math.round(rgba.g) << 8) | Math.round(rgba.b), alpha: rgba.a}
}

function strokePixi(graphics: PixiDrawTarget, layer: DrawingLayerVisual, pixelScale: number): void {
  if (!layer.stroke) return
  graphics.stroke({width: Math.max(0.5, layer.strokeWidth * pixelScale), ...rgbaOf(layer.stroke, 1)})
}

function drawPixiPath(graphics: PixiDrawTarget, layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number): void {
  const path = layer.path
  if (!path) return
  for (let index = 0; index < path.points.length; index++) {
    const point = path.points[index]
    const px = (point[0] / 100 - 0.5) * frame.width
    const py = (point[1] / 100 - 0.5) * frame.height
    if (index === 0) graphics.moveTo(px, py)
    else graphics.lineTo(px, py)
  }
  if (path.closed) graphics.closePath()
  graphics.stroke({width: Math.max(0.5, layer.strokeWidth * pixelScale), ...rgbaOf(layer.stroke ?? layer.color, 1)})
}

function drawPixiRect(graphics: PixiDrawTarget, layer: DrawingLayerVisual, width: number, height: number, sx: number, pixelScale: number): void {
  const radius = Math.min(width / 2, height / 2, (layer.layer.radius ?? 0) * sx)
  if (radius > 0.5) graphics.roundRect(-width / 2, -height / 2, width, height, radius)
  else graphics.rect(-width / 2, -height / 2, width, height)
  graphics.fill(rgbaOf(layer.color, 1))
  strokePixi(graphics, layer, pixelScale)
}

function drawPixiEllipse(graphics: PixiDrawTarget, layer: DrawingLayerVisual, width: number, height: number, pixelScale: number): void {
  graphics.ellipse(0, 0, Math.max(0.1, width / 2), Math.max(0.1, height / 2))
  graphics.fill(rgbaOf(layer.color, 1))
  strokePixi(graphics, layer, pixelScale)
}

function drawPixiBars(graphics: PixiDrawTarget, layer: DrawingLayerVisual, width: number, height: number): void {
  const count = Math.max(1, layer.count)
  const gap = Math.max(0, Math.min(0.9, layer.gap))
  const step = width / count
  const barWidth = Math.max(0.5, step * (1 - gap))
  for (let index = 0; index < count; index++) {
    const value = layer.bars[index] ?? 0
    const barHeight = Math.max(0.5, height * value)
    graphics.rect(-width / 2 + index * step + (step - barWidth) / 2, height / 2 - barHeight, barWidth, barHeight)
  }
  graphics.fill(rgbaOf(layer.color, 1))
}

function drawPixiParticles(graphics: PixiDrawTarget, layer: DrawingLayerVisual, sx: number, sy: number, width: number, height: number): void {
  for (const particle of layer.particles) {
    const px = (particle.x - layer.x) * sx - width / 2
    const py = (particle.y - layer.y) * sy - height / 2
    const radius = Math.max(0.3, particle.size * sx * 0.5)
    graphics.circle(px, py, radius)
    graphics.fill(rgbaOf(layer.color, particle.opacity))
  }
}

function drawPixiStaticContext(context: PixiDrawTarget, layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number): void {
  if (layer.layer.kind === 'path') {
    drawPixiPath(context, layer, frame, pixelScale)
    return
  }
  const sx = frame.width / 100
  const sy = frame.height / 100
  const width = Math.max(0, layer.width * sx)
  const height = Math.max(0, layer.height * sy)
  if (layer.layer.kind === 'rect') drawPixiRect(context, layer, width, height, sx, pixelScale)
  else if (layer.layer.kind === 'ellipse') drawPixiEllipse(context, layer, width, height, pixelScale)
}

function drawPixiDynamicLayer(graphics: Graphics, layer: DrawingLayerVisual, frame: DrawingFrame): void {
  graphics.clear()
  const sx = frame.width / 100
  const sy = frame.height / 100
  const width = Math.max(0, layer.width * sx)
  const height = Math.max(0, layer.height * sy)
  if (layer.layer.kind === 'bars') drawPixiBars(graphics, layer, width, height)
  else if (layer.layer.kind === 'particles') drawPixiParticles(graphics, layer, sx, sy, width, height)
}

function positionPixiLayer(graphicsLayer: Graphics, layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number): void {
  if (layer.layer.kind === 'path') {
    graphicsLayer.position.set(frame.width / 2 + layer.translateX * pixelScale, frame.height / 2 + layer.translateY * pixelScale)
    return
  }
  const sx = frame.width / 100
  const sy = frame.height / 100
  const width = Math.max(0, layer.width * sx)
  const height = Math.max(0, layer.height * sy)
  graphicsLayer.position.set(layer.x * sx + width / 2 + layer.translateX * pixelScale, layer.y * sy + height / 2 + layer.translateY * pixelScale)
}

function destroyGraphicsContext(context: GraphicsContext | undefined): void {
  if (!context || context.destroyed) return
  try {
    context.destroy()
  } catch {
    // A lost context may already have discarded GPU buffers.
  }
}

export function createPixiDrawingPipeline(root: Container, renderer: Pick<Renderer, 'render'>, options: PixiDrawingPipelineOptions = {}): PixiDrawingPipeline {
  const createContext = options.createContext ?? (() => new GraphicsContext())
  const createGraphics = options.createGraphics ?? ((context?: GraphicsContext) => (context ? new Graphics(context) : new Graphics()))
  const layerNodes = new Map<string, PixiLayerEntry>()
  const staticCache = new BoundedLruCache<GraphicsContext>(options.maxCacheEntries ?? DRAWING_STATIC_GEOMETRY_CACHE_MAX, destroyGraphicsContext)

  const mountStaticGraphics = (context: GraphicsContext, signature: string): Graphics => {
    let graphicsLayer: Graphics | undefined
    try {
      graphicsLayer = createGraphics(context)
      root.addChild(graphicsLayer)
      return graphicsLayer
    } catch (error) {
      if (graphicsLayer) {
        try {
          graphicsLayer.destroy({context: false})
        } catch {
          // Ignore cleanup failure when aborting layer creation.
        }
      }
      staticCache.release(signature)
      throw error
    }
  }

  const bindStaticLayer = (id: string, layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number, signature: string): PixiLayerEntry => {
    const existing = layerNodes.get(id)
    if (existing && !existing.ownsContext && existing.staticSignature === signature) {
      staticCache.touch(signature)
      return existing
    }
    const context = staticCache.acquire(signature, () => {
      const next = createContext()
      drawPixiStaticContext(next, layer, frame, pixelScale)
      return next
    })
    if (!existing) {
      const graphicsLayer = mountStaticGraphics(context, signature)
      const created: PixiLayerEntry = {graphics: graphicsLayer, staticSignature: signature, ownsContext: false}
      layerNodes.set(id, created)
      return created
    }
    const previousOwned = existing.ownsContext ? existing.graphics.context : undefined
    const previousSignature = existing.staticSignature
    existing.graphics.context = context
    existing.ownsContext = false
    existing.staticSignature = signature
    if (previousOwned && previousOwned !== context) destroyGraphicsContext(previousOwned)
    if (previousSignature !== undefined) staticCache.release(previousSignature)
    return existing
  }

  const bindDynamicLayer = (id: string, layer: DrawingLayerVisual, frame: DrawingFrame): PixiLayerEntry => {
    let entry = layerNodes.get(id)
    if (!entry) {
      const graphicsLayer = createGraphics()
      root.addChild(graphicsLayer)
      entry = {graphics: graphicsLayer, ownsContext: true}
      layerNodes.set(id, entry)
    } else if (!entry.ownsContext) {
      const previousSignature = entry.staticSignature
      entry.graphics.context = createContext()
      entry.ownsContext = true
      entry.staticSignature = undefined
      if (previousSignature !== undefined) staticCache.release(previousSignature)
    }
    drawPixiDynamicLayer(entry.graphics, layer, frame)
    return entry
  }

  return {
    render(frame, layers) {
      const pixelScale = frame.cssWidth > 0 ? frame.width / frame.cssWidth : 1
      const seen = new Set<string>()
      for (const layer of layers) {
        const id = layer.layer.id
        seen.add(id)
        if (layer.opacity <= 0.001) {
          const existing = layerNodes.get(id)
          if (existing) existing.graphics.visible = false
          continue
        }
        const signature = staticDrawingGeometrySignature(layer, frame, pixelScale, {includeStyle: true})
        const entry = signature !== undefined ? bindStaticLayer(id, layer, frame, pixelScale, signature) : bindDynamicLayer(id, layer, frame)
        const graphicsLayer = entry.graphics
        graphicsLayer.visible = true
        graphicsLayer.alpha = layer.opacity
        graphicsLayer.zIndex = layer.z
        positionPixiLayer(graphicsLayer, layer, frame, pixelScale)
        graphicsLayer.scale.set(layer.scale, layer.scale)
        graphicsLayer.rotation = (layer.rotate * Math.PI) / 180
      }
      for (const [id, entry] of [...layerNodes.entries()]) {
        if (seen.has(id)) continue
        root.removeChild(entry.graphics)
        entry.graphics.destroy({context: entry.ownsContext})
        if (entry.staticSignature !== undefined) staticCache.release(entry.staticSignature)
        layerNodes.delete(id)
      }
      renderer.render(root)
    },
    trimCache() {
      staticCache.evictUnused()
    },
    dispose() {
      root.removeChildren()
      for (const entry of layerNodes.values()) {
        try {
          entry.graphics.destroy({context: entry.ownsContext})
        } catch {
          // Ignore individual graphics already invalidated by context loss.
        }
      }
      layerNodes.clear()
      staticCache.clear()
    },
    cacheStats() {
      return staticCache.stats()
    },
    activeLayers() {
      return layerNodes.size
    }
  }
}

function disposePixiRenderer(renderer: Renderer, pipeline: PixiDrawingPipeline): void {
  try {
    pipeline.dispose()
    const gl = (renderer as unknown as {gl?: WebGL2RenderingContext}).gl
    renderer.destroy({removeView: false})
    if (gl?.getExtension) {
      const context = gl.getExtension('WEBGL_lose_context')
      if (context) context.loseContext()
    }
  } catch {
    // A lost context may reject destroy; the session still drops its references.
  }
}

export async function createPixiDrawingRenderer(options: DrawingRendererOptions): Promise<DrawingRenderer> {
  const renderer: Renderer = await autoDetectRenderer({
    canvas: options.canvas,
    width: Math.max(1, Math.floor(options.width)),
    height: Math.max(1, Math.floor(options.height)),
    preference: 'webgl',
    antialias: false,
    backgroundAlpha: 0,
    resolution: 1,
    autoDensity: false,
    powerPreference: 'low-power'
  })
  const root = new Container()
  root.sortableChildren = true
  const pipeline = createPixiDrawingPipeline(root, renderer)
  let disposed = false
  const onLost = (event: Event) => {
    if (event.preventDefault) event.preventDefault()
    pipeline.dispose()
    options.onContextLost()
  }
  options.canvas.addEventListener('webglcontextlost', onLost, false)
  return {
    backend: 'pixi',
    resize(resize: DrawingRendererResizeOptions) {
      if (disposed) return
      renderer.resize(Math.max(1, Math.floor(resize.width)), Math.max(1, Math.floor(resize.height)))
      pipeline.trimCache()
    },
    render(frame, layers) {
      if (disposed) return
      pipeline.render(frame, layers)
    },
    trimCache() {
      if (disposed) return
      pipeline.trimCache()
    },
    dispose() {
      if (disposed) return
      disposed = true
      options.canvas.removeEventListener('webglcontextlost', onLost)
      disposePixiRenderer(renderer, pipeline)
    }
  }
}
