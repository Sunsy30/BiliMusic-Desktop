import type {LyricCandidate, LyricLine, LyricWord} from './lyrics'

type TimestampToken = {index: number; text: string; minute: string; second: string; fraction?: string}

function readDigits(text: string, start: number, max: number) {
  let end = start
  while (end < text.length && end - start < max && text.charCodeAt(end) >= 48 && text.charCodeAt(end) <= 57) end++
  return end
}

/** Scan one `\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?]` (or `<...>`) token.
 * The optional fraction is read manually so no quantifier nests another. */
function readTimestampToken(text: string, start: number, closing: string): TimestampToken | undefined {
  const minuteEnd = readDigits(text, start + 1, 3)
  if (minuteEnd === start + 1 || text[minuteEnd] !== ':') return undefined
  const secondEnd = readDigits(text, minuteEnd + 1, 2)
  if (secondEnd === minuteEnd + 1) return undefined
  let end = secondEnd
  let fraction: string | undefined
  const separator = text[end]
  if (separator === '.' || separator === ':') {
    const fractionEnd = readDigits(text, end + 1, 3)
    if (fractionEnd > end + 1) {
      fraction = text.slice(end + 1, fractionEnd)
      end = fractionEnd
    }
  }
  if (text[end] !== closing) return undefined
  return {index: start, text: text.slice(start, end + 1), minute: text.slice(start + 1, minuteEnd), second: text.slice(minuteEnd + 1, secondEnd), fraction}
}

function timestampTokens(text: string, opening: string, closing: string) {
  const tokens: TimestampToken[] = []
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf(opening, cursor)
    if (start < 0) break
    const token = readTimestampToken(text, start, closing)
    if (token) {
      tokens.push(token)
      cursor = token.index + token.text.length
    } else cursor = start + 1
  }
  return tokens
}

function withoutTimestamps(text: string, tokens: readonly TimestampToken[]) {
  let result = ''
  let cursor = 0
  for (const token of tokens) {
    result += text.slice(cursor, token.index)
    cursor = token.index + token.text.length
  }
  return result + text.slice(cursor)
}

const stampMs = (token: TimestampToken) => Number(token.minute) * 60_000 + Number(token.second) * 1000 + Number((token.fraction || '').padEnd(3, '0').slice(0, 3))

export function wordsMatchLyricLine(words: LyricWord[] | undefined, timeMs: number, text: string) {
  if (!words?.length || words.map(word => word.text).join('') !== text) return false
  return words.every((word, index) => {
    const {startTimeMs, endTimeMs} = word
    if (!Number.isFinite(startTimeMs) || !Number.isFinite(endTimeMs) || startTimeMs < timeMs || endTimeMs <= startTimeMs) return false
    const previous = words[index - 1]
    // QQ QRC can overlap neighboring word boundaries by one millisecond.
    return !previous || (startTimeMs >= Math.max(previous.startTimeMs, previous.endTimeMs - 1) && endTimeMs >= previous.endTimeMs)
  })
}

export function parseLrc(source: string): LyricLine[] {
  const lines: LyricLine[] = []
  for (const rawLine of source.split(/\r?\n/)) {
    const lineTokens = timestampTokens(rawLine, '[', ']')
    const body = withoutTimestamps(rawLine, lineTokens).trim()
    const marks = timestampTokens(body, '<', '>')
    const text = withoutTimestamps(body, marks)
    const words: LyricWord[] = []
    for (let i = 0; i + 1 < marks.length; i++) {
      const word = body.slice(marks[i].index + marks[i].text.length, marks[i + 1].index)
      const startTimeMs = stampMs(marks[i]),
        endTimeMs = stampMs(marks[i + 1])
      if (word && endTimeMs > startTimeMs && endTimeMs - startTimeMs <= 60_000) words.push({text: word, startTimeMs, endTimeMs})
      else if (word && endTimeMs === startTimeMs && /^[\s\p{P}\p{S}]+$/u.test(word) && words.length) words[words.length - 1].text += word
    }
    for (const match of lineTokens) {
      const timeMs = stampMs(match)
      // Use word timing only if it covers the complete, unchanged sentence.
      const validWords = wordsMatchLyricLine(words, timeMs, text)
      lines.push({timeMs, text, ...(validWords ? {words, endTimeMs: words[words.length - 1].endTimeMs} : {})})
    }
  }
  return lines.filter(line => line.text).sort((left, right) => left.timeMs - right.timeMs)
}

