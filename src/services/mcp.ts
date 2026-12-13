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

const ENABLED_KEY = 'mcpEnabled'
const PORT_KEY = 'mcpPort'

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
 * retrying silently; the settings page reports the reason when opened.
 *
 * Desktop only until the mobile foreground/playback policy (MCP-11) is wired:
 * binding loopback in the background would outlive the platform contract.
 */
export async function restoreMcpService() {
  if (isMobile) return
  const {enabled, port} = await getMcpPreferences()
  if (!enabled) return
  try {
    await commands.mcpStart(port)
  } catch {
    await setMcpPreferences({enabled: false})
  }
}

/** Startup hook; the host stops the listener itself on exit. */
export function installMcpServiceRestore() {
  // A failed restore only means the service stays off; the settings page
  // reports the reason when the user opens it.
  void restoreMcpService().catch(() => undefined)
  return () => undefined
}
