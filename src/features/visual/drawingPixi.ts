/* PixiJS adapter maps the same bounded layers to batched WebGL graphics. */
import {autoDetectRenderer, Container, Graphics, type Renderer} from 'pixi.js'
import {drawingColorRgba, type DrawingFrame, type DrawingLayerVisual, type DrawingRenderer, type DrawingRendererOptions, type DrawingRendererResizeOptions} from './drawingModel'

function rgbaOf(color: string, opacity: number): {readonly color: number; readonly alpha: number} {
  const rgba = drawingColorRgba(color, opacity)
  return {color: (Math.round(rgba.r) << 16) | (Math.round(rgba.g) << 8) | Math.round(rgba.b), alpha: rgba.a}
}

function strokePixi(graphics: Graphics, layer: DrawingLayerVisual, pixelScale: number): void {
  if (!layer.stroke) return
  graphics.stroke({width: Math.max(0.5, layer.strokeWidth * pixelScale), ...rgbaOf(layer.stroke, 1)})
}

function drawPixiPath(graphics: Graphics, layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number): void {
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

function drawPixiRect(graphics: Graphics, layer: DrawingLayerVisual, width: number, height: number, sx: number, pixelScale: number): void {
  const radius = Math.min(width / 2, height / 2, (layer.layer.radius ?? 0) * sx)
  if (radius > 0.5) graphics.roundRect(-width / 2, -height / 2, width, height, radius)
  else graphics.rect(-width / 2, -height / 2, width, height)
  graphics.fill(rgbaOf(layer.color, 1))
  strokePixi(graphics, layer, pixelScale)
}

function drawPixiEllipse(graphics: Graphics, layer: DrawingLayerVisual, width: number, height: number, pixelScale: number): void {
  graphics.ellipse(0, 0, Math.max(0.1, width / 2), Math.max(0.1, height / 2))
  graphics.fill(rgbaOf(layer.color, 1))
  strokePixi(graphics, layer, pixelScale)
}

function drawPixiBars(graphics: Graphics, layer: DrawingLayerVisual, width: number, height: number): void {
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

function drawPixiParticles(graphics: Graphics, layer: DrawingLayerVisual, sx: number, sy: number, width: number, height: number): void {
  for (const particle of layer.particles) {
    const px = (particle.x - layer.x) * sx - width / 2
    const py = (particle.y - layer.y) * sy - height / 2
    const radius = Math.max(0.3, particle.size * sx * 0.5)
    graphics.circle(px, py, radius)
    graphics.fill(rgbaOf(layer.color, particle.opacity))
  }
}

function drawPixiLayer(graphics: Graphics, layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number): void {
  graphics.clear()
  if (layer.layer.kind === 'path') {
    drawPixiPath(graphics, layer, frame, pixelScale)
    return
  }
  const sx = frame.width / 100
  const sy = frame.height / 100
  const width = Math.max(0, layer.width * sx)
  const height = Math.max(0, layer.height * sy)
  if (layer.layer.kind === 'rect') drawPixiRect(graphics, layer, width, height, sx, pixelScale)
  else if (layer.layer.kind === 'ellipse') drawPixiEllipse(graphics, layer, width, height, pixelScale)
  else if (layer.layer.kind === 'bars') drawPixiBars(graphics, layer, width, height)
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

function renderPixiLayers(root: Container, renderer: Renderer, graphics: Map<string, Graphics>, frame: DrawingFrame, layers: readonly DrawingLayerVisual[]): void {
  const pixelScale = frame.cssWidth > 0 ? frame.width / frame.cssWidth : 1
  const seen = new Set<string>()
  for (const layer of layers) {
    seen.add(layer.layer.id)
    let graphicsLayer = graphics.get(layer.layer.id)
    if (!graphicsLayer) {
      graphicsLayer = new Graphics()
      graphics.set(layer.layer.id, graphicsLayer)
      root.addChild(graphicsLayer)
    }
    graphicsLayer.visible = layer.opacity > 0.001
    if (!graphicsLayer.visible) continue
    graphicsLayer.alpha = layer.opacity
    graphicsLayer.zIndex = layer.z
    positionPixiLayer(graphicsLayer, layer, frame, pixelScale)
    graphicsLayer.scale.set(layer.scale, layer.scale)
    graphicsLayer.rotation = (layer.rotate * Math.PI) / 180
    drawPixiLayer(graphicsLayer, layer, frame, pixelScale)
  }
  for (const [id, graphicsLayer] of graphics) {
    if (!seen.has(id)) graphicsLayer.visible = false
  }
  renderer.render(root)
}

function disposePixiRenderer(root: Container, renderer: Renderer, graphics: Map<string, Graphics>): void {
  try {
    root.removeChildren()
    for (const graphicsLayer of graphics.values()) graphicsLayer.destroy()
    graphics.clear()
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
  const graphics = new Map<string, Graphics>()
  let disposed = false
  const onLost = (event: Event) => {
    if (event.preventDefault) event.preventDefault()
    options.onContextLost()
  }
  options.canvas.addEventListener('webglcontextlost', onLost, false)
  return {
    backend: 'pixi',
    resize(resize: DrawingRendererResizeOptions) {
      if (disposed) return
      renderer.resize(Math.max(1, Math.floor(resize.width)), Math.max(1, Math.floor(resize.height)))
    },
    render(frame, layers) {
      if (disposed) return
      renderPixiLayers(root, renderer, graphics, frame, layers)
    },
    dispose() {
      if (disposed) return
      disposed = true
      options.canvas.removeEventListener('webglcontextlost', onLost)
      disposePixiRenderer(root, renderer, graphics)
    }
  }
}
