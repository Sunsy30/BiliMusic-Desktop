import {invoke} from '@tauri-apps/api/core'
import {isAndroid} from './platform'

export type WidgetLyricMode = 'original' | 'translation' | 'bilingual'

/** Native encode of the three modes, matching the android-player control action. */
const MODES: readonly WidgetLyricMode[] = ['original', 'translation', 'bilingual']

/**
 * The home-screen widget's lyric mode lives in native preferences for the same reason as its
 * density: the plugin picks the text while binding the widget, without a web round trip.
 */
export async function readWidgetLyricMode(): Promise<WidgetLyricMode> {
  if (!isAndroid) return 'original'
  const result = await invoke<{mode?: string} | null>('plugin:android-player|control', {action: 'widgetLyricModeQuery'})
  const value = result?.mode
  return MODES.includes(value as WidgetLyricMode) ? (value as WidgetLyricMode) : 'original'
}

export async function setWidgetLyricMode(mode: WidgetLyricMode): Promise<void> {
  if (!isAndroid) return
  await invoke('plugin:android-player|control', {action: 'widgetLyricMode', value: MODES.indexOf(mode)})
}
