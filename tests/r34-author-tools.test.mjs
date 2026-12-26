import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtemp, readFile, rm, symlink, writeFile, mkdir} from 'node:fs/promises'
import {request as httpRequest} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {defineEffect, defineLayout, definePreset, defineWidget, VISUAL} from '@bilimusic/plugin-sdk/visual'
import {analyzeVisualBudget, convertCurve, cubicBezier, evaluateCurveKeys, previewScenario} from '@bilimusic/plugin-sdk/authoring'

const root = fileURLToPath(new URL('..', import.meta.url))
const cli = join(root, 'packages/plugin-tools/dist/cli.mjs')
const engineModule = () => import('../packages/plugin-tools/dist/preview-engine.mjs')
const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8', ...options})
const json = value => `${JSON.stringify(value, null, 2)}\n`

test('SDK visual and authoring subpaths are exported with declarations and identity helpers', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'packages/plugin-sdk/package.json'), 'utf8'))
  assert.deepEqual(pkg.exports['./visual'], {types: './visual.d.mts', default: './visual.mjs'})
  assert.deepEqual(pkg.exports['./authoring'], {types: './authoring.d.mts', default: './authoring.mjs'})
  for (const file of ['visual.mjs', 'visual.d.mts', 'authoring.mjs', 'authoring.d.mts', 'dist/visual.d.mts', 'dist/authoring.d.mts']) {
    const bytes = await readFile(join(root, 'packages/plugin-sdk', file))
    assert.ok(bytes.length > 0, file)
  }
  const effect = defineEffect({schema: 1, match: {role: 'text.line'}, driver: 'lyrics.line', tracks: []})
  assert.equal(effect.schema, 1)
  assert.equal(defineLayout({schema: 1, surface: 'player', root: {type: 'column'}}).surface, 'player')
  assert.equal(defineWidget({schema: 1, accessibleName: 'W', root: {type: 'column'}}).accessibleName, 'W')
  assert.equal(definePreset({schema: 1}).schema, 1)
  assert.equal(VISUAL.schema, 1)
})

test('curve conversion reuses host easing math, keeps keyframe budgets and explains lossy output', async () => {
  const host = await engineModule()
  for (const [name, x1, y1, x2, y2] of [
    ['ease', 0.25, 0.1, 0.25, 1],
    ['cubic-out', 0.22, 1, 0.36, 1],
    ['cubic-in-out', 0.65, 0, 0.35, 1],
    ['back-out', 0.34, 1.56, 0.64, 1]
  ]) {
    if (name === 'back-out') continue
    const converted = convertCurve({type: 'cubic-bezier', x1, y1, x2, y2}, {property: 'opacity'})
    assert.equal(converted.report.lossy, false)
    assert.equal(converted.track.easing, name)
    assert.deepEqual(converted.track.keys, [
      [0, 0],
      [1, 1]
    ])
    for (const progress of [0, 0.25, 0.5, 0.75, 1]) {
      assert.ok(Math.abs(cubicBezier(x1, y1, x2, y2, progress) - host.easingValue(name, progress)) < 1e-9, `${name}@${progress}`)
    }
  }
  const custom = convertCurve({type: 'cubic-bezier', x1: 0.1, y1: 0.7, x2: 0.2, y2: 1}, {property: 'opacity', maxKeyframes: 8})
  assert.equal(custom.report.lossy, true)
  assert.ok(custom.track.keys.length <= 8)
  assert.match(custom.report.warnings.join('\n'), /关键帧/)
  assert.equal(custom.track.easing, 'linear')
  for (let index = 1; index < custom.track.keys.length; index++) assert.ok(custom.track.keys[index][0] >= custom.track.keys[index - 1][0])
  const spring = convertCurve({type: 'spring', stiffness: 170, damping: 26, mass: 1}, {property: 'opacity', maxKeyframes: 64, tolerance: 0.01})
  assert.equal(spring.report.lossy, true)
  assert.ok(spring.track.keys.length <= 64)
  assert.ok(spring.report.maxError <= 0.01)
  assert.ok(spring.track.keys.every(([, value]) => value >= 0 && value <= 1))
  assert.equal(spring.track.keys[0][0], 0)
  assert.equal(spring.track.keys.at(-1)[0], 1)
  const clamped = convertCurve({type: 'spring', stiffness: 400, damping: 8, mass: 1}, {property: 'opacity', maxKeyframes: 24})
  assert.match(clamped.report.warnings.join('\n'), /裁剪/)
  const points = convertCurve({type: 'points', keys: Array.from({length: 20}, (_, index) => [index / 19, 0.5])}, {maxKeyframes: 6})
  assert.equal(points.report.lossy, true)
  assert.ok(points.track.keys.length <= 6)
  assert.throws(() => convertCurve({type: 'cubic-bezier', x1: 1.2, y1: 0, x2: 0, y2: 1}), /between 0 and 1/)
  assert.throws(() => convertCurve('not-an-easing'), /Unknown visual easing/)
  assert.throws(() => convertCurve({type: 'spring'}, {property: 'color'}), /numeric property/)
  assert.throws(
    () =>
      convertCurve({
        type: 'points',
        keys: [
          [0.5, 0],
          [0.2, 1]
        ]
      }),
    /must not decrease/
  )
  const clip = run(['curve', '--cubic-bezier', '0.22,1,0.36,1', '--property', 'opacity'])
  assert.equal(clip.status, 0, clip.stderr)
  assert.equal(JSON.parse(clip.stdout).track.easing, 'cubic-out')
  const bad = run(['curve', '--cubic-bezier', '1,2,3,4'])
  assert.notEqual(bad.status, 0)
})

