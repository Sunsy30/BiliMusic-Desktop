import * as tauriCore from '@tauri-apps/api/core'
import {create} from 'zustand'
import {accountEpoch} from './accountScope'
import {registerTrackTrimProvider} from './trackTrimBridge'

const STORAGE_KEY = 'bilimusic-track-trim-v1'
const DEFAULT_SCOPE = 'local'
const UNKNOWN_SCOPE_PREFIX = 'unknown:'
const MAX_ENTRIES_PER_SCOPE = 1000

function inTauri() {
  try {
    return typeof tauriCore.isTauri === 'function' && tauriCore.isTauri()
  } catch {
    return false
  }
}
const readListeningScope = () => (inTauri() ? tauriCore.invoke<string>('listening_scope').catch(() => undefined) : Promise.resolve(DEFAULT_SCOPE))
const unknownScope = (epoch: number) => `${UNKNOWN_SCOPE_PREFIX}${epoch}`
const isUnknownScope = (scope: string) => scope.startsWith(UNKNOWN_SCOPE_PREFIX)
export const MIN_PLAYABLE_SPAN_SECONDS = 5

export type TrackTrim = {
  introSeconds: number
  outroSeconds: number
  updatedAt: number
}

type StoredScopes = Record<string, Record<string, TrackTrim>>

function clampSeconds(value: number) {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(36000, Math.round(value))
}

function isTrim(value: unknown): value is TrackTrim {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.introSeconds === 'number' && typeof record.outroSeconds === 'number' && typeof record.updatedAt === 'number' && Number.isFinite(record.introSeconds) && Number.isFinite(record.outroSeconds) && Number.isFinite(record.updatedAt)
}

function parseScopeTrims(map: unknown): Record<string, TrackTrim> {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {}
  const entries: Record<string, TrackTrim> = {}
  for (const [trackId, entry] of Object.entries(map as Record<string, unknown>)) {
    if (!trackId || !isTrim(entry)) continue
    const introSeconds = clampSeconds(entry.introSeconds)
    const outroSeconds = clampSeconds(entry.outroSeconds)
    if (introSeconds > 0 || outroSeconds > 0) entries[trackId] = {introSeconds, outroSeconds, updatedAt: entry.updatedAt}
  }
  return entries
}

function readStoredScopes(): StoredScopes {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: StoredScopes = {}
    for (const [scope, map] of Object.entries(parsed as Record<string, unknown>)) {
      const entries = parseScopeTrims(map)
      if (Object.keys(entries).length) result[scope] = entries
    }
    return result
  } catch {
    return {}
  }
}

function trimEntries(entries: Record<string, TrackTrim>) {
  if (Object.keys(entries).length <= MAX_ENTRIES_PER_SCOPE) return entries
  const kept = Object.entries(entries)
    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_ENTRIES_PER_SCOPE)
  return Object.fromEntries(kept)
}

function writeScopeEntries(scope: string, entries: Record<string, TrackTrim>) {
  if (isUnknownScope(scope) || typeof localStorage === 'undefined') return false
  try {
    const all = readStoredScopes()
    const trimmed = trimEntries(entries)
    if (Object.keys(trimmed).length) all[scope] = trimmed
    else delete all[scope]
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all))
    return true
  } catch {
    return false
  }
}

function loadScopeEntries(scope: string): Record<string, TrackTrim> {
  if (isUnknownScope(scope)) return {}
  return readStoredScopes()[scope] ?? {}
}

type TrackTrimStore = {
  scope: string
  ready: boolean
  entries: Record<string, TrackTrim>
}

function safeAccountEpoch() {
  try {
    return accountEpoch()
  } catch {
    return 0
  }
}

export const useTrackTrim = create<TrackTrimStore>(() => ({
  scope: inTauri() ? unknownScope(safeAccountEpoch()) : DEFAULT_SCOPE,
  ready: !inTauri(),
  entries: inTauri() ? {} : loadScopeEntries(DEFAULT_SCOPE)
}))

let pendingActions: Array<{epoch: number; apply: (scope: string) => void}> = []
let refreshTicket = 0
let knownEpoch = -1

function flushPending(epoch: number, scope: string) {
  const queued = pendingActions
  pendingActions = []
  for (const item of queued) {
    if (item.epoch === epoch) item.apply(scope)
  }
}

function enterKnownScope(epoch: number, scope: string) {
  const current = useTrackTrim.getState()
  const alreadyApplied = knownEpoch === epoch && current.scope === scope && current.ready
  knownEpoch = epoch
  if (alreadyApplied) useTrackTrim.setState({ready: true})
  else setTrackTrimScope(scope)
  flushPending(epoch, scope)
}

function enterUnknownScope(epoch: number) {
  if (knownEpoch === epoch) return
  const scope = unknownScope(epoch)
  const current = useTrackTrim.getState()
  const entries = current.scope === scope ? current.entries : {}
  useTrackTrim.setState({scope, ready: true, entries})
  flushPending(epoch, scope)
}

function applySave(scope: string, trackId: string, intro: number, outro: number) {
  if (!trackId) return
  const current = useTrackTrim.getState()
  if (current.scope !== scope) return
  const introSeconds = clampSeconds(intro)
  const outroSeconds = clampSeconds(outro)
  const nextEntries = {...current.entries}
  if (introSeconds === 0 && outroSeconds === 0) {
    if (!nextEntries[trackId]) return
    delete nextEntries[trackId]
  } else {
    nextEntries[trackId] = {introSeconds, outroSeconds, updatedAt: Date.now()}
  }
  const bounded = trimEntries(nextEntries)
  useTrackTrim.setState({entries: bounded})
  writeScopeEntries(scope, bounded)
}

