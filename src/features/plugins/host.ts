import {artworkQueue} from '../../shared/artworkQueue'
import {invoke, isTauri} from '@tauri-apps/api/core'
import {emit} from '@tauri-apps/api/event'
import {listen} from '../../shared/documentEvents'
import {create} from 'zustand'
import * as contractModule from '../../../packages/plugin-sdk/contract.mjs'
import {EVENTS, FILE_CHUNK_BYTES, HOST_API_VERSION, HOST_CONTRACTS, PROTOCOL_VERSIONS, permissionsForCall, validateRequest} from '../../../packages/plugin-sdk/contract.mjs'
import type {BlobUsage, MethodName} from '../../../packages/plugin-sdk/sdk.mjs'
import {inDesktopShell} from '../../services/desktopApi'
import {networkServeCapability} from '../../services/hostCapabilities'
import {isAndroid, isIOS, isMobile, isOHOS} from '../../services/platform'
import {isPluginActive, pluginCapability, readPluginSnapshot, supportsPluginPermission, usePluginStore} from '../../services/pluginRegistry'
import {createExtensionIconTheme, ICON_THEME_CHANGED, useExtensionIconTheme} from '../../services/extensionIconTheme'
import {STANDARD_COMPONENTS, STANDARD_UI_FEATURES} from '../../../packages/plugin-sdk/contract.mjs'
import {entryHandlers} from './entryHandlers'
import {createContentRegistry} from './contentProviders'
import {createExtensionInvoker} from './hostDispatch'
import {createCallContext, type PluginCallContext} from './callContext'
import {accountEpoch} from '../../services/accountScope'
import {usePlayerStore} from '../player/playerStore'
import {musicHandlers, playerSnapshot, trackInfo, type Handler} from './music'
import {downloadInfo, libraryHandlers} from './library'
import {audioCaptureAvailable, disconnectedAccountView, ioHandlers} from './io'
import {clearPluginServiceRoutes, syncPluginServiceRoutes} from './serviceRoutes'
import {appearance, createApplicationHandlers, disposeHostedState, reconcileScheduledTasks, suspendScheduledTasks} from './workspace'
import {declaredProviderRecords, invalidateDeclaredPlugin, invalidateProviderScope, providerBinding, providerScope} from './providerGenerations'
import {notificationHandlers} from './notifications'
import {requestSystemNotificationPermission, systemNotificationPermission} from '../../services/systemNotifications'
import {checkCall, createUserWaitWindow, failure, PluginCallError, PluginSession, record, requireAction, string, whileWaitingForUser, type Call, type Data, type Grant, type PluginManifest} from './context'
import {installExtensionAppearance} from './appearanceRuntime'
import {isPureTheme, themeDeclarations} from './theme'
import {holdSelection, type ExtensionSelection} from './selection'
import {installDownloadEvents} from './downloadEvents'
import {dismissEmbeddedView, forgetEmbeddedView} from './embeddedView'
import {discardAllStandard} from './standardPages'
import {beginOperationTimeline, clearOperationTimelines, operationTimelineForContext, operationTimelineHasView, pluginTimelineCode, pluginTimelineOutcome, timelineNow, type TimelineHandle, type TimelineOutcome, type TimelineSubject} from '../../services/operationTimeline'
import {installVisualHost, invalidateVisualExtensions, invalidateVisualSession, refreshVisualExtensions} from '../visual/host'

export type SlotAction = {command: string; args?: unknown}
export type SlotModel = {
  title?: string
  description?: string
  label?: string
  artwork?: string
  status?: string
  message?: string
  action?: SlotAction
  rows?: {id: string; title: string; subtitle?: string; artwork?: string; badge?: {kind: string; label?: string}; action?: SlotAction}[]
  layout?: {maxColumns?: 1 | 2; initialVisibleRows?: number; span?: 'auto' | 'full'}
  retry?: SlotAction
  more?: SlotAction
}

export type InstalledExtension = Pick<import('../../shared/icons').IconOwner, 'digest' | 'iconDocuments'> & {manifest: PluginManifest; grants: Grant[]}
export const useDesktopExtensions = create<{extensions: InstalledExtension[]; slots: Record<string, SlotModel | undefined>; errors: Record<string, string | undefined>; themePaint?: string[]; themeBackdrop?: 'app' | 'nowPlaying'; selectedTheme?: {plugin: string; id: string}}>(() => ({
  extensions: [],
  slots: {},
  errors: {}
}))
export const hasExtensionHost = inDesktopShell && (isAndroid || isIOS || isOHOS || !isMobile)
export const slotKey = (plugin: string, slot: string) => `${plugin}:${slot}`

