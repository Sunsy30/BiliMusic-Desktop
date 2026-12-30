import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {readFile} from 'node:fs/promises'
import React from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
const stubComponents = [
  'WindowCloseSettings',
  'ThemeSettings',
  'ShortcutSettings',
  'FloatingLyricsSettings',
  'UpdateSettings',
  'PlaybackCacheSettings',
  'StorageOverviewSettings',
  'ResumeSettings',
  'KeepAwakeSettings',
  'LoudnessSettings',
  'AudioFocusSettings',
  'SyncSettings',
  'AndroidDownloadDestinationField',
  'SettingsDisclosure',
  'ExtensionSettingsEntry',
  'PluginSettingsEntry',
  'PluginBlobSettings',
  'PluginThemeSetting',
  'LocalDataSettings',
  'AutoMatchLinkedSetting',
  'PlayerCompositionSettings'
]
const mocks = {
  platform: `export const isIOS=globalThis.titleLyricsTestPlatform==='ios';export const isAndroid=globalThis.titleLyricsTestPlatform==='android';export const isOHOS=globalThis.titleLyricsTestPlatform==='ohos';export const isMobile=isIOS||isAndroid||isOHOS;export const isLargeScreen=false;export const supportsSafeAreaTweak=isAndroid||isOHOS;`,
  query: 'export const useQuery=()=>({});export const useMutation=()=>({});export const useQueryClient=()=>({});',
  keys: 'export const accountQueryKey=(...args)=>args;',
  attention: 'export const useSyncAttention=select=>select({library:null,statistics:null,reveal:0});',
  api: 'export const commandErrorMessage=String;export const inDesktopShell=false;',
  settings: "export const chooseDownloadDirectory=async()=>'';export const getDownloadDirectory=async()=>'';",
  sync: 'export const syncStatus=async()=>({});',
  floating: 'export const setSystemTitleLyrics=async()=>{};',
  ohosBundle: `export const useOHOSBundleName=()=>globalThis.settingsBundleName??'app.bilimusic.harmony';export const ohosDownloadLocation=name=>'文件管理 → 下载 → '+name;`,
  components: stubComponents.map(name => `export const ${name}=()=>null;`).join('\n')
}
const output = await build({
  entryPoints: ['src/features/settings/SettingsView.tsx'],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  jsx: 'automatic',
  loader: {'.css': 'empty'},
  plugins: [
    {
      name: 'settings-platform',
      setup(b) {
        const patterns = [
          [/services\/platform$/, 'platform'],
          [/^@tanstack\/react-query$/, 'query'],
          [/services\/queryKeys$/, 'keys'],
          [/services\/syncAttention$/, 'attention'],
          [/services\/desktopApi$/, 'api'],
          [/services\/settings$/, 'settings'],
          [/services\/sync$/, 'sync'],
          [/services\/floatingLyrics$/, 'floating'],
          [/services\/ohosBundleName$/, 'ohosBundle'],
          [/\/(ExtensionsSettings|PluginSettings)$/, 'components'],
          // eslint-disable-next-line security/detect-non-literal-regexp -- the pattern is built from a fixed component list
          [new RegExp('/(' + stubComponents.map(n => (n === 'AndroidDownloadDestinationField' ? 'AndroidDownloadDestination' : n)).join('|') + ')$'), 'components']
        ]
        for (const [filter, path] of patterns) b.onResolve({filter}, () => ({path, namespace: 'mock'}))
        b.onLoad({filter: /.*/, namespace: 'mock'}, ({path}) => ({contents: mocks[path]}))
      }
    }
  ]
})
test('iOS settings omit system title lyrics even when the old preference is enabled; other mobile platforms retain it', () => {
  const saved = {localStorage: globalThis.localStorage, titleLyricsTestPlatform: globalThis.titleLyricsTestPlatform}
  try {
    globalThis.localStorage = {getItem: key => (key === 'system-title-lyrics' ? 'true' : null)}
    for (const platform of ['ios', 'android', 'ohos', 'desktop']) {
      globalThis.titleLyricsTestPlatform = platform
      const m = {exports: {}}
      new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), m, m.exports)
      const html = renderToStaticMarkup(React.createElement(m.exports.SettingsView))
      assert.equal(html.includes('系统标题歌词'), platform === 'android' || platform === 'ohos', platform)
      assert.doesNotMatch(html, /异形屏适配/, platform)
      if (platform === 'android' || platform === 'ohos') assert.match(html, /aria-checked="true"/)
    }
  } finally {
    Object.assign(globalThis, saved)
  }
})
test('Harmony settings show the installed bundle name in the download location card', () => {
  const saved = {settingsBundleName: globalThis.settingsBundleName, titleLyricsTestPlatform: globalThis.titleLyricsTestPlatform, localStorage: globalThis.localStorage}
  try {
    globalThis.settingsBundleName = 'com.example.repackaged'
    globalThis.titleLyricsTestPlatform = 'ohos'
    globalThis.localStorage = {getItem: () => null}
    const m = {exports: {}}
    new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), m, m.exports)
    const html = renderToStaticMarkup(React.createElement(m.exports.SettingsView))
    assert.ok(html.includes('文件管理 → 下载 → com.example.repackaged'))
    assert.ok(!html.includes('app.bilimusic.harmony'))
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }
})
test('iOS native metadata has no persisted title-mode override and clients cannot re-enable it', async () => {
  const native = await readFile('native/ios-player/ios/Sources/PlayerPlugin.swift', 'utf8')
  assert.doesNotMatch(native, /systemTitleLyrics|bilimusic-system-title-lyrics/)
  const service = await readFile('src/services/floatingLyrics.ts', 'utf8')
  const runtime = await readFile('src/features/lyrics/floatingLyricsRuntime.ts', 'utf8')
  assert.match(runtime, /if \(isMobile && !isIOS\) void setSystemTitleLyrics/)
  assert.match(service, /if \(!isMobile \|\| isIOS\) return Promise.resolve\(\)/)
})
