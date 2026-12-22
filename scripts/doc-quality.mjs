// Shared text checks for public component documentation in contracts and lint.
const placeholders = new Set(['todo', 'tbd', 'fixme', 'placeholder', 'description', 'doc', 'docs', 'none', 'null', 'undefined', 'n/a', '待补充', '待完善', '待定', '占位', '…', '...'])

export function normalizeDocText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * Return an issue code for documentation text, or null when it is meaningful.
 * @param {unknown} value
 * @param {{names?: string[], minLength?: number}} [options]
 */
export function docTextIssue(value, {names = [], minLength = 4} = {}) {
  const text = normalizeDocText(value)
  if (!text) return 'empty'
  if (/@internal\b/.test(text)) return 'internal'
  if (/\b(?:TODO|TBD|FIXME)\b/i.test(text)) return 'placeholder'
  if (placeholders.has(text.toLowerCase())) return 'placeholder'
  if (!/[\p{L}\p{N}]/u.test(text)) return 'placeholder'
  const normalized = text.toLowerCase().replace(/[`'"]/g, '')
  if (names.some(name => normalized === normalizeDocText(name).toLowerCase())) return 'name'
  if ([...text].length < minLength) return 'short'
  return null
}
