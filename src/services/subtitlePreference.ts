import type {SubtitlePreference} from '../domain/subtitleLanguage'

export type SubtitleMode = 'subtitles' | 'lyrics' | 'off'

// Legacy enabled meant using subtitles only when lyrics were missing.
export function readSubtitleMode(): SubtitleMode {
  const value = localStorage.getItem('lyrics-subtitles')
  if (value === 'true') return 'lyrics'
  return value === 'subtitles' ? 'subtitles' : 'off'
}

export function storeSubtitleMode(mode: SubtitleMode) {
  localStorage.setItem('lyrics-subtitles', mode === 'subtitles' ? mode : String(mode === 'lyrics'))
}

const storageKey = 'lyrics-subtitle-language'
const languageTag = /^[a-z0-9_-]{1,48}$/i

export function readSubtitlePreference(): SubtitlePreference | undefined {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (saved && typeof saved === 'object') {
      const value = saved as Record<string, unknown>
      if (typeof value.language === 'string' && languageTag.test(value.language) && typeof value.languageKey === 'string' && languageTag.test(value.languageKey) && typeof value.ai === 'boolean') {
        return {language: value.language, languageKey: value.languageKey, ai: value.ai}
      }
    }
  } catch {
    /* Use the default if the preference is unreadable. */
  }
}

export function storeSubtitlePreference({language, languageKey, ai}: SubtitlePreference) {
  if (!languageTag.test(language) || !languageTag.test(languageKey)) return
  localStorage.setItem(storageKey, JSON.stringify({language, languageKey, ai}))
  window.dispatchEvent(new Event('bilimusic-subtitle-preference'))
}
