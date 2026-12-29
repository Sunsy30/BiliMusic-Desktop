import {chromium} from 'playwright'
import {join, basename, extname} from 'node:path'
import {readFile} from 'node:fs/promises'
const [root, output] = process.argv.slice(2)
const contentTypes = new Map(
  Object.entries({
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.html': 'text/html; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
    '.json': 'application/json'
  })
)
const browser = await chromium.launch()
try {
  for (const [role, width, height] of [
    ['tray', 280, 150],
    ['lyrics-unlock', 64, 28],
    ['lyrics', 720, 176],
    ['plugin-lyrics', 720, 176],
    ['themed-tray', 280, 150],
    ['recovery', 780, 620],
    ['main', 960, 680],
    ['large', 1280, 720]
  ]) {
    if ((role === 'large') !== root.includes('large')) continue
    const page = await browser.newPage({viewport: {width, height}, deviceScaleFactor: 2})
    const files = new Map(),
      errors = []
    page.on('pageerror', e => errors.push(e.message.slice(0, 120)))
    await page.route('**/*', async route => {
      const u = new URL(route.request().url())
      if (u.origin !== 'http://localhost') return route.abort()
      const path = u.pathname === '/' ? 'index.html' : u.pathname.slice(1)
      const file = join(root, path)
      const body = await readFile(file).catch(() => null)
      if (!body) return route.abort()
      if (file.endsWith('.js')) files.set(basename(file), body.length)
      return route.fulfill({body, contentType: contentTypes.get(extname(file)) ?? 'application/octet-stream'})
    })
    if (role === 'themed-tray') {
      const sample = JSON.parse(await readFile('tests/fixtures/icon-themes.json', 'utf8')).valid[1]
      await page.addInitScript(theme => {
        window.__BM_DOCUMENT__ = 'fixture'
        window.__TAURI_INTERNALS__ = {
          transformCallback: () => 1,
          invoke: async name => {
            if (name === 'extension_current_icon_theme') return theme
            if (name === 'tray_player_snapshot') return {id: 'local', title: '合成测试音频', artist: '本地测试', duration: 160, position: 53, capturedAt: Date.now()}
            return 1
          }
        }
      }, sample)
    }
    const windowRole = role === 'themed-tray' ? 'tray' : role
    const query = role === 'recovery' ? 'recovery=1' : 'window=' + windowRole
    await page.goto('http://localhost/?' + query)
    await page.waitForLoadState('networkidle')
    if (role === 'themed-tray') await page.locator('.tray-player-toggle:not(:disabled) [data-icon-slot="play"]').waitFor({timeout: 3000})
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => {
        document.documentElement.dataset.theme = value
      }, theme)
      await page.screenshot({path: join(output, role + '-' + theme + '.png'), animations: 'disabled'})
    }
    console.log(JSON.stringify({role, engine: browser.version(), bytes: [...files.values()].reduce((a, b) => a + b, 0), files: Object.fromEntries(files), errors}))
    await page.close()
  }
} finally {
  await browser.close()
}
