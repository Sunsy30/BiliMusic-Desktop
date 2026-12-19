import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {mkdtemp, readFile, rm, writeFile, mkdir} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {dirname, join, resolve as resolvePath, sep} from 'node:path'
import {build} from 'esbuild'
import {chromium} from 'playwright'

function findChromium() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ].filter(Boolean)
  try {
    candidates.push(chromium.executablePath())
  } catch {
    // Playwright may not know its bundled executable path in every install.
  }
  return candidates.find(candidate => existsSync(candidate))
}

async function buildHarness() {
  const dir = await mkdtemp(join(tmpdir(), 'r31-drawing-pixels-'))
  const result = await build({
    stdin: {
      contents: `
        import {createCanvasDrawingRenderer} from './src/features/visual/drawingCanvas'
        import {createPixiDrawingRenderer} from './src/features/visual/drawingPixi'
        import {createThreeDrawingRenderer} from './src/features/visual/drawingThree'
        window.__r31Adapters = {
          canvas2d: options => Promise.resolve(createCanvasDrawingRenderer(options)),
          pixi: createPixiDrawingRenderer,
          three: createThreeDrawingRenderer
        }
      `,
      resolveDir: process.cwd(),
      sourcefile: 'r31-pixels-harness.mjs',
      loader: 'js'
    },
    bundle: true,
    write: false,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome110',
    outdir: dir,
    entryNames: 'harness',
    chunkNames: 'chunks/[name]-[hash]',
    logLevel: 'silent',
    plugins: [
      {
        name: 'r31-pixels-tauri-stub',
        setup(builder) {
          builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'core', namespace: 'r31tauri'}))
          builder.onLoad({filter: /.*/, namespace: 'r31tauri'}, () => ({contents: `export const isTauri=()=>false;export const invoke=async()=>{throw new Error('pixel harness does not call native IPC')};`, loader: 'js'}))
        }
      }
    ]
  })
  for (const file of result.outputFiles) {
    const rel = relativeFile(dir, file.path)
    await mkdir(dirname(join(dir, rel)), {recursive: true})
    await writeFile(join(dir, rel), file.contents)
  }
  return dir
}

function relativeFile(root, file) {
  return file.slice(resolvePath(root).length).replace(/^[/\\]+/, '')
}

function matches(pixel, rgb, tolerance = 40) {
  return pixel[3] > 120 && Math.abs(pixel[0] - rgb[0]) <= tolerance && Math.abs(pixel[1] - rgb[1]) <= tolerance && Math.abs(pixel[2] - rgb[2]) <= tolerance
}

function transparent(pixel) {
  return pixel[3] < 16
}

function startServer(dir) {
  const root = resolvePath(dir) + sep
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = decodeURIComponent(url.pathname)
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'})
      res.end('<!doctype html><html><body><script type="module" src="/harness.js"></script></body></html>')
      return
    }
    const file = resolvePath(dir, '.' + pathname)
    if (!file.startsWith(root)) {
      res.writeHead(403)
      res.end()
      return
    }
    try {
      const data = await readFile(file)
      res.writeHead(200, {'Content-Type': file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'application/octet-stream'})
      res.end(data)
    } catch {
      res.writeHead(404)
      res.end()
    }
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({server, port: server.address().port})))
}

const browserPath = findChromium()

