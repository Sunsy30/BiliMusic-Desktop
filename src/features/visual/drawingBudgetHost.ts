import * as tauriCore from '@tauri-apps/api/core'

export type DrawingBudgetHostRequest = {
  readonly session: string
  readonly sequence: number
  readonly bytes: number
}

export type DrawingBudgetHostReply = {
  readonly sequence: number
  readonly grantedBytes: number
  readonly limitBytes: number
  readonly totalBytes: number
  readonly peakBytes: number
  readonly applied: boolean
  readonly stale: boolean
  readonly revoked: boolean
}

export type DrawingBudgetHostTransport = (request: DrawingBudgetHostRequest) => Promise<DrawingBudgetHostReply>

export const DRAWING_BUDGET_COMMAND = 'drawing_budget_lease'

let fallbackSessionCounter = 0

export function createDrawingBudgetSessionId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID()
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    cryptoApi.getRandomValues(bytes)
    let value = ''
    for (const byte of bytes) value += byte.toString(16).padStart(2, '0')
    return `drawing-budget-${value}`
  }
  return `drawing-budget-${Date.now().toString(36)}-${++fallbackSessionCounter}`
}

export function createDrawingBudgetHostTransport(): DrawingBudgetHostTransport | undefined {
  const available = typeof tauriCore.isTauri === 'function' && tauriCore.isTauri()
  if (!available) return undefined
  return request => tauriCore.invoke<DrawingBudgetHostReply>(DRAWING_BUDGET_COMMAND, {...request})
}
