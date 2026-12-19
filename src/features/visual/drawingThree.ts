/* Three.js adapter maps the bounded scene plan to camera planes, bars and particle points. */
import * as THREE from 'three'
import {drawingColorRgba, type DrawingFrame, type DrawingLayerVisual, type DrawingRenderer, type DrawingRendererOptions, type DrawingRendererResizeOptions} from './drawingModel'

type ThreeEntry =
  | {readonly kind: 'mesh'; readonly object: THREE.Mesh; readonly geometry: THREE.BufferGeometry; readonly material: THREE.MeshBasicMaterial}
  | {readonly kind: 'bars'; readonly object: THREE.InstancedMesh; readonly geometry: THREE.BufferGeometry; readonly material: THREE.MeshBasicMaterial; readonly maxCount: number}
  | {readonly kind: 'points'; readonly object: THREE.Points; readonly geometry: THREE.BufferGeometry; readonly material: THREE.PointsMaterial; readonly maxCount: number; readonly positions: Float32Array}
  | {readonly kind: 'line'; readonly object: THREE.Line; readonly geometry: THREE.BufferGeometry; readonly material: THREE.LineBasicMaterial; readonly pathId: string}

function worldAspect(frame: DrawingFrame): number {
  return Math.max(0.1, frame.width / Math.max(1, frame.height))
}

function worldX(x: number, aspect: number): number {
  return (x / 100 - 0.5) * aspect
}

function worldY(y: number): number {
  return 0.5 - y / 100
}

function clampZ(value: number): number {
  return Math.max(-0.9, Math.min(0.9, value))
}

function applyMaterialColor<T extends THREE.MeshBasicMaterial | THREE.PointsMaterial | THREE.LineBasicMaterial>(material: T, color: string, opacity: number): void {
  const rgba = drawingColorRgba(color, opacity)
  material.color.setRGB(rgba.r / 255, rgba.g / 255, rgba.b / 255, THREE.SRGBColorSpace)
  material.opacity = rgba.a
  material.transparent = true
  material.depthWrite = false
}

function createEntry(layer: DrawingLayerVisual): ThreeEntry | undefined {
  if (layer.layer.kind === 'path') {
    const geometry = new THREE.BufferGeometry()
    const material = new THREE.LineBasicMaterial({transparent: true, depthWrite: false})
    const object = new THREE.Line(geometry, material)
    object.frustumCulled = false
    return {kind: 'line', object, geometry, material, pathId: layer.layer.path ?? ''}
  }
  if (layer.layer.kind === 'bars') {
    const maxCount = Math.max(1, layer.layer.count ?? 1)
    const geometry = new THREE.PlaneGeometry(1, 1)
    const material = new THREE.MeshBasicMaterial({transparent: true, depthWrite: false})
    const object = new THREE.InstancedMesh(geometry, material, maxCount)
    object.frustumCulled = false
    object.count = 0
    return {kind: 'bars', object, geometry, material, maxCount}
  }
  if (layer.layer.kind === 'particles') {
    const maxCount = Math.max(1, layer.layer.count ?? 1)
    const geometry = new THREE.BufferGeometry()
    const positions = new Float32Array(maxCount * 3)
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geometry.setDrawRange(0, 0)
    const material = new THREE.PointsMaterial({transparent: true, depthWrite: false, sizeAttenuation: false, size: 3})
    const object = new THREE.Points(geometry, material)
    object.frustumCulled = false
    return {kind: 'points', object, geometry, material, maxCount, positions}
  }
  const geometry = layer.layer.kind === 'ellipse' ? new THREE.CircleGeometry(0.5, 32) : new THREE.PlaneGeometry(1, 1)
  const material = new THREE.MeshBasicMaterial({transparent: true, depthWrite: false, side: THREE.DoubleSide})
  const object = new THREE.Mesh(geometry, material)
  object.frustumCulled = false
  return {kind: 'mesh', object, geometry, material}
}

