import {deepStrictEqual, match, ok, rejects, throws} from 'node:assert/strict'
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import test from 'node:test'
import {assertFragmentInteractions, collectLayoutWidgetRefs} from './dist/fragment-interactions.mjs'
import {expandLayoutFragments} from './dist/fragments.mjs'
import {buildProject} from './dist/project.mjs'
import {compileVisualSources} from './dist/vite.mjs'
import {readSafePackageFile} from './dist/visual-documents.mjs'

async function withTempProject(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-r57-resolution-'))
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
  const id = options.id ?? 'r57.resolution'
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
        id: 'bar',
        kind: 'drag',
        axis: 'x',
        bindings: [{event: 'end', action: 'player.seek', mapping: makeRatioMapping('progress')}]
      }
    ],
    ...overrides
  }
}

function fragmentLayoutWithNode(node: Record<string, unknown>): Record<string, unknown> {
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
            body: node
          }
        }
      ]
    }
  }
}

test('collectLayoutWidgetRefs recognizes widget and component refs to widgets while ignoring host and effects', () => {
  const layout = {
    root: {
      type: 'column',
      children: [
        {type: 'widget', id: 'w1', ref: 'r57.resolution/widgets/seek_control'},
        {type: 'component', id: 'c1', ref: 'r57.resolution/widgets/volume_dial'},
        {type: 'component', id: 'c2', ref: 'other.pkg/widgets/external_knob'},
        {type: 'component', id: 'c3', ref: 'r57.resolution/effects/glow'},
        {type: 'component', id: 'c4', ref: 'host/controls/play'}
      ]
    }
  }
  deepStrictEqual(collectLayoutWidgetRefs(layout), ['r57.resolution/widgets/seek_control', 'r57.resolution/widgets/volume_dial', 'other.pkg/widgets/external_knob'])
})

test('assertFragmentInteractions validates component widget refs and preserves external refs', () => {
  const badWidget = validSeekWidget({focusable: false})
  const documents = new Map<string, unknown>([['r57.resolution/widgets/seek_control', badWidget]])
  const layoutWithBadComponent = fragmentLayoutWithNode({
    type: 'component',
    id: 'seek_comp',
    ref: 'r57.resolution/widgets/seek_control'
  })
  throws(() => assertFragmentInteractions(expandLayoutFragments(layoutWithBadComponent), {documents, pluginId: 'r57.resolution'}), /focusable: true/)

  const layoutWithExternal = fragmentLayoutWithNode({
    type: 'component',
    id: 'ext_comp',
    ref: 'other.pkg/widgets/remote_control'
  })
  assertFragmentInteractions(expandLayoutFragments(layoutWithExternal), {documents: new Map(), pluginId: 'r57.resolution'})

  const layoutWithMissingLocal = fragmentLayoutWithNode({
    type: 'component',
    id: 'missing_comp',
    ref: 'r57.resolution/widgets/missing_local'
  })
  throws(() => assertFragmentInteractions(expandLayoutFragments(layoutWithMissingLocal), {documents: new Map(), pluginId: 'r57.resolution'}), /Missing widget document "r57\.resolution\/widgets\/missing_local"/)
})

test('compileVisualSources rejects missing local widget without backfilling from unmatched pending source', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest({
      widgets: [{id: 'sub-seek', title: 'Seek', entry: 'widgets/declared_seek.json'}]
    })
    const layout = fragmentLayoutWithNode({
      type: 'component',
      id: 'seek_comp',
      ref: 'r57.resolution/widgets/sub-seek'
    })
    await writeFiles(dir, {
      'manifest.json': manifest,
      'layouts/player_frag.json': layout,
      'src/layouts/player_frag.ts': `export default ${JSON.stringify(layout, null, 2)}\n`,
      'src/widgets/sub/seek.ts': `export default ${JSON.stringify(validSeekWidget(), null, 2)}\n`
    })

    await rejects(
      () => compileVisualSources({root: dir}),
      error => {
        match(String(error), /Missing widget document "r57\.resolution\/widgets\/sub-seek"/)
        return true
      }
    )
  })
})

test('compileVisualSources rejects multiple sources producing the same entry', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest()
    const widget = validSeekWidget()
    await writeFiles(dir, {
      'manifest.json': manifest,
      'src/widgets/seek_control.ts': `export default ${JSON.stringify(widget, null, 2)}\n`,
      'src/widgets/seek_control.mjs': `export default ${JSON.stringify(widget, null, 2)}\n`
    })

    await rejects(
      () => compileVisualSources({root: dir}),
      error => {
        match(String(error), /Multiple visual sources produce widgets\/seek_control\.json/)
        return true
      }
    )
  })
})

test('compileVisualSources validates SDK permissions on static widgets', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest({permissions: []})
    const widget = validSeekWidget()
    const layout = fragmentLayoutWithNode({
      type: 'widget',
      id: 'seek_node',
      ref: 'r57.resolution/widgets/seek_control'
    })
    await writeFiles(dir, {
      'manifest.json': manifest,
      'widgets/seek_control.json': widget,
      'src/layouts/player_frag.ts': `export default ${JSON.stringify(layout, null, 2)}\n`
    })

    await rejects(
      () => compileVisualSources({root: dir}),
      error => {
        match(String(error), /Invalid widgets document widgets\/seek_control\.json/)
        return true
      }
    )
  })
})

test('buildProject rejects missing local widget referenced by component node in expanded layout', async () => {
  await withTempProject(async dir => {
    const manifest = makeManifest()
    const layout = fragmentLayoutWithNode({
      type: 'component',
      id: 'seek_comp',
      ref: 'r57.resolution/widgets/seek_control'
    })
    await writeFiles(dir, {
      'manifest.json': manifest,
      'layouts/player_frag.json': layout
    })

    await rejects(
      () => buildProject(dir, {write: false}),
      error => {
        match(String(error), /Missing widget document "r57\.resolution\/widgets\/seek_control"/)
        return true
      }
    )
  })
})

test('readSafePackageFile rejects symlinked ancestor directory escaping root and allows symlinked root alias', async () => {
  await withTempProject(async dir => {
    const projectRoot = join(dir, 'project')
    const outsideDir = join(dir, 'outside')
    const rootAlias = join(dir, 'root-alias')
    await writeFiles(projectRoot, {
      'widgets/ok.json': '{"ok":true}\n'
    })
    await writeFiles(outsideDir, {
      'secret.json': '{"secret":true}\n'
    })
    await symlink(outsideDir, join(projectRoot, 'escape'), 'junction')
    await symlink(projectRoot, rootAlias, 'junction')

    const allowed = await readSafePackageFile(rootAlias, 'widgets/ok.json')
    ok(allowed && JSON.parse(allowed).ok === true)

    await rejects(
      () => readSafePackageFile(projectRoot, 'escape/secret.json'),
      error => {
        match(String(error), /Invalid contribution path: escape\/secret\.json/)
        return true
      }
    )
  })
})
