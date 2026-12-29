import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {test} from 'node:test'
import {build} from 'esbuild'
import {chromium} from 'playwright'
import {findChromium} from './helpers/chromium.mjs'

const browserPath = findChromium()

test('long playlists mount a bounded queue window, locate playback and restore the scroll position', {skip: browserPath ? false : 'Chromium unavailable'}, async t => {
  const entry = await readFile('src/main.tsx', 'utf8')
  const styles = [...entry.matchAll(/^import ['"](.+?\.css)['"]/gm)].map(([, file]) => `import '${file}'`).join('\n')
  const {outputFiles} = await build({
    stdin: {
      resolveDir: resolve('src'),
      loader: 'tsx',
      contents: `
        ${styles}
        import {createRoot} from 'react-dom/client'
        import {useState} from 'react'
        import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
        import {QueueList} from './features/player/QueueList'
        import {usePlayerStore} from './features/player/playerStore'

        const queue = Array.from({length: 1000}, (_, i) => {
          const id = 'local:music:12345678-0000-0000-0000-' + String(i).padStart(12, '0')
          return {id, title:'歌曲 '+i, artist:'歌手', durationSeconds:180, source:{provider:'local', bvid:id, cid:1, page:1}}
        })
        usePlayerStore.setState({
          queue, current:queue[800], queueSource:{kind:'playlist',title:'测试歌单'}, status:'paused',
          moveInQueue: (id, direction) => { document.title = id + ':' + direction },
          reorderQueueRows: ([from], [to], side) => { document.title = [from, to, side].join(':') }
        })
        function Panel() {
          const [open, setOpen] = useState(true)
          const [sorting, setSorting] = useState(false)
          return <>
            <button onClick={()=>setOpen(!open)}>切换队列</button>
            <button onClick={()=>setSorting(!sorting)}>排序</button>
            <main className="queue-drawer queue-sheet" style={{height:520, transform:'none'}}>
              <div/><div/><QueueList open={open} visible={open} sorting={sorting} locateHost={document.querySelector('header')} />
            </main>
          </>
        }
        createRoot(document.querySelector('#root')).render(<QueryClientProvider client={new QueryClient()}><Panel /></QueryClientProvider>)`
    },
    bundle: true,
    write: false,
    jsx: 'automatic',
    outfile: 'queue.js',
    define: {'import.meta.env': JSON.stringify({VITE_BILIMUSIC_EDITION: 'standard', VITE_BILIMUSIC_PLATFORM: 'android'}), 'process.env.NODE_ENV': '"production"'},
    loader: {'.svg': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl'},
    plugins: [
      {
        name: 'standard-ui',
        setup(builder) {
          builder.onResolve({filter: /^\.\/uiAdapter$/}, () => ({path: resolve('src/shared/uiStandard.ts')}))
        }
      }
    ]
  })
  const browser = await chromium.launch({executablePath: browserPath})
  t.after(() => browser.close())
  const page = await browser.newPage({viewport: {width: 390, height: 844}, reducedMotion: 'reduce'})
  page.setDefaultTimeout(5000)
  await page.route('http://localhost/', route => route.fulfill({contentType: 'text/html', body: '<!doctype html><html data-layout="mobile" data-platform="android"><body><header></header><div id="root"></div></body></html>'}))
  await page.goto('http://localhost/')
  for (const file of outputFiles) if (file.path.endsWith('.css')) await page.addStyleTag({content: file.text})
  for (const file of outputFiles) if (file.path.endsWith('.js')) await page.addScriptTag({content: file.text})
  const list = page.locator('.queue-list')
  const current = page.getByRole('button', {name: '播放 歌曲 800', exact: true})
  const toggle = page.getByText('切换队列')
  const sort = page.getByText('排序', {exact: true})
  const visibleCurrent = () =>
    page.waitForFunction(() => {
      const view = document.querySelector('.queue-list')?.getBoundingClientRect()
      const row = document.querySelector('[data-current-row]')?.getBoundingClientRect()
      return view && row && row.top >= view.top && row.bottom <= view.bottom
    })
  await visibleCurrent()
  assert.equal(await current.getAttribute('aria-current'), 'true')
  const count = await list.locator('.queue-entry').count()
  assert.ok(count < 60, `Mounted ${count} rows for a 520px viewport`)
  await list.evaluate(el => {
    el.scrollTop = 12000
  })
  await current.waitFor({state: 'detached'})
  const offset = await list.evaluate(el => el.scrollTop)
  await toggle.click()
  await list.waitFor({state: 'detached'})
  await toggle.click()
  await page.waitForFunction(y => Math.abs((document.querySelector('.queue-list')?.scrollTop ?? 0) - y) < 60, offset)
  await page.getByRole('button', {name: '定位当前播放'}).click()
  await visibleCurrent()
  await sort.click()
  const handle = page.getByRole('button', {name: '调整 歌曲 800 的顺序'})
  await handle.press('ArrowDown')
  assert.match(await page.title(), /0800:1$/)
  await visibleCurrent()
  await handle.blur()
  const drag = await handle.boundingBox()
  const view = await list.boundingBox()
  assert.ok(drag && view)
  await page.mouse.move(drag.x + drag.width / 2, drag.y + drag.height / 2)
  await page.mouse.down()
  await page.mouse.move(view.x + 30, view.y + view.height / 2)
  await list.evaluate(el => {
    el.scrollTop = el.scrollHeight
  })
  await page.getByRole('button', {name: '调整 歌曲 999 的顺序'}).waitFor()
  assert.ok(await handle.isVisible())
  await page.mouse.move(view.x + 30, view.y + view.height - 3)
  await page.mouse.up()
  assert.match(await page.title(), /0800:.*0999:after$/)
  await sort.click()
  await page.getByRole('button', {name: '定位当前播放'}).click()
  await visibleCurrent()
})