const REQUEST_EVENT = 'bilimusic-extension-request'
const REQUEST_CANCELLED_EVENT = 'bilimusic-extension-request-cancelled'
const HANDLE_RELEASED_EVENT = 'bilimusic-extension-handle-released'
const STOPPED_EVENT = 'bilimusic-extension-stopped'
const HIBERNATED_EVENT = 'bilimusic-extension-hibernated'
const BLOB_CHANGED_EVENT = 'plugin-blob-changed'
const RECOVERED_EVENT = 'bilimusic-extension-recovered'
const WINDOW_PLATFORMS = new Set(['macos', 'windows', 'linux'])
const WINDOW_FEATURE_LIST: readonly string[] = Array.isArray(contractModule.WINDOW_FEATURES) ? contractModule.WINDOW_FEATURES : []
function windowFeaturesFor(platform: string) {
  return WINDOW_PLATFORMS.has(platform) ? WINDOW_FEATURE_LIST : []
}
type IncomingRequest = Omit<Call, 'signal' | 'afterComplete'>
type RequestIdentity = Pick<Call, 'request' | 'instance'>
const sessions = new Map<string, PluginSession>()
const subscriptions = new Map<string, Set<string>>()
const permissionListeners = new Set<string>()
const sequence = new Map<string, number>()
let refreshDownloadEvents = () => {}
let epoch = 0

export const invokeExtension = createExtensionInvoker((command, args) => invoke(command, args))
export const dispatchProviderExtension = (plugin: string, kind: 'extension', payload: Data, callContext?: PluginCallContext) => invokeExtension(plugin, kind, payload, undefined, callContext)
export const contentProviders = createContentRegistry(dispatchProviderExtension, accountEpoch)

export function findPluginSession(instance: string) {
  return sessions.get(instance)
}

export function slotArtwork(plugin: string, ref?: string) {
  if (!ref) return undefined
  const session = [...sessions.values()].find(item => item.manifest.id === plugin)
  try {
    return session?.artworkRequest(ref, {kind: 'slot', id: plugin})
  } catch {
    return undefined
  }
}

export function publishSlot(session: PluginSession, id: string, model: SlotModel | undefined) {
  useDesktopExtensions.setState(state => ({slots: {...state.slots, [slotKey(session.manifest.id, id)]: model}}))
}

function dispose(instance: string, options?: {preserveUiState?: boolean}) {
  const session = sessions.get(instance)
  if (!session) return
  forgetEmbeddedView(instance)
  session.stop()
  sessions.delete(instance)
  subscriptions.delete(instance)
  pendingStorage.delete(session)
  sequence.delete(instance)
  if (options?.preserveUiState) {
    disposeHostedState(session, ports, {preserveDeclared: true})
    return
  }
  disposeHostedState(session, ports)
  const pluginId = session.manifest.id
  if ([...sessions.values()].some(other => other.manifest.id === pluginId)) return
  useDesktopExtensions.setState(state => ({slots: Object.fromEntries(Object.entries(state.slots).filter(([key]) => !key.startsWith(`${pluginId}:`)))}))
}

