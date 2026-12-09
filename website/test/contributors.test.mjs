import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomInt} from 'node:crypto'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import test from 'node:test'
import {createContributorsService, DEFAULT_CONTRIBUTORS, normalizeContributors} from '../contributors.mjs'

const contributor = (login, id = 1, contributions = 1) => ({login, id, contributions, type: 'User'})
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=', 'base64')
const avatarUrl = 'https://avatars.githubusercontent.com/u/92636997?v=4&s=96'

function avatarResponse(body, {url = avatarUrl, ...init} = {}) {
  const response = new Response(body, init)
  Object.defineProperty(response, 'url', {value: url})
  return response
}

test('contributor normalization filters invalid entries and deduplicates and sorts humans', () => {
  const normalized = normalizeContributors([
    contributor('Zed', 2, 2),
    contributor('aLICE', 3, 5),
    {...contributor('Alice', 3, 6), url: 'javascript:alert(1)', html_url: 'https://example.test/Alice'},
    contributor('Bob', 4, 2),
    {...contributor('automation', 5, 99), type: 'Bot'},
    {...contributor('ghost', 5, 99), type: 'Anonymous'},
    {...contributor('untyped'), type: undefined},
    ...['github-actions[bot]', '-start', 'end-', 'u/name', 'a'.repeat(40), '%2F', 'x@example.com', 'x\n', 42].map(login => contributor(login)),
    ...[0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1].flatMap(invalid => [contributor('Bad-ID', invalid), contributor('Bad-Count', 1, invalid)]),
    null
  ])
  assert.deepEqual(normalized, [
    {login: 'Alice', id: 3, contributions: 6, url: 'https://github.com/Alice'},
    {login: 'Bob', id: 4, contributions: 2, url: 'https://github.com/Bob'},
    {login: 'Zed', id: 2, contributions: 2, url: 'https://github.com/Zed'}
  ])
  assert.deepEqual(normalizeContributors({items: []}), [])
  const capped = normalizeContributors(Array.from({length: 110}, (_, index) => contributor(`user-${index}`, index + 1, index + 1)))
  assert.equal(capped.length, 100)
  assert.equal(capped.at(-1).contributions, 11)
})

test('list serves immediately, coalesces refreshes and extends freshness on 304', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 1000})
  const first = Promise.withResolvers()
  let calls = 0
  const service = createContributorsService({
    token: 'test-token',
    ttlMs: 100,
    syncEnabled: true,
    fetchImpl(url, options) {
      assert.equal(url, 'https://api.github.com/repos/licpp/BiliMusic-Desktop/contributors?per_page=100')
      assert.equal(options.headers.Accept, 'application/vnd.github+json')
      assert.equal(options.headers['User-Agent'], 'BiliMusic-Website')
      assert.equal(options.headers.Authorization, 'Bearer test-token')
      assert.ok(options.signal instanceof AbortSignal)
      calls++
      if (calls === 1) {
        assert.equal(options.headers['If-None-Match'], undefined)
        return first.promise
      }
      assert.equal(options.headers['If-None-Match'], 'W/"list"')
      return new Response(null, {status: 304})
    }
  })
  const fallback = service.getList()
  assert.equal(fallback.source, 'snapshot')
  assert.equal(fallback.updatedAt, null)
  assert.equal(fallback.contributors.length, 6)
  const refresh = service.refresh()
  assert.equal(service.refresh(), refresh)
  assert.equal(service.getList(), fallback)
  assert.equal(calls, 1)

  first.resolve(Response.json([contributor('Alice', 3, 6)], {headers: {etag: 'W/"list"'}}))
  await refresh
  const live = service.getList()
  assert.deepEqual(live, {
    contributors: [{login: 'Alice', url: 'https://github.com/Alice', avatar: '/api/v1/contributors/Alice/avatar', contributions: 6}],
    updatedAt: new Date(1000).toISOString(),
    source: 'github'
  })

  t.mock.timers.tick(100)
  assert.equal(service.getList(), live)
  await service.refresh()
  t.mock.timers.tick(99)
  assert.equal(service.getList(), live)
  assert.equal(calls, 2)
})

