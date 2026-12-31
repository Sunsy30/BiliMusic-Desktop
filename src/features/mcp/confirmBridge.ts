import {invoke, isTauri} from '@tauri-apps/api/core'
import {listen} from '../../shared/documentEvents'
import {create} from 'zustand'

/** Host → window prompt for a tool call that needs a user answer. */
export const MCP_CONFIRM_EVENT = 'bilimusic-mcp-confirm'
/** Host → window notice that a pending prompt was cancelled or expired. */
export const MCP_CONFIRM_CANCELLED_EVENT = 'bilimusic-mcp-confirm-cancelled'

export type McpConfirmRisk = 'read' | 'write' | 'destructive' | 'external'

export type McpConfirmResolved = {
  title?: string
  details: Array<{label: string; value: string}>
}

/** One prompt sent by the host before a tool runs. */
export type McpConfirmRequest = {
  id: number
  tool: string
  title?: string | null
  description: string
  risk: McpConfirmRisk
  owner: string
  arguments?: Record<string, unknown> | null
  /** Target summary resolved by the host before prompting (never audited). */
  resolved?: McpConfirmResolved | null
}

function normalizedResolved(value: unknown): McpConfirmResolved | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (!Array.isArray(raw.details)) return undefined
  const details = raw.details.flatMap(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return []
    const {label, value: detail} = item as Record<string, unknown>
    return typeof label === 'string' && label && typeof detail === 'string' && detail ? [{label, value: detail}] : []
  })
  if (!details.length) return undefined
  return {title: typeof raw.title === 'string' && raw.title ? raw.title : undefined, details}
}

/** Host notice for a prompt that no longer waits for an answer. */
export type McpConfirmCancelled = {
  id: number
  reason?: string
}

type ConfirmState = {
  pending: McpConfirmRequest[]
  enqueue(request: McpConfirmRequest): void
  settle(id: number, approved: boolean): void
  dismiss(id: number): void
  clear(): void
}

/**
 * Prompts waiting for an answer, oldest first. The host denies the call when
 * the prompt is dropped, so closing the window or stopping the service never
 * leaves a call running without an answer. A cancelled/expired notice removes
 * the stale prompt without sending another answer.
 */
export const useMcpConfirmStore = create<ConfirmState>((set, get) => ({
  pending: [],
  enqueue(request) {
    if (get().pending.some(item => item.id === request.id)) return
    set(state => ({pending: [...state.pending, {...request, resolved: normalizedResolved(request.resolved)}]}))
  },
  settle(id, approved) {
    const pending = get().pending
    if (!pending.some(item => item.id === id)) return
    set({pending: pending.filter(item => item.id !== id)})
    void invoke('mcp_confirm', {id, approved}).catch(() => undefined)
  },
  dismiss(id) {
    const pending = get().pending
    if (!pending.some(item => item.id === id)) return
    set({pending: pending.filter(item => item.id !== id)})
  },
  clear() {
    const pending = get().pending
    if (!pending.length) return
    set({pending: []})
    for (const item of pending) void invoke('mcp_confirm', {id: item.id, approved: false}).catch(() => undefined)
  }
}))

/** Installs the confirmation listener in the main window. */
export function installMcpConfirmBridge() {
  if (!isTauri()) return () => undefined
  const listeners = Promise.all([
    listen<McpConfirmRequest>(MCP_CONFIRM_EVENT, ({payload}) => {
      if (!payload || typeof payload.id !== 'number' || typeof payload.tool !== 'string') return
      useMcpConfirmStore.getState().enqueue(payload)
    }),
    listen<McpConfirmCancelled>(MCP_CONFIRM_CANCELLED_EVENT, ({payload}) => {
      if (!payload || typeof payload.id !== 'number') return
      useMcpConfirmStore.getState().dismiss(payload.id)
    })
  ])
  const accountChanging = () => useMcpConfirmStore.getState().clear()
  if (typeof window !== 'undefined') window.addEventListener('bilimusic-account-changing', accountChanging)
  return () => {
    if (typeof window !== 'undefined') window.removeEventListener('bilimusic-account-changing', accountChanging)
    useMcpConfirmStore.getState().clear()
    void listeners.then(stops => stops.forEach(stop => stop()))
  }
}
