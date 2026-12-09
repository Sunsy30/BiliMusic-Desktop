import {createHash} from 'node:crypto'

export const DEFAULT_CONTRIBUTORS = [
  {login: 'licpp', id: 92636997, contributions: 577, type: 'User'},
  {login: 'Sunsy30', id: 106000811, contributions: 118, type: 'User'},
  {login: 'navostone', id: 77311142, contributions: 12, type: 'User'},
  {login: 'ccaadd110', id: 20434828, contributions: 1, type: 'User'},
  {login: 'shilefumaoqu', id: 62698079, contributions: 1, type: 'User'},
  {login: 'xiaolin-0-0', id: 101959800, contributions: 1, type: 'User'}
]

// eslint-disable-next-line security/detect-unsafe-regex -- Both repetitions are bounded by the 39-character login limit.
const loginPattern = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/
const avatarHost = 'avatars.githubusercontent.com'
const maxAvatarBytes = 131072
const maxListBytes = 1024 * 1024
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const jpegSignature = Buffer.from([0xff, 0xd8, 0xff])

export function isGitHubLogin(login) {
  return typeof login === 'string' && loginPattern.test(login)
}

export function normalizeContributors(items) {
  if (!Array.isArray(items)) return []
  const contributors = new Map()
  for (const item of items) {
    if (item?.type !== 'User') continue
    const {login, id, contributions} = item
    if (!isGitHubLogin(login) || !Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(contributions) || contributions <= 0) continue
    const key = login.toLowerCase()
    if ((contributors.get(key)?.contributions ?? 0) >= contributions) continue
    contributors.set(key, {login, id, contributions, url: 'https://github.com/' + login})
  }
  return [...contributors.values()].sort((a, b) => b.contributions - a.contributions || a.login.localeCompare(b.login, 'en')).slice(0, 100)
}

async function readBoundedBody(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new Error('Response exceeds size limit')
  }
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > limit) throw new Error('Response exceeds size limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}

function imageContentType(body) {
  if (body.subarray(0, 8).equals(pngSignature)) return 'image/png'
  if (body.subarray(0, 3).equals(jpegSignature)) return 'image/jpeg'
  if (body.length >= 12 && body.toString('latin1', 0, 4) === 'RIFF' && body.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

export function createContributorsService({fetchImpl = globalThis.fetch, repository = 'licpp/BiliMusic-Desktop', token = process.env.GITHUB_TOKEN || '', ttlMs = 3600000, errorBackoffMs = 300000, avatarTtlMs = 86400000, snapshot = DEFAULT_CONTRIBUTORS, syncEnabled = process.env.CONTRIBUTORS_SYNC !== 'false'} = {}) {
  let list
  let entries
  let listEtag
  let refreshAfter = 0
  let retryAfter = 0
  let pendingRefresh
  const avatars = new Map()
  const pendingAvatars = new Map()

  function setList(items, source, updatedAt) {
    entries = new Map(items.map(entry => [entry.login.toLowerCase(), entry]))
    for (const [key, avatar] of avatars) {
      if (entries.get(key)?.id !== avatar.id) avatars.delete(key)
    }
    list = {
      contributors: items.map(({login, url, contributions}) => ({login, url, avatar: '/api/v1/contributors/' + encodeURIComponent(login) + '/avatar', contributions})),
      updatedAt,
      source
    }
  }
  setList(normalizeContributors(snapshot), 'snapshot', null)

  async function syncList() {
    try {
      const headers = {Accept: 'application/vnd.github+json', 'User-Agent': 'BiliMusic-Website'}
      if (listEtag) headers['If-None-Match'] = listEtag
      if (token) headers.Authorization = `Bearer ${token}`
      const response = await fetchImpl(`https://api.github.com/repos/${repository}/contributors?per_page=100`, {headers, redirect: 'error', signal: AbortSignal.timeout(8000)})
      if (response.status !== 304 || !listEtag) {
        if (response.status !== 200) {
          await response.body?.cancel()
          throw new Error('Contributor sync unavailable')
        }
        const items = normalizeContributors(JSON.parse(await readBoundedBody(response, maxListBytes)))
        if (!items.length) throw new Error('Empty contributor list')
        setList(items, 'github', new Date().toISOString())
        listEtag = response.headers.get('etag')
      }
      retryAfter = 0
      refreshAfter = Date.now() + ttlMs
    } catch {
      retryAfter = Date.now() + errorBackoffMs
      refreshAfter = retryAfter
    }
  }

  function refresh() {
    if (pendingRefresh) return pendingRefresh
    if (!syncEnabled || Date.now() < retryAfter) return Promise.resolve()
    pendingRefresh = syncList().finally(() => {
      pendingRefresh = undefined
    })
    return pendingRefresh
  }

  function getList() {
    if (syncEnabled && Date.now() >= refreshAfter) void refresh()
    return list
  }

  async function fetchAvatar(id) {
    const response = await fetchImpl(`https://${avatarHost}/u/${id}?v=4&s=96`, {redirect: 'error', signal: AbortSignal.timeout(8000)})
    if (!response.ok || !response.url || new URL(response.url).host !== avatarHost) {
      await response.body?.cancel()
      return null
    }
    const body = await readBoundedBody(response, maxAvatarBytes)
    const contentType = imageContentType(body)
    if (!contentType) return null
    return {body, contentType, etag: `"${createHash('sha256').update(body).digest('hex')}"`}
  }

  async function getAvatar(login) {
    if (!isGitHubLogin(login)) return null
    const key = login.toLowerCase()
    const entry = entries.get(key)
    if (!entry) return null
    const cached = avatars.get(key)
    if (cached && Date.now() < cached.expiresAt) return cached.value
    const pending = pendingAvatars.get(key)
    if (pending) return pending.id === entry.id ? pending.result : null

    const result = fetchAvatar(entry.id)
      .catch(() => null)
      .then(value => {
        if (entries.get(key)?.id !== entry.id) return null
        avatars.set(key, {id: entry.id, value, expiresAt: Date.now() + (value ? avatarTtlMs : errorBackoffMs)})
        return value
      })
      .finally(() => pendingAvatars.delete(key))
    pendingAvatars.set(key, {id: entry.id, result})
    return result
  }

  return {getList, refresh, getAvatar}
}