test('list errors back off and preserve the snapshot or last good sync', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 1000})
  let calls = 0
  const service = createContributorsService({
    ttlMs: 50,
    errorBackoffMs: 200,
    syncEnabled: true,
    fetchImpl() {
      calls++
      if (calls === 1) throw new DOMException('Request timed out', 'TimeoutError')
      if (calls === 2) return Response.json([contributor('Alice')])
      return Response.json([{type: 'Bot', login: 'automation'}])
    }
  })
  const snapshot = service.getList()
  await service.refresh()
  await service.refresh()
  assert.equal(service.getList(), snapshot)
  assert.equal(calls, 1)
  t.mock.timers.tick(200)
  await service.refresh()
  const live = service.getList()
  assert.equal(live.source, 'github')
  t.mock.timers.tick(50)
  assert.equal(service.getList(), live)
  await service.refresh()
  assert.equal(service.getList(), live)
  assert.equal(calls, 3)
})

test('avatar proxy only fetches known numeric IDs and shares fresh and in-flight images', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 1000})
  const upstream = Promise.withResolvers()
  let calls = 0
  const service = createContributorsService({
    avatarTtlMs: 100,
    syncEnabled: false,
    fetchImpl(url, options) {
      assert.equal(url, avatarUrl)
      assert.equal(options.redirect, 'error')
      assert.ok(options.signal instanceof AbortSignal)
      calls++
      return calls === 1 ? upstream.promise : avatarResponse(png)
    }
  })
  for (const login of ['unknown', 'localhost', 'https://127.0.0.1', 'licpp/../unknown', '%6cicpp']) {
    assert.equal(await service.getAvatar(login), null)
  }
  assert.equal(calls, 0)
  const [first, second] = [service.getAvatar('licpp'), service.getAvatar('LICPP')]
  assert.equal(calls, 1)
  upstream.resolve(avatarResponse(png, {headers: {'Content-Type': 'text/html'}}))
  const avatar = await first
  assert.equal(await second, avatar)
  assert.equal(await service.getAvatar('licpp'), avatar)
  assert.equal(avatar.contentType, 'image/png')
  assert.match(avatar.etag, /^"[0-9a-f]{64}"$/)
  assert.deepEqual(avatar.body, png)
  t.mock.timers.tick(100)
  assert.equal((await service.getAvatar('licpp')).etag, avatar.etag)
  assert.equal(calls, 2)
})

test('avatar proxy identifies JPEG and WebP by signature', async () => {
  for (const [bytes, type] of [
    [Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'],
    [Buffer.from('RIFF0000WEBP'), 'image/webp']
  ]) {
    const service = createContributorsService({syncEnabled: false, fetchImpl: () => avatarResponse(bytes)})
    assert.equal((await service.getAvatar('licpp')).contentType, type)
  }
})

test('avatar proxy rejects foreign hosts, fake images and oversized streams with negative caching', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 1000})
  const limit = 131072
  const cases = [
    () => avatarResponse(png, {url: 'https://other.example/u/92636997'}),
    () => avatarResponse('<svg/>', {headers: {'Content-Type': 'image/png'}}),
    () => avatarResponse(png, {headers: {'Content-Length': String(limit + 1)}}),
    () =>
      avatarResponse(
        new ReadableStream({
          start(controller) {
            controller.enqueue(png)
            controller.enqueue(new Uint8Array(limit))
            controller.close()
          }
        })
      ),
    () => avatarResponse(null, {status: 502})
  ]
  for (const badResponse of cases) {
    let calls = 0
    const service = createContributorsService({
      errorBackoffMs: 200,
      syncEnabled: false,
      fetchImpl: () => (++calls === 1 ? badResponse() : avatarResponse(png))
    })
    assert.equal(await service.getAvatar('licpp'), null)
    assert.equal(await service.getAvatar('LICPP'), null)
    assert.equal(calls, 1)
    t.mock.timers.tick(200)
    assert.equal((await service.getAvatar('licpp')).contentType, 'image/png')
    assert.equal(calls, 2)
  }
})

