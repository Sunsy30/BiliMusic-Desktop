export function artworkThumbnail(src?: string, size: 'thumbnail' | 'preview' = 'thumbnail'): string | undefined {
  if (!src) return
  let url: URL
  try {
    url = new URL(src.replace(/^(?:http:)?\/\//, 'https://'))
  } catch {
    return
  }
  if (url.protocol !== 'https:' || url.search || url.hash || url.username || url.password || url.port) return

  const {hostname, pathname} = url
  const width = size === 'preview' ? 320 : 160
  if (/^is\d+\.mzstatic\.com$/.test(hostname) && /^\/image\/thumb\/[^?]+\/600x600bb\.jpg$/.test(pathname)) {
    return url.href.replace(/600x600bb\.jpg$/, `${width}x${width}bb.jpg`)
  }
  if (/^i\d+\.hdslb\.com$/.test(hostname) && /^\/bfs\/[^@]+\.(?:jpe?g|png|webp)$/i.test(pathname)) {
    return `${url.href}@${width}w.jpg`
  }
  if (/^p\d+\.music\.126\.net$/.test(hostname) && /\.(?:jpe?g|png|webp)$/i.test(pathname)) {
    return `${url.href}?param=${width}y${width}`
  }
  if (hostname === 'y.gtimg.cn' && /^\/music\/photo_new\/T002R(?:180x180|300x300|500x500|800x800)M000\w+\.jpg$/.test(pathname)) {
    return url.href.replace(/T002R\d+x\d+M000/, size === 'preview' ? 'T002R300x300M000' : 'T002R150x150M000')
  }
}