function updateLine(entry: Extract<ThreeEntry, {kind: 'line'}>, layer: DrawingLayerVisual, frame: DrawingFrame): void {
  const path = layer.path
  if (!path || path.points.length === 0) {
    entry.geometry.setDrawRange(0, 0)
    return
  }
  const aspect = worldAspect(frame)
  const pointCount = path.points.length + (path.closed && path.points.length > 2 ? 1 : 0)
  const positions = new Float32Array(pointCount * 3)
  for (let index = 0; index < pointCount; index++) {
    const point = path.points[index % path.points.length]
    positions[index * 3] = worldX(point[0], aspect)
    positions[index * 3 + 1] = worldY(point[1])
    positions[index * 3 + 2] = 0
  }
  entry.geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  entry.geometry.setDrawRange(0, pointCount)
  entry.geometry.computeBoundingSphere()
  applyMaterialColor(entry.material, layer.stroke ?? layer.color, layer.opacity)
  entry.material.linewidth = Math.max(0.5, layer.strokeWidth)
}

const dummy = new THREE.Object3D()

function updateBarsEntry(entry: Extract<ThreeEntry, {kind: 'bars'}>, layer: DrawingLayerVisual, frame: DrawingFrame, aspect: number): void {
  const count = Math.min(entry.maxCount, Math.max(1, layer.count))
  const bars: readonly number[] = layer.bars.length ? layer.bars.slice(0, count) : new Array<number>(count).fill(0)
  const width = (layer.width / 100) * aspect
  const height = layer.height / 100
  const gap = Math.max(0, Math.min(0.9, layer.gap))
  const step = width / count
  const barWidth = Math.max((0.5 * aspect) / Math.max(1, frame.width), step * (1 - gap))
  entry.object.count = count
  for (let index = 0; index < count; index++) {
    const value = Math.max(0, Math.min(1, bars[index] ?? 0))
    const barHeight = Math.max(0.5 / Math.max(1, frame.height), height * value)
    dummy.position.set(-width / 2 + index * step + (step - barWidth) / 2 + barWidth / 2, -height / 2 + barHeight / 2, 0)
    dummy.rotation.set(0, 0, 0)
    dummy.scale.set(barWidth, barHeight, 1)
    dummy.updateMatrix()
    entry.object.setMatrixAt(index, dummy.matrix)
  }
  entry.object.instanceMatrix.needsUpdate = true
}

function updatePointsEntry(entry: Extract<ThreeEntry, {kind: 'points'}>, layer: DrawingLayerVisual, frame: DrawingFrame, aspect: number): void {
  const centerX = worldX(layer.x + layer.width / 2, aspect)
  const centerY = worldY(layer.y + layer.height / 2)
  const count = Math.min(entry.maxCount, Math.max(1, layer.particles.length))
  const sx = frame.width / 100
  let sizeTotal = 0
  let opacityTotal = 0
  for (let index = 0; index < count; index++) {
    const particle = layer.particles[index]
    if (!particle) continue
    sizeTotal += Math.max(1, 2 * Math.max(0.3, particle.size * sx * 0.5))
    opacityTotal += particle.opacity
  }
  const size = count > 0 ? sizeTotal / count : layer.size * sx
  const opacity = count > 0 ? opacityTotal / count : 1
  applyMaterialColor(entry.material, layer.color, layer.opacity * opacity)
  entry.material.size = Math.max(1, size)
  for (let index = 0; index < count; index++) {
    const particle = layer.particles[index]
    if (!particle) break
    entry.positions[index * 3] = worldX(particle.x, aspect) - centerX
    entry.positions[index * 3 + 1] = worldY(particle.y) - centerY
    entry.positions[index * 3 + 2] = clampZ(particle.z / 100)
  }
  entry.geometry.setDrawRange(0, Math.min(count, layer.particles.length))
  const attribute = entry.geometry.getAttribute('position') as THREE.BufferAttribute
  attribute.needsUpdate = true
}

