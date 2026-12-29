import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {test} from 'node:test'
import {build} from 'esbuild'
import {chromium} from 'playwright'
import {findChromium} from './helpers/chromium.mjs'

const browserPath = findChromium()

test('large-screen local music search leaves room for text beside the close button and result count', {skip: browserPath ? false : 'Chromium unavailable'}, async t => {
  // Use the car entry's styles: the standard edition loads additional toolbar rules.
  const entry = await readFile('src/large-screen/main.tsx', 'utf8')
  const styles = [...entry.matchAll(/^import ['"](.+?\.css)['"]/gm)].map(([, file]) => `import '${file}'`).join('\n')
  const {outputFiles} = await build({
    stdin: {
      resolveDir: resolve('src/large-screen'),
      loader: 'tsx',
      contents: `
        ${styles}
        import {createRoot} from 'react-dom/client'
        import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
        import {LocalMusicView} from '../features/library/LocalMusicView'

        const tracks = ['清晨的电车', '雨后街景'].map((title, i) => {
          const id = 'local:music:12345678-0000-0000-0000-' + String(i).padStart(12, '0')
          return {id, bvid:id, title, artist:'歌手', cid:1, page:1, durationSeconds:180, liked:false}
        })
        window.__TAURI_INTERNALS__ = {invoke: async command => {
          if (command === 'account_session') return 'session'
          if (command === 'local_music_summary') return {total:tracks.length, playlists:[]}
          if (command === 'local_music_tracks') return tracks
        }}
        createRoot(document.querySelector('main')).render(
          <QueryClientProvider client={new QueryClient()}><LocalMusicView large /></QueryClientProvider>
        )`
    },
    write: false,
    bundle: true,
    jsx: 'automatic',
    outfile: 'local-music.js',
    define: {'import.meta.env': '{"VITE_BILIMUSIC_EDITION":"large-screen"}', 'process.env.NODE_ENV': '"production"'},
    loader: {'.svg': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl'}
  })
  const css = outputFiles.find(file => file.path.endsWith('.css'))
  const js = outputFiles.find(file => file.path.endsWith('.js'))
  assert.ok(css && js)
  const browser = await chromium.launch({executablePath: browserPath})
  t.after(() => browser.close())
  const page = await browser.newPage({viewport: {width: 800, height: 480}, reducedMotion: 'reduce'})
  page.setDefaultTimeout(5000)
  await page.route('http://localhost/', route => route.fulfill({contentType: 'text/html', body: '<!doctype html><html data-layout="large" data-platform="android"><body><div class="large-shell"><nav></nav><main class="large-main"></main></div></body></html>'}))
  await page.goto('http://localhost/')
  await page.addStyleTag({content: css.text})
  await page.addScriptTag({content: js.text})
  await page.getByText('雨后街景').waitFor()
  await page.getByRole('button', {name: '搜索本地音乐'}).click()
  const input = page.getByRole('searchbox', {name: '搜索本地音乐'})
  const close = page.getByRole('button', {name: '关闭列表搜索'})
  await input.waitFor({state: 'attached'})
  await page.keyboard.insertText('清晨')
  await page.getByText('1 个结果').waitFor()
  assert.equal(await input.inputValue(), '清晨')
  assert.equal(await page.getByText('雨后街景').count(), 0)
  for (const [width, height] of [
    [800, 480],
    [1280, 720]
  ]) {
    await page.setViewportSize({width, height})
    const text = await input.boundingBox()
    const button = await close.boundingBox()
    assert.ok(text && text.width >= 80, `Search input collapsed at ${width}px (width: ${text?.width})`)
    assert.ok(button && text.x + text.width <= button.x, 'Close button overlaps search text')
  }
  await close.click()
  await page.getByText('雨后街景').waitFor()
})