export const platformHandlers: Record<string, Handler> = {
  async 'host.getInfo'(session, call) {
    const snapshot = usePluginStore.getState().snapshot ?? (await readPluginSnapshot())
    session.check()
    checkCall(call)
    const capabilities = await Promise.all(
      session.manifest.permissions.map(async permission => {
        const granted = session.grants.some(grant => grant.name === permission.name)
        const audio = ['audio.current', 'audio.decode'].includes(permission.name)
        const unavailable = permission.name === 'audio.capture' ? !audioCaptureAvailable() : audio && typeof AudioContext !== 'function'
        const systemIssue = permission.name === 'notifications.send' && granted && (await systemNotificationPermission()) !== 'granted' ? ('system_permission_required' as const) : undefined
        return [permission.name, pluginCapability(snapshot, permission, session.manifest, granted, unavailable ? 'implementation_missing' : systemIssue)] as const
      })
    )
    return {
      platform: snapshot.platform,
      appVersion: snapshot.appVersion,
      hostApiVersion: HOST_API_VERSION,
      locale: navigator.language,
      protocols: {...HOST_CONTRACTS, 'standard-ui': PROTOCOL_VERSIONS['standard-ui'], 'standard-navigation': PROTOCOL_VERSIONS['standard-navigation'], ...(handlers['player.playList'] && handlers['player.getQueueEntries'] ? {'player.queue-entries': PROTOCOL_VERSIONS['player.queue-entries']} : {})},
      components: Object.keys(STANDARD_COMPONENTS),
      features: [...Object.keys(handlers).filter(key => !key.startsWith('$')), ...STANDARD_UI_FEATURES, 'standard-ui.header-search', ...windowFeaturesFor(snapshot.platform)],
      capabilities: {...Object.fromEntries(capabilities), 'network.serve': networkServeCapability},
      limits: {fileChunkBytes: FILE_CHUNK_BYTES, audioDurationMs: 15000}
    }
  },
  async 'host.requestPermission'(session, call) {
    requireAction(call)
    const name = string(call.args[0], 64)
    const permission = session.manifest.permissions.find(entry => entry.name === name)
    const snapshot = usePluginStore.getState().snapshot
    const platform = snapshot?.platform
    if (!permission || (permission.platforms && (!platform || !permission.platforms.includes(platform)))) return 'denied'
    if (!supportsPluginPermission(snapshot, name, session.manifest)) return 'denied'
    const systemGranted = async () => {
      if (name !== 'notifications.send') return true
      const status = await systemNotificationPermission()
      if (status === 'granted') return true
      if (status !== 'prompt') return false
      return (await whileWaitingForUser(call, () => requestSystemNotificationPermission())) === 'granted'
    }
    if (session.grants.some(entry => entry.name === name)) return (await systemGranted()) ? 'granted' : 'denied'
    await invoke('extension_focus_main', {request: call.request})
    checkCall(call)
    const granted = await usePluginStore.getState().grantPermission(session.manifest.id, permission, call.signal, createUserWaitWindow(call))
    return granted && (await systemGranted()) ? 'granted' : 'denied'
  },
  'views.publishSlot'(session, call) {
    const id = string(call.args[0], 64)
    const declared = session.manifest.contributes?.slots?.find(slot => slot.id === id)
    if (!declared) failure('permission_denied', '只能更新本插件声明的内容')
    const model = call.args[1]
    if (model !== null) {
      const data = record(model) as SlotModel
      if ((declared.template === 'rankedList') !== Array.isArray(data.rows)) {
        failure('invalid_argument', '内容与声明的插槽类型不一致')
      }
      for (const row of data.rows ?? []) if (row.artwork) session.artworkSource(row.artwork, undefined)
      if (data.artwork) session.artworkSource(data.artwork, undefined)
      publishSlot(session, id, data)
    } else publishSlot(session, id, undefined)
    return null
  },
  '$subscribe'(session, call) {
    const name = string(call.args[0], 100)
    if (!Object.hasOwn(EVENTS, name)) failure('invalid_argument', '宿主未公开此事件')
    const permission = EVENTS[name]
    if (permission) session.grant(permission)
    const previous = subscriptions.get(session.instance) ?? new Set()
    previous.add(name)
    subscriptions.set(session.instance, previous)
    if (name === 'host.permissionChanged') permissionListeners.add(session.manifest.id)
    if (name === 'downloads.changed') refreshDownloadEvents()
    return null
  },
  '$unsubscribe'(session, call) {
    const name = string(call.args[0], 100)
    subscriptions.get(session.instance)?.delete(name)
    if (name === 'storage.changed') pendingStorage.delete(session)
    if (name === 'host.permissionChanged') permissionListeners.delete(session.manifest.id)
    if (name === 'downloads.changed') refreshDownloadEvents()
    return null
  },
  '$register'(session, call) {
    const [kind, raw] = call.args
    if (kind === 'extension') return applicationHandlers.$registerExtension(session, call)
    const id = string(raw, 64)
    if (kind === 'command' && session.manifest.contributes?.commands?.some(entry => entry.id === id)) return null
    if (kind === 'view' && session.manifest.contributes?.views?.some(entry => entry.id === id)) return null
    failure('permission_denied', '请先在插件清单中声明入口')
  }
}

const ports = {
  send(session: PluginSession, event: string, value: unknown) {
    if (subscriptions.get(session.instance)?.has(event)) {
      const payload = {event, payload: eventValue(session.instance, value)}
      if (event === 'settings.changed' || event === 'storage.changed') {
        return invoke<void>('extension_dispatch', {pluginId: session.manifest.id, kind: 'event', payload, expectedInstance: session.instance}).catch(() => undefined)
      } else {
        void dispatchExtension(session.manifest.id, 'event', payload)
      }
    }
  },
  broadcast: pluginEvent,
  run: invokeExtension,
  contentProviders,
  installed: () => useDesktopExtensions.getState().extensions,
  isInstalled: (id: string) => useDesktopExtensions.getState().extensions.some(item => item.manifest.id === id),
  sessionInstance: (plugin: string) => [...sessions.values()].find(item => item.manifest.id === plugin && !item.signal.aborted)?.instance
}

/** null marks an explicit unregistration. Legacy callbacks without a token
 * return undefined and initial registrations use the SDK's first-bind guard. */
export function providerExpectedRegistration(plugin: string, id: string, contract: string, version: number): string | undefined | null {
  const state = providerScope(ports)
  const record = declaredProviderRecords(state, ports.installed()).find(entry => entry.provider === plugin && entry.id === id && entry.contract === contract && entry.version === version)
  if (!record) return undefined
  const binding = providerBinding(state, record, record.providerInstance ?? ports.sessionInstance(plugin))
  if (binding.kind === 'bound') return binding.callbackToken
  if (binding.kind === 'initial') return '$initial'
  return null
}

type StorageChange = 'write' | 'delete' | 'quota' | 'cleanup' | 'gc' | 'migration'
type StorageBatch = {next?: StorageChange}
const pendingStorage = new WeakMap<PluginSession, StorageBatch>()

// Keep at most one quota read and one pending change per subscriber. Unsubscribing
// invalidates the batch even if the same instance subscribes again immediately.
async function notifyStorageChanged(session: PluginSession, change: StorageChange) {
  if (!subscriptions.get(session.instance)?.has('storage.changed')) return
  const pending = pendingStorage.get(session)
  if (pending) {
    pending.next = change
    return
  }
  const batch: StorageBatch = {next: change}
  pendingStorage.set(session, batch)
  while (batch.next && pendingStorage.get(session) === batch) {
    const kind = batch.next
    batch.next = undefined
    try {
      session.check()
      const usage = await invoke<BlobUsage>('plugin_blob_quota', {id: session.manifest.id})
      session.check()
      if (batch.next || pendingStorage.get(session) !== batch) continue
      await ports.send(session, 'storage.changed', {kind, ...usage})
    } catch {
      // A failed snapshot must not drop a change queued during the read.
    }
  }
  if (pendingStorage.get(session) === batch) pendingStorage.delete(session)
}

