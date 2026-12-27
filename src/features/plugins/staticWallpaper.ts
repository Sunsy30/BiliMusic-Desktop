import {cropBox, type Crop} from '../settings/themeImageCropModel'

// Large-screen WebViews: rasterize once, never filter a screen-sized scrolling
// surface. Keep the old frame until the new image has actually decoded.
export async function staticWallpaper(source: string, {crop, filter, blur}: {crop: Crop; filter: string; blur: number}) {
  const image = new Image()
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve()
    image.onerror = reject
    image.src = source
  })
  const aspect = window.innerWidth / Math.max(1, window.innerHeight)
  const w = image.naturalWidth,
    h = image.naturalHeight
  const rect = cropBox(w / h, aspect, crop)
  const canvas = document.createElement('canvas')
  const width = Math.max(1, Math.round(Math.min(window.innerWidth, 1280, 900 * aspect)))
  const scale = width / Math.max(1, window.innerWidth)
  canvas.width = width
  canvas.height = Math.max(1, Math.round(width / aspect))
  try {
    const context = canvas.getContext('2d')
    if (!context) return
    const extra = blur * scale * 2
    context.filter = filter.replace(/blur\([\d.]+px\)/, 'blur(' + blur * scale + 'px)')
    context.drawImage(image, rect.left * w, rect.top * h, rect.width * w, rect.height * h, -extra, -extra, width + 2 * extra, canvas.height + 2 * extra)
    return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.88))
  } finally {
    canvas.width = canvas.height = 0
  }
}
