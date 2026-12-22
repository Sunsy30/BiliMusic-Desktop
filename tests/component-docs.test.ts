import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {test} from 'vitest'
import {componentDocs, components, validateComponentDocs} from '../scripts/plugins/contracts.mjs'
import {packIssues} from '../scripts/plugins/check-npm-pack.mjs'

const repoRoot = resolve('.')
const cloneDocs = () => structuredClone(componentDocs) as Record<string, import('../scripts/plugins/contracts.mjs').MutableComponentDoc>
const errorsFor = (mutate: (docs: Record<string, import('../scripts/plugins/contracts.mjs').MutableComponentDoc>) => void, label = '') => {
  const docs = cloneDocs()
  mutate(docs)
  return validateComponentDocs(components, docs).join('\n') + (label ? '\n' + label : '')
}

test('componentDocs covers every component, prop, nested field and event', () => {
  assert.deepEqual(validateComponentDocs(components, componentDocs), [])
  assert.deepEqual(Object.keys(componentDocs), Object.keys(components))
  assert.equal(Object.keys(components).length, 23)
  assert.deepEqual(Object.keys(componentDocs.DialogFooter.props), [])
  assert.deepEqual(Object.keys(componentDocs.DialogFooter.events), [])
})

test('componentDocs rejects missing, stale, empty, placeholder and internal-only docs', () => {
  assert.match(
    errorsFor(docs => delete docs.Stack.summary),
    /Component Stack: summary/
  )
  assert.match(
    errorsFor(docs => (docs.Stack.summary = '')),
    /Component Stack: summary must not be empty/
  )
  assert.match(
    errorsFor(docs => (docs.Stack.summary = 'TODO')),
    /Component Stack: summary must not be placeholder/
  )
  assert.match(
    errorsFor(docs => (docs.Stack.summary = '@internal 隐藏说明')),
    /Component Stack: summary must not use @internal/
  )
  assert.match(
    errorsFor(docs => (docs.Stack.summary = 'Stack')),
    /Component Stack: summary must not repeat its name/
  )
  assert.match(
    errorsFor(docs => delete docs.Stack.props.gap),
    /Component Stack: missing prop documentation for gap/
  )
  assert.match(
    errorsFor(docs => (docs.Stack.props.stale = '额外的旧属性说明')),
    /Component Stack: stale prop documentation for stale/
  )
  assert.match(
    errorsFor(docs => (docs.Grid.props.minColumnWidth = '')),
    /Component Grid: prop minColumnWidth must not be empty/
  )
  assert.match(
    errorsFor(docs => delete docs.Grid.props.minColumnWidth),
    /Component Grid: missing prop documentation for minColumnWidth/
  )
  assert.match(
    errorsFor(docs => delete docs.Tabs.props['items.label']),
    /Component Tabs: missing prop documentation for items\.label/
  )
  assert.match(
    errorsFor(docs => delete docs.Menu.props['trigger.icon']),
    /Component Menu: missing prop documentation for trigger\.icon/
  )
  assert.match(
    errorsFor(docs => (docs.Stack.props.direction = 'direction')),
    /Component Stack: prop direction must not repeat its name/
  )
  assert.match(
    errorsFor(docs => delete docs.TrackList.events.press),
    /Component TrackList: missing event documentation for press/
  )
  assert.match(
    errorsFor(docs => (docs.Button.events.click = '额外的点击事件说明')),
    /Component Button: stale event documentation for click/
  )
  assert.match(
    errorsFor(docs => (docs.Input.events.input = '待补充')),
    /Component Input: event input must not be placeholder/
  )
  assert.match(
    errorsFor(docs => (docs.Stack.children = '')),
    /Component Stack: children rule must not be empty/
  )
  assert.match(
    errorsFor(docs => (docs.Stack.constraints = [])),
    /Component Stack: constraints must be a non-empty array/
  )
  assert.match(
    errorsFor(docs => (docs.Stack.constraints[0] = 'TODO')),
    /Component Stack: constraint 1 must not be placeholder/
  )
  assert.match(
    errorsFor(docs => delete docs.Stack.example),
    /Component Stack: example or reference is required/
  )
  assert.match(
    errorsFor(docs => (docs.Stack.reference = '...')),
    /Component Stack: reference must not be placeholder/
  )
  assert.match(
    errorsFor(docs => delete docs.DialogFooter),
    /Missing component documentation for DialogFooter/
  )
  assert.match(
    errorsFor(docs => (docs.Extra = docs.Stack)),
    /Unexpected component documentation for Extra/
  )
  assert.match(
    errorsFor(docs => (docs.Stack.notes = '额外的说明字段')),
    /Component Stack: unknown documentation field notes/
  )
})

