import {readdir, readFile, mkdir, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readPluginArchive} from '@bilimusic/plugin-tools/core'

export async function templateRegistry(run, root) {
  const registry = join(run, 'registry-source')
  const packageSha256 = {}
  const json = (file, value) => writeFile(file, JSON.stringify(value))
  await mkdir(join(registry, 'authors'), {recursive: true})
  await json(join(registry, 'registry.json'), {schemaVersion: 1, revoked: []})
  await json(join(registry, 'authors/fixture.json'), {id: 'fixture', name: '测试作者', description: '本地模板验证'})
  for (const framework of ['preact', 'js', 'svelte', 'vue']) {
    const dir = join(root, 'standard-' + framework, 'dist/plugin/production')
    const archives = (await readdir(dir)).filter(file => file.endsWith('.bmplugin'))
    assert.equal(archives.length, 1)
    const bytes = await readFile(join(dir, archives[0]))
    const {manifest} = readPluginArchive(bytes)
    const {id, format, version, hostApiVersion, platforms, minAppVersion, permissions} = manifest
    assert.equal(id, 'fixture.standard' + framework)
    const dest = join(registry, 'packages', id)
    await mkdir(dest, {recursive: true})
    await json(join(dest, 'plugin.json'), {id, author: 'fixture', name: framework, description: '标准页模板测试', category: 'tool', keywords: [], releases: [{format, version, hostApiVersion, platforms, minAppVersion, permissions, changelog: ['本地验收。']}]})
    await writeFile(join(dest, version + '.bmplugin'), bytes)
    packageSha256[id] = createHash('sha256').update(bytes).digest('hex')
  }
  return {registry, packageSha256}
}