/// Tells every running instance of a plugin that its Blob grant or data
/// changed. The settings page calls this after `plugin_blob_grant` and
/// `plugin_blob_clear`; plugins without the subscription cost no query.
export async function notifyPluginBlobChanged(plugin: string, kind: 'quota' | 'cleanup') {
  await Promise.all([...sessions.values()].filter(item => item.manifest.id === plugin).map(session => notifyStorageChanged(session, kind)))
}

export function notifyPluginSettingsChanged(plugin: string, snapshot: unknown) {
  const session = [...sessions.values()].find(item => item.manifest.id === plugin)
  if (!session) return
  try {
    session.check()
    void ports.send(session, 'settings.changed', snapshot)
  } catch (error) {
    if (!(error instanceof PluginCallError)) throw error
  }
}

const applicationHandlers = createApplicationHandlers(ports)
const handlers: Record<string, Handler> = {...musicHandlers, ...libraryHandlers, ...ioHandlers, ...applicationHandlers, ...notificationHandlers, ...platformHandlers, ...entryHandlers(contentProviders, plugin => [...sessions.values()].find(item => item.manifest.id === plugin && !item.signal.aborted))}

function checkPermissions(session: PluginSession, call: Call) {
  // Commits report a rejection per action. Their grants are checked in
  // planAction, before any part of the batch can be applied.
  if (call.method === 'library.commit') return
  const permissions = permissionsForCall(call.method as MethodName, call.args)
  for (const permission of permissions) {
    const snapshot = usePluginStore.getState().snapshot
    const declared = session.manifest.permissions.find(item => item.name === permission)
    const capability = declared && pluginCapability(snapshot, declared, session.manifest, false)
    if (capability && !capability.available && capability.reason !== 'platform_excluded') {
      return failure('unsupported', '当前设备未提供此插件能力')
    }
    session.grant(permission)
  }
}

function timelineSubject(method: string): TimelineSubject {
  if (method.startsWith('blob.') || method.startsWith('storage.')) return 'storage'
  if (method.startsWith('player.')) return 'player'
  if (method.startsWith('music.') || method.startsWith('library.')) return 'content'
  return 'plugin'
}

function timelineFailureEvent(outcome: TimelineOutcome): 'reply' | 'timeout' | 'cancel' {
  if (outcome === 'timeout') return 'timeout'
  if (outcome === 'cancelled') return 'cancel'
  return 'reply'
}

function timelineBytes(value: unknown): number | undefined {
  try {
    const encoded: unknown = JSON.stringify(value)
    if (typeof encoded !== 'string') return undefined
    return new TextEncoder().encode(encoded).length
  } catch {
    return undefined
  }
}

function requestTimeline(call: Call, timeline: TimelineHandle | undefined, subject: TimelineSubject, native: boolean) {
  if (!timeline) return undefined
  timeline.link(call.request)
  return native ? undefined : timeline
}

function recordRequestReply(timeline: TimelineHandle | undefined, call: Call, subject: TimelineSubject, started: number, result: unknown) {
  timeline?.recordLocal({event: 'reply', subject, outcome: 'succeeded', durationMs: Math.max(0, timelineNow() - started), bytes: timelineBytes(result), roundTrips: 1, pluginId: call.plugin})
}

function recordRequestFailure(timeline: TimelineHandle | undefined, call: Call, subject: TimelineSubject, started: number, error: unknown) {
  if (!timeline) return
  const outcome = pluginTimelineOutcome(error)
  timeline.recordLocal({event: timelineFailureEvent(outcome), subject, outcome, code: pluginTimelineCode(error), cancelled: outcome === 'cancelled', durationMs: Math.max(0, timelineNow() - started), roundTrips: 1, pluginId: call.plugin})
}

function sessionFor(call: Call) {
  let session = sessions.get(call.instance)
  if (!session) {
    session = new PluginSession(call.instance, call.manifest, call.grants)
    sessions.set(call.instance, session)
  }
  return session
}

function finishRequestResult(call: Call, session: PluginSession, result: unknown, disconnected: unknown) {
  if (call.method === 'accounts.connect') void ports.send(session, 'accounts.connectionChanged', result)
  if (disconnected) void ports.send(session, 'accounts.connectionChanged', disconnected)
  if (call.method === 'blob.put' || call.method === 'blob.finish') void notifyStorageChanged(session, 'write')
  if (call.method === 'blob.delete') {
    if (result === true) void notifyStorageChanged(session, 'delete')
    return null
  }
  return result ?? null
}

