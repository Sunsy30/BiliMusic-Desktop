// DevEco supplies JSON5 for the generated project templates.
import {readFileSync, writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join} from 'node:path'

const [parser, root, versionJson, bundleName] = process.argv.slice(2)
if (!bundleName) throw new Error('Missing HarmonyOS bundle name')
const {parse} = createRequire(import.meta.url)(parser)
const version = JSON.parse(versionJson)
const reason = 'plugin_microphone_reason'

function edit(file, update) {
  const path = join(root, file)
  const value = parse(readFileSync(path, 'utf8'))
  update(value)
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
}

edit('build-profile.json5', ({app}) => {
  for (const product of app.products) {
    if (!app.signingConfigs?.some(config => config.name === product.signingConfig)) delete product.signingConfig
    product.compatibleSdkVersion = '6.0.0(20)'
    product.targetSdkVersion = version.target
  }
})
edit('AppScope/app.json5', ({app}) => {
  Object.assign(app, {bundleName, icon: '$media:app_icon', versionName: version.version, versionCode: version.code})
})
edit('entry/src/main/module.json5', ({module}) => {
  const ability = module.abilities[0]
  Object.assign(ability, {icon: '$media:app_icon', startWindowIcon: '$media:app_icon', backgroundModes: ['audioPlayback']})
  module.requestPermissions = [{name: 'ohos.permission.INTERNET'}, {name: 'ohos.permission.GET_NETWORK_INFO'}, {name: 'ohos.permission.KEEP_BACKGROUND_RUNNING'}, {name: 'ohos.permission.MICROPHONE', reason: '$string:' + reason, usedScene: {abilities: [ability.name], when: 'inuse'}}]
})
edit('entry/src/main/resources/base/element/string.json', resources => {
  for (const item of resources.string) {
    if (item.name === 'EntryAbility_label' || item.name === 'module_desc') item.value = 'BiliMusic'
  }
  const value = '用于你主动发起的插件音频采集，例如听歌识曲。'
  const existing = resources.string.find(item => item.name === reason)
  if (existing) existing.value = value
  else resources.string.push({name: reason, value})
})
