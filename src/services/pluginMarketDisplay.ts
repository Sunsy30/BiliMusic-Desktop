type Person = {name: string; url?: string}
export type PluginDisplay = {
  publishedAt?: ReadonlyMap<string, number>
  official: boolean
  author?: {description?: string; url?: string}
  maintainers: Person[]
  repository?: string
  supportUrl?: string
}

const idPattern = /^[a-z][a-z0-9-]{0,47}$/
const pluginIdPattern = /^[a-z][a-z0-9-]{0,47}\.[a-z][a-z0-9-]{0,47}$/

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function text(value: unknown, limit: number) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : undefined
}

export function pluginDisplayLink(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || !value.startsWith('https://')) return
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && url.hostname && !url.username && !url.password) return url.href
  } catch {
    return
  }
}

function maintainers(value: unknown): Person[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, 16).flatMap(item => {
    const row = record(item)
    const name = text(row.name, 120)
    if (!name) return []
    const github = typeof row.github === 'string' && /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d]|)$/i.test(row.github) ? `https://github.com/${row.github}` : undefined
    return [{name, url: pluginDisplayLink(row.url) ?? github}]
  })
}

function publicationTimes(releases: unknown, issuedAt: unknown) {
  const publishedAt = new Map<string, number>()
  for (const raw of Array.isArray(releases) ? releases : []) {
    const release = record(raw)
    const time = release.publishedAt
    if (typeof release.version === 'string' && typeof time === 'number' && Number.isSafeInteger(time) && time > 0 && typeof issuedAt === 'number' && time <= issuedAt) publishedAt.set(release.version, time)
  }
  return publishedAt
}

export function readPluginDisplayIndex(input: unknown) {
  const index = record(input)
  if (index.schemaVersion !== 4 || !Array.isArray(index.authors) || !Array.isArray(index.plugins)) return
  const authors = new Map<string, Record<string, unknown>>()
  for (const item of index.authors) {
    const author = record(item)
    if (typeof author.id === 'string' && idPattern.test(author.id)) authors.set(author.id, author)
  }
  const plugins = new Map<string, {publisher: string; display: PluginDisplay}>()
  for (const item of index.plugins) {
    const row = record(item)
    if (typeof row.id !== 'string' || !pluginIdPattern.test(row.id) || typeof row.author !== 'string') continue
    const author = authors.get(row.author)
    const organization = record(author?.organization)
    const publishedAt = publicationTimes(row.releases, index.issuedAt)
    plugins.set(row.id, {
      publisher: row.author,
      display: {
        ...(publishedAt.size && {publishedAt}),
        official: organization.id === 'bilimusic' && organization.official === true,
        author: author && {description: text(author.description, 500), url: pluginDisplayLink(author.url) ?? pluginDisplayLink(author.homepage)},
        maintainers: maintainers(row.maintainers ?? author?.maintainers),
        repository: pluginDisplayLink(row.repository),
        supportUrl: pluginDisplayLink(row.supportUrl)
      }
    })
  }
  return plugins
}

export function pluginDisplayFor(index: ReturnType<typeof readPluginDisplayIndex>, entry: {id: string; author: string}): PluginDisplay | undefined {
  const row = index?.get(entry.id)
  if (row?.publisher !== entry.author) return
  return row.display
}
