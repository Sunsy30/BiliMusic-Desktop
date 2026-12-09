import {create} from 'zustand'

export type AudioFocusSettings = {mixWithOthers: boolean; revision: number}
const key = 'bilimusic-audio-focus-v1'
function read(): AudioFocusSettings {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) || 'null')
    const value = (parsed && typeof parsed === 'object' ? parsed : {}) as {mixWithOthers?: unknown; revision?: unknown}
    return {mixWithOthers: value.mixWithOthers === true, revision: typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 0 ? value.revision : 0}
  } catch {
    return {mixWithOthers: false, revision: 0}
  }
}
export const useAudioFocusSettings = create<AudioFocusSettings>(() => read())
export function setMixWithOthersPreference(enabled: boolean) {
  const revision = Math.max(Date.now(), useAudioFocusSettings.getState().revision + 1)
  const value = {mixWithOthers: enabled, revision}
  localStorage.setItem(key, JSON.stringify(value))
  useAudioFocusSettings.setState(value)
}
