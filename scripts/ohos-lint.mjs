// Runs DevEco Studio's Code Linter over the shared ArkTS sources.
//
// The repository keeps only the sources that `scripts/ohos.py` overlays into
// the generated HarmonyOS project, so the linter needs a small project
// skeleton around a copy of them. The skeleton is rebuilt under artifacts/
// (gitignored) on every run; the lint configuration is committed next to the
// sources in platforms/ohos/code-linter.json5.
import {spawnSync} from 'node:child_process'
import {cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const studioCandidates = [process.env.DEVECO_HOME, 'D:/OHOS/DevEco Studio', 'C:/Program Files/Huawei/DevEco Studio', '/Applications/DevEco-Studio.app/Contents']
const studio = studioCandidates
  .filter(Boolean)
  .map(path => resolve(path))
  .find(path => existsSync(join(path, 'plugins/codelinter/run/index.js')))
if (!studio) {
  console.log('未找到 DevEco Studio 的 Code Linter（设置 DEVECO_HOME 或安装 DevEco Studio 后重试），跳过 ArkTS lint。')
  process.exit(0)
}
const node = ['tools/node/node.exe', 'tools/node/bin/node'].map(path => join(studio, path)).find(existsSync)
if (!node) throw new Error(`DevEco Studio 没有自带 Node：${studio}`)
const linter = join(studio, 'plugins/codelinter/run/index.js')

const stage = join(root, 'artifacts/ohos/lint-project')
rmSync(stage, {recursive: true, force: true})
const ets = join(stage, 'entry/src/main/ets')
mkdirSync(ets, {recursive: true})

function write(relative, content) {
  writeFileSync(join(stage, relative), content)
}

// The linter only runs inside a project: it walks up from the input path
// looking for build-profile.json5 with `modules` plus a hvigorfile.
write(
  'build-profile.json5',
  `{
  "app": {
    "products": [{"name": "default", "compatibleSdkVersion": "6.0.0(20)", "runtimeOS": "HarmonyOS"}]
  },
  "modules": [{"name": "entry", "srcPath": "./entry", "targets": [{"name": "default", "applyToProducts": ["default"]}]}]
}
`
)
write('hvigorfile.ts', 'export default {}\n')
write('entry/build-profile.json5', '{"apiType": "stageMode", "buildOption": {}, "targets": [{"name": "default"}]}\n')
write('entry/oh-package.json5', '{"name": "entry", "version": "1.0.0", "main": "ets/EntryAbility.ets"}\n')
write('entry/src/main/module.json5', '{"module": {"name": "entry", "type": "entry", "srcEntry": "./ets/EntryAbility.ets"}}\n')

const playerSources = join(root, 'native/ohos-player/ohos')
for (const name of readdirSync(playerSources).filter(name => name.endsWith('.ets'))) {
  writeFileSync(join(ets, name), readFileSync(join(playerSources, name), 'utf8').replaceAll("'../../../src/domain/shuffle'", "'./Shuffle'"))
}
cpSync(join(root, 'platforms/ohos/EntryAbility.ets'), join(ets, 'EntryAbility.ets'))
cpSync(join(root, 'platforms/ohos/PluginPages.ets'), join(ets, 'PluginPages.ets'))
// The generated project compiles the shared deck domain as Shuffle.ets and
// rewrites the import that points at the frontend tree.
write('entry/src/main/ets/Shuffle.ets', readFileSync(join(root, 'src/domain/shuffle.ts'), 'utf8'))
cpSync(join(root, 'platforms/ohos/code-linter.json5'), join(stage, 'code-linter.json5'))

const reportPath = join(stage, 'report.json')
const result = spawnSync(node, [linter, '-c', 'code-linter.json5', '-f', 'json', '-o', reportPath, '-e', 'error,warn', '.'], {cwd: stage, stdio: 'inherit'})
if (result.error) throw result.error

// Map the staged copies back to the files contributors edit.
const sources = new Map(
  readdirSync(playerSources)
    .filter(name => name.endsWith('.ets'))
    .map(name => [name, join(playerSources, name)])
)
sources.set('EntryAbility.ets', join(root, 'platforms/ohos/EntryAbility.ets'))
sources.set('PluginPages.ets', join(root, 'platforms/ohos/PluginPages.ets'))
sources.set('Shuffle.ets', join(root, 'src/domain/shuffle.ts'))
const findings = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : []
for (const file of findings) {
  const name = file.filePath.split(/[\\/]/).pop()
  const source = sources.get(name) ?? file.filePath
  for (const message of file.messages) console.log(`${source}:${message.line}:${message.column}  ${message.severity}  ${message.message}  (${message.rule})`)
}
const count = findings.reduce((total, file) => total + file.messages.length, 0)
if (count) {
  console.log(`ArkTS Code Linter: ${count} 个问题`)
  process.exit(1)
}
if (result.status !== 0) {
  console.log('ArkTS Code Linter 执行失败；配置或工程骨架可能不完整。')
  process.exit(result.status ?? 1)
}
console.log('ArkTS Code Linter: 0 个问题')
