import {deepStrictEqual, equal, match, ok, rejects} from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import test from 'node:test'
import {readPluginArchive} from './dist/archive.js'
import {createVisualPreviewServer} from './dist/preview.mjs'
import {buildProject} from './dist/project.mjs'
import {contract} from './dist/sdk-source.js'
import {compileVisualSources} from './dist/vite.mjs'

async function withTempProject(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-r57-interactions-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
}

async function writeFiles(dir: string, files: Record<string, unknown>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(dir, relativePath)
    await mkdir(dirname(target), {recursive: true})
    await writeFile(target, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`)
  }
}

function makeManifest(
  options: {
    id?: string
    permissions?: unknown[]
    widgets?: {id: string; title: string; entry: string}[]
    layouts?: {id: string; title: string; entry: string}[]
  } = {}
): Record<string, unknown> {
  const id = options.id ?? 'r57.interactions'
  return {
    id,
    format: 'bmplugin/1',
    entry: null,
    version: '1.0.0',
    minAppVersion: '0.6.4',
    hostApiVersion: 2,
    platforms: ['macos'],
    permissions: options.permissions ?? [{name: 'player.control'}],
    contributes: {
      layouts: options.layouts ?? [{id: 'player_frag', title: 'Player', entry: 'layouts/player_frag.json'}],
      widgets: options.widgets ?? [{id: 'seek_control', title: 'Seek', entry: 'widgets/seek_control.json'}]
    }
  }
}

function makeRatioMapping(input: 'angle' | 'progress' = 'progress') {
  return {
    input,
    inMin: input === 'angle' ? -180 : 0,
    inMax: input === 'angle' ? 180 : 1,
    outMin: 0,
    outMax: 1
  }
}

function validSeekWidget(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    surface: 'player',
    accessibleName: 'Seek playback',
    focusable: true,
    capabilities: ['visual.layout', 'visual.widgets', 'visual.gestures', 'input.gesture', 'input.pointer'],
    root: {type: 'region', id: 'seek.surface', accept: 'progress'},
    gestures: [
      {
        id: 'dial',
        kind: 'rotation',
        bindings: [
          {event: 'end', action: 'player.seek', mapping: makeRatioMapping('angle')},
          {event: 'tap', action: 'player.toggle'}
        ]
      },
      {
        id: 'bar',
        kind: 'drag',
        axis: 'x',
        bindings: [{event: 'end', action: 'player.seek', mapping: makeRatioMapping('progress')}]
      }
    ],
    ...overrides
  }
}

function fragmentLayoutWithWidget(ref: string, extraChildren: unknown[] = []): Record<string, unknown> {
  return {
    schema: 1,
    surface: 'player',
    fragments: {
      slotTile: {
        params: {gap: 8},
        root: {
          type: 'row',
          gap: {$param: 'gap'},
          children: [{type: 'slot', name: 'body'}]
        }
      }
    },
    root: {
      type: 'column',
      id: 'shell',
      children: [
        {
          type: 'fragment',
          use: 'slotTile',
          id: 'main',
          slots: {
            body: {type: 'widget', id: 'seek_node', ref}
          }
        },
        ...extraChildren
      ]
    }
  }
}

function dualInstanceLayout(ref: string): Record<string, unknown> {
  return {
    schema: 1,
    surface: 'player',
    fragments: {
      wrap: {
        root: {type: 'slot', name: 'body'}
      }
    },
    root: {
      type: 'row',
      children: [
        {type: 'fragment', use: 'wrap', id: 'left', slots: {body: {type: 'widget', id: 'w1', ref}}},
        {type: 'fragment', use: 'wrap', id: 'right', slots: {body: {type: 'widget', id: 'w2', ref}}}
      ]
    }
  }
}

test('accepts dial + bar for same action with valid accompanying tap across build, preview, and vite', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest()
    const widget = validSeekWidget()
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control', [{type: 'region', id: 'player.title', accept: 'title'}])
    await writeFiles(dir, {
      'manifest.json': manifest,
      'widgets/seek_control.json': widget,
      'layouts/player_frag.json': layout,
      'src/widgets/seek_control.mjs': `export default ${JSON.stringify(widget)}\n`,
      'src/layouts/player_frag.mjs': `export default ${JSON.stringify(layout)}\n`
    })

    const built = await buildProject(dir, {write: false})
    const archived = readPluginArchive(built.bytes)
    equal(archived.manifest.id, 'r57.interactions')

    const preview = await createVisualPreviewServer(dir)
    try {
      const doc = await preview.readDocument('r57.interactions/layouts/player_frag')
      ok(doc)
      equal(doc.error, undefined)
    } finally {
      preview.server.close()
    }

    const compiled = await compileVisualSources({root: dir})
    ok(compiled.some(item => item.category === 'layouts' && item.id === 'player_frag'))
  })
})

test('allows two independent instances of the same gesture widget', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest()
    const widget = validSeekWidget()
    const layout = dualInstanceLayout('r57.interactions/widgets/seek_control')
    await writeFiles(dir, {
      'manifest.json': manifest,
      'widgets/seek_control.json': widget,
      'layouts/player_frag.json': layout
    })

    const built = await buildProject(dir, {write: false})
    ok(built.bytes.byteLength > 0)

    const preview = await createVisualPreviewServer(dir)
    try {
      const doc = await preview.readDocument('r57.interactions/layouts/player_frag')
      ok(doc)
      equal(doc.error, undefined)
    } finally {
      preview.server.close()
    }
  })
})

test('rejects competing numeric writes on one gesture in build, preview, and vite', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest()
    const widget = validSeekWidget({
      gestures: [
        {
          id: 'bar',
          kind: 'drag',
          axis: 'x',
          bindings: [
            {event: 'update', action: 'player.seek', mapping: makeRatioMapping('progress')},
            {event: 'end', action: 'player.setVolume', mapping: makeRatioMapping('progress')}
          ]
        }
      ]
    })
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
    await writeFiles(dir, {
      'manifest.json': manifest,
      'widgets/seek_control.json': widget,
      'layouts/player_frag.json': layout,
      'src/widgets/seek_control.mjs': `export default ${JSON.stringify(widget)}\n`,
      'src/layouts/player_frag.mjs': `export default ${JSON.stringify(layout)}\n`
    })

    await rejects(() => buildProject(dir, {write: false}), /competing numeric bindings/u)

    const preview = await createVisualPreviewServer(dir)
    try {
      const doc = await preview.readDocument('r57.interactions/layouts/player_frag')
      ok(doc?.error)
      match(doc.error.message, /competing numeric bindings/u)
    } finally {
      preview.server.close()
    }

    await rejects(() => compileVisualSources({root: dir}), /competing numeric bindings/u)
  })
})

test('rejects duplicate ratio gesture kind for same action', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest()
    const widget = validSeekWidget({
      gestures: [
        {
          id: 'dial_a',
          kind: 'rotation',
          bindings: [{event: 'end', action: 'player.seek', mapping: makeRatioMapping('angle')}]
        },
        {
          id: 'dial_b',
          kind: 'rotation',
          bindings: [{event: 'end', action: 'player.seek', mapping: makeRatioMapping('angle')}]
        }
      ]
    })
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
    await writeFiles(dir, {
      'manifest.json': manifest,
      'widgets/seek_control.json': widget,
      'layouts/player_frag.json': layout
    })

    await rejects(() => buildProject(dir, {write: false}), /multiple "dial" gestures for "player\.seek"/u)
  })
})

test('rejects conflicting duplicate tap commands in one gesture widget', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest()
    const widget = validSeekWidget({
      gestures: [
        {
          id: 'dial',
          kind: 'rotation',
          bindings: [
            {event: 'end', action: 'player.seek', mapping: makeRatioMapping('angle')},
            {event: 'tap', action: 'player.toggle'}
          ]
        },
        {
          id: 'bar',
          kind: 'drag',
          axis: 'x',
          bindings: [
            {event: 'end', action: 'player.seek', mapping: makeRatioMapping('progress')},
            {event: 'tap', action: 'player.toggle'}
          ]
        }
      ]
    })
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
    await writeFiles(dir, {
      'manifest.json': manifest,
      'widgets/seek_control.json': widget,
      'layouts/player_frag.json': layout
    })

    await rejects(() => buildProject(dir, {write: false}), /conflicting duplicate tap command "player\.toggle"/u)
  })
})

test('rejects distinct conflicting tap commands on one gesture widget across build, preview, and vite', async () => {
  const cases: {name: string; gestures: unknown[]; expected: RegExp}[] = [
    {
      name: 'different tap actions across two gestures',
      gestures: [
        {
          id: 'dial',
          kind: 'rotation',
          bindings: [
            {event: 'end', action: 'player.seek', mapping: makeRatioMapping('angle')},
            {event: 'tap', action: 'player.toggle'}
          ]
        },
        {
          id: 'bar',
          kind: 'drag',
          axis: 'x',
          bindings: [
            {event: 'end', action: 'player.seek', mapping: makeRatioMapping('progress')},
            {event: 'tap', action: 'player.next'}
          ]
        }
      ],
      expected: /conflicting tap commands "player\.toggle" and "player\.next"/u
    },
    {
      name: 'different tap actions on the same gesture',
      gestures: [
        {
          id: 'dial',
          kind: 'rotation',
          bindings: [
            {event: 'end', action: 'player.seek', mapping: makeRatioMapping('angle')},
            {event: 'tap', action: 'player.toggle'},
            {event: 'tap', action: 'player.previous'}
          ]
        }
      ],
      expected: /conflicting tap commands "player\.toggle" and "player\.previous"/u
    },
    {
      name: 'same tap action with distinct values',
      gestures: [
        {
          id: 'dial',
          kind: 'rotation',
          bindings: [
            {event: 'end', action: 'player.seek', mapping: makeRatioMapping('angle')},
            {event: 'tap', action: 'player.seek', value: 0},
            {event: 'tap', action: 'player.seek', value: 0.5}
          ]
        }
      ],
      expected: /conflicting tap commands "player\.seek" and "player\.seek"/u
    }
  ]

  for (const item of cases) {
    await withTempProject(async dir => {
      const manifest = makeManifest()
      const widget = validSeekWidget({gestures: item.gestures})
      const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
      await writeFiles(dir, {
        'manifest.json': manifest,
        'widgets/seek_control.json': widget,
        'layouts/player_frag.json': layout,
        'src/widgets/seek_control.mjs': `export default ${JSON.stringify(widget)}\n`,
        'src/layouts/player_frag.mjs': `export default ${JSON.stringify(layout)}\n`
      })

      await rejects(() => buildProject(dir, {write: false}), item.expected, item.name)

      const preview = await createVisualPreviewServer(dir)
      try {
        const doc = await preview.readDocument('r57.interactions/layouts/player_frag')
        ok(doc?.error, item.name)
        match(doc.error.message, item.expected)
      } finally {
        preview.server.close()
      }

      await rejects(() => compileVisualSources({root: dir}), item.expected, item.name)
    })
  }
})

test('rejects gesture widget missing focusable:true with widget ref and layout node path', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest()
    const widget = validSeekWidget({focusable: false})
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
    await writeFiles(dir, {
      'manifest.json': manifest,
      'widgets/seek_control.json': widget,
      'layouts/player_frag.json': layout
    })

    await rejects(() => buildProject(dir, {write: false}), /r57\.interactions\/widgets\/seek_control.*focusable: true.*root\.children\[0\]/u)

    const preview = await createVisualPreviewServer(dir)
    try {
      const doc = await preview.readDocument('r57.interactions/layouts/player_frag')
      ok(doc?.error)
      match(doc.error.message, /r57\.interactions\/widgets\/seek_control/u)
      match(doc.error.field ?? '', /root\.children\[0\]/u)
    } finally {
      preview.server.close()
    }
  })
})

test('rejects gesture widget with blank accessibleName with widget ref and layout node path', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest()
    const widget = validSeekWidget({accessibleName: '   '})
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
    await writeFiles(dir, {
      'manifest.json': manifest,
      'widgets/seek_control.json': widget,
      'layouts/player_frag.json': layout
    })

    await rejects(() => buildProject(dir, {write: false}), /r57\.interactions\/widgets\/seek_control.*accessibleName.*root\.children\[0\]/u)
  })
})

test('rejects cyclic same-package widget references', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest({
      widgets: [
        {id: 'a', title: 'A', entry: 'widgets/a.json'},
        {id: 'b', title: 'B', entry: 'widgets/b.json'}
      ]
    })
    const widgetA = {
      schema: 1,
      surface: 'player',
      accessibleName: 'A',
      root: {type: 'widget', id: 'to_b', ref: 'r57.interactions/widgets/b'}
    }
    const widgetB = {
      schema: 1,
      surface: 'player',
      accessibleName: 'B',
      root: {type: 'widget', id: 'to_a', ref: 'r57.interactions/widgets/a'}
    }
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/a')
    await writeFiles(dir, {
      'manifest.json': manifest,
      'widgets/a.json': widgetA,
      'widgets/b.json': widgetB,
      'layouts/player_frag.json': layout
    })

    await rejects(() => buildProject(dir, {write: false}), /Cyclic widget reference "r57\.interactions\/widgets\/a"/u)
  })
})

test('rejects missing player.control permission via SDK validation', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest({permissions: []})
    const widget = validSeekWidget()
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
    await writeFiles(dir, {
      'manifest.json': manifest,
      'widgets/seek_control.json': widget,
      'layouts/player_frag.json': layout,
      'src/widgets/seek_control.mjs': `export default ${JSON.stringify(widget)}\n`,
      'src/layouts/player_frag.mjs': `export default ${JSON.stringify(layout)}\n`
    })

    await rejects(() => buildProject(dir, {write: false}), /Action permission is not declared/u)

    const preview = await createVisualPreviewServer(dir)
    try {
      const doc = await preview.readDocument('r57.interactions/widgets/seek_control')
      ok(doc?.error)
      match(doc.error.message, /Action permission is not declared/u)
    } finally {
      preview.server.close()
    }

    await rejects(() => compileVisualSources({root: dir}), /Action permission is not declared/u)
  })
})

test('preserves exact bytes and skips fragment-only checker for non-fragment layouts', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest()
    const widget = validSeekWidget({focusable: false})
    const plainLayout = '{\n  "schema": 1,\n  "surface": "player",\n  "root": {\n    "type": "widget",\n    "id": "w",\n    "ref": "r57.interactions/widgets/seek_control"\n  }\n}\n'
    await writeFiles(dir, {
      'manifest.json': manifest,
      'widgets/seek_control.json': widget,
      'layouts/player_frag.json': plainLayout
    })

    const built = await buildProject(dir, {write: false})
    const archived = readPluginArchive(built.bytes)
    const entry = archived.files.get('layouts/player_frag.json')
    ok(entry)
    deepStrictEqual(Buffer.from(entry), Buffer.from(plainLayout))
    const rawFromDisk = await readFile(join(dir, 'layouts/player_frag.json'))
    deepStrictEqual(Buffer.from(entry), rawFromDisk)
  })
})

test('mixed vite layout + static json widget enforces interaction checks before writing files', async () => {
  const cases: {name: string; widget: Record<string, unknown>; expected: RegExp}[] = [
    {
      name: 'focusable false',
      widget: validSeekWidget({focusable: false}),
      expected: /focusable: true/u
    },
    {
      name: 'competing numeric bindings',
      widget: validSeekWidget({
        gestures: [
          {
            id: 'bar',
            kind: 'drag',
            axis: 'x',
            bindings: [
              {event: 'update', action: 'player.seek', mapping: makeRatioMapping('progress')},
              {event: 'end', action: 'player.setVolume', mapping: makeRatioMapping('progress')}
            ]
          }
        ]
      }),
      expected: /competing numeric bindings/u
    }
  ]

  for (const item of cases) {
    await withTempProject(async dir => {
      const manifest = makeManifest()
      const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
      await writeFiles(dir, {
        'manifest.json': manifest,
        'widgets/seek_control.json': item.widget,
        'src/layouts/player_frag.mjs': `export default ${JSON.stringify(layout)}\n`
      })

      await rejects(() => compileVisualSources({root: dir}), item.expected, item.name)
      await rejects(() => readFile(join(dir, 'layouts/player_frag.json'), 'utf8'), {code: 'ENOENT'})
    })
  }
})

test('mixed static json layout + vite widget enforces interaction checks before writing files', async () => {
  const cases: {name: string; widget: Record<string, unknown>; expected: RegExp}[] = [
    {
      name: 'focusable false',
      widget: validSeekWidget({focusable: false}),
      expected: /focusable: true/u
    },
    {
      name: 'competing numeric bindings',
      widget: validSeekWidget({
        gestures: [
          {
            id: 'bar',
            kind: 'drag',
            axis: 'x',
            bindings: [
              {event: 'update', action: 'player.seek', mapping: makeRatioMapping('progress')},
              {event: 'end', action: 'player.setVolume', mapping: makeRatioMapping('progress')}
            ]
          }
        ]
      }),
      expected: /competing numeric bindings/u
    }
  ]

  for (const item of cases) {
    await withTempProject(async dir => {
      const manifest = makeManifest()
      const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
      await writeFiles(dir, {
        'manifest.json': manifest,
        'layouts/player_frag.json': layout,
        'src/widgets/seek_control.mjs': `export default ${JSON.stringify(item.widget)}\n`
      })

      await rejects(() => compileVisualSources({root: dir}), item.expected, item.name)
      await rejects(() => readFile(join(dir, 'widgets/seek_control.json'), 'utf8'), {code: 'ENOENT'})
    })
  }
})

test('resolves vite widget by manifest entry when filename differs from contribution id', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest({
      widgets: [{id: 'seek_control', title: 'Seek', entry: 'widgets/renamed_seek.json'}]
    })
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
    const validWidget = validSeekWidget()
    await writeFiles(dir, {
      'manifest.json': manifest,
      'src/widgets/renamed_seek.mjs': `export default ${JSON.stringify(validWidget)}\n`,
      'src/layouts/player_frag.mjs': `export default ${JSON.stringify(layout)}\n`
    })

    const compiled = await compileVisualSources({root: dir})
    ok(compiled.some(item => item.category === 'widgets' && item.id === 'seek_control'))
    const built = await buildProject(dir, {write: false})
    ok(built.bytes.byteLength > 0)

    const preview = await createVisualPreviewServer(dir)
    try {
      const doc = await preview.readDocument('r57.interactions/layouts/player_frag')
      ok(doc)
      equal(doc.error, undefined)
    } finally {
      preview.server.close()
    }
  })

  await withTempProject(async dir => {
    const manifest = makeManifest({
      widgets: [{id: 'seek_control', title: 'Seek', entry: 'widgets/renamed_seek.json'}]
    })
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
    const invalidWidget = validSeekWidget({focusable: false})
    await writeFiles(dir, {
      'manifest.json': manifest,
      'src/widgets/renamed_seek.mjs': `export default ${JSON.stringify(invalidWidget)}\n`,
      'src/layouts/player_frag.mjs': `export default ${JSON.stringify(layout)}\n`
    })

    await rejects(() => compileVisualSources({root: dir}), /r57\.interactions\/widgets\/seek_control.*focusable: true/u)
    await rejects(() => readFile(join(dir, 'widgets/renamed_seek.json'), 'utf8'), {code: 'ENOENT'})
    await rejects(() => readFile(join(dir, 'layouts/player_frag.json'), 'utf8'), {code: 'ENOENT'})
  })
})

test('vite keeps legacy compilation without manifest.json and rejects path traversal entries', async () => {
  await withTempProject(async dir => {
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
    await writeFiles(dir, {
      'src/layouts/player_frag.mjs': `export default ${JSON.stringify(layout)}\n`
    })

    const compiled = await compileVisualSources({root: dir})
    equal(compiled.length, 1)
    const emitted = JSON.parse(await readFile(join(dir, 'layouts/player_frag.json'), 'utf8')) as {fragments?: unknown}
    equal('fragments' in emitted, false)
  })

  await withTempProject(async dir => {
    const manifest = makeManifest({
      widgets: [{id: 'seek_control', title: 'Seek', entry: '../escape.json'}]
    })
    const layout = fragmentLayoutWithWidget('r57.interactions/widgets/seek_control')
    await writeFiles(dir, {
      'manifest.json': manifest,
      'src/layouts/player_frag.mjs': `export default ${JSON.stringify(layout)}\n`
    })

    await rejects(
      () => compileVisualSources({root: dir}),
      err => err instanceof contract.PluginError && err.code === 'invalid_argument' && /Invalid plugin manifest/u.test(err.message)
    )
    await rejects(() => readFile(join(dir, 'layouts/player_frag.json'), 'utf8'), {code: 'ENOENT'})
  })
})
