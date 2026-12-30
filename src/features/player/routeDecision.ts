import {invoke} from '@tauri-apps/api/core'

// Only loopback URLs returned by the active host plan are eligible.
export function decideRoute(url: string | undefined, accepted: boolean) {
  if (url?.startsWith('http://127.0.0.1:')) void Promise.resolve(invoke('playback_route_decision', {url, accepted})).catch(() => undefined)
}
