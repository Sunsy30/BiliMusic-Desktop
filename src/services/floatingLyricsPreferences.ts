import {create} from 'zustand'
import type {FloatingLanguage} from '../domain/lyricTimeline'
export const floatingLanguages = [
  {id: 'original', label: '原文'},
  {id: 'translation', label: '译文'},
  {id: 'bilingual', label: '双语'},
  {id: 'romanization', label: '音译'}
] as const
export type FloatingAlignment = 'edges' | 'center'
export type FloatingBackgroundTone = 'auto' | 'dark' | 'light'
export type FloatingPreferences = {
  fontSize: number
  locked: boolean
  showUnlockButton: boolean
  activeColor: string
  inactiveColor: string
  alignment: FloatingAlignment
  language: FloatingLanguage
  background: boolean
  backgroundTone: FloatingBackgroundTone
  backgroundOpacity: number
}
export const floatingBackgroundTones = [
  {id: 'auto', label: '自动'},
  {id: 'dark', label: '深色'},
  {id: 'light', label: '浅色'}
] as const
const defaultPreferences: FloatingPreferences = {
  fontSize: 28,
  locked: false,
  showUnlockButton: true,
  activeColor: '#b4f3e9',
  inactiveColor: '#91a6b5',
  alignment: 'edges',
  language: 'original',
  background: false,
  backgroundTone: 'auto',
  backgroundOpacity: 60
}
const color = (value: unknown, fallback: string) => (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : fallback)
function channelLuminance(value: string) {
  const channel = (offset: number) => {
    const next = parseInt(value.slice(offset, offset + 2), 16) / 255
    return next <= 0.04045 ? next / 12.92 : ((next + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}
/** Picks the plate tone from the lyric brightness so light lyrics get a dark
 * backdrop and dark lyrics get a light one. */
export function resolveFloatingBackgroundTone(activeColor: string, inactiveColor: string, tone: FloatingBackgroundTone): 'dark' | 'light' {
  if (tone === 'dark' || tone === 'light') return tone
  const active = channelLuminance(color(activeColor, defaultPreferences.activeColor))
  const inactive = channelLuminance(color(inactiveColor, defaultPreferences.inactiveColor))
  return active * 0.65 + inactive * 0.35 >= 0.55 ? 'dark' : 'light'
}
export const lyricColors = [
  {name: '薄荷', activeColor: '#b4f3e9', inactiveColor: '#91a6b5'},
  {name: '晴蓝', activeColor: '#89d5ff', inactiveColor: '#d4e4ee'},
  {name: '暖金', activeColor: '#ffe29a', inactiveColor: '#e2ded1'},
  {name: '樱粉', activeColor: '#ffc2da', inactiveColor: '#ddd5e5'}
]
const key = 'bilimusic-floating-lyrics-style-v1'
export function readFloatingPreferences(raw: string | null): FloatingPreferences {
  try {
    const parsed: unknown = JSON.parse(raw || '{}')
    const value = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>
    return {
      fontSize: typeof value.fontSize === 'number' && Number.isFinite(value.fontSize) ? Math.min(48, Math.max(18, Math.round(value.fontSize))) : 28,
      locked: value.locked === true,
      showUnlockButton: value.showUnlockButton !== false,
      activeColor: color(value.activeColor, '#b4f3e9'),
      inactiveColor: color(value.inactiveColor, '#91a6b5'),
      alignment: value.alignment === 'center' ? 'center' : 'edges',
      language: value.language === 'translation' || value.language === 'bilingual' || value.language === 'romanization' ? value.language : 'original',
      background: value.background === true,
      backgroundTone: value.backgroundTone === 'dark' || value.backgroundTone === 'light' ? value.backgroundTone : 'auto',
      backgroundOpacity: typeof value.backgroundOpacity === 'number' && Number.isFinite(value.backgroundOpacity) ? Math.min(85, Math.max(20, Math.round(value.backgroundOpacity))) : 60
    }
  } catch {
    return {...defaultPreferences}
  }
}
function initial() {
  try {
    return readFloatingPreferences(localStorage.getItem(key))
  } catch {
    return readFloatingPreferences(null)
  }
}
export const useFloatingPreferences = create<FloatingPreferences & {update: (value: Partial<FloatingPreferences>) => void}>((set, get) => ({
  ...initial(),
  update: value => {
    const next = readFloatingPreferences(JSON.stringify({...get(), ...value}))
    try {
      localStorage.setItem(key, JSON.stringify(next))
    } catch {
      /* storage may be unavailable */
    }
    set(next)
  }
}))
export function applyFloatingPreferencesSnapshot(value: Partial<FloatingPreferences>) {
  const current = useFloatingPreferences.getState()
  useFloatingPreferences.setState(
    readFloatingPreferences(
      JSON.stringify({
        ...current,
        ...value
      })
    )
  )
}
window.addEventListener('storage', event => {
  if (event.key === key) useFloatingPreferences.setState(readFloatingPreferences(event.newValue))
})
