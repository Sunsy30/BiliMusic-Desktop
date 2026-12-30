import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {createHandler} from '../app.mjs'
import {syncPolicy} from '../privacy.mjs'
import {PgStore} from '../store.mjs'
import {ApiError} from '../protocol.mjs'
const trackId = 'bilibili:BV1:1'
function sample(uid = '42', extra = {}) {
  return {
    schema: 1,
    uid,
    records: {
      [`track:${trackId}`]: {kind: 'track', fields: {id: trackId, bvid: 'BV1', cid: 1}},
      [`favorite:${trackId}`]: {kind: 'favorite', fields: {trackId}},
      ...extra
    }
  }
}
class Store {
  sessions = new Map()
  vaults = new Map()
  files = new Map()
  async health() {}
  async session(hash, uid) {
    this.sessions.set(hash, uid)
  }
  async authenticate(hash) {
    return this.sessions.get(hash)
  }
  async read(uid) {
    return this.vaults.get(uid)
  }
  async write(uid, version, create, snapshot) {
    const old = this.vaults.get(uid)
    if (create ? !!old : old?.revision !== version) return null
    const revision = randomUUID()
    this.vaults.set(uid, {snapshot, revision})
    return revision
  }
  async revoke(hash) {
    this.sessions.delete(hash)
  }
  async remove(uid) {
    this.vaults.delete(uid)
    for (const [hash, sessionUid] of this.sessions) if (sessionUid === uid) this.sessions.delete(hash)
  }
  async statisticsRead(uid, name) {
    return this.files.get(`${uid}/${name}`)
  }
  async statisticsSources(uid) {
    return [...this.files].filter(([key]) => key.startsWith(`${uid}/index-`)).map(([, value]) => value.source)
  }
  async statisticsWrite(uid, name, source, data, etag, revision) {
    this.files.set(`${uid}/${name}`, {data, etag, revision, source})
  }
}
async function setup(t) {
  const store = new Store()
  const server = http.createServer(
    createHandler(store, {
      verify: async cookie => {
        if (cookie === 'SESSDATA=one') return '42'
        throw Error('invalid')
      }
    })
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(
    () =>
      new Promise(resolve => {
        server.closeAllConnections()
        server.close(resolve)
      })
  )
  const root = `http://127.0.0.1:${server.address().port}/api/sync/v1`
  const auth = async cookie => (await (await fetch(`${root}/auth`, {method: 'POST', body: JSON.stringify({cookie})})).json()).token
  return {store, root, auth}
}
test('policy and health are public while the vault requires a valid token', async t => {
  const {root} = await setup(t)
  const policy = await fetch(`${root}/policy`)
  assert.equal(policy.status, 200)
  assert.deepEqual(await policy.json(), syncPolicy)
  assert.equal((await fetch(`${root}/health`)).status, 200)
  assert.equal((await fetch(`${root}/vault`)).status, 401)
  assert.equal((await fetch(`${root}/vault`, {headers: {Authorization: 'Bearer short'}})).status, 401)
})
test('auth validates cookies and rate limits repeated attempts with Retry-After', async t => {
  const {root} = await setup(t)
  const post = body => fetch(`${root}/auth`, {method: 'POST', body: JSON.stringify(body)})
  assert.equal((await post({})).status, 400)
  assert.equal((await post({cookie: 'SESSDATA=a\nb'})).status, 400)
  assert.equal((await post({cookie: 'x'.repeat(10001)})).status, 400)
  assert.equal((await post({cookie: 'SESSDATA=invalid'})).status, 503)
  const ok = await post({cookie: 'SESSDATA=one'})
  assert.equal(ok.status, 200)
  const body = await ok.json()
  assert.equal(body.uid, '42')
  assert.equal(body.expiresIn, 30 * 86400)
  assert.match(body.token, /^[\w-]{43}$/)
  for (let i = 0; i < 5; i++) assert.equal((await post({cookie: 'SESSDATA=one'})).status, 200)
  const limited = await post({cookie: 'SESSDATA=one'})
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '60')
  assert.equal((await limited.json()).message, '请求过于频繁')
})
test('oversized auth bodies are rejected before parsing', async t => {
  const {root} = await setup(t)
  const response = await fetch(`${root}/auth`, {method: 'POST', body: JSON.stringify({cookie: 'x'.repeat(13000)})})
  assert.equal(response.status, 413)
  assert.equal((await response.json()).message, '请求超过大小限制')
})
test('vault writes enforce conditional headers, JSON and snapshot validation', async t => {
  const {root, auth} = await setup(t)
  const headers = {Authorization: `Bearer ${await auth('SESSDATA=one')}`}
  const put = (extra, body) => fetch(`${root}/vault`, {method: 'PUT', headers: {...headers, ...extra}, body})
  assert.equal((await put({}, JSON.stringify(sample()))).status, 428)
  assert.equal((await put({'If-Match': 'not-a-revision'}, JSON.stringify(sample()))).status, 400)
  let response = await put({'If-None-Match': '*'}, 'not json')
  assert.equal(response.status, 400)
  assert.equal((await response.json()).message, 'JSON无效')
  assert.equal((await put({'If-None-Match': '*'}, JSON.stringify(sample('43')))).status, 400)
  response = await put({'If-None-Match': '*'}, JSON.stringify(sample()))
  assert.equal(response.status, 200)
  const writeTag = response.headers.get('etag')
  const readTag = (await fetch(`${root}/vault`, {headers})).headers.get('etag')
  assert.equal(readTag, writeTag)
})
test('session deletion revokes the token and vault deletion removes the snapshot', async t => {
  const {store, root, auth} = await setup(t)
  const token = await auth('SESSDATA=one')
  const headers = {Authorization: `Bearer ${token}`}
  assert.equal((await fetch(`${root}/vault`, {method: 'PUT', headers: {...headers, 'If-None-Match': '*'}, body: JSON.stringify(sample())})).status, 200)
  assert.equal((await fetch(`${root}/session`, {method: 'DELETE', headers})).status, 200)
  assert.equal((await fetch(`${root}/vault`, {headers})).status, 401)
  const next = {Authorization: `Bearer ${await auth('SESSDATA=one')}`}
  assert.equal((await fetch(`${root}/vault`, {method: 'DELETE', headers: next})).status, 200)
  assert.equal(store.vaults.has('42'), false)
})
test('statistics routes reject wrong methods, invalid names and missing files', async t => {
  const {root, auth} = await setup(t)
  const headers = {Authorization: `Bearer ${await auth('SESSDATA=one')}`}
  const source = randomUUID()
  assert.equal((await fetch(`${root}/statistics/${source}/2026-11.json.gz`, {method: 'POST', headers})).status, 405)
  assert.equal((await fetch(`${root}/statistics/not-a-name`, {method: 'PUT', headers, body: '{}'})).status, 400)
  assert.equal((await fetch(`${root}/statistics/${source}/2026-11.json.gz`, {headers})).status, 404)
})
test('legacy vault writes restore collection progress and played-at millis the client could not see', async t => {
  const {root, auth} = await setup(t)
  const headers = {Authorization: `Bearer ${await auth('SESSDATA=one')}`}
  const reference = 'season:42:73'
  const progress = {reference, checkpoint: '1794355030000:BV123:7:85000'}
  const historyKey = `history:${trackId}`
  const history = {trackId, playedAt: '2026-11-10 00:00:00.123', resume: '1794355030000:0'}
  const snapshot = sample('42', {
    [`collection:${reference}`]: {kind: 'collection', fields: {bvid: reference, folderId: ''}},
    [`collectionProgress:${reference}`]: {kind: 'collectionProgress', fields: progress},
    [historyKey]: {kind: 'history', fields: history}
  })
  assert.equal((await fetch(`${root}/vault`, {method: 'PUT', headers: {...headers, 'If-None-Match': '*'}, body: JSON.stringify(snapshot)})).status, 200)
  const legacyRead = await fetch(`${root}/vault`, {headers})
  const legacy = await legacyRead.json()
  assert.equal(legacy.records[`collectionProgress:${reference}`], undefined)
  assert.equal(legacy.records[historyKey].fields.resume, undefined)
  assert.equal(legacy.records[historyKey].fields.playedAt, '2026-11-10 00:00:00')
  legacy.records[`track:${trackId}`].fields.overrideArtist = 'Singer'
  assert.equal((await fetch(`${root}/vault`, {method: 'PUT', headers: {...headers, 'If-Match': legacyRead.headers.get('etag')}, body: JSON.stringify(legacy)})).status, 200)
  const restored = await (await fetch(`${root}/vault`, {headers: {...headers, 'x-bilimusic-sync-format': 'track-checkpoints'}})).json()
  assert.deepEqual(restored.records[`collectionProgress:${reference}`].fields, progress)
  assert.deepEqual(restored.records[historyKey].fields, history)
  assert.equal(restored.records[`track:${trackId}`].fields.overrideArtist, 'Singer')
})
test('PgStore.write and PgStore.statisticsWrite reject expired sessions with HTTP 401 and rollback', async t => {
  const executed = []
  let released = 0
  const pool = {
    async query(sql) {
      executed.push(sql)
      if (sql.includes('SELECT uid FROM sync_sessions')) return {rows: [{uid: '42'}]}
      return {rows: [], rowCount: 0}
    },
    async connect() {
      return {
        async query(sql) {
          executed.push(sql)
          if (sql.includes('SELECT 1 FROM sync_sessions')) return {rows: [], rowCount: 0}
          return {rows: [], rowCount: 0}
        },
        release() {
          released += 1
        }
      }
    }
  }
  const pgStore = new PgStore(pool)
  await assert.rejects(
    () => pgStore.write('42', undefined, true, sample(), 'expired-token-hash'),
    error => error instanceof ApiError && error.status === 401 && error.message === '同步授权已失效'
  )
  assert.equal(executed.at(-1), 'ROLLBACK')
  assert.equal(released, 1)

  const server = http.createServer(createHandler(pgStore))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(
    () =>
      new Promise(resolve => {
        server.closeAllConnections()
        server.close(resolve)
      })
  )
  const root = `http://127.0.0.1:${server.address().port}/api/sync/v1`
  const token = 'a'.repeat(43)
  const vaultResp = await fetch(`${root}/vault`, {
    method: 'PUT',
    headers: {Authorization: `Bearer ${token}`, 'If-None-Match': '*'},
    body: JSON.stringify(sample())
  })
  assert.equal(vaultResp.status, 401)
  assert.equal((await vaultResp.json()).message, '同步授权已失效')

  const source = randomUUID()
  const statsResp = await fetch(`${root}/statistics/index-${source}.json`, {
    method: 'PUT',
    headers: {Authorization: `Bearer ${token}`},
    body: JSON.stringify({months: {}})
  })
  assert.equal(statsResp.status, 401)
  assert.equal((await statsResp.json()).message, '统计授权已失效')
  assert.equal(released, 3)
})