export function setTrackTrimScope(scope: string) {
  const normalized = scope || DEFAULT_SCOPE
  useTrackTrim.setState({scope: normalized, ready: true, entries: loadScopeEntries(normalized)})
}

export async function refreshTrackTrimScope() {
  const epoch = accountEpoch()
  const ticket = ++refreshTicket
  const value = await readListeningScope()
  if (epoch !== accountEpoch() || ticket !== refreshTicket) return
  const resolved = typeof value === 'string' ? value.trim() : ''
  if (resolved) enterKnownScope(epoch, resolved)
  else enterUnknownScope(epoch)
}

export function getTrackTrim(trackId: string | undefined): TrackTrim | undefined {
  if (!trackId) return undefined
  return useTrackTrim.getState().entries[trackId]
}

export function saveTrackTrim(trackId: string | undefined, introSeconds: number, outroSeconds: number) {
  if (!trackId) return
  const state = useTrackTrim.getState()
  if (!state.ready) {
    const epoch = accountEpoch()
    pendingActions.push({epoch, apply: scope => applySave(scope, trackId, introSeconds, outroSeconds)})
    return
  }
  applySave(state.scope, trackId, introSeconds, outroSeconds)
}

// A selection must survive reload as a whole, without evicting unrelated trims.
export function saveSelectedTrims(ids: readonly string[], intro: number, outro: number, epoch: number, scope: string) {
  const current = useTrackTrim.getState()
  if (epoch !== accountEpoch() || scope !== current.scope || !current.ready || isUnknownScope(scope)) return '账号状态已变化，请重新选择歌曲'
  const entries = {...current.entries}
  const introSeconds = clampSeconds(intro)
  const outroSeconds = clampSeconds(outro)
  const updatedAt = Date.now()
  for (const id of ids) {
    if (!id) return '无法识别所选歌曲'
    if (introSeconds || outroSeconds) entries[id] = {introSeconds, outroSeconds, updatedAt}
    else delete entries[id]
  }
  if (Object.keys(entries).length > MAX_ENTRIES_PER_SCOPE) return `最多为 ${MAX_ENTRIES_PER_SCOPE} 首歌设置跳过，请减少选择或清除旧设置`
  if (!writeScopeEntries(scope, entries)) return '保存失败，请检查本机存储空间'
  useTrackTrim.setState({entries})
}

export function clearTrackTrim(trackId: string | undefined) {
  saveTrackTrim(trackId, 0, 0)
}

/**
 * Resolve safe intro/outro playback bounds for a track of given duration.
 * Guarantees at least MIN_PLAYABLE_SPAN_SECONDS of audio remain when duration is known.
 */
export function effectiveTrackBounds(trim: Pick<TrackTrim, 'introSeconds' | 'outroSeconds'> | undefined, durationSeconds: number): {introSeconds: number; endSeconds: number | undefined} {
  if (!trim) return {introSeconds: 0, endSeconds: undefined}
  const rawIntro = clampSeconds(trim.introSeconds)
  const rawOutro = clampSeconds(trim.outroSeconds)
  if (rawIntro === 0 && rawOutro === 0) return {introSeconds: 0, endSeconds: undefined}
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return {introSeconds: rawIntro, endSeconds: undefined}
  }
  const maxTotalSkip = Math.max(0, Math.floor(durationSeconds - MIN_PLAYABLE_SPAN_SECONDS))
  if (maxTotalSkip <= 0) return {introSeconds: 0, endSeconds: undefined}
  const introSeconds = Math.min(rawIntro, maxTotalSkip)
  const outroSeconds = Math.min(rawOutro, Math.max(0, maxTotalSkip - introSeconds))
  const endSeconds = outroSeconds > 0 ? durationSeconds - outroSeconds : undefined
  return {introSeconds, endSeconds}
}

export function formatTrackTrimSummary(trim: Pick<TrackTrim, 'introSeconds' | 'outroSeconds'> | undefined): string {
  if (!trim || (trim.introSeconds <= 0 && trim.outroSeconds <= 0)) return '未设置'
  const parts: string[] = []
  if (trim.introSeconds > 0) parts.push(`片头 ${trim.introSeconds}s`)
  if (trim.outroSeconds > 0) parts.push(`片尾 ${trim.outroSeconds}s`)
  return parts.join(' · ')
}

export function resetTrackTrimForAccount() {
  refreshTicket++
  knownEpoch = -1
  pendingActions = []
  if (inTauri()) useTrackTrim.setState({scope: unknownScope(accountEpoch()), ready: false, entries: {}})
  else useTrackTrim.setState({scope: DEFAULT_SCOPE, ready: true, entries: loadScopeEntries(DEFAULT_SCOPE)})
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  if (inTauri()) void refreshTrackTrimScope()
  window.addEventListener('bilimusic-account-changing', () => {
    resetTrackTrimForAccount()
  })
  window.addEventListener('bilimusic-account-changed', () => {
    void refreshTrackTrimScope()
  })
  window.addEventListener('bilimusic-sync-configured', () => {
    void refreshTrackTrimScope()
  })
}

registerTrackTrimProvider({
  getTrackTrim,
  effectiveTrackBounds,
  subscribe: listener =>
    useTrackTrim.subscribe((state, previous) => {
      if (state.entries !== previous.entries) listener()
    })
})
