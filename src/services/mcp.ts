import {load} from '@tauri-apps/plugin-store'
import {commands} from './bindings.gen'
import {isMobile} from './platform'
import {settingsFile} from './settings'

/** What the settings page remembers between launches. */
export type McpPreferences = {
  enabled: boolean
  /** `null` lets the host pick a free loopback port. */
  port: number | null
}

/**
 * Outcome of the startup restore attempt. The one-time token returned by the
 * host is intentionally discarded here; the settings page only tells the user
 * that the service was restored and that a token rotation is needed to see one.
 */
export type McpRestoreState = {status: 'idle'} | {status: 'restoring'} | {status: 'restored'; tokenHidden: boolean} | {status: 'failed'; error: unknown}

const ENABLED_KEY = 'mcpEnabled'
const PORT_KEY = 'mcpPort'

let restoreState: McpRestoreState = {status: 'idle'}
const restoreListeners = new Set<() => void>()

function setRestoreState(next: McpRestoreState) {
  restoreState = next
  for (const listener of restoreListeners) listener()
}

/** Current startup restore state for the settings page. */
export function getMcpRestoreState(): McpRestoreState {
  return restoreState
}

/** Subscribe to startup restore changes; returns an unsubscribe callback. */
export function subscribeMcpRestoreState(listener: () => void): () => void {
  restoreListeners.add(listener)
  return () => {
    restoreListeners.delete(listener)
  }
}

/** Clears a previous restore notice after the user acts on the service manually. */
export function clearMcpRestoreState() {
  if (restoreState.status !== 'idle') setRestoreState({status: 'idle'})
}

export async function getMcpPreferences(): Promise<McpPreferences> {
  const store = await load(settingsFile, {autoSave: true})
  const port = await store.get<number>(PORT_KEY)
  return {
    enabled: (await store.get<boolean>(ENABLED_KEY)) === true,
    port: typeof port === 'number' && Number.isInteger(port) && port > 0 ? port : null
  }
}

export async function setMcpPreferences(preferences: Partial<McpPreferences>) {
  const store = await load(settingsFile, {autoSave: true})
  if ('enabled' in preferences) await store.set(ENABLED_KEY, preferences.enabled === true)
  if ('port' in preferences) await store.set(PORT_KEY, preferences.port ?? null)
  await store.save()
}

/**
 * Restarts a service the user left enabled. A failure (busy port, bind error)
 * leaves it stopped and clears the preference so the next launch does not keep
 * retrying silently; the reason stays available to the settings page for this
 * session. The startup token is discarded so it is never cached in the UI.
 *
 * Desktop only until the mobile foreground/playback policy (MCP-11) is wired:
 * binding loopback in the background would outlive the platform contract.
 */
export async function restoreMcpService() {
  if (isMobile) return
  const {enabled, port} = await getMcpPreferences()
  if (!enabled) {
    if (restoreState.status !== 'idle') setRestoreState({status: 'idle'})
    return
  }
  setRestoreState({status: 'restoring'})
  try {
    const result = await commands.mcpStart(port)
    setRestoreState({status: 'restored', tokenHidden: Boolean(result?.token)})
  } catch (error) {
    setRestoreState({status: 'failed', error})
    await setMcpPreferences({enabled: false}).catch(() => undefined)
  }
}

const RESTORE_ATTEMPT_KEY = 'bilimusic.mcp-restore-attempted'
let restoreInstalled = false

function claimRestoreAttempt(): boolean {
  if (restoreInstalled) return false
  restoreInstalled = true
  try {
    if (sessionStorage.getItem(RESTORE_ATTEMPT_KEY) === '1') return false
    sessionStorage.setItem(RESTORE_ATTEMPT_KEY, '1')
  } catch {
    // Storage is unavailable outside a page session; the module guard still
    // keeps this load to a single attempt.
  }
  return true
}

/** Startup hook; runs once per page session so a reload never restarts the service. */
export function installMcpServiceRestore() {
  if (!claimRestoreAttempt()) return () => undefined
  void restoreMcpService().catch(error => setRestoreState({status: 'failed', error}))
  return () => undefined
}