function capabilityFailure(error: unknown) {
  const details = error && typeof error === 'object' ? (error as Record<string, unknown>) : {}
  const code = typeof details.code === 'string' ? details.code : 'internal'
  const fallback = code === 'rate_limited' ? '服务暂时限制了请求' : '插件操作失败'
  const message = error instanceof PluginCallError ? error.message : fallback
  const {retryAtMs, diagnosticCause} = details
  return {
    code,
    message,
    ...(typeof retryAtMs === 'number' && Number.isSafeInteger(retryAtMs) && retryAtMs >= 0 && {retryAtMs}),
    ...(typeof diagnosticCause === 'string' && /^(?:http:[1-5]\d{2}|dns_failure|connect_failed|transport_error|invalid_response|response_schema|credential_store)$/.test(diagnosticCause) && {diagnosticCause})
  }
}

async function request(call: Call) {
  checkCall(call)
  const timeline = operationTimelineForContext(call.context, call.request)
  const started = timeline ? timelineNow() : 0
  const subject = timelineSubject(call.method)
  const native = typeof isTauri === 'function' && isTauri()
  const activeTimeline = requestTimeline(call, timeline, subject, native)
  if (activeTimeline) activeTimeline.recordLocal({event: 'host-call', subject, outcome: 'started', pluginId: call.plugin})
  const handler = Object.hasOwn(handlers, call.method) && handlers[call.method]
  if (!handler) {
    activeTimeline?.recordLocal({event: 'reply', subject, outcome: 'failed', code: 'unsupported', durationMs: Math.max(0, timelineNow() - started), roundTrips: 1, pluginId: call.plugin})
    return failure('unsupported', '当前环境未提供此插件接口')
  }
  const session = sessionFor(call)
  try {
    session.check()
    session.hydrateHandles(call.resolvedHandles)
    if (!call.method.startsWith('$')) {
      validateRequest(call.method, call.args)
      checkPermissions(session, call)
    }
    const disconnected = call.method === 'accounts.disconnect' ? disconnectedAccountView(session, call.args[0]) : undefined
    const result = await handler(session, call)
    session.check()
    checkCall(call)
    recordRequestReply(activeTimeline, call, subject, started, result)
    return finishRequestResult(call, session, result, disconnected)
  } catch (error) {
    recordRequestFailure(activeTimeline, call, subject, started, error)
    throw error
  }
}

export function executeExtension(plugin: string, action: SlotAction, selection?: ExtensionSelection, trigger: 'menu' | 'shortcut' = 'menu') {
  const actionAt = Date.now()
  const command = useDesktopExtensions
    .getState()
    .extensions.find(item => item.manifest.id === plugin)
    ?.manifest.contributes?.commands?.find(item => item.id === action.command)
  if (!command) return Promise.resolve(undefined)
  const timeline = beginOperationTimeline('plugin', {pluginId: plugin, actionAt})
  const selected = selection && holdSelection(plugin, selection)
  return dispatchExtension(plugin, 'command', {id: action.command, args: action.args ?? null, context: {trigger, userInitiated: true, actionAt, selection: selected?.id}}, timeline).finally(() => selected?.release())
}

export function extensionSlotVisibility(plugin: string, slot: string, visible: boolean) {
  const name = 'views.slotVisibilityChanged'
  const bound = [...sessions.values()].find(session => session.manifest.id === plugin)
  if (!visible && !bound) return
  const instance = bound?.instance ?? plugin
  const value = {id: slot, visible}
  void dispatchExtension(plugin, 'event', {event: name, payload: eventValue(instance, value)})
}

function recordDispatchResult(timeline: TimelineHandle | undefined, plugin: string, request: string | undefined, started: number, outcome: TimelineOutcome, error?: unknown, bytes?: number) {
  if (!timeline) return
  const event = outcome === 'succeeded' ? 'reply' : timelineFailureEvent(outcome)
  timeline.record({
    event,
    subject: 'plugin',
    outcome,
    ...(error !== undefined && {code: pluginTimelineCode(error)}),
    ...(outcome === 'cancelled' && {cancelled: true}),
    durationMs: Math.max(0, timelineNow() - started),
    ...(bytes !== undefined && {bytes}),
    roundTrips: 1,
    pluginId: plugin,
    ...(request && {link: request})
  })
  if (!operationTimelineHasView(timeline.id)) timeline.finish(outcome)
}

async function dispatchExtension(plugin: string, kind: string, payload: Data, timeline?: TimelineHandle) {
  const started = timeline ? timelineNow() : 0
  const context = timeline ? createCallContext({traceId: timeline.id}) : undefined
  if (timeline) {
    timeline.record({event: 'dispatch', subject: 'plugin', outcome: 'started', pluginId: plugin, ...(context && {link: context.requestId})})
  }
  try {
    const result = await invokeExtension(plugin, kind, payload, undefined, context)
    recordDispatchResult(timeline, plugin, context?.requestId, started, 'succeeded', undefined, timelineBytes(result))
    if (useDesktopExtensions.getState().errors[plugin]) useDesktopExtensions.setState(state => ({errors: {...state.errors, [plugin]: undefined}}))
    return result
  } catch (error) {
    recordDispatchResult(timeline, plugin, context?.requestId, started, pluginTimelineOutcome(error), error)
    const details = error && typeof error === 'object' && 'message' in error ? String(error.message) : '插件运行失败'
    useDesktopExtensions.setState(state => ({errors: {...state.errors, [plugin]: details}}))
    return undefined
  }
}

