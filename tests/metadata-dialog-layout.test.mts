import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {resolve} from 'node:path'
import {build} from 'esbuild'
import {chromium} from 'playwright'
import {findChromium} from './helpers/chromium.mjs'

const browserPath = findChromium()

async function editorBundle() {
  // Preserve the desktop entry's CSS order, including viewport and player layout rules.
  const entry = await readFile('src/main.tsx', 'utf8')
  const styles = [...entry.matchAll(/^import ['"](.+?\.css)['"]/gm)].map(([, file]) => `import '${file}'`).join('\n')
  const {outputFiles} = await build({
    stdin: {
      resolveDir: resolve('src'),
      loader: 'tsx',
      contents: `
        ${styles}
        import {createRoot} from 'react-dom/client'
        import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
        import {MetadataDialog} from './features/library/MetadataDialog'
        import {ViewportProvider} from './shared/ViewportProvider'

        const track = {id:'track', title:'原曲', artist:'歌手', titleOverridden:true, source:{provider:'bilibili',cid:42,page:1}}
        createRoot(document.querySelector('#root')).render(
          <ViewportProvider><QueryClientProvider client={new QueryClient()}>
            <div className="app-shell desktop-lyrics-present">
              <div className="desktop-lyrics-surface lyrics-immersive" data-panel-open="">
                <div className="visual-layout-surface desktop-player-layout builtin-page-layout">
                  <footer className="player-dock"><span/><div className="dock-center"><button className="play-toggle">Ⅱ</button></div></footer>
                </div>
                <section className="lyrics-view lyrics-host-layer" data-panel-open="" data-metadata-open="" style={{contain:'none',display:'block',background:'transparent',pointerEvents:'none'}}>
                  <MetadataDialog track={track} onClose={()=>{}} onSaved={saved=>document.title=saved.title}/>
                </section>
              </div>
            </div>
          </QueryClientProvider></ViewportProvider>
        )`
    },
    write: false,
    bundle: true,
    jsx: 'automatic',
    outfile: 'editor.js',
    define: {'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"'},
    loader: {'.svg': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl'},
    plugins: [
      {
        name: 'metadata-catalog',
        setup(builder) {
          builder.onResolve({filter: /services\/desktopApi$/}, args => (args.importer.endsWith('MetadataDialog.tsx') ? {path: 'catalog', namespace: 'fixture'} : undefined))
          builder.onLoad({filter: /.*/, namespace: 'fixture'}, () => ({
            contents: `
          export const commandErrorMessage=String, getVideoParts=async()=>{}, updateStoredMetadata=async(id,fields)=>fields
          export const searchMetadataCatalog=async()=>Array.from({length:40},(_,i)=>({trackId:String(i), trackName:'候选 '+(i+1), artistName:'歌手', source:'测试目录'}))
        `
          }))
        }
      }
    ]
  })
  const css = outputFiles.find(file => file.path.endsWith('.css'))
  const js = outputFiles.find(file => file.path.endsWith('.js'))
  assert.ok(css && js)
  return {css: css.text, js: js.text}
}

test('desktop lyrics editor keeps the save footer above the player dock after manual matching', {skip: browserPath ? false : 'Chromium unavailable'}, async t => {
  const files = await editorBundle()
  const browser = await chromium.launch({executablePath: browserPath})
  t.after(() => browser.close())
  for (const [width, height, theme, scale] of [
    [1080, 640, 'light', 1],
    [840, 480, 'dark', 1.25]
  ] as const) {
    const page = await browser.newPage({viewport: {width, height}, reducedMotion: 'reduce'})
    page.setDefaultTimeout(5000)
    await page.setContent(`<!doctype html><html data-layout="desktop" data-platform="desktop" data-theme="${theme}" style="--text-scale:${scale}"><body><div id="root"></div></body></html>`)
    await page.addStyleTag({content: files.css})
    // Headless macOS overlay scrollbars fade asynchronously after scrolling the
    // match list and can contaminate the subpixel top edge of footer screenshots
    // at 1.25x scale. Hide inner scrollbar chrome before any scroll occurs
    // without changing layout.
    await page.addStyleTag({
      content: '.metadata-editor-content, .metadata-match-results { scrollbar-width: none; } .metadata-editor-content::-webkit-scrollbar, .metadata-match-results::-webkit-scrollbar { display: none; }'
    })
    await page.addScriptTag({content: files.js})
    await page.getByRole('button', {name: '匹配歌曲信息'}).click()
    await page.locator('.metadata-match-result').last().click()
    const dialogOverflowY = await page.locator('.metadata-dialog').evaluate(el => getComputedStyle(el).overflowY)
    assert.equal(dialogOverflowY, 'hidden', 'Metadata dialog must keep overflow-y: hidden so only its inner content scrolls')
    const footer = page.locator('.metadata-dialog > footer')
    const save = footer.getByRole('button', {name: '保存修改'})
    const bounds = await save.boundingBox()
    assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= height, 'Save must be visible without scrolling the dialog')
    const footerBox = await footer.boundingBox()
    assert.ok(footerBox && footerBox.width > 48, 'Metadata footer must have measurable bounds')
    // Inset horizontally past the dialog's 22px bottom corner radius so the
    // screenshot compares the opaque footer surface and buttons without sampling
    // translucent backdrop pixels outside the rounded corners.
    const footerClip = {x: footerBox.x + 24, y: footerBox.y, width: footerBox.width - 48, height: footerBox.height}
    // An inert dock still paints over the editor even when Playwright can click through it.
    const withDock = await page.screenshot({clip: footerClip, animations: 'disabled'})
    const dock = page.locator('.player-dock')
    await dock.evaluate(el => {
      el.style.visibility = 'hidden'
    })
    const withoutDock = await page.screenshot({clip: footerClip, animations: 'disabled'})
    await dock.evaluate(el => {
      el.style.visibility = ''
    })
    assert.ok(withDock.equals(withoutDock), 'The player dock obscures the metadata footer')
    await save.click()
    await page.waitForFunction(() => document.title === '候选 40')
    await page.close()
  }
})
