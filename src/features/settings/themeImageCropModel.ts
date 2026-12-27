// Fractions of the available travel, like CSS object-position. They remain
// meaningful after resizing, including across devices with different ratios.
export type Crop = {x: number; y: number; zoom: number}

const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value))

export function cropBox(imageAspect: number, aspect: number, crop: Crop) {
  const width = Math.min(1, aspect / imageAspect) / crop.zoom
  const height = Math.min(1, imageAspect / aspect) / crop.zoom
  return {left: (1 - width) * crop.x, top: (1 - height) * crop.y, width, height}
}

// Keep the center stable on zoom, or the opposite corner on a handle drag.
export function transformCrop(crop: Crop, box: ReturnType<typeof cropBox>, zoom: number, dx = 0, dy = 0, anchorX = 0.5, anchorY = 0.5): Crop {
  const next = clamp(zoom, 1, 4)
  function position(start: number, size: number, offset: number, anchor: number, previous: number) {
    const resized = size * (crop.zoom / next)
    return resized >= 1 - 1e-8 ? previous : clamp((start + (size - resized) * anchor + offset) / (1 - resized))
  }
  return {x: position(box.left, box.width, dx, anchorX, crop.x), y: position(box.top, box.height, dy, anchorY, crop.y), zoom: next}
}

function readHeader(file: File) {
  // FileReader is also supported by car WebViews without Blob.arrayBuffer().
  return new Promise<DataView>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => (reader.result instanceof ArrayBuffer ? resolve(new DataView(reader.result)) : reject(new Error('无法读取图片')))
    reader.onerror = reader.onabort = () => reject(new Error('无法读取图片'))
    reader.readAsArrayBuffer(file.slice(0, 512 * 1024))
  })
}

function jpegDimensions(data: DataView) {
  let offset = 2
  while (offset + 9 <= data.byteLength && data.getUint8(offset) === 0xff) {
    offset++
    if (data.getUint8(offset) === 0xff) continue
    const marker = data.getUint8(offset++)
    const length = data.getUint16(offset)
    if (marker >= 0xc0 && marker <= 0xc3 && length >= 8) return {width: data.getUint16(offset + 5), height: data.getUint16(offset + 3), type: 'image/jpeg'}
    if (length < 2 || marker === 0xda || marker === 0xd9) break
    offset += length
  }
}

function webpDimensions(data: DataView) {
  const type = 'image/webp'
  const chunk = data.getUint32(12)
  if (chunk === 0x56503858) {
    if (data.getUint8(20) & 2) throw new Error('请选择静态图片')
    return {width: 1 + (data.getUint32(24, true) & 0xffffff), height: 1 + (data.getUint32(26, true) >>> 8), type}
  }
  if (chunk === 0x5650384c && data.getUint8(20) === 0x2f) {
    const bits = data.getUint32(21, true)
    return {width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff), type}
  }
  if (chunk === 0x56503820) return {width: data.getUint16(26, true) & 0x3fff, height: data.getUint16(28, true) & 0x3fff, type}
}

function dimensions(data: DataView) {
  if (data.byteLength < 30) return
  if (data.getUint16(0) === 0xffd8) return jpegDimensions(data)
  if (data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a && data.getUint32(12) === 0x49484452) return {width: data.getUint32(16), height: data.getUint32(20), type: 'image/png'}
  if (data.getUint32(0) === 0x52494646 && data.getUint32(8) === 0x57454250) return webpDimensions(data)
}

function checkSize(width: number, height: number) {
  if (!width || !height || Math.max(width, height) > 16384 || width * height > 32_000_000) throw new Error('图片尺寸过大或无效，请选择 3200 万像素以内的图片')
}

async function decode(file: Blob) {
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.decoding = 'async'
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error('无法解码，请更换图片'))
      image.src = url
    })
    return image
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function importThemeImage(file: File): Promise<Blob> {
  if (file.size > 20 * 1024 * 1024) throw new Error('请选择 20 MB 以内的图片')
  // Reject huge pixel counts before decoding. Do not trust the file extension
  // or let a spoofed MIME type send SVG to the browser.
  const header = dimensions(await readHeader(file))
  if (!header) throw new Error('请选择 JPG、PNG 或 WebP 图片')
  checkSize(header.width, header.height)
  const image = await decode(file.slice(0, file.size, header.type))
  const {naturalWidth: width, naturalHeight: height} = image
  checkSize(width, height)
  const scale = Math.min(1, 2560 / Math.max(width, height))
  const canvas = document.createElement('canvas')
  try {
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const context = canvas.getContext('2d', {alpha: false})
    if (!context) throw new Error('当前设备无法处理图片')
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    // Re-encoding strips filenames, EXIF location, and other source metadata.
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => (blob?.size && blob.type === 'image/jpeg' ? resolve(blob) : reject(new Error('图片处理失败'))), 'image/jpeg', 0.9)
    })
  } finally {
    canvas.width = canvas.height = 0
    image.removeAttribute('src')
  }
}
