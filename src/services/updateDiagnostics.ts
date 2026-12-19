import {invoke, isTauri} from '@tauri-apps/api/core'
import {randomUuid} from '../shared/randomUuid'

/** Records a device-scoped update failure with a stable stage and code. */
export function reportUpdateFailure(step: 'update-check' | 'update-download' | 'update-verify' | 'update-install', code: 'update_offline' | 'update_check_failed' | 'update_download_failed' | 'update_verify_failed' | 'update_install_failed', details: {elapsedMs?: number; bytes?: number} = {}) {
  if (!isTauri()) return
  const operation = randomUuid()
  if (!operation) return
  const event = {
    operation,
    area: 'update' as const,
    step,
    outcome: 'failed' as const,
    code,
    ...(details.elapsedMs === undefined ? {} : {elapsedMs: details.elapsedMs}),
    ...(details.bytes === undefined || details.bytes <= 0 ? {} : {bytes: details.bytes})
  }
  // Device-scoped: update failures are not tied to an account session.
  // Future update metadata (manual/auto origin, channel, target version, HTTP
  // status) should be allowlisted in Rust Input rather than added ad hoc here.
  void invoke('diagnostics_record', {event, expectedAccountSession: null}).catch(() => undefined)
}