function updateEntry(entry: ThreeEntry, layer: DrawingLayerVisual, frame: DrawingFrame): void {
  const aspect = worldAspect(frame)
  const object = entry.object
  object.visible = layer.opacity > 0.001
  if (!object.visible) return
  const cssWidth = Math.max(1, frame.cssWidth > 0 ? frame.cssWidth : frame.width)
  const cssHeight = Math.max(1, frame.cssHeight > 0 ? frame.cssHeight : frame.height)
  const translateX = (layer.translateX / cssWidth) * aspect
  const translateY = -(layer.translateY / cssHeight)
  const z = clampZ((layer.z + layer.translateZ) / 100)
  if (entry.kind === 'line') {
    object.position.set(translateX, translateY, z)
    object.scale.set(layer.scale, layer.scale, 1)
    object.rotation.set(0, 0, -(layer.rotate * Math.PI) / 180)
    updateLine(entry, layer, frame)
    return
  }
  const centerX = worldX(layer.x + layer.width / 2, aspect) + translateX
  const centerY = worldY(layer.y + layer.height / 2) + translateY
  object.position.set(centerX, centerY, z)
  object.scale.set(layer.scale, layer.scale, 1)
  object.rotation.set((layer.rotateX * Math.PI) / 180, (layer.rotateY * Math.PI) / 180, -(layer.rotate * Math.PI) / 180)
  if (entry.kind === 'mesh') {
    object.scale.set((layer.width / 100) * aspect * layer.scale, (layer.height / 100) * layer.scale, 1)
    applyMaterialColor(entry.material, layer.color, layer.opacity)
    return
  }
  if (entry.kind === 'bars') {
    applyMaterialColor(entry.material, layer.color, layer.opacity)
    updateBarsEntry(entry, layer, frame, aspect)
    return
  }
  updatePointsEntry(entry, layer, frame, aspect)
}

function disposeEntry(entry: ThreeEntry): void {
  entry.geometry.dispose()
  entry.material.dispose()
  if (entry.kind === 'bars') entry.object.dispose()
}

export function createThreeDrawingRenderer(options: DrawingRendererOptions): DrawingRenderer {
  const renderer = new THREE.WebGLRenderer({canvas: options.canvas, antialias: false, alpha: true, powerPreference: 'low-power'})
  renderer.setPixelRatio(1)
  renderer.setSize(Math.max(1, Math.floor(options.width)), Math.max(1, Math.floor(options.height)), false)
  renderer.setClearColor(0x000000, 0)
  const scene = new THREE.Scene()
  const initialAspect = Math.max(0.1, options.width / Math.max(1, options.height))
  const camera = new THREE.OrthographicCamera(-initialAspect / 2, initialAspect / 2, 0.5, -0.5, 0.1, 50)
  camera.position.set(0, 0, 1.5)
  const entries = new Map<string, ThreeEntry>()
  let disposed = false
  const onLost = (event: Event) => {
    event.preventDefault?.()
    options.onContextLost()
  }
  options.canvas.addEventListener('webglcontextlost', onLost, false)
  return {
    backend: 'three',
    resize(resize: DrawingRendererResizeOptions) {
      if (disposed) return
      const width = Math.max(1, Math.floor(resize.width))
      const height = Math.max(1, Math.floor(resize.height))
      renderer.setSize(width, height, false)
      const aspect = Math.max(0.1, width / height)
      camera.left = -aspect / 2
      camera.right = aspect / 2
      camera.top = 0.5
      camera.bottom = -0.5
      camera.updateProjectionMatrix()
    },
    render(frame, layers) {
      if (disposed) return
      const seen = new Set<string>()
      for (const layer of layers) {
        seen.add(layer.layer.id)
        let entry = entries.get(layer.layer.id)
        if (!entry) {
          entry = createEntry(layer)
          if (!entry) continue
          entries.set(layer.layer.id, entry)
          scene.add(entry.object)
        }
        updateEntry(entry, layer, frame)
      }
      for (const [id, entry] of entries) if (!seen.has(id)) entry.object.visible = false
      renderer.render(scene, camera)
    },
    dispose() {
      if (disposed) return
      disposed = true
      options.canvas.removeEventListener('webglcontextlost', onLost)
      try {
        for (const entry of entries.values()) {
          scene.remove(entry.object)
          disposeEntry(entry)
        }
        entries.clear()
        renderer.dispose()
        renderer.forceContextLoss()
      } catch {
        // A lost context may already have released its GPU resources.
      }
    }
  }
}
