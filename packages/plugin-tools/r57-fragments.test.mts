import {deepStrictEqual, equal, match, ok, rejects, throws} from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {readPluginArchive} from './dist/archive.js'
import {expandLayoutFragments, expandLayoutJsonBytes, LayoutFragmentError} from './dist/fragments.mjs'
import {startVisualPreview} from './dist/preview.mjs'
import {buildProject} from './dist/project.mjs'
import {contract} from './dist/sdk-source.js'
import {compileVisualSources, visualAuthoring} from './dist/vite.mjs'

const sdkRoot = fileURLToPath(new URL('../plugin-sdk', import.meta.url))

type LayoutNode = {
  type?: string
  id?: string
  gap?: number | string
  padding?: number | string
  grow?: number
  ref?: string
  accept?: string
  children?: LayoutNode[]
}

async function writeProject(directory: string, manifest: unknown, files: Record<string, unknown>): Promise<void> {
  await mkdir(directory, {recursive: true})
  await writeFile(join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  for (const [path, content] of Object.entries(files)) {
    const target = join(directory, path)
    await mkdir(dirname(target), {recursive: true})
    await writeFile(target, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`)
  }
}

function linkSdk(directory: string): Promise<void> {
  const scope = join(directory, 'node_modules/@bilimusic')
  return mkdir(scope, {recursive: true}).then(() => symlink(sdkRoot, join(scope, 'plugin-sdk'), 'dir'))
}

function collectIds(node: unknown, ids: string[] = []): string[] {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return ids
  const item = node as LayoutNode
  if (typeof item.id === 'string') ids.push(item.id)
  if (Array.isArray(item.children)) {
    for (const child of item.children) collectIds(child, ids)
  }
  return ids
}

function baseManifest(id = 'r57.fragments') {
  return {
    id,
    format: 'bmplugin/1',
    entry: null,
    version: '1.0.0',
    minAppVersion: '0.6.4',
    hostApiVersion: 2,
    platforms: ['macos'],
    permissions: [],
    contributes: {
      layouts: [
        {
          id: 'player_frag',
          title: 'Player',
          entry: 'layouts/player_frag.json'
        }
      ]
    }
  }
}

function dualInstanceLayout(reversed = false): Record<string, unknown> {
  const left = {
    type: 'fragment',
    use: 'tile',
    id: 'left',
    params: {gap: 8, pad: 12},
    slots: {
      body: {type: 'region', id: 'player.title', accept: 'title'}
    },
    overrides: {
      inner: {grow: 2}
    }
  }
  const right = {
    type: 'fragment',
    use: 'tile',
    id: 'right',
    params: {gap: 20},
    slots: {
      body: {type: 'space', id: 'right-spacer', height: 24}
    }
  }
  return {
    schema: 1,
    surface: 'player',
    platforms: ['macos'],
    capabilities: ['visual.layout'],
    fragments: {
      tile: {
        params: {gap: 12, pad: 16},
        root: {
          type: 'column',
          id: 'frame',
          gap: {$param: 'gap'},
          padding: {$param: 'pad'},
          children: [
            {type: 'slot', name: 'body'},
            {type: 'space', id: 'inner', grow: 1}
          ]
        }
      }
    },
    root: {
      type: 'row',
      id: 'shell',
      children: reversed ? [right, left] : [left, right]
    }
  }
}

function wrapLayout(fragments: unknown, root: unknown): Record<string, unknown> {
  return {
    schema: 1,
    surface: 'player',
    platforms: ['macos'],
    capabilities: ['visual.layout'],
    fragments,
    root
  }
}

test('legacy layout without fragments keeps exact object reference and bytes', async t => {
  const legacyDoc = {
    schema: 1,
    surface: 'player',
    platforms: ['macos'],
    capabilities: ['visual.layout'],
    root: {
      type: 'column',
      children: [{type: 'region', id: 'player.title', accept: 'title'}]
    }
  }
  equal(expandLayoutFragments(legacyDoc, 'layouts/legacy.json'), legacyDoc)

  const rawText = `${JSON.stringify(legacyDoc, null, 4)}\r\n`
  const rawBytes = Buffer.from(rawText, 'utf8')
  const resultBytes = expandLayoutJsonBytes(rawBytes, 'layouts/legacy.json')
  equal(resultBytes, rawBytes)

  const root = await mkdtemp(join(tmpdir(), 'r57-legacy-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  await writeProject(root, baseManifest('r57.legacy'), {'layouts/player_frag.json': rawText})
  const built = await buildProject(root, {write: false})
  const archive = readPluginArchive(built.bytes)
  deepStrictEqual(Buffer.from(archive.files.get('layouts/player_frag.json')!), rawBytes)
})

test('dual instances expand independently with stable ids after reordering and caller slot scope', () => {
  const first = expandLayoutFragments(dualInstanceLayout(false), 'layouts/dual.json') as {fragments?: unknown; root: LayoutNode}
  const second = expandLayoutFragments(dualInstanceLayout(true), 'layouts/dual.json') as {fragments?: unknown; root: LayoutNode}

  equal('fragments' in first, false)
  equal('fragments' in second, false)

  const [leftA, rightA] = first.root.children!
  const [rightB, leftB] = second.root.children!

  deepStrictEqual(leftA, leftB)
  deepStrictEqual(rightA, rightB)

  equal(leftA.id, 'left__frame')
  equal(leftA.gap, 8)
  equal(leftA.padding, 12)
  equal(leftA.children![0].type, 'region')
  equal(leftA.children![0].id, 'player.title')
  equal(leftA.children![1].id, 'left__inner')
  equal(leftA.children![1].grow, 2)

  equal(rightA.id, 'right__frame')
  equal(rightA.gap, 20)
  equal(rightA.padding, 16)
  equal(rightA.children![0].id, 'right-spacer')
  equal(rightA.children![1].id, 'right__inner')
  equal(rightA.children![1].grow, 1)

  const ids = collectIds(first.root)
  equal(new Set(ids).size, ids.length)
})

test('nested fragments forward params and compose deterministic prefixes', () => {
  const doc = {
    schema: 1,
    surface: 'player',
    platforms: ['macos'],
    capabilities: ['visual.layout'],
    fragments: {
      badge: {
        params: {size: 10},
        root: {type: 'space', id: 'dot', width: {$param: 'size'}, height: {$param: 'size'}}
      },
      card: {
        params: {dotSize: 16},
        root: {
          type: 'column',
          id: 'box',
          children: [
            {type: 'fragment', use: 'badge', id: 'icon', params: {size: {$param: 'dotSize'}}},
            {type: 'slot', name: 'footer', fallback: {type: 'space', id: 'fb', height: 4}}
          ]
        }
      }
    },
    root: {
      type: 'row',
      children: [{type: 'fragment', use: 'card', id: 'hero', params: {dotSize: 24}}]
    }
  }
  const expanded = expandLayoutFragments(doc, 'layouts/nested.json') as {root: LayoutNode}
  const card = expanded.root.children![0]
  equal(card.id, 'hero__box')
  equal(card.children![0].id, 'hero__icon__dot')
  equal((card.children![0] as {width?: number}).width, 24)
  equal(card.children![1].id, 'hero__fb')
})

test('buildProject archives expanded fragment layout and passes full archive validation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r57-build-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const manifest = baseManifest('r57.build')
  await writeProject(root, manifest, {'layouts/player_frag.json': dualInstanceLayout(false)})

  const built = await buildProject(root, {write: true})
  const archive = readPluginArchive(built.bytes)
  const stored = JSON.parse(Buffer.from(archive.files.get('layouts/player_frag.json')!).toString('utf8')) as {fragments?: unknown; root: LayoutNode}
  equal('fragments' in stored, false)
  equal(stored.root.children![0].id, 'left__frame')
  equal(stored.root.children![1].id, 'right__frame')
  contract.validateVisualDocument(archive.manifest, 'layouts', stored)
})

test('compileVisualSources expands layout fragments before validation and emits clean JSON', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r57-vite-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  await linkSdk(root)
  const manifest = baseManifest('r57.vite')
  await writeProject(root, manifest, {
    'src/layouts/player_frag.ts': `export default ${JSON.stringify(dualInstanceLayout(false), null, 2)}\n`
  })

  const compiled = await compileVisualSources({root, sourceDir: 'src'})
  equal(compiled.length, 1)
  const emitted = JSON.parse(await readFile(join(root, 'layouts/player_frag.json'), 'utf8')) as {fragments?: unknown; root: LayoutNode}
  equal('fragments' in emitted, false)
  equal(emitted.root.children![0].id, 'left__frame')
  equal(emitted.root.children![1].id, 'right__frame')
})

test('visual preview serves expanded fragment layout and surfaces fragment errors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r57-preview-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const manifest = baseManifest('r57.preview')
  await writeProject(root, manifest, {'layouts/player_frag.json': dualInstanceLayout(false)})

  const session = await startVisualPreview(root)
  t.after(() => session.close())

  const response = await fetch(`${session.url}/api/document?reference=r57.preview/layouts/player_frag`)
  equal(response.status, 200)
  const payload = (await response.json()) as {document?: {fragments?: unknown; root?: LayoutNode}; error?: {code: string; message: string; field?: string}}
  equal(payload.error, undefined)
  equal(payload.document && 'fragments' in payload.document, false)
  equal(payload.document?.root?.children?.[0]?.id, 'left__frame')

  // Replace with invalid fragment and confirm preview reports error with field path.
  const broken = dualInstanceLayout(false)
  ;(broken.root as {children: Array<{use: string}>}).children[0].use = 'missing_fragment'
  await writeFile(join(root, 'layouts/player_frag.json'), `${JSON.stringify(broken, null, 2)}\n`)
  const badRes = await fetch(`${session.url}/api/document?reference=r57.preview/layouts/player_frag`)
  equal(badRes.status, 200)
  const badPayload = (await badRes.json()) as {error?: {code: string; message: string; field?: string}}
  ok(badPayload.error)
  equal(badPayload.error!.code, 'invalid_document')
  match(badPayload.error!.field ?? '', /use/)
})

test('rejects cycles, depth and node limits, missing refs, duplicate ids, and region inside fragment', () => {
  // Cycle
  throws(
    () =>
      expandLayoutFragments(
        wrapLayout(
          {
            a: {root: {type: 'fragment', use: 'b', id: 'b1'}},
            b: {root: {type: 'fragment', use: 'a', id: 'a1'}}
          },
          {type: 'fragment', use: 'a', id: 'start'}
        )
      ),
    err => err instanceof LayoutFragmentError && /Cyclic/u.test(err.message)
  )

  // Missing ref
  throws(
    () => expandLayoutFragments(wrapLayout({}, {type: 'fragment', use: 'nope', id: 'x'})),
    err => err instanceof LayoutFragmentError && /Unknown fragment/u.test(err.message) && err.field.includes('use')
  )

  // Missing explicit instance id
  throws(
    () => expandLayoutFragments(wrapLayout({box: {root: {type: 'column'}}}, {type: 'fragment', use: 'box'})),
    err => err instanceof LayoutFragmentError && err.field.includes('id')
  )

  // Duplicate instance id
  throws(
    () =>
      expandLayoutFragments(
        wrapLayout(
          {box: {root: {type: 'column'}}},
          {
            type: 'row',
            children: [
              {type: 'fragment', use: 'box', id: 'dup'},
              {type: 'fragment', use: 'box', id: 'dup'}
            ]
          }
        )
      ),
    err => err instanceof LayoutFragmentError && /Duplicate/u.test(err.message)
  )

  // Official region directly inside fragment
  throws(
    () => expandLayoutFragments(wrapLayout({bad: {root: {type: 'region', id: 'player.title', accept: 'title'}}}, {type: 'fragment', use: 'bad', id: 'inst'})),
    err => err instanceof LayoutFragmentError && /region/u.test(err.message)
  )

  // Depth limit
  let deep: Record<string, unknown> = {type: 'space'}
  for (let i = 0; i <= contract.VISUAL.limits.depth; i++) {
    deep = {type: 'column', children: [deep]}
  }
  throws(
    () => expandLayoutFragments(wrapLayout({}, deep)),
    err => err instanceof LayoutFragmentError && /depth/u.test(err.message)
  )

  // Node count limit
  const many = Array.from({length: contract.VISUAL.limits.layoutNodes}, () => ({type: 'space'}))
  throws(
    () => expandLayoutFragments(wrapLayout({}, {type: 'row', children: many})),
    err => err instanceof LayoutFragmentError && /nodes/u.test(err.message)
  )
})

test('rejects forbidden overrides, unknown params/slots/overrides, dangerous keys, and bad $param/slot usage', async t => {
  const baseFrag = {
    card: {
      params: {gap: 8},
      root: {
        type: 'column',
        id: 'box',
        gap: {$param: 'gap'},
        children: [{type: 'slot', name: 'body'}]
      }
    }
  }

  for (const field of ['type', 'id', 'ref', 'requiredAction']) {
    throws(
      () =>
        expandLayoutFragments(
          wrapLayout(baseFrag, {
            type: 'fragment',
            use: 'card',
            id: 'c1',
            slots: {body: {type: 'space'}},
            overrides: {box: {[field]: 'injected'}}
          })
        ),
      err => err instanceof LayoutFragmentError && err.field.includes(field)
    )
  }

  // Unknown override target
  throws(
    () =>
      expandLayoutFragments(
        wrapLayout(baseFrag, {
          type: 'fragment',
          use: 'card',
          id: 'c1',
          slots: {body: {type: 'space'}},
          overrides: {ghost: {grow: 1}}
        })
      ),
    err => err instanceof LayoutFragmentError && /Unknown override target/u.test(err.message)
  )

  // Unknown parameter
  throws(
    () =>
      expandLayoutFragments(
        wrapLayout(baseFrag, {
          type: 'fragment',
          use: 'card',
          id: 'c1',
          params: {unknown: 1},
          slots: {body: {type: 'space'}}
        })
      ),
    err => err instanceof LayoutFragmentError && /Unknown parameter/u.test(err.message)
  )

  // Unknown slot
  throws(
    () =>
      expandLayoutFragments(
        wrapLayout(baseFrag, {
          type: 'fragment',
          use: 'card',
          id: 'c1',
          slots: {body: {type: 'space'}, extra: {type: 'space'}}
        })
      ),
    err => err instanceof LayoutFragmentError && /Unknown slot/u.test(err.message)
  )

  // Missing required slot without fallback
  throws(
    () => expandLayoutFragments(wrapLayout(baseFrag, {type: 'fragment', use: 'card', id: 'c1'})),
    err => err instanceof LayoutFragmentError && /Missing required slot/u.test(err.message)
  )

  // Slot outside fragment
  throws(
    () => expandLayoutFragments(wrapLayout(baseFrag, {type: 'slot', name: 'body'})),
    err => err instanceof LayoutFragmentError && /Slot node/u.test(err.message)
  )

  // $param outside fragment
  throws(
    () => expandLayoutFragments(wrapLayout(baseFrag, {type: 'column', gap: {$param: 'gap'}})),
    err => err instanceof LayoutFragmentError && /outside a fragment/u.test(err.message)
  )

  // $param on structural field
  throws(
    () => expandLayoutFragments(wrapLayout({inj: {params: {id: 'ok'}, root: {type: 'column', id: {$param: 'id'}}}}, {type: 'fragment', use: 'inj', id: 'x', params: {id: 'bad'}})),
    err => err instanceof LayoutFragmentError && /structural field/u.test(err.message)
  )

  // Dangerous key injection via JSON.parse
  const poisoned = JSON.parse('{"schema":1,"surface":"player","platforms":["macos"],"capabilities":["visual.layout"],"fragments":{"__proto__":{"root":{"type":"space"}}},"root":{"type":"space"}}')
  throws(
    () => expandLayoutFragments(poisoned, 'layouts/poisoned.json'),
    err => err instanceof LayoutFragmentError && /dangerous key/u.test(err.message)
  )

  // buildProject rejects poisoned layout instead of silently passing it
  const root = await mkdtemp(join(tmpdir(), 'r57-reject-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  await writeProject(root, baseManifest('r57.reject'), {
    'layouts/player_frag.json': JSON.stringify(wrapLayout(baseFrag, {type: 'fragment', use: 'card', id: 'c1'}))
  })
  await rejects(
    () => buildProject(root, {write: false}),
    err => err instanceof LayoutFragmentError
  )
})

test('preserves anonymous fragment root identity and enforces anonymous descendant rejection', () => {
  const doc = wrapLayout({pill: {root: {type: 'space', height: 8}}}, {type: 'row', children: [{type: 'fragment', use: 'pill', id: 'badge'}]})
  const expanded = expandLayoutFragments(doc, 'layouts/anon-root.json') as {root: LayoutNode}
  equal(expanded.root.children![0].id, 'badge')

  throws(
    () => expandLayoutFragments(wrapLayout({bad: {root: {type: 'column', id: 'frame', children: [{type: 'space'}]}}}, {type: 'fragment', use: 'bad', id: 'inst'})),
    err => err instanceof LayoutFragmentError && /explicit string "id"/u.test(err.message)
  )
})

function makeHalfBudgetBranch(prefix: string) {
  const half = Math.ceil(contract.VISUAL.limits.layoutNodes / 2)
  return {
    type: 'row',
    id: `${prefix}-root`,
    children: Array.from({length: half}, (_, index) => ({type: 'space', id: `${prefix}-${index}`}))
  }
}

test('enforces shared node budget, ids, and count across root and breakpoints', () => {
  throws(
    () =>
      expandLayoutFragments({
        ...wrapLayout({}, makeHalfBudgetBranch('main')),
        breakpoints: [{minWidth: 640, root: makeHalfBudgetBranch('bp')}]
      }),
    err => err instanceof LayoutFragmentError && /nodes/u.test(err.message)
  )

  throws(
    () =>
      expandLayoutFragments({
        ...wrapLayout({}, {type: 'space', id: 'dup'}),
        breakpoints: [{minWidth: 640, root: {type: 'space', id: 'dup'}}]
      }),
    err => err instanceof LayoutFragmentError && /Duplicate/u.test(err.message)
  )

  const tooManyBreakpoints = Array.from({length: contract.VISUAL.limits.breakpoints + 1}, (_, index) => ({
    minWidth: 400 + index * 100,
    root: {type: 'space', id: `bp-${index}`}
  }))
  throws(
    () =>
      expandLayoutFragments({
        ...wrapLayout({}, {type: 'space', id: 'main'}),
        breakpoints: tooManyBreakpoints
      }),
    err => err instanceof LayoutFragmentError && /breakpoints/u.test(err.message)
  )
})

test('rejects deeply nested slot fallbacks and byte amplification via $param', () => {
  let fallback: Record<string, unknown> = {type: 'space', id: 'leaf'}
  for (let i = 0; i <= contract.VISUAL.limits.depth * 2; i++) {
    fallback = {type: 'slot', name: `s${i}`, fallback}
  }
  throws(
    () => expandLayoutFragments(wrapLayout({deepSlot: {root: fallback}}, {type: 'fragment', use: 'deepSlot', id: 'root-slot'})),
    err => err instanceof LayoutFragmentError && /depth/u.test(err.message)
  )

  const longText = 'x'.repeat(8000)
  const amplified = wrapLayout(
    {
      banner: {
        params: {text: longText},
        root: {type: 'space', label: {$param: 'text'}}
      }
    },
    {
      type: 'row',
      children: Array.from({length: 10}, (_, index) => ({type: 'fragment', use: 'banner', id: `b${index}`}))
    }
  )
  throws(
    () => expandLayoutFragments(amplified, 'layouts/amplified.json'),
    err => err instanceof LayoutFragmentError && /maximum size/u.test(err.message)
  )
})

test('derived layout expands fragments in adjustments[].node equivalently to direct nodes', async t => {
  const directDoc = {
    schema: 1,
    surface: 'player',
    base: 'builtin/player@1',
    platforms: ['macos'],
    capabilities: ['visual.layout'],
    adjustments: [
      {
        op: 'replace',
        region: 'player.accessory',
        node: {
          type: 'row',
          id: 'acc_wrap',
          gap: 8,
          children: [{type: 'space', id: 'acc_wrap__pad', width: 12}]
        }
      }
    ]
  }
  const fragmentDoc = {
    schema: 1,
    surface: 'player',
    base: 'builtin/player@1',
    platforms: ['macos'],
    capabilities: ['visual.layout'],
    fragments: {
      accessoryRow: {
        params: {gap: 8, width: 12},
        root: {
          type: 'row',
          gap: {$param: 'gap'},
          children: [{type: 'space', id: 'pad', width: {$param: 'width'}}]
        }
      }
    },
    adjustments: [
      {
        op: 'replace',
        region: 'player.accessory',
        node: {type: 'fragment', use: 'accessoryRow', id: 'acc_wrap'}
      }
    ]
  }

  const expanded = expandLayoutFragments(fragmentDoc, 'layouts/derived.json')
  deepStrictEqual(expanded, directDoc)

  const manifest = baseManifest('r57.derived')
  const directResult = contract.expandVisualLayoutDocument(directDoc, {manifestPlatforms: ['macos'], manifest})
  const fragmentResult = contract.expandVisualLayoutDocument(expanded, {manifestPlatforms: ['macos'], manifest})
  equal(directResult.ok, true)
  equal(fragmentResult.ok, true)
  if (directResult.ok && fragmentResult.ok) {
    deepStrictEqual(fragmentResult.document, directResult.document)
  }

  const root = await mkdtemp(join(tmpdir(), 'r57-derived-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  await writeProject(root, manifest, {
    'layouts/player_frag.json': fragmentDoc,
    'src/layouts/player_frag.ts': `export default ${JSON.stringify(fragmentDoc, null, 2)}\n`
  })
  const built = await buildProject(root, {write: false})
  const archived = JSON.parse(Buffer.from(readPluginArchive(built.bytes).files.get('layouts/player_frag.json')!).toString('utf8'))
  deepStrictEqual(archived, directDoc)

  const compiled = await compileVisualSources({root, sourceDir: 'src'})
  equal(compiled.length, 1)
  deepStrictEqual(JSON.parse(await readFile(join(root, 'layouts/player_frag.json'), 'utf8')), directDoc)

  const session = await startVisualPreview(root)
  t.after(() => session.close())
  const res = await fetch(`${session.url}/api/document?reference=r57.derived/layouts/player_frag`)
  const payload = (await res.json()) as {document?: unknown; error?: unknown; layout?: {kind?: string}}
  equal(payload.error, undefined)
  equal(payload.layout?.kind, 'derived')
  deepStrictEqual(payload.document, directDoc)
})

test('derived layout adjustments[].node shares budget, checks conflicts, and reports exact error paths', async t => {
  // Node budget shared across multiple replace adjustments
  throws(
    () =>
      expandLayoutFragments({
        schema: 1,
        surface: 'player',
        base: 'builtin/player@1',
        fragments: {},
        adjustments: [
          {op: 'replace', region: 'player.accessory', node: makeHalfBudgetBranch('a')},
          {op: 'replace', region: 'player.title', node: makeHalfBudgetBranch('b')}
        ]
      }),
    err => err instanceof LayoutFragmentError && /nodes/u.test(err.message) && err.field.startsWith('adjustments[1].node')
  )

  // Duplicate id across adjustments
  throws(
    () =>
      expandLayoutFragments({
        schema: 1,
        surface: 'player',
        base: 'builtin/player@1',
        fragments: {},
        adjustments: [
          {op: 'replace', region: 'player.accessory', node: {type: 'space', id: 'dup'}},
          {op: 'replace', region: 'player.title', node: {type: 'space', id: 'dup'}}
        ]
      }),
    err => err instanceof LayoutFragmentError && /Duplicate/u.test(err.message) && err.field === 'adjustments[1].node.id'
  )

  // Missing fragment reference inside adjustments[0].node
  throws(
    () =>
      expandLayoutFragments({
        schema: 1,
        surface: 'player',
        base: 'builtin/player@1',
        fragments: {},
        adjustments: [{op: 'replace', region: 'player.accessory', node: {type: 'fragment', use: 'missing', id: 'x'}}]
      }),
    err => err instanceof LayoutFragmentError && /Unknown fragment/u.test(err.message) && err.field === 'adjustments[0].node.use'
  )

  // Replacing a requiredAction region via fragment without preserving requiredAction is rejected as host_protected
  const protectedExpanded = expandLayoutFragments({
    schema: 1,
    surface: 'compact-player',
    base: 'builtin/compact-player@1',
    platforms: ['ios'],
    capabilities: ['visual.layout'],
    fragments: {
      plainBox: {
        root: {type: 'space', width: 24}
      }
    },
    adjustments: [{op: 'replace', region: 'player.primary', node: {type: 'fragment', use: 'plainBox', id: 'override_primary'}}]
  })
  const protectedResult = contract.expandVisualLayoutDocument(protectedExpanded, {
    manifestPlatforms: ['ios'],
    manifest: baseManifest('r57.derived-protected')
  })
  equal(protectedResult.ok, false)
  if (!protectedResult.ok) {
    equal(protectedResult.reason, 'host_protected')
    equal(protectedResult.field, 'layout.adjustments[0].node')
  }

  // Interaction conflict inside derived layout adjustments[0].node
  const root = await mkdtemp(join(tmpdir(), 'r57-derived-conflict-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const manifest = {
    ...baseManifest('r57.derived-conflict'),
    permissions: [{name: 'player.control'}],
    contributes: {
      layouts: [{id: 'player_frag', title: 'Player', entry: 'layouts/player_frag.json'}],
      widgets: [{id: 'seek_control', title: 'Seek', entry: 'widgets/seek_control.json'}]
    }
  }
  const badWidget = {
    schema: 1,
    surface: 'player',
    accessibleName: 'Seek playback',
    focusable: false,
    capabilities: ['visual.layout', 'visual.widgets', 'visual.gestures', 'input.gesture', 'input.pointer'],
    root: {type: 'region', id: 'seek.surface', accept: 'progress'},
    gestures: [
      {
        id: 'dial',
        kind: 'rotation',
        bindings: [
          {event: 'end', action: 'player.seek', mapping: {input: 'angle', inMin: -180, inMax: 180, outMin: 0, outMax: 1}},
          {event: 'tap', action: 'player.toggle'}
        ]
      },
      {
        id: 'bar',
        kind: 'drag',
        axis: 'x',
        bindings: [{event: 'end', action: 'player.seek', mapping: {input: 'progress', inMin: 0, inMax: 1, outMin: 0, outMax: 1}}]
      }
    ]
  }
  const derivedWithWidget = {
    schema: 1,
    surface: 'player',
    base: 'builtin/player@1',
    platforms: ['macos'],
    capabilities: ['visual.layout', 'visual.widgets'],
    fragments: {
      wrap: {
        root: {type: 'slot', name: 'body'}
      }
    },
    adjustments: [
      {
        op: 'replace',
        region: 'player.accessory',
        node: {
          type: 'fragment',
          use: 'wrap',
          id: 'acc',
          slots: {body: {type: 'widget', id: 'w1', ref: 'r57.derived-conflict/widgets/seek_control'}}
        }
      }
    ]
  }
  await writeProject(root, manifest, {
    'widgets/seek_control.json': badWidget,
    'layouts/player_frag.json': derivedWithWidget,
    'src/layouts/player_frag.ts': `export default ${JSON.stringify(derivedWithWidget, null, 2)}\n`
  })
  await rejects(() => buildProject(root, {write: false}), /adjustments\[0\]\.node/u)
  await rejects(() => compileVisualSources({root, sourceDir: 'src'}), /adjustments\[0\]\.node/u)

  const session = await startVisualPreview(root)
  t.after(() => session.close())
  const res = await fetch(`${session.url}/api/document?reference=r57.derived-conflict/layouts/player_frag`)
  const payload = (await res.json()) as {error?: {message?: string; field?: string}}
  ok(payload.error)
  match(payload.error!.field ?? '', /^adjustments\[0\]\.node/u)
})

test('fragment expansion enforces lowercase ids and 64-char max concatenated length', () => {
  // Uppercase fragment instance id is rejected
  throws(
    () => expandLayoutFragments(wrapLayout({card: {root: {type: 'column', id: 'box', children: [{type: 'space', id: 'pad'}]}}}, {type: 'fragment', use: 'card', id: 'HeroCard'})),
    err => err instanceof LayoutFragmentError && err.field === 'root.id' && /lowercase/u.test(err.message)
  )

  // Uppercase node id inside fragment is rejected
  throws(
    () => expandLayoutFragments(wrapLayout({card: {root: {type: 'column', id: 'BoxFrame', children: []}}}, {type: 'fragment', use: 'card', id: 'hero'})),
    err => err instanceof LayoutFragmentError && err.field.endsWith('.id') && /lowercase/u.test(err.message)
  )

  // Uppercase override target id is rejected
  throws(
    () => expandLayoutFragments(wrapLayout({card: {root: {type: 'column', id: 'box', children: []}}}, {type: 'fragment', use: 'card', id: 'hero', overrides: {Box: {grow: 2}}})),
    err => err instanceof LayoutFragmentError && /Invalid override target id/u.test(err.message)
  )

  // Concatenated id of exactly 64 chars passes
  const exactPrefix = 'a'.repeat(30)
  const exactLocal = 'b'.repeat(32) // 30 + 2 + 32 = 64
  const exactExpanded = expandLayoutFragments(wrapLayout({card: {root: {type: 'space', id: exactLocal}}}, {type: 'fragment', use: 'card', id: exactPrefix})) as {root: LayoutNode}
  equal(exactExpanded.root.id, `${exactPrefix}__${exactLocal}`)
  equal(exactExpanded.root.id!.length, 64)

  // Concatenated node id of 65 chars is rejected
  const overLocal = 'b'.repeat(33) // 30 + 2 + 33 = 65
  throws(
    () => expandLayoutFragments(wrapLayout({card: {root: {type: 'space', id: overLocal}}}, {type: 'fragment', use: 'card', id: exactPrefix})),
    err => err instanceof LayoutFragmentError && /maximum length \(64\)/u.test(err.message)
  )

  // Nested concatenated fragment instance id > 64 chars is rejected
  throws(
    () =>
      expandLayoutFragments(
        wrapLayout(
          {
            inner: {root: {type: 'space'}},
            outer: {root: {type: 'fragment', use: 'inner', id: 'b'.repeat(33)}}
          },
          {type: 'fragment', use: 'outer', id: 'a'.repeat(30)}
        )
      ),
    err => err instanceof LayoutFragmentError && /maximum length \(64\)/u.test(err.message)
  )
})

test('fragment overrides support structured object/array padding and safeArea while keeping unsafe overrides blocked', () => {
  const doc = wrapLayout(
    {
      card: {
        params: {pad: 12},
        root: {
          type: 'column',
          id: 'frame',
          padding: 4,
          safeArea: false,
          children: [{type: 'space', id: 'inner', padding: 0}]
        }
      },
      shell: {
        params: {topPad: 16},
        root: {
          type: 'fragment',
          use: 'card',
          id: 'body',
          overrides: {
            frame: {
              padding: {top: {$param: 'topPad'}, right: 12, bottom: 8, left: 12},
              safeArea: {top: true, bottom: false}
            },
            inner: {
              padding: [8, 16],
              safeArea: ['top', 'bottom']
            }
          }
        }
      }
    },
    {type: 'fragment', use: 'shell', id: 'main', params: {topPad: 20}}
  )

  const expanded = expandLayoutFragments(doc, 'layouts/structured-override.json') as {
    root: {id: string; padding: unknown; safeArea: unknown; children: {id: string; padding: unknown; safeArea: unknown}[]}
  }
  equal(expanded.root.id, 'main__body__frame')
  deepStrictEqual(expanded.root.padding, {top: 20, right: 12, bottom: 8, left: 12})
  deepStrictEqual(expanded.root.safeArea, {top: true, bottom: false})
  deepStrictEqual(expanded.root.children[0].padding, [8, 16])
  deepStrictEqual(expanded.root.children[0].safeArea, ['top', 'bottom'])

  // Scalar-only override fields still reject objects/arrays
  throws(
    () => expandLayoutFragments(wrapLayout({card: {root: {type: 'space', id: 'frame'}}}, {type: 'fragment', use: 'card', id: 'c1', overrides: {frame: {grow: {value: 2}}}})),
    err => err instanceof LayoutFragmentError && /finite scalar or \$param/u.test(err.message)
  )

  // Structured padding/safeArea still reject null and dangerous keys
  throws(
    () => expandLayoutFragments(wrapLayout({card: {root: {type: 'space', id: 'frame'}}}, {type: 'fragment', use: 'card', id: 'c1', overrides: {frame: {padding: null}}})),
    err => err instanceof LayoutFragmentError && err.field.endsWith('.padding')
  )
  const poisonedOverride = JSON.parse('{"top": 8, "__proto__": {"polluted": true}}') as Record<string, unknown>
  throws(
    () => expandLayoutFragments(wrapLayout({card: {root: {type: 'space', id: 'frame'}}}, {type: 'fragment', use: 'card', id: 'c1', overrides: {frame: {padding: poisonedOverride}}})),
    err => err instanceof LayoutFragmentError && /dangerous key/u.test(err.message)
  )
})

test('Vite visualAuthoring tracks imported fragment modules across watcher events and HMR', async t => {
  const root = await mkdtemp(join(tmpdir(), 'r57-vite-hmr-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  await linkSdk(root)

  const fragmentFile = join(root, 'src/fragments/deck.ts')
  const sharedFile = join(root, 'shared/spacing.ts')
  const layoutFile = join(root, 'src/layouts/player_frag.ts')
  const outputFile = join(root, 'layouts/player_frag.json')

  await writeProject(root, baseManifest('r57.vite-hmr'), {
    'shared/spacing.ts': 'export const DECK_GAP = 8\n',
    'src/fragments/deck.ts': `import {DECK_GAP} from '../../shared/spacing'\nexport const deckFragment = {\n  params: {gap: DECK_GAP},\n  root: {type: 'column', id: 'frame', gap: {$param: 'gap'}, children: [{type: 'space', id: 'pad'}]}\n}\n`,
    'src/layouts/player_frag.ts': `import {deckFragment} from '../fragments/deck'\nexport default {\n  schema: 1,\n  surface: 'player',\n  platforms: ['macos'],\n  capabilities: ['visual.layout'],\n  fragments: {deck: deckFragment},\n  root: {type: 'row', id: 'shell', children: [{type: 'fragment', use: 'deck', id: 'main'}]}\n}\n`
  })

  const plugin = visualAuthoring({root, sourceDir: 'src'})
  const watchedPaths: string[] = []
  const listeners = new Map<string, ((file: string) => void)[]>()
  const server = {
    config: {root},
    watcher: {
      add(path: string) {
        watchedPaths.push(path)
      },
      on(event: 'add' | 'change' | 'unlink', listener: (file: string) => void) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
      }
    }
  }

  // Initial build registers both src/fragments/deck.ts and ../shared/spacing.ts
  const watchFiles: string[] = []
  await plugin.buildStart.call({addWatchFile: id => watchFiles.push(id)})
  ok(watchFiles.includes(fragmentFile), 'buildStart must track imported fragment module')
  ok(watchFiles.includes(sharedFile), 'buildStart must track transitive imported module')

  const initial = JSON.parse(await readFile(outputFile, 'utf8')) as {root: {children: {gap?: number}[]}}
  equal(initial.root.children[0].gap, 8)

  plugin.configureServer(server)
  ok(watchedPaths.includes(fragmentFile), 'configureServer must watch imported fragment module')
  ok(watchedPaths.includes(sharedFile), 'configureServer must watch external imported module')

  // Editing imported fragment module triggers handleHotUpdate rebuild
  await writeFile(fragmentFile, `import {DECK_GAP} from '../../shared/spacing'\nexport const deckFragment = {\n  params: {gap: DECK_GAP + 10},\n  root: {type: 'column', id: 'frame', gap: {$param: 'gap'}, children: [{type: 'space', id: 'pad'}]}\n}\n`)
  await plugin.handleHotUpdate({file: fragmentFile})
  const afterHmr = JSON.parse(await readFile(outputFile, 'utf8')) as {root: {children: {gap?: number}[]}}
  equal(afterHmr.root.children[0].gap, 18)

  // Editing transitive module outside src/ triggers watcher change rebuild
  await writeFile(sharedFile, 'export const DECK_GAP = 14\n')
  for (const listener of listeners.get('change') ?? []) listener(sharedFile)
  // Wait for queued rebuild via handleHotUpdate on an unrelated file or polling output
  const deadline = Date.now() + 3000
  let updatedGap = 18
  while (Date.now() < deadline) {
    const current = JSON.parse(await readFile(outputFile, 'utf8')) as {root: {children: {gap?: number}[]}}
    updatedGap = current.root.children[0].gap ?? -1
    if (updatedGap === 24) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  equal(updatedGap, 24)
  ok(layoutFile.endsWith('player_frag.ts'))
})
