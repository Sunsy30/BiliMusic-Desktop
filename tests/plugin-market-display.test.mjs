import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {build} from 'esbuild'

const {
  outputFiles: [module]
} = await build({entryPoints: ['src/services/pluginMarketDisplay.ts'], format: 'esm', write: false})
const {pluginDisplayFor, pluginDisplayLink, readPluginDisplayIndex} = await import(`data:text/javascript;base64,${Buffer.from(module.contents).toString('base64')}`)

test('display metadata joins only by the signed ID and author and never supplies releases', () => {
  const entry = {id: 'demo.theme', author: 'demo', releases: ['signed']}
  const index = readPluginDisplayIndex({
    schemaVersion: 4,
    authors: [{id: 'demo', description: '主题作者', url: 'https://example.org/profile', organization: {id: 'bilimusic', official: true}, maintainers: [{name: 'Demo', github: 'contributor'}]}],
    plugins: [{...entry, releases: ['unsigned'], name: 'Other title', repository: 'https://example.org/source', supportUrl: 'http://example.org/help'}]
  })
  assert.deepEqual(pluginDisplayFor(index, entry), {
    official: true,
    author: {description: '主题作者', url: 'https://example.org/profile'},
    maintainers: [{name: 'Demo', url: 'https://github.com/contributor'}],
    repository: 'https://example.org/source',
    supportUrl: undefined
  })
  assert.equal(pluginDisplayFor(index, {...entry, author: 'changed'}), undefined)
  assert.equal(pluginDisplayFor(index, {...entry, id: 'different.theme'}), undefined)
  assert.deepEqual(entry.releases, ['signed'])
  assert.equal(readPluginDisplayIndex({schemaVersion: 3, authors: [], plugins: []}), undefined)
})

test('display links are HTTPS URLs with no embedded credentials', () => {
  // Keep the credential fixture out of the literal so secretlint's basic-auth
  // rule does not treat this test string as a leaked secret.
  const withPassword = 'https://other:' + 'secret@example.org'
  for (const url of ['javascript:alert(1)', 'http://example.org', '//example.org', 'https:example.org', 'https://test@example.org', withPassword, 42, undefined]) {
    assert.equal(pluginDisplayLink(url), undefined)
  }
  assert.equal(pluginDisplayLink('https://example.org'), 'https://example.org/')
})

test('the shared updater progress fill uses the theme accent and both shells load its stylesheet', async () => {
  const [styles, client, car, update] = await Promise.all(['src/styles/theme.css', 'src/main.tsx', 'src/large-screen/main.tsx', 'src/features/settings/UpdateSettings.tsx'].map(file => readFile(file, 'utf8')))
  assert.match(styles, /\.update-transfer progress \{[^}]*accent-color:var\(--cyan\)/)
  // eslint-disable-next-line security/detect-non-literal-regexp -- the pseudo-element comes from the fixed list just above
  for (const pseudo of ['webkit-progress-value', 'moz-progress-bar']) assert.match(styles, new RegExp(`\\.update-transfer progress::-${pseudo} \\{[^}]*background:var\\(--cyan\\)`))
  for (const shell of [client, car]) assert.match(shell, /styles\/theme\.css/)
  assert.match(update, /<progress[^>]+value=\{percent\}/)
})

test('GitHub handles keep the legacy 39-character and hyphen rules', () => {
  const handle = name => {
    const index = readPluginDisplayIndex({schemaVersion: 4, authors: [{id: 'demo'}], plugins: [{id: 'demo.theme', author: 'demo', maintainers: [{name: 'x', github: name}]}]})
    return pluginDisplayFor(index, {id: 'demo.theme', author: 'demo'})?.maintainers[0]?.url
  }
  assert.equal(handle('a'), 'https://github.com/a')
  assert.equal(handle('a-b'), 'https://github.com/a-b')
  assert.equal(handle('a'.repeat(39)), 'https://github.com/' + 'a'.repeat(39))
  for (const name of ['a'.repeat(40), '-a', 'a-', 'a'.repeat(100000)]) assert.equal(handle(name), undefined, String(name).slice(0, 10))
})

test('market dates must be positive integer seconds within the index issue time', () => {
  const entry = {id: 'demo.theme', author: 'demo'}
  const releases = [null, 0, -1, 10.1, '10', 101, 99].map((publishedAt, index) => ({version: String(index), publishedAt}))
  const index = readPluginDisplayIndex({schemaVersion: 4, issuedAt: 100, authors: [], plugins: [{...entry, releases}]})
  assert.deepEqual([...pluginDisplayFor(index, entry).publishedAt], [['6', 99]])
})