test('visual and package budgets report headroom and near-limit warnings without changing the validator', () => {
  const keys = Array.from({length: 104}, (_, index) => [index / 103, 0.5])
  const effect = {schema: 1, match: {role: 'text.line'}, driver: 'lyrics.line', tracks: [{target: 'text.line', property: 'opacity', keys}]}
  const report = analyzeVisualBudget(effect, 'effects')
  assert.equal(report.metrics.keyframes.used, 104)
  assert.equal(report.metrics.keyframes.limit, VISUAL.limits.keyframes)
  assert.ok(report.hints.some(item => item.code === 'visual.keyframes' && item.severity === 'warning'))
  const over = analyzeVisualBudget(
    {
      schema: 1,
      match: {role: 'text.line'},
      driver: 'lyrics.line',
      tracks: Array.from({length: 65}, () => ({
        target: 'text.line',
        property: 'opacity',
        keys: [
          [0, 0],
          [1, 1]
        ]
      }))
    },
    'effects'
  )
  assert.ok(over.hints.some(item => item.code === 'visual.tracks' && item.severity === 'error'))
  const layout = analyzeVisualBudget({schema: 1, surface: 'player', root: {type: 'column', children: [{type: 'row', children: []}]}}, 'layouts')
  assert.equal(layout.metrics.layoutNodes.used, 2)
  assert.equal(layout.metrics.depth.used, 2)
  assert.equal(analyzeVisualBudget({schema: 1, bindings: {'a.b': 'x.y/effects/z'}}, 'presets').metrics.presetEntries.used, 1)
})