test('avatar cache discards an in-flight result after a contributor ID changes', async () => {
  const upstream = Promise.withResolvers()
  const urls = []
  const service = createContributorsService({
    syncEnabled: true,
    fetchImpl(url) {
      urls.push(url)
      if (url.startsWith('https://api.github.com/')) return Response.json([contributor('licpp', 42, 1)])
      if (url === avatarUrl) return upstream.promise
      return avatarResponse(png, {url})
    }
  })
  const pending = service.getAvatar('licpp')
  await service.refresh()
  upstream.resolve(avatarResponse(png))
  assert.equal(await pending, null)
  assert.equal(await service.getAvatar('Sunsy30'), null)
  assert.equal((await service.getAvatar('licpp')).contentType, 'image/png')
  assert.equal(urls.at(-1), 'https://avatars.githubusercontent.com/u/42?v=4&s=96')
})

test('website serves contributor snapshots and cacheable same-origin avatar GET and HEAD', async t => {
  const port = randomInt(35000, 36000)
  const origin = `http://127.0.0.1:${port}`
  const preload = `globalThis.fetch = async url => {
    if (url !== ${JSON.stringify(avatarUrl)}) throw new Error('Unexpected upstream request');
    const response = new Response(Buffer.from(${JSON.stringify(png.toString('base64'))}, 'base64'));
    Object.defineProperty(response, 'url', {value: url});
    return response;
  }`
  const proc = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'server.mjs'], {
    cwd: new URL('../', import.meta.url),
    env: {...process.env, HOST: '127.0.0.1', PORT: String(port), PUBLIC_ORIGIN: origin, DATABASE_URL: '', CONTRIBUTORS_SYNC: 'false'},
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const closed = once(proc, 'close')
  t.after(async () => {
    proc.kill('SIGTERM')
    await closed
  })
  for (let i = 0; i < 40; i++) {
    try {
      const response = await fetch(origin + '/api/v1/contributors')
      await response.body.cancel()
      break
    } catch (error) {
      if (i === 39) throw error
      await delay(50)
    }
  }

  for (const path of ['/api/contributors', '/api/v1/contributors']) {
    const response = await fetch(origin + path)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'public, max-age=300')
    assert.match(response.headers.get('content-security-policy'), /img-src 'self' data: blob:; connect-src 'self';/)
    assert.deepEqual(await response.json(), {
      source: 'snapshot',
      updatedAt: null,
      contributors: DEFAULT_CONTRIBUTORS.map(({login, contributions}) => ({login, contributions, url: 'https://github.com/' + login, avatar: `/api/v1/contributors/${login}/avatar`}))
    })
  }
  const path = origin + '/api/v1/contributors/%6cicpp/avatar'
  const image = await fetch(path)
  assert.equal(image.status, 200)
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png)
  const head = await fetch(path, {method: 'HEAD'})
  assert.equal(head.status, 200)
  for (const response of [image, head]) {
    assert.equal(response.headers.get('content-type'), 'image/png')
    assert.equal(response.headers.get('content-length'), String(png.length))
    assert.equal(response.headers.get('cache-control'), 'public, max-age=86400')
    assert.equal(response.headers.get('etag'), image.headers.get('etag'))
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  }
  assert.equal(await head.text(), '')

  const cached = await fetch(origin + '/api/contributors/LICPP/avatar', {headers: {'If-None-Match': `"other", W/${image.headers.get('etag')}`}})
  assert.equal(cached.status, 304)
  assert.equal(cached.headers.get('etag'), image.headers.get('etag'))
  assert.equal(cached.headers.get('cache-control'), 'public, max-age=86400')
  assert.equal(await cached.text(), '')

  for (const login of ['not-listed', '%E0%A4%A', '%2flicpp', 'licpp%0a']) {
    const response = await fetch(origin + `/api/v1/contributors/${login}/avatar`)
    assert.equal(response.status, 404)
    assert.match(response.headers.get('content-type'), /application\/json/)
  }
})
