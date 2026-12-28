import {invoke} from '@tauri-apps/api/core'
import {isAndroid} from './platform'

export type WidgetLayout = 'standard' | 'longLyrics'

/** Native encode of the two wide-widget layouts, matching the android-player control action. */
const LAYOUTS: readonly WidgetLayout[] = ['standard', 'longLyrics']

/**
 * The wide widget's layout lives in native preferences for the same reason as its density and lyric
 * mode: the plugin picks the layout while binding the widget, without a web round trip.
 */
export async function readWidgetLayout(): Promise<WidgetLayout> {
  if (!isAndroid) return 'standard'
  const result = await invoke<{layout?: string} | null>('plugin:android-player|control', {action: 'widgetLayoutQuery'})
  const value = result?.layout
  return LAYOUTS.includes(value as WidgetLayout) ? (value as WidgetLayout) : 'standard'
}

export async function setWidgetLayout(layout: WidgetLayout): Promise<void> {
  if (!isAndroid) return
  await invoke('plugin:android-player|control', {action: 'widgetLayout', value: LAYOUTS.indexOf(layout)})
}