test('atlas conversion produces host-valid vector paths and explicit raster budget warnings', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'r34-atlas-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 32">
    <symbol id="star" viewBox="0 0 32 32"><path d="M16 2 L20 12 L31 12 L22 19 L25 30 L16 23 L7 30 L10 19 L1 12 L12 12 Z"/></symbol>
    <symbol id="ring" viewBox="0 0 32 32"><circle cx="16" cy="16" r="10"/><linearGradient id="g"/><text x="0" y="8">skipped</text></symbol>
  </svg>`
  const svgPath = join(directory, 'atlas.svg')
  await writeFile(svgPath, svg)
  const result = run(['atlas', svgPath])
  assert.equal(result.status, 0, result.stderr)
  const atlas = JSON.parse(result.stdout)
  assert.equal(atlas.format, 'atlas-v1')
  assert.equal(atlas.kind, 'vector')
  assert.equal(atlas.lossless, false)
  assert.deepEqual(
    atlas.frames.map(frame => frame.id),
    ['star', 'ring']
  )
  assert.ok(atlas.paths.every(path => /^[a-z][a-z0-9_-]{0,63}$/.test(path.id)))
  assert.ok(atlas.paths.every(path => path.kind === 'polyline' && path.points.length >= 2 && path.points.length <= VISUAL.limits.pathPoints))
  assert.equal(
    evaluateCurveKeys(
      [
        [0, 0],
        [1, 1]
      ],
      0.25
    ),
    0.25
  )
  assert.ok(atlas.warnings.some(message => /linearGradient|不支持/.test(message)))
  const effect = {
    schema: 1,
    match: {role: 'background'},
    driver: 'task.progress',
    capabilities: ['visual.paths', 'visual.keyframes'],
    platforms: ['macos'],
    paths: atlas.paths,
    tracks: [
      {
        target: `path.${atlas.paths[0].id}`,
        property: 'opacity',
        keys: [
          [0, 0.4],
          [1, 1]
        ]
      }
    ]
  }
  const manifest = {
    format: 'bmplugin/1',
    id: 'r34-author.atlas',
    version: '1.0.0',
    hostApiVersion: 2,
    minAppVersion: '0.6.0',
    platforms: ['macos'],
    entry: null,
    permissions: [],
    contributes: {effects: [{id: 'reveal', title: '图集轨迹', entry: 'effects/reveal.json'}]}
  }
  const project = join(directory, 'atlas-plugin')
  await mkdir(join(project, 'effects'), {recursive: true})
  await writeFile(join(project, 'manifest.json'), json(manifest))
  await writeFile(join(project, 'effects/reveal.json'), json(effect))
  const built = run(['build', project, '--output', join(directory, 'atlas.bmplugin')])
  assert.equal(built.status, 0, built.stderr)
  const budget = run(['budget', project, '--json'])
  assert.equal(budget.status, 0, budget.stderr)
  const budgetReport = JSON.parse(budget.stdout)
  assert.ok(budgetReport.metrics.files.used >= 2)
  assert.ok(Array.isArray(budgetReport.hints))

  const png = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png)
  png.writeUInt32BE(13, 8)
  png.write('IHDR', 12, 'ascii')
  png.writeUInt32BE(4096, 16)
  png.writeUInt32BE(4096, 20)
  const imagePath = join(directory, 'sheet.png')
  await writeFile(imagePath, png)
  const rasterPath = join(directory, 'sheet.json')
  await writeFile(rasterPath, json({meta: {image: 'sheet.png', size: {w: 4096, h: 4096}}, frames: {'star.png': {frame: {x: 0, y: 0, w: 16, h: 16}}}}))
  const rasterResult = run(['atlas', rasterPath, '--output', join(directory, 'raster-atlas.json')])
  assert.equal(rasterResult.status, 0, rasterResult.stderr)
  const raster = JSON.parse(await readFile(join(directory, 'raster-atlas.json'), 'utf8'))
  assert.equal(raster.kind, 'raster')
  assert.equal(raster.size.width, 4096)
  assert.equal(raster.budget.decodedBytes, 4096 * 4096 * 4)
  assert.equal(raster.lossless, false)
  assert.ok(raster.warnings.some(message => /32 MiB/.test(message)))
  assert.ok(raster.warnings.some(message => /不支持栅格图集/.test(message)))
  await writeFile(rasterPath, json({meta: {size: {w: 16, h: 16}}, frames: {'a.png': {frame: {x: 12, y: 0, w: 8, h: 8}}}}))
  const outOfBounds = run(['atlas', rasterPath])
  assert.notEqual(outOfBounds.status, 0)
})

test('preview server lists contributions, reuses host compile/sample and reports rejections and degradations', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'r34-preview-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const manifest = {
    format: 'bmplugin/1',
    id: 'r34-author.preview',
    version: '1.0.0',
    hostApiVersion: 2,
    minAppVersion: '0.6.0',
    platforms: ['macos'],
    entry: null,
    permissions: [],
    contributes: {
      effects: [
        {id: 'glow', title: '逐行浮光', entry: 'effects/glow.json'},
        {id: 'broken', title: '错误样本', entry: 'effects/broken.json'}
      ]
    }
  }
  const good = {
    schema: 1,
    match: {role: 'text.line'},
    driver: 'lyrics.line',
    capabilities: ['visual.keyframes', 'text.measure'],
    platforms: ['macos'],
    tracks: [
      {
        target: 'text.line',
        property: 'opacity',
        keys: [
          [0, 0.2],
          [1, 1]
        ],
        easing: 'cubic-out'
      }
    ]
  }
  const broken = {schema: 1, match: {role: 'unknown-role'}, driver: 'lyrics.line', tracks: []}
  await mkdir(join(directory, 'effects'), {recursive: true})
  await writeFile(join(directory, 'manifest.json'), json(manifest))
  await writeFile(join(directory, 'effects/glow.json'), json(good))
  await writeFile(join(directory, 'effects/broken.json'), json(broken))
  const {startVisualPreview} = await import('../packages/plugin-tools/dist/preview.mjs')
  const session = await startVisualPreview(directory, {port: 0})
  t.after(() => session.close())
  assert.equal(session.project.contributions.length, 2)
  const page = await fetch(`${session.url}/`)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/)
  assert.equal((await fetch(`${session.url}/preview-app.mjs`)).status, 200)
  const engineResponse = await fetch(`${session.url}/preview-engine.mjs`)
  assert.equal(engineResponse.status, 200)
  assert.equal((await fetch(`${session.url}/api/document?reference=missing`)).status, 404)
  assert.equal((await fetch(`${session.url}/api/project`, {method: 'POST'})).status, 405)
  const goodDoc = await (await fetch(`${session.url}/api/document?reference=${encodeURIComponent('r34-author.preview/effects/glow')}`)).json()
  assert.equal(goodDoc.error, undefined)
  assert.equal(goodDoc.document.match.role, 'text.line')
  assert.ok(goodDoc.budget.metrics.tracks.used === 1)
  const brokenDoc = await (await fetch(`${session.url}/api/document?reference=${encodeURIComponent('r34-author.preview/effects/broken')}`)).json()
  assert.equal(brokenDoc.error.code, 'invalid_argument')
  assert.ok(brokenDoc.document)
  const host = await engineModule()
  const compiled = host.compileVisualEffect(goodDoc.document, {manifest, pluginId: manifest.id})
  const sample = host.sampleCompiledEffect(compiled, 0.5)
  assert.ok(typeof sample.values['text.line'].opacity === 'number')
  const parsed = new URL(session.url)
  const badHost = await new Promise(resolve => {
    const req = httpRequest({host: '127.0.0.1', port: parsed.port, path: '/api/project', headers: {host: 'evil.example'}}, response => {
      response.resume()
      resolve(response.statusCode)
    })
    req.on('error', () => resolve('error'))
    req.end()
  })
  assert.equal(badHost, 403)
})

test('preview scenario falls back without synthesizing unavailable media or GPU frames', () => {
  const fixed = previewScenario({fixedClock: true, cover: false, bands: false, gpu: false, reducedMotion: true, longText: true}, {drivers: ['lyrics.clock', 'artwork.snapshot', 'audio.bands'], inputs: ['audio.energy']})
  assert.equal(fixed.mode, 'base')
  assert.equal(fixed.hideCover, true)
  assert.deepEqual(fixed.fallbackReasons.toSorted(), ['fixed-clock', 'long-text', 'no-audio-bands', 'no-cover', 'no-gpu', 'reduced-motion'].toSorted())
  assert.equal(fixed.inputs['artwork.snapshot'], 0)
  assert.deepEqual(
    Object.keys(fixed.inputs).filter(key => key.startsWith('audio.')),
    []
  )
  const live = previewScenario({fixedClock: false, cover: true, bands: false, gpu: true}, {drivers: ['lyrics.line']})
  assert.equal(live.mode, 'auto')
  assert.deepEqual(live.fallbackReasons, [])
  assert.equal(live.inputs['artwork.snapshot'], undefined)
})

test('visual-vite template scaffolds real authoring sources, Vite plugin and offline vendor packages', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'r34-template-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const target = join(directory, 'plugin')
  const init = run(['init', target, '--id', 'r34-author.vite', '--template', 'visual-vite'])
  assert.equal(init.status, 0, init.stderr)
  const manifest = JSON.parse(await readFile(join(target, 'manifest.json'), 'utf8'))
  assert.equal(manifest.entry, null)
  assert.equal(manifest.contributes.effects[0].entry, 'effects/focus.json')
  assert.equal(manifest.minAppVersion, '0.6.0')
  for (const file of ['vite.config.ts', 'src/effects/focus.ts', 'vendor/plugin-sdk/visual.mjs', 'vendor/plugin-sdk/authoring.mjs', 'vendor/plugin-tools/dist/vite.mjs', 'vendor/plugin-tools/dist/cli.mjs']) {
    assert.ok((await readFile(join(target, file))).length > 0, file)
  }
  const tools = JSON.parse(await readFile(join(root, 'packages/plugin-tools/package.json'), 'utf8'))
  const vendor = JSON.parse(await readFile(join(target, 'vendor/plugin-tools/package.json'), 'utf8'))
  assert.equal(vendor.version, tools.version)
  assert.deepEqual(vendor.dependencies, {...tools.dependencies, '@bilimusic/plugin-sdk': 'file:../plugin-sdk'})
  const theme = await import(pathToFileURL(join(target, 'vendor/plugin-sdk/theme.mjs')).href)
  assert.equal(typeof theme.validateThemeStyles, 'function')
  await mkdir(join(target, 'node_modules/@bilimusic'), {recursive: true})
  await symlink(join(target, 'vendor/plugin-sdk'), join(target, 'node_modules/@bilimusic/plugin-sdk'), 'dir')
  const source = await readFile(join(target, 'src/effects/focus.ts'), 'utf8')
  assert.match(source, /@bilimusic\/plugin-sdk\/visual/)
  const {compileVisualSources} = await import('../packages/plugin-tools/dist/vite.mjs')
  const compiled = await compileVisualSources({root: target, sourceDir: 'src'})
  assert.equal(compiled.length, 1)
  assert.equal(compiled[0].category, 'effects')
  const document = JSON.parse(await readFile(join(target, 'effects/focus.json'), 'utf8'))
  assert.equal(document.match.role, 'text.line')
  assert.equal(document.tracks.length, 3)
  const validate = run(['validate', target])
  assert.equal(validate.status, 0, validate.stderr)
  const built = run(['build', target, '--output', join(directory, 'vite.bmplugin')])
  assert.equal(built.status, 0, built.stderr)
  const sha = createHash('sha256')
    .update(await readFile(join(directory, 'vite.bmplugin')))
    .digest('hex')
  assert.equal(JSON.parse(built.stdout).sha256, sha)
  const unknownTemplate = run(['init', join(directory, 'bad'), '--id', 'r34-author.bad', '--template', 'missing'])
  assert.notEqual(unknownTemplate.status, 0)
})
