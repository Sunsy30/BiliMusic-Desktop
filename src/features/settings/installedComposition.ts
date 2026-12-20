import {accountEpoch} from '../../services/accountScope'
import {isPluginActive, usePluginStore} from '../../services/pluginRegistry'
import {
  commitVisualSelectionAsync,
  getVisualEditSnapshot,
  getVisualExtensions,
  getVisualSelection,
  listVisualContributions,
  prepareVisualSelection,
  resolveVisualSurfaceLayout,
  subscribeVisualSelection,
  whenVisualSelectionSettled,
  withScopedDraftPreset,
  type VisualSelectionSnapshot
} from '../visual/index'

export type InstalledComposition = {title: string; undo: () => Promise<boolean>}

function waitForExtension(id: string, version: string) {
  const ready = () => getVisualExtensions().some(({manifest}) => manifest.id === id && manifest.version === version)
  if (ready()) return Promise.resolve(true)
  return new Promise<boolean>(resolve => {
    const finish = () => {
      clearTimeout(timer)
      stop()
      resolve(ready())
    }
    const timer = setTimeout(finish, 8000)
    const stop = subscribeVisualSelection(() => {
      if (ready()) finish()
    })
  })
}

export function presetVisible(snapshot: VisualSelectionSnapshot, reference: string) {
  const preset = snapshot.preset
  if (!preset?.layout || preset.reference !== reference) return false
  let surface = 'lyrics'
  if (snapshot.device === 'phone') surface = 'compact-player'
  if (snapshot.device === 'car') surface = 'large-screen'
  const result = resolveVisualSurfaceLayout(snapshot, undefined, surface)
  return result?.entry.kind === 'plugin' && result.layoutRef === preset.layout
}

// Capture before consent. Only the explicitly requested, newly installed package
// is eligible. Refresh, dependency installation and upgrades never enter here.
export function beginCompositionInstall(id: string, version: string) {
  const previous = usePluginStore.getState().snapshot
  if (!previous || previous.installed.some(row => row.package.id === id)) return
  const start = getVisualSelection()
  const before = getVisualEditSnapshot(start)
  return async (): Promise<InstalledComposition | undefined> => {
    const installed = usePluginStore.getState().snapshot?.installed.find(row => row.package.id === id)
    if (!isPluginActive(installed) || installed?.package.version !== version || before.accountEpoch !== accountEpoch()) return
    if (!(await waitForExtension(id, version))) return
    await whenVisualSelectionSettled()
    const current = getVisualSelection()
    const edit = getVisualEditSnapshot(current)
    const active = usePluginStore.getState().snapshot?.installed.find(row => row.package.id === id)
    if (!isPluginActive(active) || active?.package.version !== version) return
    if (before.accountEpoch !== edit.accountEpoch || before.revision !== edit.revision || before.device.scopeKey !== edit.device.scopeKey) return
    const ext = getVisualExtensions().find(item => item.manifest.id === id && item.manifest.version === version)
    if (!ext?.manifest.contributes?.presets?.length) return
    const catalog = await listVisualContributions()
    const presets = catalog.available.filter(item => item.plugin === id && item.category === 'presets')
    if (presets.length !== 1) return
    const {reference, title} = presets[0]
    const draft = withScopedDraftPreset(edit, reference, {...edit.device, scope: 'device'})
    const prepared = await prepareVisualSelection({intents: draft.intents, baseRevision: current.revision, baseStateRevision: edit.revision, expectedAccountEpoch: edit.accountEpoch})
    if (!prepared.ok || !presetVisible(prepared.snapshot, reference)) {
      prepared.dispose()
      return
    }
    if (!(await commitVisualSelectionAsync(prepared))) return
    const applied = getVisualEditSnapshot(getVisualSelection())
    return {
      title,
      async undo() {
        const latest = getVisualSelection()
        if (latest.preset?.reference !== reference || accountEpoch() !== edit.accountEpoch || getVisualEditSnapshot(latest).device.scopeKey !== edit.device.scopeKey) return false
        const restore = await prepareVisualSelection({intents: edit.intents, baseRevision: latest.revision, baseStateRevision: applied.revision, expectedAccountEpoch: edit.accountEpoch})
        return commitVisualSelectionAsync(restore)
      }
    }
  }
}