test('generated registry preserves component, prop and event documentation', async () => {
  const registry = await readFile('packages/plugin-ui/src/registry.mts', 'utf8')
  const modelsStart = registry.indexOf('export type Models = {')
  assert.ok(modelsStart > 0)
  const modelsBlock = registry.slice(modelsStart, registry.indexOf('export const bindings =', modelsStart))
  for (const [name, doc] of Object.entries(componentDocs)) {
    assert.ok(registry.includes(`export type ${name}Props =`), `missing ${name}Props`)
    assert.ok(registry.includes(`@remarks\n * ${doc.children}`), `${name} JSDoc missing children rule`)
    for (const constraint of doc.constraints) assert.ok(registry.includes(`* - ${constraint}`), `${name} JSDoc missing constraint`)
    assert.ok(registry.includes(doc.example), `${name} JSDoc missing example`)
    assert.ok(registry.includes(doc.summary), `${name} JSDoc missing summary`)
    for (const text of Object.values(doc.props)) assert.ok(registry.includes(`/** ${text} */`), `${name} prop JSDoc missing: ${text}`)
    for (const [event, text] of Object.entries(doc.events)) {
      assert.ok(registry.includes(`/** ${text} */`), `${name} event JSDoc missing: ${event}`)
      const action = 'on' + event[0].toUpperCase() + event.slice(1)
      assert.ok(modelsBlock.includes(action + '?:'), `Models missing ${name}.${action}`)
    }
  }
})

test('compiled registry declaration preserves component documentation', async () => {
  const registryDeclaration = await readFile('packages/plugin-ui/registry.d.mts', 'utf8')
  for (const [name, doc] of Object.entries(componentDocs)) {
    assert.ok(registryDeclaration.includes(doc.summary), `${name} summary lost in registry.d.mts`)
    for (const text of Object.values(doc.props)) assert.ok(registryDeclaration.includes(text), `${name} prop docs lost in registry.d.mts`)
    for (const text of Object.values(doc.events)) assert.ok(registryDeclaration.includes(text), `${name} event docs lost in registry.d.mts`)
  }
})