function eventValue(instance: string, value: unknown) {
  const number = (sequence.get(instance) ?? 0) + 1
  sequence.set(instance, number)
  return {sequence: number, atMs: Date.now(), value}
}

export function pluginEvent(name: string, value: (session: PluginSession) => unknown) {
  for (const extension of useDesktopExtensions.getState().extensions) {
    const session = [...sessions.values()].find(item => item.manifest.id === extension.manifest.id)
    if (!session) {
      if (extension.manifest.contributes?.activationEvents?.includes(name)) {
        void dispatchExtension(extension.manifest.id, 'event', {event: name, payload: eventValue(extension.manifest.id, {activated: true})})
      }
      continue
    }
    try {
      session.check()
      if (subscriptions.get(session.instance)?.has(name)) {
        const payload = value(session)
        if (payload !== undefined) void ports.send(session, name, payload)
      }
    } catch (error) {
      if (!(error instanceof PluginCallError)) throw error
    }
  }
}

function clearSafeModeBootThemeCache() {
  try {
    localStorage.removeItem('bilimusic-extension-theme-boot')
  } catch {
    // Restricted WebViews may block storage removal.
  }
}

export function installExtensionHost() {
  if (!hasExtensionHost) return () => undefined
  const physical = ++epoch
  const stopVisualHost = installVisualHost()
  const downloadEvents = installDownloadEvents(
    () => [...subscriptions.values()].some(events => events.has('downloads.changed')),
    (row, removed) => pluginEvent('downloads.changed', session => downloadInfo(session, row, removed))
  )
  refreshDownloadEvents = downloadEvents.refresh
  let appearanceReady = false
  const themes = installExtensionAppearance({
    ready: () => appearanceReady,
    sources: () => useDesktopExtensions.getState().extensions.flatMap(({manifest}) => themeDeclarations(manifest.contributes?.themes).map(theme => ({plugin: manifest.id, version: manifest.version, theme, pure: isPureTheme(manifest)}))),
    wallpaper() {
      for (const {manifest} of useDesktopExtensions.getState().extensions) {
        const theme = manifest.contributes?.wallpapers?.[0]
        if (!theme) continue
        const snapshot = usePluginStore.getState().snapshot
        if (snapshot && !snapshot.installed.some(row => row.package.id === manifest.id && row.package.version === manifest.version && isPluginActive(row))) continue
        return {plugin: manifest.id, version: manifest.version, theme}
      }
    },
    isDisabled(plugin) {
      const snapshot = usePluginStore.getState().snapshot
      return Boolean(snapshot && !snapshot.installed.some(row => row.package.id === plugin && row.enabled))
    },
    changed(selectedTheme, themeBackdrop) {
      useDesktopExtensions.setState({selectedTheme, themeBackdrop, themePaint: document.documentElement.dataset.themePaint?.split(' ')})
      const value = appearance()
      pluginEvent('workspace.appearanceChanged', () => value)
      void invoke('extension_view_appearance', {appearance: value}).catch(() => undefined)
    }
  })
  const icons = createExtensionIconTheme()
  const stopIconUpdates = useExtensionIconTheme.subscribe((current, previous) => {
    if (!isMobile && current.document !== previous.document) void emit(ICON_THEME_CHANGED).catch(() => undefined)
  })
  let snapshot = 0
  let recoverySnapshot = 0
  let accountChanging = false
  let installedSnapshot = new Map<string, string>()
  const taskPorts: Parameters<typeof reconcileScheduledTasks>[1] = {
    run: ports.run,
    changed(plugin, event, taskAccount) {
      const name = 'tasks.changed'
      const session = [...sessions.values()].find(item => item.manifest.id === plugin && !item.signal.aborted && subscriptions.get(item.instance)?.has(name))
      if (session) void invokeExtension(plugin, 'event', {event: name, payload: eventValue(session.instance, event), taskAccount}).catch(() => undefined)
    }
  }
  const refresh = () => {
    if (accountChanging || epoch !== physical) return
    const current = ++snapshot
    const sessionEpoch = accountEpoch()
    const pluginSnapshot = usePluginStore.getState().snapshot
    const nextInstalled = new Map(
      (pluginSnapshot?.installed ?? []).map(row => [row.package.id, JSON.stringify([row.enabled, row.revoked, row.compatible, row.trusted, row.package.version, row.entry?.releases?.find(release => release.version === row.package.version)?.sha256, row.authorityIssue ?? null, row.grants ?? null])])
    )
    const invalidated = new Set<string>()
    for (const id of installedSnapshot.keys()) {
      if (nextInstalled.get(id) === installedSnapshot.get(id)) continue
      invalidateDeclaredPlugin(providerScope(ports), id)
      invalidated.add(id)
    }
    // The store already knows about revocation even if extension_active stalls or fails.
    for (const row of pluginSnapshot?.installed ?? []) {
      if (!isPluginActive(row)) invalidated.add(row.package.id)
    }
    invalidateVisualExtensions(invalidated)
    themes.invalidateWallpaper(invalidated)
    installedSnapshot = nextInstalled
    const selection = pluginSnapshot?.selectedIconTheme
    const selected = selection && pluginSnapshot.installed.find(row => row.package.id === selection.plugin)
    icons.refresh(selection && selected && isPluginActive(selected) && selected.manifest?.contributes?.iconThemes?.some(theme => theme.id === selection.id) ? {...selection, version: selected.package.version} : undefined)
    void invoke<InstalledExtension[]>('extension_active')
      .then(extensions => {
        if (current !== snapshot || epoch !== physical || accountChanging || sessionEpoch !== accountEpoch()) return
        const previous = useDesktopExtensions.getState().extensions
        if (!accountChanging) {
          contentProviders.reconcile(extensions)
          syncPluginServiceRoutes(extensions)
        }
        const activeIds = new Set(extensions.map(item => item.manifest.id))
        useDesktopExtensions.setState(state => ({
          extensions,
          slots: Object.fromEntries(Object.entries(state.slots).filter(([key]) => activeIds.has(key.slice(0, key.indexOf(':')))))
        }))
        if (accountChanging) invalidateProviderScope(providerScope(ports))
        else declaredProviderRecords(providerScope(ports), extensions)
        appearanceReady = true
        themes.refresh()
        if (!accountChanging) reconcileScheduledTasks(extensions, taskPorts)
        void refreshVisualExtensions(extensions, {platform: usePluginStore.getState().snapshot?.platform ?? pluginSnapshot?.platform})
        for (const extension of extensions) {
          const {id, permissions} = extension.manifest
          if (!permissionListeners.has(id)) continue
          const before = previous.find(item => item.manifest.id === id)
          if (!before) continue
          for (const request of permissions) {
            const old = before.grants.find(grant => grant.name === request.name)
            const next = extension.grants.find(grant => grant.name === request.name)
            if (JSON.stringify(old ?? null) === JSON.stringify(next ?? null)) continue
            const currentHost = usePluginStore.getState().snapshot
            const status = {name: request.name, ...pluginCapability(currentHost, request, extension.manifest, Boolean(next))}
            void dispatchExtension(id, 'event', {event: 'host.permissionChanged', payload: eventValue(id, status)})
          }
        }
      })
      .catch(() => undefined)
  }
  const inFlight = new Map<string, {instance: string; controller: AbortController}>()
  const cancelled = new Map<string, string>()
  const stopped = new Set<string>()
  const trim = (keys: Set<string> | Map<string, string>, maximum: number) => {
    const first = keys.keys().next().value
    if (keys.size > maximum && first !== undefined) keys.delete(first)
  }
  const cancel = ({request, instance}: RequestIdentity) => {
    const pending = inFlight.get(request)
    if (pending?.instance === instance) pending.controller.abort()
    else {
      cancelled.set(request, instance)
      trim(cancelled, 64)
    }
  }
  const stopInstance = (instance: string) => {
    stopped.add(instance)
    trim(stopped, 256)
    for (const pending of inFlight.values()) if (pending.instance === instance) pending.controller.abort()
    dispose(instance)
  }
  const hibernateInstance = (instance: string) => {
    stopped.add(instance)
    trim(stopped, 256)
    for (const pending of inFlight.values()) if (pending.instance === instance) pending.controller.abort()
    dispose(instance, {preserveUiState: true})
  }
  const listeners = Promise.all([
    listen<RequestIdentity>(REQUEST_CANCELLED_EVENT, ({payload}) => cancel(payload)),
    listen<IncomingRequest>(REQUEST_EVENT, ({payload}) => {
      if (epoch !== physical || stopped.has(payload.instance)) return
      if (cancelled.get(payload.request) === payload.instance) {
        cancelled.delete(payload.request)
        return
      }
      const controller = new AbortController()
      const postComplete: (() => void)[] = []
      inFlight.set(payload.request, {instance: payload.instance, controller})
      void request({
        ...payload,
        signal: controller.signal,
        afterComplete: task => {
          postComplete.push(task)
        }
      })
        .then(async result => {
          if (controller.signal.aborted) return
          await invoke('extension_complete', {request: payload.request, result})
          if (controller.signal.aborted) return
          for (const task of postComplete) {
            try {
              task()
            } catch {
              // Post-RPC work must not affect the completed request.
            }
          }
        })
        .catch(async (error: unknown) => {
          if (controller.signal.aborted) return
          // A failed reply will never run the registered post-completion work.
          if (postComplete.length) controller.abort()
          try {
            await invoke('extension_complete', {request: payload.request, error: capabilityFailure(error)})
          } catch {
            // The plugin instance may already be gone.
          }
        })
        .finally(() => inFlight.delete(payload.request))
    }),
    listen<string>(STOPPED_EVENT, ({payload}) => stopInstance(payload)),
    listen<string>(HIBERNATED_EVENT, ({payload}) => hibernateInstance(payload)),
    listen<{instance: string; handle: string}>(HANDLE_RELEASED_EVENT, ({payload}) => {
      if (typeof payload?.instance !== 'string' || typeof payload?.handle !== 'string') return
      try {
        sessions.get(payload.instance)?.release(payload.handle)
      } catch {
        // Handle may already have been released or belong to a stopped session.
      }
    }),
    listen<{plugin: string; kind: StorageChange}>(BLOB_CHANGED_EVENT, ({payload}) => {
      for (const session of sessions.values()) if (session.manifest.id === payload.plugin) void notifyStorageChanged(session, payload.kind)
    }),
    listen<{plugin: string; version: string}>(RECOVERED_EVENT, ({payload}) => {
      const before = usePluginStore.getState().snapshot
      const current = ++recoverySnapshot
      void readPluginSnapshot()
        .then(result => {
          if (epoch !== physical || current !== recoverySnapshot) return
          if (!result.installed.some(item => item.package.id === payload.plugin && item.package.version === payload.version)) return
          usePluginStore.getState().applyRecoveredSnapshot(before, result)
        })
        .catch(() => undefined)
    })
  ])
  const unsubscribe = usePluginStore.subscribe((current, previous) => {
    if (current.snapshot !== previous.snapshot) refresh()
  })
  const closeSessions = (reason: 'accountChanged' | 'shutdown') => {
    clearOperationTimelines()
    contentProviders.clear()
    clearPluginServiceRoutes()
    dismissEmbeddedView(false)
    suspendScheduledTasks()
    for (const pending of inFlight.values()) pending.controller.abort()
    for (const id of sessions.keys()) stopInstance(id)
    useDesktopExtensions.setState({slots: {}})
    invalidateProviderScope(providerScope(ports))
    cancelled.clear()
    if (reason === 'accountChanged') invalidateVisualSession('account_changed')
    void invoke('extension_stop_all', {reason}).catch(() => undefined)
  }
  const account = () => {
    accountChanging = true
    snapshot += 1
    const current = accountEpoch()
    pluginEvent('accounts.sessionChanged', () => ({generation: current}))
    closeSessions('accountChanged')
    refreshDownloadEvents()
  }
  const accountChanged = () => {
    accountChanging = false
    refresh()
  }
  const dataChange = () => {
    pluginEvent('library.changed', () => ({domains: ['library']}))
    pluginEvent('chapters.changed', () => ({}))
  }
  const disposePlayer = usePlayerStore.subscribe((current, previous) => {
    if (current.current?.id !== previous.current?.id) pluginEvent('player.trackChanged', session => (current.current ? trackInfo(session, current.current) : null))
    if (current.status !== previous.status) pluginEvent('player.stateChanged', playerSnapshot)
    if (current.queue !== previous.queue || current.queueId !== previous.queueId || current.occurrences?.revision !== previous.occurrences?.revision) pluginEvent('player.queueChanged', session => ({revision: playerSnapshot(session).queueRevision}))
    if (Math.floor(current.progressSeconds) !== Math.floor(previous.progressSeconds)) pluginEvent('player.positionChanged', () => ({positionMs: Math.round(current.progressSeconds * 1000), durationMs: Math.round(current.durationSeconds * 1000)}))
  })
  const purgePages = () => {
    artworkQueue.trim()
    void invoke('extension_page_acceleration', {purge: true}).catch(() => undefined)
  }
  window.addEventListener('memorypressure', purgePages)
  window.addEventListener('pagehide', purgePages)
  const visibility = () => pluginEvent('workspace.visibilityChanged', () => ({visible: document.visibilityState === 'visible'}))
  document.addEventListener('visibilitychange', visibility)
  const refreshSafeMode = () => {
    contentProviders.clear()
    clearPluginServiceRoutes()
    dismissEmbeddedView(false)
    discardAllStandard()
    clearSafeModeBootThemeCache()
    invalidateProviderScope(providerScope(ports))
    invalidateVisualSession('safe_mode')
    icons.refresh()
    refresh()
  }
  window.addEventListener('bilimusic-plugin-safe-mode-changed', refreshSafeMode)
  window.addEventListener('bilimusic-account-changing', account)
  window.addEventListener('bilimusic-account-changed', accountChanged)
  window.addEventListener('bilimusic-data-changed', dataChange)
  void listeners.then(refresh)
  return () => {
    if (epoch !== physical) return
    epoch++
    window.removeEventListener('bilimusic-plugin-safe-mode-changed', refreshSafeMode)
    closeSessions('shutdown')
    stopVisualHost()
    void listeners.then(items => items.forEach(unlisten => unlisten()))
    unsubscribe()
    disposePlayer()
    stopIconUpdates()
    icons.refresh()
    themes.stop()
    useDesktopExtensions.setState({themeBackdrop: undefined, themePaint: undefined})
    permissionListeners.clear()
    downloadEvents.stop()
    refreshDownloadEvents = () => {}
    window.removeEventListener('memorypressure', purgePages)
    window.removeEventListener('pagehide', purgePages)
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('bilimusic-account-changing', account)
    window.removeEventListener('bilimusic-account-changed', accountChanged)
    window.removeEventListener('bilimusic-data-changed', dataChange)
  }
}
