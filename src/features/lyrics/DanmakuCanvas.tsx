import {danmakuX, layoutDanmaku, type DanmakuPlacement} from './danmakuLayout'
import {memo, useEffect, useRef} from 'react'
import type {DanmakuItem} from '../../domain/bilibili'
import {memoryAvailable, reserveMemory, type MemoryLease} from '../../shared/memoryBudget'
import {playbackClock, usePlayerStore} from '../player/playerStore'

type Sprite = {canvas: HTMLCanvasElement; width: number; height: number; memory: MemoryLease}
const SPRITE_HEADROOM_LIMIT = 8 * 1024 * 1024
const HEADROOM_MIN_AVAILABLE = 1024 * 1024
function spriteHeadroom(available: number) {
  return available >= HEADROOM_MIN_AVAILABLE ? Math.min(Math.floor(available * 0.25), SPRITE_HEADROOM_LIMIT) : 0
}
function fitCanvasPixels(width: number, height: number, desiredRatio: number, maxPixels: number) {
  let ratio = Math.min(desiredRatio, Math.sqrt(maxPixels / Math.max(1, width * height)))
  let pixelWidth = Math.max(1, Math.round(width * ratio))
  let pixelHeight = Math.max(1, Math.round(height * ratio))
  for (let attempt = 0; pixelWidth * pixelHeight > maxPixels && attempt < 32; attempt++) {
    ratio *= Math.sqrt(maxPixels / (pixelWidth * pixelHeight)) * 0.999
    pixelWidth = Math.max(1, Math.round(width * ratio))
    pixelHeight = Math.max(1, Math.round(height * ratio))
  }
  while (pixelWidth * pixelHeight > maxPixels) {
    if (pixelWidth >= pixelHeight && pixelWidth > 1) pixelWidth--
    else if (pixelHeight > 1) pixelHeight--
    else break
  }
  return {ratio, pixelWidth, pixelHeight}
}
function placementRange(placements: DanmakuPlacement[], time: number) {
  let low = 0,
    high = placements.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (placements[middle].time <= time) low = middle + 1
    else high = middle
  }
  let first = low
  while (first > 0 && placements[first - 1].time > time - 8) first--
  return {first, end: low}
}
export const DanmakuCanvas = memo(function DanmakuCanvas({items, scale, opacity, density}: {items: DanmakuItem[]; scale: number; opacity: number; density: number}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    const context = canvas?.getContext('2d')
    if (!canvas || !context) return
    const stride = Math.max(1, Math.round(1 / Math.max(0.125, Math.min(1, density))))
    const sorted = items
      .filter(item => item.mode >= 1 && item.mode <= 6)
      .sort((a, b) => a.timeSeconds - b.timeSeconds)
      .filter((_, index) => index % stride === 0)
    const sprites = new Map<number, Sprite>()
    let canvasMemory: MemoryLease | undefined
    let width = 0,
      height = 0,
      ratio = 1,
      requestedRatio = 0,
      frame = 0,
      resizeFrame = 0
    let placements: DanmakuPlacement[] = []
    const releaseSprite = (key: number, sprite: Sprite) => {
      sprites.delete(key)
      sprite.memory.release()
      sprite.canvas.width = 0
      sprite.canvas.height = 0
    }
    const releaseOldestSprite = () => {
      const first = sprites.entries().next().value
      if (!first) return false
      releaseSprite(first[0], first[1])
      return true
    }
    const releaseSprites = () => {
      for (const [key, sprite] of sprites) releaseSprite(key, sprite)
    }
    const spriteBytes = () => {
      let bytes = 0
      for (const sprite of sprites.values()) bytes += sprite.memory.bytes
      return bytes
    }
    const measure = (item: DanmakuItem) => {
      const font = Math.max(12, Math.min(56, item.fontSize * scale))
      context.font = `600 ${font}px system-ui, sans-serif`
      return {width: Math.min(context.measureText(item.text.slice(0, 120)).width + 8, Math.max(640, width * 2)), height: font * 1.4}
    }
    const createSprite = (index: number, item: DanmakuItem) => {
      const font = Math.max(12, Math.min(56, item.fontSize * scale))
      const text = item.text.slice(0, 120)
      context.font = `600 ${font}px system-ui, sans-serif`
      const textWidth = Math.min(context.measureText(text).width + 8, Math.max(640, width * 2)),
        textHeight = font * 1.4
      const spriteWidth = Math.ceil(textWidth * ratio)
      const spriteHeight = Math.ceil(textHeight * ratio)
      const spriteBytes = spriteWidth * spriteHeight * 4
      while ((sprites.size >= 80 || memoryAvailable('draw') < spriteBytes) && releaseOldestSprite()) {
        // Reconstructable sprites yield before a new glyph cache entry.
      }
      if (memoryAvailable('draw') < spriteBytes) return undefined
      const image = document.createElement('canvas')
      image.width = spriteWidth
      image.height = spriteHeight
      const paint = image.getContext('2d')!
      paint.scale(ratio, ratio)
      paint.font = context.font
      paint.textBaseline = 'top'
      paint.lineWidth = 3
      paint.strokeStyle = '#000a'
      paint.strokeText(text, 4, 2)
      paint.fillStyle = `#${item.color.toString(16).padStart(6, '0')}`
      paint.fillText(text, 4, 2)
      const sprite: Sprite = {canvas: image, width: textWidth, height: textHeight, memory: reserveMemory('draw', spriteBytes)}
      sprites.set(index, sprite)
      return sprite
    }
    const drawText = (item: DanmakuItem, x: number, y: number) => {
      const font = Math.max(12, Math.min(56, item.fontSize * scale))
      const text = item.text.slice(0, 120)
      context.font = `600 ${font}px system-ui, sans-serif`
      context.textBaseline = 'top'
      context.lineWidth = 3
      context.strokeStyle = '#000a'
      context.strokeText(text, x + 4, y + 2)
      context.fillStyle = `#${item.color.toString(16).padStart(6, '0')}`
      context.fillText(text, x + 4, y + 2)
    }
    const draw = () => {
      if (!canvas.width || !canvas.height || !ratio) return
      context.clearRect(0, 0, width, height)
      context.globalAlpha = opacity
      const time = playbackClock()
      const {first, end} = placementRange(placements, time)
      for (let at = first; at < end; at++) {
        const placement = placements[at],
          index = placement.index
        const item = sorted[index],
          age = time - item.timeSeconds
        if (age > 8) continue
        const fixed = item.mode === 4 || item.mode === 5
        if (fixed && age > 4) continue
        const x = danmakuX(placement, time, width)
        const sprite = sprites.get(index) ?? createSprite(index, item)
        if (sprite) context.drawImage(sprite.canvas, x, placement.y, sprite.width, sprite.height)
        else drawText(item, x, placement.y)
      }
    }
    const tick = () => {
      frame = 0
      if (document.hidden) {
        return
      }
      draw()
      if (usePlayerStore.getState().status === 'playing') frame = requestAnimationFrame(tick)
    }
    const schedule = () => {
      if (!frame && !document.hidden) frame = requestAnimationFrame(tick)
    }
    const resize = () => {
      // Use the CSS layout box, not the transformed viewport bounding rectangle.
      // Rotation/viewport transitions must not stretch a portrait backing buffer into landscape.
      const nextWidth = canvas.clientWidth,
        nextHeight = canvas.clientHeight
      const desiredRatio = Math.min(window.devicePixelRatio || 1, 2)
      if (!nextWidth || !nextHeight) return
      if (nextWidth === width && nextHeight === height && desiredRatio === requestedRatio) return
      const available = memoryAvailable('draw') + (canvasMemory?.bytes ?? 0) + spriteBytes()
      const budget = Math.max(0, available - spriteHeadroom(available))
      const maxPixels = Math.floor(budget / 4)
      if (maxPixels < 1) {
        releaseSprites()
        canvasMemory?.release()
        canvasMemory = undefined
        canvas.width = 0
        canvas.height = 0
        width = nextWidth
        height = nextHeight
        ratio = 0
        requestedRatio = desiredRatio
        placements = []
        return
      }
      const {ratio: nextRatio, pixelWidth, pixelHeight} = fitCanvasPixels(nextWidth, nextHeight, desiredRatio, maxPixels)
      if (nextWidth === width && nextHeight === height && nextRatio === ratio && pixelWidth === canvas.width && pixelHeight === canvas.height) {
        requestedRatio = desiredRatio
        return
      }
      releaseSprites()
      width = nextWidth
      height = nextHeight
      ratio = nextRatio
      requestedRatio = desiredRatio
      canvas.width = pixelWidth
      canvas.height = pixelHeight
      const bytes = pixelWidth * pixelHeight * 4
      if (canvasMemory) canvasMemory.set(bytes)
      else canvasMemory = reserveMemory('draw', bytes)
      context.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0)
      placements = layoutDanmaku(sorted, width, height, density, measure)
      schedule()
    }
    const requestResize = () => {
      if (resizeFrame) return
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0
        resize()
      })
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(requestResize) : undefined
    observer?.observe(canvas)
    window.addEventListener('memorypressure', releaseSprites)
    window.addEventListener('resize', requestResize)
    window.visualViewport?.addEventListener('resize', requestResize)
    screen.orientation?.addEventListener('change', requestResize)
    resize()
    const unsubscribe = usePlayerStore.subscribe(schedule)
    document.addEventListener('visibilitychange', schedule)
    schedule()
    return () => {
      cancelAnimationFrame(frame)
      cancelAnimationFrame(resizeFrame)
      observer?.disconnect()
      window.removeEventListener('memorypressure', releaseSprites)
      window.removeEventListener('resize', requestResize)
      window.visualViewport?.removeEventListener('resize', requestResize)
      screen.orientation?.removeEventListener('change', requestResize)
      unsubscribe()
      document.removeEventListener('visibilitychange', schedule)
      releaseSprites()
      canvasMemory?.release()
      canvasMemory = undefined
      canvas.width = 0
      canvas.height = 0
    }
  }, [items, scale, opacity, density])
  return <canvas ref={ref} className="danmaku-canvas" aria-label="弹幕" />
})