test('generated PROTOCOLS docs include every component section and detail', async () => {
  const protocols = await readFile('docs/plugin-platform/PROTOCOLS.md', 'utf8')
  assert.match(protocols, /^## 组件文档$/m)
  assert.ok(protocols.includes('以下内容由 `scripts/plugins/contracts.mjs` 的 `componentDocs` 生成'))
  for (const [name, doc] of Object.entries(componentDocs)) {
    const anchor = `<a id="component-${name.toLowerCase()}"></a>`
    assert.ok(protocols.includes(anchor), `missing ${anchor}`)
    assert.ok(protocols.includes(`### ${name}`), `missing ${name} section`)
    assert.ok(protocols.includes(doc.summary), `missing ${name} summary in PROTOCOLS.md`)
    assert.ok(protocols.includes(doc.children), `missing ${name} children rule in PROTOCOLS.md`)
    for (const constraint of doc.constraints) assert.ok(protocols.includes(constraint), `missing ${name} constraint in PROTOCOLS.md`)
    for (const [prop, text] of Object.entries(doc.props)) {
      assert.ok(protocols.includes('`' + prop + '`'), `missing ${name}.${prop} in PROTOCOLS.md`)
      assert.ok(protocols.includes(text.replaceAll('|', '\\|')), `missing ${name}.${prop} docs in PROTOCOLS.md`)
    }
    for (const [event, text] of Object.entries(doc.events)) {
      assert.ok(protocols.includes('`' + event + '`'), `missing ${name}.${event} in PROTOCOLS.md`)
      assert.ok(protocols.includes(text.replaceAll('|', '\\|')), `missing ${name}.${event} docs in PROTOCOLS.md`)
    }
  }
})

test('component docs stay out of runtime metadata, fixtures and Rust outputs', async () => {
  const registry = await readFile('packages/plugin-ui/src/registry.mts', 'utf8')
  const bindingsStart = registry.indexOf('export const bindings =')
  const bindingsEnd = registry.indexOf('export const limits =', bindingsStart)
  const bindingsBlock = registry.slice(bindingsStart, bindingsEnd)
  for (const text of Object.values(componentDocs).map(doc => doc.summary)) assert.ok(!bindingsBlock.includes(text))
  const fixtureText = await readFile('tests/fixtures/ui-plugin/protocols.json', 'utf8')
  const fixture = JSON.parse(fixtureText) as {components: Record<string, Record<string, unknown>>}
  for (const [name, value] of Object.entries(fixture.components)) {
    assert.ok(
      Object.keys(value).every(key => ['events', 'children', 'capability'].includes(key)),
      `${name} runtime metadata leaked docs`
    )
  }
  assert.deepEqual(Object.keys(fixture.components.Stack).sort(), ['children', 'events'])
  assert.ok(!fixtureText.includes('componentDocs'))
  assert.ok(!fixtureText.includes(componentDocs.Stack.summary))
  const rust = await readFile('src-tauri/src/infrastructure/plugins/contracts_generated.rs', 'utf8')
  assert.ok(!rust.includes(componentDocs.Stack.summary))
  const runtime = await import('../packages/plugin-ui/registry.mjs')
  assert.deepEqual(runtime.bindings.Stack, {events: [], children: true})
  assert.equal(Object.keys(runtime.bindings).length, Object.keys(components).length)
})

test('the contract generator fails validation before writing when a prop doc is removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'component-docs-'))
  try {
    const files = ['.oxfmtrc.json', 'scripts/doc-quality.mjs', 'scripts/plugins/contracts.mjs', 'scripts/plugins/generate-contracts.mjs']
    for (const file of files) {
      const target = join(root, file)
      await mkdir(dirname(target), {recursive: true})
      await copyFile(join(repoRoot, file), target)
    }
    await symlink(join(repoRoot, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    const contractsPath = join(root, 'scripts/plugins/contracts.mjs')
    const contracts = await readFile(contractsPath, 'utf8')
    const line = "      direction: '主轴方向；默认 `column`，`row` 时水平排列。',\n"
    assert.ok(contracts.includes(line))
    await writeFile(contractsPath, contracts.replace(line, ''))
    const result = spawnSync(process.execPath, ['scripts/plugins/generate-contracts.mjs', '--check'], {cwd: root, encoding: 'utf8'})
    assert.equal(result.status, 1, result.stderr || result.stdout)
    assert.match(result.stderr, /Invalid component docs/)
    assert.match(result.stderr, /Component Stack: missing prop documentation for direction/)
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})

test('the plugin-ui tarball still allows declaration files in its whitelist', () => {
  assert.deepEqual(packIssues('plugin-ui', ['package.json', 'LICENSE', 'README.md', 'index.mjs', 'index.d.mts', 'preact.mjs', 'preact.d.mts', 'registry.mjs', 'registry.d.mts', 'transfer.mjs']), [])
})
