import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {test} from 'node:test'
import {deflateSync} from 'node:zlib'
import {build} from 'esbuild'
import {chromium} from 'playwright'
import {findChromium} from './helpers/chromium.mjs'

const browserPath = findChromium()

function createSolidPng(width: number, height: number, rgb: readonly [number, number, number]): Buffer {
  function crc32(buf: Buffer) {
    let crc = 0xffffffff
    for (const byte of buf) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
    return (crc ^ 0xffffffff) >>> 0
  }
  function chunk(type: string, data: Buffer) {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length, 0)
    const tag = Buffer.from(type)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
    return Buffer.concat([length, tag, data, checksum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0
    for (let x = 0; x < width; x++) {
      const offset = y * stride + 1 + x * 3
      raw[offset] = rgb[0]
      raw[offset + 1] = rgb[1]
      raw[offset + 2] = rgb[2]
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

const widePng = createSolidPng(160, 90, [23, 162, 184])
const widePreviewPng = createSolidPng(320, 180, [23, 162, 184])
const squarePng = createSolidPng(160, 160, [57, 117, 189])
const squarePreviewPng = createSolidPng(320, 320, [57, 117, 189])

async function bundleEdition(large: boolean) {
  const entryPath = large ? 'src/large-screen/main.tsx' : 'src/main.tsx'
  const entry = await readFile(entryPath, 'utf8')
  const entryStyles = [...entry.matchAll(/^import ['"](.+?\.css)['"]/gm)].map(([, file]) => `import '${file}'`)
  const extraStyles = large
    ? ["import './selection.css'"]
    : ["import './styles/collections.css'", "import './styles/editor-polish.css'", "import './styles/downloads.css'", "import './styles/components/import-matching.css'", "import './styles/components/playlist-editing.css'", "import './shared/rows.css'", "import './shared/video-result.css'"]
  const wideUrl = 'https://i0.hdslb.com/bfs/archive/wide-cover.jpg'
  const squareUrl = 'https://i0.hdslb.com/bfs/archive/square-cover.jpg'
  const body = large
    ? `
      <div className="large-main">
        <div className="large-track-main">
          <span className="large-track-art" data-case="large-track-art-square">
            <Artwork variant="thumbnail" adaptAspect src="${squareUrl}" />
          </span>
          <span className="large-track-art" data-case="large-track-art-wide">
            <Artwork variant="thumbnail" adaptAspect src="${wideUrl}" />
          </span>
        </div>
        <button type="button" className="large-dock-song" data-case="large-dock-song">
          <Artwork variant="thumbnail" adaptAspect src="${wideUrl}" />
        </button>
        <div className="large-match-track-list">
          <span className="large-match-track-art" data-case="large-match-track-art">
            <Artwork variant="thumbnail" adaptAspect src="${wideUrl}" />
          </span>
        </div>
      </div>`
    : `
      <div className="app-shell">
        <div className="linked-folder">
          <span className="result-cover" data-case="linked-folder-result-cover">
            <Artwork variant="thumbnail" src="${wideUrl}" />
          </span>
        </div>
        <div className="library-grid">
          <span className="library-art" data-case="library-art-square">
            <Artwork variant="thumbnail" adaptAspect src="${squareUrl}" />
          </span>
          <span className="library-art" data-case="library-art-wide">
            <Artwork variant="thumbnail" adaptAspect src="${wideUrl}" />
          </span>
        </div>
        <div className="video-result-layout" style={{width: 360}}>
          <div className="video-result-play">
            <span className="video-result-cover" data-case="video-result-cover">
              <Artwork variant="thumbnail" src="${wideUrl}" />
            </span>
            <span className="video-result-copy"><strong>Search result</strong></span>
          </div>
        </div>
        <div className="downloads-view">
          <button type="button" className="download-directory" data-case="download-directory">
            <Artwork variant="thumbnail" src="${squareUrl}" />
          </button>
          <article className="ui-media-row download-row download-catalog-row">
            <div className="ui-media-row-main">
              <span className="ui-media-row-media download-catalog-art" data-case="download-catalog-art">
                <Artwork variant="thumbnail" src="${squareUrl}" />
              </span>
            </div>
          </article>
        </div>
        <div className="dock-track">
          <span className="dock-cover-frame" data-case="dock-cover">
            <Artwork variant="thumbnail" adaptAspect className="dock-cover" src="${squareUrl}" />
          </span>
        </div>
        <div className="track-title">
          <button type="button" className="home-cover-button" data-case="mini-cover-wide">
            <Artwork variant="thumbnail" adaptAspect className="mini-cover" src="${wideUrl}" />
          </button>
        </div>
        <button type="button" className="import-match-cover" data-case="import-match-cover">
          <Artwork variant="thumbnail" adaptAspect src="${wideUrl}" />
        </button>
        <div className="playlist-duplicate-row">
          <label data-case="playlist-duplicate">
            <Artwork variant="thumbnail" adaptAspect src="${wideUrl}" />
          </label>
        </div>
        <div className="library-entry">
          <div className="playlist-card-cover favorites-cover" data-case="favorites-overlay">
            <Artwork
              variant="thumbnail"
              adaptAspect
              className="favorites-playlist-artwork"
              src="${squareUrl}"
              imageOverlay={<span className="favorites-heart-overlay" aria-hidden="true" />}
            />
          </div>
        </div>
      </div>`
  const {outputFiles} = await build({
    stdin: {
      resolveDir: resolve(large ? 'src/large-screen' : 'src'),
      loader: 'tsx',
      contents: `
        ${[...entryStyles, ...extraStyles].join('\n')}
        import {createRoot} from 'react-dom/client'
        import {Artwork} from '${large ? '../shared/Artwork' : './shared/Artwork'}'
        createRoot(document.getElementById('root')!).render(${body})
      `
    },
    write: false,
    bundle: true,
    jsx: 'automatic',
    outfile: large ? 'artwork-large.js' : 'artwork-standard.js',
    define: {'import.meta.env': JSON.stringify({VITE_BILIMUSIC_EDITION: large ? 'large-screen' : 'standard'}), 'process.env.NODE_ENV': '"production"'},
    loader: {'.svg': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl'}
  })
  const css = outputFiles.find(file => file.path.endsWith('.css'))
  const js = outputFiles.find(file => file.path.endsWith('.js'))
  assert.ok(css && js)
  return {css: css.text, js: js.text}
}

test('thumbnail Artwork with sizes="auto, 64px" stays bounded to its .artwork container in Chromium', {skip: browserPath ? false : 'Chromium unavailable'}, async t => {
  const [standard, large] = await Promise.all([bundleEdition(false), bundleEdition(true)])
  const browser = await chromium.launch({executablePath: browserPath})
  t.after(() => browser.close())

  const scenarios = [
    {label: 'standard-desktop', bundle: standard, layout: 'desktop', viewport: {width: 1280, height: 900}},
    {label: 'standard-mobile', bundle: standard, layout: 'mobile', viewport: {width: 393, height: 852}},
    {label: 'large-screen', bundle: large, layout: 'large', viewport: {width: 1280, height: 720}}
  ] as const

  for (const scenario of scenarios) {
    const page = await browser.newPage({viewport: scenario.viewport, reducedMotion: 'reduce'})
    page.setDefaultTimeout(5000)
    await page.route('**/*', route => {
      const url = route.request().url()
      if (url === 'http://localhost/') {
        return route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><html data-platform="android" data-layout="${scenario.layout}" data-theme="dark"><head><style>${scenario.bundle.css}</style></head><body><div id="root"></div></body></html>`
        })
      }
      if (url.includes('wide-cover.jpg@320w.jpg')) return route.fulfill({contentType: 'image/png', body: widePreviewPng})
      if (url.includes('wide-cover.jpg')) return route.fulfill({contentType: 'image/png', body: widePng})
      if (url.includes('square-cover.jpg@320w.jpg')) return route.fulfill({contentType: 'image/png', body: squarePreviewPng})
      if (url.includes('square-cover.jpg')) return route.fulfill({contentType: 'image/png', body: squarePng})
      return route.abort()
    })
    await page.goto('http://localhost/')
    await page.addScriptTag({content: scenario.bundle.js})
    await page.waitForFunction(() => {
      const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-case] .artwork img')]
      return imgs.length > 0 && imgs.every(img => img.complete && img.naturalWidth > 0)
    })

    const measurements = await page.evaluate(() =>
      [...document.querySelectorAll('[data-case]')].map(container => {
        const name = container.getAttribute('data-case') ?? ''
        const art = container.querySelector('.artwork')!
        const img = art.querySelector('img')!
        const overlay = art.querySelector('.favorites-heart-overlay')
        const artRect = art.getBoundingClientRect()
        const imgRect = img.getBoundingClientRect()
        const overlayRect = overlay?.getBoundingClientRect()
        return {
          name,
          sizes: img.getAttribute('sizes'),
          srcset: img.getAttribute('srcset'),
          wide: art.getAttribute('data-artwork-wide'),
          objectFit: getComputedStyle(img).objectFit,
          artWidth: artRect.width,
          artHeight: artRect.height,
          imgWidth: imgRect.width,
          imgHeight: imgRect.height,
          overlayWidth: overlayRect?.width ?? null,
          overlayHeight: overlayRect?.height ?? null
        }
      })
    )

    assert.ok(measurements.length > 0, `${scenario.label}: expected thumbnail measurements`)
    for (const item of measurements) {
      assert.equal(item.sizes, 'auto, 64px', `${scenario.label}/${item.name}: expected sizes="auto, 64px"`)
      assert.ok(item.srcset?.includes('@160w.jpg 160w'), `${scenario.label}/${item.name}: expected responsive srcSet`)
      assert.ok(item.artWidth > 0 && item.artHeight > 0, `${scenario.label}/${item.name}: expected non-zero artwork box`)
      assert.ok(item.imgHeight < 140, `${scenario.label}/${item.name}: img height ${item.imgHeight}px expanded toward 150px intrinsic fallback`)
      assert.ok(Math.abs(item.imgWidth - item.artWidth) <= 1 && Math.abs(item.imgHeight - item.artHeight) <= 1, `${scenario.label}/${item.name}: img ${item.imgWidth.toFixed(1)}x${item.imgHeight.toFixed(1)} exceeded artwork ${item.artWidth.toFixed(1)}x${item.artHeight.toFixed(1)}`)
      if (item.name === 'library-art-wide' || item.name === 'mini-cover-wide' || item.name === 'large-track-art-wide') {
        assert.equal(item.wide, 'true', `${scenario.label}/${item.name}: expected adaptAspect to mark wide cover`)
        assert.equal(item.objectFit, 'contain', `${scenario.label}/${item.name}: expected object-fit: contain`)
      }
      if (item.name === 'favorites-overlay') {
        assert.ok(item.overlayWidth !== null && item.overlayHeight !== null && Math.abs(item.overlayWidth - item.artWidth) <= 1 && Math.abs(item.overlayHeight - item.artHeight) <= 1, `${scenario.label}/${item.name}: overlay rect mismatch`)
      }
    }
    await page.close()
  }
})
