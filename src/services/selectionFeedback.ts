import {invoke} from '@tauri-apps/api/core'
import {isAndroid, isIOS} from './platform'

let lastTick = -Infinity

/** Discrete selection changes only. Never queue a backlog of haptics. */
export function selectionFeedback() {
  if (!isIOS && !isAndroid) return
  const now = performance.now()
  if (now - lastTick < 65) return
  lastTick = now
  const command = isIOS ? 'plugin:ios-player|control' : 'plugin:android-player|control'
  void invoke(command, {action: 'selectionFeedback', value: 0}).catch(() => undefined)
}