test('canvas2d, pixi and three share normalized layer bounds, DPR, downsampling and disposal behavior', {skip: browserPath ? false : 'Chromium is not installed for pixel rendering checks'}, async () => {
  const dir = await buildHarness()
  const {server, port} = await startServer(dir)
  const browser = await chromium.launch({
    headless: true,
    executablePath: browserPath,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage']
  })
  try {
    const page = await browser.newPage({viewport: {width: 640, height: 480}, deviceScaleFactor: 1})
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(String(error)))
    await page.goto(`http://127.0.0.1:${port}/`, {waitUntil: 'load'})
    await page.waitForFunction(() => Boolean(window.__r31Adapters))
    const results = await page.evaluate(async () => {
      const adapters = window.__r31Adapters
      const names = ['canvas2d', 'pixi', 'three']
      const makeLayer = spec => {
        const layer = {id: spec.id, kind: spec.kind, target: 'background', x: 0, y: 0, width: 100, height: 100, color: '#ffffff', opacity: 1, z: 0, ...spec.layer}
        const visual = {
          layer,
          x: layer.x,
          y: layer.y,
          width: layer.width,
          height: layer.height,
          color: layer.color,
          strokeWidth: 1,
          opacity: layer.opacity,
          z: layer.z,
          scale: 1,
          translateX: 0,
          translateY: 0,
          translateZ: 0,
          rotate: 0,
          rotateX: 0,
          rotateY: 0,
          brightness: 1,
          saturation: 1,
          count: layer.count ?? 0,
          gap: 0.2,
          size: 2.4,
          bars: [],
          particles: [],
          ...spec.visual
        }
        if (spec.path) visual.path = spec.path
        return visual
      }
      const frameOf = (width, height, cssWidth, cssHeight, qualityLevel) => ({width, height, cssWidth, cssHeight, qualityLevel, timeMs: 0, positionMs: 0, playing: false, progress: 1, audio: null, states: new Map(), paths: new Map()})
      const snapshot = canvas => {
        const copy = document.createElement('canvas')
        copy.width = canvas.width
        copy.height = canvas.height
        const context = copy.getContext('2d')
        context.drawImage(canvas, 0, 0)
        return {data: context.getImageData(0, 0, copy.width, copy.height).data, width: copy.width, height: copy.height}
      }
      const pixelAt = (image, x, y) => {
        const px = Math.max(0, Math.min(image.width - 1, Math.round(x)))
        const py = Math.max(0, Math.min(image.height - 1, Math.round(y)))
        const index = (py * image.width + px) * 4
        return [image.data[index], image.data[index + 1], image.data[index + 2], image.data[index + 3]]
      }
      const matches = (pixel, rgb, tolerance = 40) => pixel[3] > 120 && Math.abs(pixel[0] - rgb[0]) <= tolerance && Math.abs(pixel[1] - rgb[1]) <= tolerance && Math.abs(pixel[2] - rgb[2]) <= tolerance
      const nearColor = (image, x, y, rgb, radius = 3) => {
        for (let dy = -radius; dy <= radius; dy++) {
          for (let dx = -radius; dx <= radius; dx++) {
            const pixel = pixelAt(image, x + dx, y + dy)
            if (matches(pixel, rgb)) return pixel
          }
        }
        return [0, 0, 0, 0]
      }
      const coverage = (image, predicate) => {
        let total = 0
        for (let index = 0; index < image.data.length; index += 4) {
          if (predicate(image.data[index], image.data[index + 1], image.data[index + 2], image.data[index + 3])) total++
        }
        return total / (image.width * image.height)
      }
      const colorCentroid = (image, rgb) => {
        let total = 0
        let sumX = 0
        let sumY = 0
        let minX = image.width
        let minY = image.height
        let maxX = -1
        let maxY = -1
        for (let index = 0; index < image.data.length; index += 4) {
          if (!matches([image.data[index], image.data[index + 1], image.data[index + 2], image.data[index + 3]], rgb, 60)) continue
          const x = (index / 4) % image.width
          const y = Math.floor(index / 4 / image.width)
          total++
          sumX += x
          sumY += y
          minX = Math.min(minX, x)
          minY = Math.min(minY, y)
          maxX = Math.max(maxX, x)
          maxY = Math.max(maxY, y)
        }
        return total === 0 ? {count: 0} : {count: total, x: sumX / total, y: sumY / total, minX, minY, maxX, maxY}
      }
      const withRenderer = async (backend, width, height, qualityLevel, run) => {
        const canvas = document.createElement('canvas')
        canvas.style.position = 'absolute'
        canvas.style.left = '-9999px'
        document.body.appendChild(canvas)
        const lost = []
        const renderer = await adapters[backend]({canvas, width, height, qualityLevel, onContextLost: () => lost.push(1)})
        try {
          return await run(renderer, canvas, lost)
        } finally {
          renderer.dispose()
          canvas.remove()
        }
      }

      const output = {}
      for (const backend of names) {
        const entry = {}
        entry.full = await withRenderer(backend, 160, 90, 0, async (renderer, canvas) => {
          const layers = [makeLayer({id: 'full', kind: 'rect', layer: {color: '#ff0000'}})]
          renderer.render(frameOf(160, 90, 160, 90, 0), layers)
          const image = snapshot(canvas)
          const red = [255, 0, 0]
          return {
            canvas: [canvas.width, canvas.height],
            coverage: coverage(image, (r, g, b, a) => a > 200 && r > 180 && g < 80 && b < 80),
            corners: [pixelAt(image, 0, 0), pixelAt(image, 159, 0), pixelAt(image, 0, 89), pixelAt(image, 159, 89)],
            center: pixelAt(image, 80, 45),
            redMatches: matches(pixelAt(image, 0, 0), red)
          }
        })

        entry.edges = await withRenderer(backend, 200, 120, 0, async (renderer, canvas) => {
          const layers = [
            makeLayer({id: 'left', kind: 'rect', layer: {x: 0, y: 0, width: 10, height: 100, color: '#00ff00'}}),
            makeLayer({id: 'right', kind: 'rect', layer: {x: 90, y: 0, width: 10, height: 100, color: '#0000ff'}}),
            makeLayer({id: 'top', kind: 'rect', layer: {x: 10, y: 0, width: 80, height: 10, color: '#ffff00'}}),
            makeLayer({id: 'bottom', kind: 'rect', layer: {x: 10, y: 90, width: 80, height: 10, color: '#00ffff'}})
          ]
          renderer.render(frameOf(200, 120, 200, 120, 0), layers)
          const image = snapshot(canvas)
          return {
            left: pixelAt(image, 10, 60),
            right: pixelAt(image, 190, 60),
            top: pixelAt(image, 100, 6),
            bottom: pixelAt(image, 100, 114),
            topLeft: pixelAt(image, 1, 1),
            bottomRight: pixelAt(image, 198, 118),
            center: pixelAt(image, 100, 60)
          }
        })

        entry.path = await withRenderer(backend, 200, 120, 0, async (renderer, canvas) => {
          const path = {
            id: 'frame',
            kind: 'polyline',
            points: [
              [2, 10],
              [98, 10],
              [98, 90],
              [2, 90]
            ],
            closed: true,
            length: 0,
            bounds: {minX: 2, minY: 10, maxX: 98, maxY: 90}
          }
          const layers = [makeLayer({id: 'frame', kind: 'path', layer: {color: '#00ffff'}, visual: {path, strokeWidth: 6}})]
          renderer.render(frameOf(200, 120, 200, 120, 0), layers)
          const image = snapshot(canvas)
          const cyan = [0, 255, 255]
          return {
            top: nearColor(image, 12, 12, cyan),
            right: nearColor(image, 196, 60, cyan),
            bottom: nearColor(image, 188, 108, cyan),
            left: nearColor(image, 4, 60, cyan),
            center: pixelAt(image, 100, 60)
          }
        })

        entry.features = await withRenderer(backend, 160, 96, 0, async (renderer, canvas) => {
          const particles = [
            {x: 10, y: 50, z: 0, size: 8, opacity: 1},
            {x: 90, y: 50, z: 0, size: 8, opacity: 1}
          ]
          const layers = [
            makeLayer({id: 'bars', kind: 'bars', layer: {x: 10, y: 60, width: 80, height: 30, count: 4, gap: 0.2, color: '#0000ff'}, visual: {bars: [1, 1, 1, 1]}}),
            makeLayer({id: 'dust', kind: 'particles', layer: {x: 0, y: 0, width: 100, height: 100, count: 2, seed: 0, size: 8, color: '#ff00ff', z: 1}, visual: {particles}})
          ]
          renderer.render(frameOf(160, 96, 160, 96, 0), layers)
          const image = snapshot(canvas)
          return {
            barLeft: pixelAt(image, 32, 72),
            barRight: pixelAt(image, 128, 72),
            barCenter: pixelAt(image, 80, 48),
            particleLeft: pixelAt(image, 16, 48),
            particleRight: pixelAt(image, 144, 48)
          }
        })

        for (const dpr of [1, 2]) {
          const cssWidth = 200
          const cssHeight = 100
          const width = cssWidth * dpr
          const height = cssHeight * dpr
          entry[`transformDpr${dpr}`] = await withRenderer(backend, width, height, 0, async (renderer, canvas) => {
            const layers = [makeLayer({id: 'moved', kind: 'rect', layer: {x: 35, y: 35, width: 30, height: 30, color: '#00ff00'}, visual: {translateX: 20, translateY: -10, scale: 0.5, rotate: 45}})]
            renderer.render(frameOf(width, height, cssWidth, cssHeight, 0), layers)
            const image = snapshot(canvas)
            const centroid = colorCentroid(image, [0, 255, 0])
            return {
              canvas: [canvas.width, canvas.height],
              centroid,
              normalized: centroid.count ? [centroid.x / width, centroid.y / height] : null,
              widthRatio: centroid.count ? (centroid.maxX - centroid.minX + 1) / width : 0,
              heightRatio: centroid.count ? (centroid.maxY - centroid.minY + 1) / height : 0
            }
          })
        }

        entry.downsample = await withRenderer(backend, 200, 100, 0, async (renderer, canvas) => {
          const full = [makeLayer({id: 'full', kind: 'rect', layer: {color: '#ff0000'}})]
          renderer.render(frameOf(200, 100, 200, 100, 0), full)
          const before = snapshot(canvas)
          renderer.resize({width: 150, height: 75, qualityLevel: 1})
          const resized = [canvas.width, canvas.height]
          renderer.render(frameOf(150, 75, 200, 100, 1), full)
          const after = snapshot(canvas)
          const band = [makeLayer({id: 'band', kind: 'rect', layer: {x: 90, y: 0, width: 10, height: 100, color: '#0000ff'}})]
          renderer.render(frameOf(150, 75, 200, 100, 1), band)
          const bandImage = snapshot(canvas)
          return {
            beforeCoverage: coverage(before, (r, g, b, a) => a > 200 && r > 180),
            resized,
            afterCorners: [pixelAt(after, 0, 0), pixelAt(after, 149, 0), pixelAt(after, 0, 74), pixelAt(after, 149, 74)],
            bandRight: pixelAt(bandImage, 140, 37),
            bandLeft: pixelAt(bandImage, 20, 37)
          }
        })

        entry.color = await withRenderer(backend, 120, 80, 0, async (renderer, canvas) => {
          const layers = [makeLayer({id: 'color', kind: 'rect', layer: {color: '#336699'}})]
          renderer.render(frameOf(120, 80, 120, 80, 0), layers)
          return pixelAt(snapshot(canvas), 60, 40)
        })

        entry.negative = await withRenderer(backend, 100, 60, 0, async (renderer, canvas) => {
          const layers = [makeLayer({id: 'hidden', kind: 'rect', layer: {opacity: 0, color: '#ff0000'}})]
          renderer.render(frameOf(100, 60, 100, 60, 0), layers)
          const image = snapshot(canvas)
          renderer.dispose()
          let threw = false
          try {
            renderer.resize({width: 20, height: 10, qualityLevel: 0})
            renderer.render(frameOf(100, 60, 100, 60, 0), layers)
          } catch {
            threw = true
          }
          return {hiddenPixel: pixelAt(image, 50, 30), disposedThrew: threw, canvas: [canvas.width, canvas.height]}
        })

        output[backend] = entry
      }
      return output
    })

    assert.deepEqual(pageErrors, [])
    for (const backend of ['canvas2d', 'pixi', 'three']) {
      const entry = results[backend]
      assert.deepEqual(entry.full.canvas, [160, 90], `${backend} initial canvas size`)
      assert.ok(entry.full.coverage > 0.99, `${backend} full rect covers the whole canvas`)
      assert.ok(entry.full.redMatches, `${backend} full rect is red at the origin`)
      for (const corner of entry.full.corners) assert.ok(corner[3] > 200 && corner[0] > 180, `${backend} full rect corner ${corner}`)
      assert.ok(entry.full.center[3] > 200 && entry.full.center[0] > 180, `${backend} full rect center`)

      assert.ok(matches(entry.edges.left, [0, 255, 0]), `${backend} left band ${entry.edges.left}`)
      assert.ok(matches(entry.edges.right, [0, 0, 255]), `${backend} right band ${entry.edges.right}`)
      assert.ok(matches(entry.edges.top, [255, 255, 0]), `${backend} top band ${entry.edges.top}`)
      assert.ok(matches(entry.edges.bottom, [0, 255, 255]), `${backend} bottom band ${entry.edges.bottom}`)
      assert.ok(matches(entry.edges.topLeft, [0, 255, 0]), `${backend} top-left corner ${entry.edges.topLeft}`)
      assert.ok(matches(entry.edges.bottomRight, [0, 0, 255]), `${backend} bottom-right corner ${entry.edges.bottomRight}`)
      assert.ok(transparent(entry.edges.center), `${backend} edge bands leave the center empty ${entry.edges.center}`)

      assert.ok(matches(entry.path.top, [0, 255, 255]), `${backend} path top edge ${entry.path.top}`)
      assert.ok(matches(entry.path.right, [0, 255, 255]), `${backend} path right edge ${entry.path.right}`)
      assert.ok(matches(entry.path.bottom, [0, 255, 255]), `${backend} path bottom edge ${entry.path.bottom}`)
      assert.ok(matches(entry.path.left, [0, 255, 255]), `${backend} path left edge ${entry.path.left}`)
      assert.ok(transparent(entry.path.center), `${backend} path interior stays empty ${entry.path.center}`)

      assert.ok(matches(entry.features.barLeft, [0, 0, 255]), `${backend} left bars ${entry.features.barLeft}`)
      assert.ok(matches(entry.features.barRight, [0, 0, 255]), `${backend} right bars ${entry.features.barRight}`)
      assert.ok(transparent(entry.features.barCenter), `${backend} area above bars stays empty`)
      assert.ok(matches(entry.features.particleLeft, [255, 0, 255]), `${backend} left particle ${entry.features.particleLeft}`)
      assert.ok(matches(entry.features.particleRight, [255, 0, 255]), `${backend} right particle ${entry.features.particleRight}`)

      for (const dpr of [1, 2]) {
        const transform = entry[`transformDpr${dpr}`]
        assert.deepEqual(transform.canvas, [200 * dpr, 100 * dpr], `${backend} DPR ${dpr} canvas size`)
        assert.ok(transform.normalized, `${backend} DPR ${dpr} transformed layer is visible`)
        assert.ok(Math.abs(transform.normalized[0] - 0.6) < 0.02, `${backend} DPR ${dpr} translated center x ${transform.normalized}`)
        assert.ok(Math.abs(transform.normalized[1] - 0.4) < 0.02, `${backend} DPR ${dpr} translated center y ${transform.normalized}`)
        const rotatedWidthPx = (0.3 * 200 * dpr * 0.5 + 0.3 * 100 * dpr * 0.5) / Math.SQRT2
        assert.ok(Math.abs(transform.widthRatio - rotatedWidthPx / (200 * dpr)) < 0.02, `${backend} DPR ${dpr} rotated width ${transform.widthRatio}`)
        assert.ok(Math.abs(transform.heightRatio - rotatedWidthPx / (100 * dpr)) < 0.02, `${backend} DPR ${dpr} rotated height ${transform.heightRatio}`)
      }

      assert.ok(entry.downsample.beforeCoverage > 0.99, `${backend} coverage before downsampling`)
      assert.deepEqual(entry.downsample.resized, [150, 75], `${backend} downsampled backing size`)
      for (const corner of entry.downsample.afterCorners) assert.ok(corner[3] > 200 && corner[0] > 180, `${backend} downsampled corner ${corner}`)
      assert.ok(matches(entry.downsample.bandRight, [0, 0, 255]), `${backend} downsampled right band ${entry.downsample.bandRight}`)
      assert.ok(transparent(entry.downsample.bandLeft), `${backend} downsampled left area stays empty ${entry.downsample.bandLeft}`)

      assert.ok(Math.abs(entry.color[0] - 51) <= 20 && Math.abs(entry.color[1] - 102) <= 20 && Math.abs(entry.color[2] - 153) <= 20, `${backend} sRGB color ${entry.color}`)

      assert.ok(transparent(entry.negative.hiddenPixel), `${backend} hidden layer stays transparent`)
      assert.equal(entry.negative.disposedThrew, false, `${backend} render and resize after dispose are no-ops`)
    }
    for (const [label, index] of [
      ['x', 0],
      ['y', 1]
    ]) {
      const values = ['canvas2d', 'pixi', 'three'].map(backend => results[backend].transformDpr2.normalized[index])
      assert.ok(Math.max(...values) - Math.min(...values) < 0.01, `cross-backend transformed ${label} centers match: ${JSON.stringify(values)}`)
    }
  } finally {
    await browser.close()
    await new Promise(resolve => server.close(resolve))
    await rm(dir, {recursive: true, force: true})
  }
})
