import {invoke} from '@tauri-apps/api/core'
import {useEmbeddedExtensionView, dismissEmbeddedView} from '/src/features/plugins/embeddedView'
import {useStandardPages} from '/src/features/plugins/standardPages'

import {useDesktopExtensions} from '/src/features/plugins/host'
import {usePluginStore} from '/src/services/pluginRegistry'

const view = () => useEmbeddedExtensionView.getState().current
const pages = () => useStandardPages.getState().pages
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function until(label, condition) {
  for (let n = 0; n < 200; n++) {
    const value = condition()
    if (value) return value
    await wait(25)
  }
  throw Error(label + ' timed out, ' + JSON.stringify(pages().map(page => page.status.getState())) + ' ' + document.body.innerText.slice(-140))
}

function button(label) {
  return [...document.querySelectorAll('button[data-focus^="standard-"]')].find(el => el.textContent === label && el.getClientRects().length > 0)
}

async function check(pluginId, release) {
  if (!release) throw Error('Missing compatible release')
  const grants = release.permissions.map(({name, scope}) => (scope ? {name, scope} : {name}))
  const snapshot = await invoke('plugin_executable_install', {id: pluginId, version: release.version, grants})
  usePluginStore.setState({snapshot})
  await until('active', () => useDesktopExtensions.getState().extensions.some(row => row.manifest.id === pluginId))
  await invoke('extension_dispatch', {pluginId, kind: 'command', payload: {id: 'open', args: null, context: {trigger: 'menu', userInitiated: true}}})
  const action = await until('open', () => button('Refresh'))
  const page = view()?.view
  if (!page) throw Error('No embedded view')
  action.click()
  await until('click', () => button('Refreshed'))
  dismissEmbeddedView(false, false)
  await until('hide', () => !view() && !button('Refreshed'))
  usePluginStore.setState({snapshot: await invoke('plugin_uninstall', {id: pluginId, retainPrivate: false})})
  await until('dispose', () => !pages().some(item => item.id === page))
  return {pluginId, version: release.version, clicked: true, disposed: true}
}
async function run() {
  await wait(1500)
  const response = await fetch('/__qa/phase?kind=short', {method: 'POST'})
  if (!response.ok) throw Error('catalog setup failed')
  const {desktopCatalog} = await invoke('plugin_market_refresh')
  const templates = []
  for (const framework of ['preact', 'js', 'svelte', 'vue']) {
    const id = 'fixture.standard' + framework
    try {
      templates.push(await check(id, desktopCatalog?.plugins.find(plugin => plugin.id === id)?.releases[0]))
    } catch (error) {
      throw Error(id + ' ' + (JSON.stringify(error) + ' ' + (error?.message ?? '')))
    }
  }
  return {templates}
}
if (window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label === 'main') {
  void run()
    .catch(error => ({error: String(JSON.stringify(error) + ' ' + (error?.message ?? ''))}))
    .then(result => fetch('/__qa/report', {method: 'POST', body: JSON.stringify(result)}))
}
