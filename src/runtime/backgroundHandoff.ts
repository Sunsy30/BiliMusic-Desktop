import type {RuntimeModuleId} from './bootAssembly'

// "resident" requires the original document. "native" requires the Rust receipt below.
// Only foreground rendering can be dropped while resident services remain.
export const taskOwnership = {
  accountQueryScope: 'resident',
  localPlayback: 'native',
  updates: 'resident',
  musicLexicon: 'resident',
  feedbackUpdates: 'resident',
  safeAreaPlugins: 'resident',
  pluginMaintenance: 'resident',
  extensionHost: 'resident',
  mcpHostBridge: 'resident',
  mcpConfirmBridge: 'resident',
  cloudSync: 'resident',
  automaticLyrics: 'resident',
  listeningStatistics: 'native',
  preloadNextTrack: 'native',
  creatorQueue: 'resident',
  floatingLyrics: 'resident',
  mcpServiceRestore: 'resident'
} as const satisfies Record<RuntimeModuleId, 'resident' | 'native' | 'pausable'>

export type Scope = {epoch: number; document: string; session: string; revision: number; engine: string; track: string}
export type Foreground = {route: string; search: string; anchor: number; interactive: boolean; video: boolean; plugin: boolean; editing: boolean}
export function saveForeground(scope: Scope, view: Foreground) {
  // R71 continues to own sort, selection, draft and subtitle state. Never serialize
  // private text or rebuild a page with state we cannot restore.
  if (!scope.session || !scope.document || !scope.engine || !scope.track || view.route !== '此刻' || view.interactive || view.editing || view.video || view.plugin || view.search) return
  return {...scope, route: view.route, anchor: view.anchor}
}
export type Checkpoint = NonNullable<ReturnType<typeof saveForeground>>
export type ViewOwner = {epoch: number; document?: string; route: string}
export function sameOwner(saved: Checkpoint, current?: Scope) {
  return !!current && saved.epoch === current.epoch && saved.document === current.document && saved.session === current.session && saved.engine === current.engine && saved.track === current.track && saved.revision === current.revision
}
export function sameViewOwner(saved: Checkpoint, current: ViewOwner) {
  return !!current.document && saved.epoch === current.epoch && saved.document === current.document && saved.route === current.route
}
export function canDestroy(modules: readonly RuntimeModuleId[], pending: readonly string[]) {
  return pending.length === 0 && modules.every(id => taskOwnership[id] === 'native')
}
