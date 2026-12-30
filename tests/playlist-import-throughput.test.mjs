import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'

const compiled = await build({
  entryPoints: ['src/services/playlistImport.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [
    {
      name: 'virtual-import-network',
      setup(b) {
        b.onResolve({filter: /desktopApi$|accountScope$|^@tauri-apps\/api\/core$|^@tauri-apps\/api\/event$/}, a => ({path: a.path, namespace: 'fixture'}))
        b.onLoad({filter: /.*/, namespace: 'fixture'}, ({path}) => {
          if (path.endsWith('desktopApi')) {
            return {
              loader: 'js',
              contents: `
                export const inDesktopShell = true;
                export const commandErrorMessage = e => String(e);
                export const listPlaylistTracks = async () => [];
                export const loadRecognitionUploaderAffinities = async () => new Map();
                export const searchBilibili = keyword => globalThis.throughputFixture.search(keyword);
                export const getVideoParts = bvid => globalThis.throughputFixture.detail(bvid);
              `
            }
          }
          if (path.endsWith('accountScope')) return {loader: 'js', contents: 'export const accountEpoch = () => 0'}
          if (path === '@tauri-apps/api/event') return {loader: 'js', contents: 'export const listen = async () => () => {}'}
          return {loader: 'js', contents: 'export const invoke = async () => null'}
        })
      }
    }
  ]
})

const api = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`)
const flush = () => new Promise(setImmediate)

test('interactive candidate search remains paced across sequential queries', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 1_000_000})
  globalThis.window = new EventTarget()
  const f = (globalThis.throughputFixture = {searches: [], details: 0})
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const hit = i => ({bvid: `BV1GJ411x7h${i}`, title: `Artist - Song ${i}`, durationSeconds: 269, playCount: 100000, uploaderName: 'UP', description: ''})
  f.search = async keyword => {
    const i = Number(keyword.match(/Song (\d)/)?.[1] ?? 0)
    f.searches.push(Date.now())
    await sleep(100)
    return {items: [hit(i)]}
  }
  f.detail = async bvid => {
    f.details++
    await sleep(100)
    const i = Number(bvid.at(-1))
    return {...hit(i), aid: 1, coverUrl: '', uploaderId: 1, parts: [{cid: 100 + i, page: 1, title: `Song ${i}`, durationSeconds: 269, coverUrl: ''}]}
  }
  try {
    let done = false
    const controller = new AbortController()
    const run = Promise.all(Array.from({length: 3}, (_, i) => api.findImportCandidates({sourceId: String(i), title: `Song ${i}`, artists: ['Artist'], durationSeconds: 269}, controller.signal))).finally(() => {
      done = true
    })
    for (let i = 0; i < 600 && !done; i++) {
      await flush()
      if (!done) t.mock.timers.tick(100)
    }
    assert.equal(done, true)
    const results = await run
    assert.equal(results.length, 3)
    assert.equal(f.searches.length, 3)
    assert.ok(
      f.searches.slice(1).every((time, i) => time - f.searches[i] >= 3000),
      'interactive search queries must preserve search request pacing'
    )
  } finally {
    t.mock.timers.reset()
  }
})