export const hasTimedLyrics = (source?: string) => Boolean(source && parseLrc(source).length)

export function candidateLines(candidate: LyricCandidate): LyricLine[] {
  const synced = candidate.syncedLyrics ? parseLrc(candidate.syncedLyrics) : []
  return candidateContent(candidate, synced)
}

function candidateContent(candidate: LyricCandidate, synced: LyricLine[]): LyricLine[] {
  if (synced.length) return attachSupplementalLyrics(synced, candidate.translatedLyrics, candidate.romanizedLyrics)
  return (candidate.plainLyrics || '')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((text, index) => ({timeMs: index * 4_000, text}))
}

export function attachSupplementalLyrics(lines: LyricLine[], translated?: string, romanized?: string): LyricLine[] {
  const result = lines.map(line => ({...line}))
  for (const [field, source] of [
    ['translation', translated],
    ['romanization', romanized]
  ] as const) {
    if (!source) continue
    for (const auxiliary of parseLrc(source)) {
      const text = auxiliary.text.trim()
      if (!text || text === '//') continue
      // The services can round timestamps differently. Match time, never line number:
      // translation files often omit credits, instrumental passages or repeated lines.
      let low = 0,
        high = result.length
      while (low < high) {
        const mid = (low + high) >>> 1
        if (result[mid].timeMs < auxiliary.timeMs) low = mid + 1
        else high = mid
      }
      const candidates: number[] = []
      for (let i = low - 1; i >= 0 && Math.abs(result[i].timeMs - auxiliary.timeMs) <= 120; i--) candidates.push(i)
      for (let i = low; i < result.length && Math.abs(result[i].timeMs - auxiliary.timeMs) <= 120; i++) candidates.push(i)
      if (!candidates.length) continue
      const unfilled = candidates.filter(index => !result[index][field])
      const pool = unfilled.length ? unfilled : candidates
      pool.sort((a, b) => Math.abs(result[a].timeMs - auxiliary.timeMs) - Math.abs(result[b].timeMs - auxiliary.timeMs) || a - b)
      const index = pool[0]
      if (text === result[index].text || text === result[index][field]) continue
      result[index][field] = result[index][field] ? `${result[index][field]} / ${text}` : text
    }
  }
  return result
}

export type LyricSupplement = 'off' | 'romanization' | 'translation'
export function lyricSupplementModes(lines: readonly LyricLine[]): LyricSupplement[] {
  return ['off', ...(lines.some(line => line.romanization) ? ['romanization'] : []), ...(lines.some(line => line.translation) ? ['translation'] : [])] as LyricSupplement[]
}
export function nextLyricSupplement(mode: LyricSupplement, modes: LyricSupplement[]): LyricSupplement {
  return modes[(Math.max(0, modes.indexOf(mode)) + 1) % modes.length] || 'off'
}

export function bestCandidate(candidates: LyricCandidate[], durationSeconds: number): LyricCandidate | undefined {
  const ranked = candidates.flatMap(candidate => {
    const synced = candidate.syncedLyrics ? parseLrc(candidate.syncedLyrics) : []
    const lines = candidateContent(candidate, synced)
    if (!lines.length) return []
    const timed = synced.length > 0
    const supplement = lines.some(line => line.translation || line.romanization)
    const wordTiming = lines.some(line => line.words?.length)
    const preferred = candidate.provider === 'qq' || candidate.provider === 'netease'
    const delta = durationSeconds > 0 && candidate.duration > 0 ? Math.abs(candidate.duration - durationSeconds) : 0
    return [{candidate, timed, supplement, wordTiming, preferred, delta}]
  })
  const timed = ranked.filter(item => item.timed)
  const pool = timed.length ? timed : ranked
  // Anchor the tolerance to the closest match, independent of provider response order.
  const closest = Math.min(...pool.map(item => item.delta))
  return pool
    .filter(item => item.delta <= closest + 3)
    .sort((a, b) => Number(b.supplement) - Number(a.supplement) || Number(b.wordTiming) - Number(a.wordTiming) || Number(b.preferred) - Number(a.preferred) || a.delta - b.delta || a.candidate.provider.localeCompare(b.candidate.provider) || a.candidate.id - b.candidate.id)[0]?.candidate
}
