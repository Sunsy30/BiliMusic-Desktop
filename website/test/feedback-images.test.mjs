import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {createConnection, createServer} from 'node:net'
import {Readable} from 'node:stream'
import test from 'node:test'
import {setTimeout} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import pg from 'pg'
import sharp from 'sharp'
import {hashFeedbackAdminPassword} from '../feedback-admin.mjs'
import {readFeedbackSubmission, saveFeedback} from '../feedback-submission.mjs'
import {removeExpiredFeedback} from '../feedback-tracking.mjs'
import {policy} from '../policy.mjs'

const feedback = {
  category: 'bug',
  platform: 'Android',
  version: '0.4.6',
  contact: '',
  title: '歌词高度异常',
  message: '展开歌词后顶部留白过多，附上复现截图。',
  consent: true,
  policyVersion: policy.version
}

function upload(images, input = feedback) {
  const form = new FormData()
  form.set('feedback', JSON.stringify(input))
  for (const image of images) form.append('images', image, 'screenshot.png')
  return form
}

async function parse(form) {
  const response = new Response(form)
  const request = Readable.from([Buffer.from(await response.arrayBuffer())])
  request.headers = {'content-type': response.headers.get('content-type')}
  return readFeedbackSubmission(request, policy.version)
}

async function stopSite(site) {
  if (!site || site.exitCode !== null || site.signalCode !== null) return
  const stopped = once(site, 'exit')
  site.kill('SIGTERM')
  await stopped
}

async function startSite(env = {}) {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const {port} = listener.address()
  await new Promise((resolve, reject) => listener.close(error => (error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${port}`
  const site = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_ORIGIN: origin,
      HOST: '127.0.0.1',
      DATABASE_URL: '',
      ...env
    },
    stdio: ['ignore', 'ignore', 'inherit']
  })
  for (let attempt = 0; attempt < 100 && site.exitCode === null; attempt += 1) {
    const ready = await fetch(`${origin}/api/v1/policy`).catch(() => null)
    if (ready?.ok) {
      await ready.arrayBuffer()
      return {site, origin, port}
    }
    await setTimeout(50)
  }
  await stopSite(site)
  assert.fail('Test website did not start')
}

async function assertWebsiteFeedbackRetired(origin) {
  const legacy = {...feedback, contact: 'legacy@example.com', website: ''}
  const png = await sharp({create: {width: 20, height: 10, channels: 3, background: '#297787'}})
    .png()
    .toBuffer()
  for (const path of ['/api/feedback', '/api/v1/feedback']) {
    const json = await fetch(origin + path, {
      method: 'POST',
      headers: {Origin: origin, 'Content-Type': 'application/json'},
      body: JSON.stringify(legacy)
    })
    assert.equal(json.status, 404, path)
    assert.equal(json.headers.get('cache-control'), 'no-store')
    await json.arrayBuffer()
    const multipart = await fetch(origin + path, {
      method: 'POST',
      headers: {Origin: origin},
      body: upload([new Blob([png], {type: 'image/png'})], legacy)
    })
    assert.equal(multipart.status, 404, path)
    await multipart.arrayBuffer()
  }
}

test('both website feedback aliases reject legacy browser submissions', async t => {
  const {site, origin} = await startSite()
  t.after(() => stopSite(site))
  await assertWebsiteFeedbackRetired(origin)
})

test('feedback upload rejects too many and oversized images before writing', async () => {
  const image = new Blob(['picture'], {type: 'image/png'})
  await assert.rejects(parse(upload(Array(4).fill(image))), {status: 400})
  const oversized = new Blob([Buffer.alloc(2 * 1024 * 1024 + 1)], {type: 'image/png'})
  await assert.rejects(parse(upload([oversized])), {status: 413})
})

test('an SVG disguised as a PNG and a corrupt PNG are rejected before starting a transaction', async () => {
  const pool = {connect: () => assert.fail('Should not write rejected feedback')}
  const spoofed = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], {type: 'image/png'})
  const corrupt = new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], {type: 'image/png'})
  await assert.rejects(saveFeedback(pool, await parse(upload([spoofed])), policy.version), {status: 415})
  await assert.rejects(saveFeedback(pool, await parse(upload([corrupt])), policy.version), {status: 400})
})

test('small compressed files cannot make the server decode oversized or 16-bit images', async () => {
  const pool = {connect: () => assert.fail('Should not write rejected feedback')}
  const pixels = (width, height) => sharp({create: {width, height, channels: 4, background: '#297787b0'}})
  const wide = await pixels(5000, 3000).png().toBuffer()
  const depth = await pixels(20, 10).toColourspace('rgb16').png().toBuffer()
  for (const image of [wide, depth]) {
    const data = await parse(upload([new Blob([image], {type: 'image/png'})]))
    await assert.rejects(saveFeedback(pool, data, policy.version), {status: 400})
  }
})

test(
  'app feedback enforces limits, stores private details and supports moderation on PostgreSQL',
  {
    skip: !process.env.FEEDBACK_TEST_DATABASE_URL,
    timeout: 30_000
  },
  async () => {
    const schema = `feedback_test_${randomUUID().replaceAll('-', '')}`
    const connection = new URL(process.env.FEEDBACK_TEST_DATABASE_URL)
    const db = new pg.Pool({connectionString: connection.href})
    connection.searchParams.set('options', `-c search_path=${schema}`)
    const isolated = new pg.Pool({connectionString: connection.href})
    let site
    try {
      await db.query(`CREATE SCHEMA ${schema}`)
      const password = 'fixture-password-for-feedback'
      const server = await startSite({
        DATABASE_URL: connection.href,
        IP_HASH_SECRET: 'fixture-unique-feedback-test-secret',
        FEEDBACK_ADMIN_USERNAME: 'fixture-admin',
        FEEDBACK_ADMIN_PASSWORD_HASH: await hashFeedbackAdminPassword(password),
        TRUST_PROXY: 'true'
      })
      site = server.site
      const {port, origin} = server
      const admin = `${origin}/api/v1/admin/feedback`
      const headers = {Origin: origin, 'Content-Type': 'application/json'}
      const jsonHeaders = {'Content-Type': 'application/json'}
      const appEndpoint = `${origin}/api/v1/app/feedback`
      const submit = (url, input, requestHeaders = jsonHeaders) =>
        fetch(url, {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify(input)
        })
      await assertWebsiteFeedbackRetired(origin)
      const {
        rows: [stored]
      } = await isolated.query(`SELECT
      (SELECT count(*)::int FROM feedback) AS feedback,
      (SELECT count(*)::int FROM feedback_images) AS images,
      (SELECT count(*)::int FROM feedback_limits) AS limits`)
      assert.deepEqual(stored, {feedback: 0, images: 0, limits: 0})
      const legacyId = randomUUID()
      await isolated.query(
        `INSERT INTO feedback(id,category,title,message,platform,version,contact,policy_version)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [legacyId, feedback.category, feedback.title, feedback.message, feedback.platform, feedback.version, 'fixture@example.com', feedback.policyVersion]
      )
      assert.equal((await fetch(appEndpoint)).status, 405)
      assert.equal((await submit(appEndpoint, feedback, headers)).status, 403)
      assert.equal((await fetch(`${origin}/api/v1/policy`).then(response => response.json())).version, policy.version)
      const stale = await submit(appEndpoint, {...feedback, policyVersion: '2026-11-28'})
      assert.equal(stale.status, 409)
      assert.equal((await stale.json()).code, 'feedback_policy_changed')
      assert.equal((await submit(appEndpoint, feedback)).status, 201)
      const png = await sharp({create: {width: 50, height: 25, channels: 3, background: '#297787'}})
        .withExif({IFD0: {Copyright: 'fixture metadata'}})
        .png()
        .toBuffer()
      const screenshot = await fetch(appEndpoint, {
        method: 'POST',
        body: upload([new Blob([png], {type: 'image/png'})])
      })
      assert.equal(screenshot.status, 201)
      const {id} = await screenshot.json()
      const anonymous = await submit(appEndpoint, {...feedback, platform: 'Linux'})
      assert.equal(anonymous.status, 201)
      const {id: anonymousId} = await anonymous.json()
      const uid = '9007199254740993'
      const email = 'Reply+Audio@Example.com'
      const environment = {system: 'Android 10', webview: 'Android WebView 66.0.3359.158', largeScreen: true, apiLevel: 29}
      const appScreenshot = await fetch(appEndpoint, {
        method: 'POST',
        body: upload([new Blob([png], {type: 'image/png'})], {
          ...feedback,
          platform: 'Android Large Screen',
          email,
          contact: 'QQ 12345',
          shareBilibiliUid: true,
          bilibiliUid: uid,
          environment
        })
      })
      assert.equal(appScreenshot.status, 201)
      const appReceipt = await appScreenshot.json()
      assert.deepEqual(Object.keys(appReceipt).sort(), ['id', 'message'])
      const appId = appReceipt.id
      assert.equal((await submit(appEndpoint, {...feedback, shareBilibiliUid: true, bilibiliUid: `${uid}1`})).status, 201)
      const limited = await submit(appEndpoint, feedback)
      assert.equal(limited.status, 429)
      const hourlyRetry = Number(limited.headers.get('retry-after'))
      assert.ok(hourlyRetry > 0 && hourlyRetry <= 3600)
      assert.equal((await limited.json()).code, 'feedback_rate_limited')
      const rollHour = () => isolated.query("UPDATE feedback_limits SET window_start=clock_timestamp()-interval '2 hours'")
      await rollHour()
      for (let index = 0; index < 5; index += 1) assert.equal((await submit(appEndpoint, feedback)).status, 201)
      await rollHour()
      for (let index = 0; index < 2; index += 1) assert.equal((await submit(appEndpoint, feedback)).status, 201)
      const dailyLimited = await submit(appEndpoint, feedback)
      assert.equal(dailyLimited.status, 429)
      const dailyRetry = Number(dailyLimited.headers.get('retry-after'))
      assert.ok(dailyRetry > 3600 && dailyRetry <= 86400)
      assert.match((await dailyLimited.json()).message, /24 小时/)
      await isolated.query("UPDATE feedback_limits SET daily_window_start=clock_timestamp()-interval '25 hours'")
      assert.equal((await submit(appEndpoint, feedback)).status, 201)

      const attemptIP = '192.0.2.78'
      for (let hour = 0; hour < 3; hour += 1) {
        if (hour) await rollHour()
        for (let index = 0; index < (hour === 2 ? 4 : 10); index += 1) {
          const invalid = await submit(appEndpoint, {...feedback, title: ''}, {...jsonHeaders, 'X-Forwarded-For': attemptIP})
          assert.equal(invalid.status, 400)
        }
        if (hour === 0 || hour === 2) {
          const client = createConnection({port, host: '127.0.0.1'})
          client.setTimeout(2000, () => client.destroy(new Error('Server waited for a rate-limited upload body')))
          await once(client, 'connect')
          client.write(['POST /api/v1/app/feedback HTTP/1.1', `Host: 127.0.0.1:${port}`, `X-Forwarded-For: ${attemptIP}`, 'Content-Type: multipart/form-data; boundary=limited', 'Content-Length: 1048576', '', ''].join('\r\n'))
          const chunks = []
          for await (const chunk of client) chunks.push(chunk)
          const response = Buffer.concat(chunks).toString()
          assert.match(response, /^HTTP\/1\.1 429/)
          assert.match(response, /connection: close/i)
          assert.match(response, /retry-after: \d+/i)
          if (hour === 2) assert.match(response, /24 小时/)
        }
      }
      const concurrent = await Promise.all(
        Array.from({length: 8}, () =>
          submit(appEndpoint, feedback, {
            ...jsonHeaders,
            'X-Forwarded-For': '192.0.2.79'
          })
        )
      )
      assert.deepEqual(concurrent.map(response => response.status).sort(), [201, 201, 201, 201, 201, 429, 429, 429])

      const trackingKey = randomBytes(32).toString('base64url')
      const trackingKeyHash = createHash('sha256').update(trackingKey).digest('hex')
      const originalDescription = '第一次点击时没有声音。\n\n重新进入页面后可以播放。'
      const trackable = {...feedback, message: originalDescription, anonymous: false, shareBilibiliUid: true, bilibiliUid: uid, trackingKeyHash}
      const trackedHeaders = {...jsonHeaders, 'X-Forwarded-For': '192.0.2.80'}
      const trackedReceipts = await Promise.all(
        Array.from({length: 3}, async () => {
          const response = await submit(appEndpoint, trackable, trackedHeaders)
          assert.equal(response.status, 201)
          return response.json()
        })
      )
      const trackedId = trackedReceipts[0].id
      assert.ok(trackedReceipts.every(receipt => receipt.id === trackedId))
      assert.equal((await submit(appEndpoint, {...trackable, bilibiliUid: '123'}, trackedHeaders)).status, 400)
      const explicitAnonymous = await submit(appEndpoint, {...feedback, anonymous: true}, trackedHeaders)
      assert.equal(explicitAnonymous.status, 201)
      const explicitAnonymousId = (await explicitAnonymous.json()).id
      for (let index = 0; index < 3; index += 1) assert.equal((await submit(appEndpoint, feedback, trackedHeaders)).status, 201)
      const replayAtQuota = await submit(appEndpoint, trackable, trackedHeaders)
      assert.equal(replayAtQuota.status, 201)
      assert.equal((await replayAtQuota.json()).id, trackedId)
      assert.equal((await submit(appEndpoint, feedback, trackedHeaders)).status, 429)
      assert.deepEqual((await isolated.query('SELECT id,anonymous FROM feedback WHERE tracking_key_hash=$1', [trackingKeyHash])).rows, [{id: trackedId, anonymous: false}])

      const lookup = (key, requestHeaders = jsonHeaders) => submit(`${appEndpoint}/status`, {trackingKey: key}, requestHeaders)
      const devices = (token, action, payload = {}, requestHeaders = jsonHeaders) => submit(`${appEndpoint}/devices`, {token, action, uid, ...payload}, requestHeaders)
      const deviceA = randomBytes(32).toString('base64url')
      const deviceB = randomBytes(32).toString('base64url')
      assert.equal((await devices(deviceA, 'invite', {}, headers)).status, 403)
      const issued = await devices(deviceA, 'invite', {keys: [trackingKey]})
      assert.equal(issued.headers.get('cache-control'), 'no-store')
      const {invite} = await issued.json()
      assert.match(invite, /^\d{12}$/)
      const linked = await (await devices(deviceB, 'join', {code: invite})).json()
      assert.equal(linked.connected, true)
      assert.equal(linked.items[0].id, trackedId)
      assert.equal(JSON.stringify(linked).includes(trackingKey), false)
      assert.equal((await lookup(linked.items[0].key)).status, 200)
      assert.equal((await devices(deviceA, 'disconnect')).status, 200)
      assert.equal((await lookup(linked.items[0].key)).status, 404)
      const unknownKey = randomBytes(32).toString('base64url')
      const updates = (trackingKeys, requestHeaders = jsonHeaders) => submit(`${appEndpoint}/updates`, {trackingKeys}, requestHeaders)
      const followUpEndpoint = `${appEndpoint}/follow-up`
      const followUp = (message, patch = {}, requestHeaders = jsonHeaders) => submit(followUpEndpoint, {trackingKey, requestId: randomUUID(), message, ...patch}, requestHeaders)
      assert.equal((await fetch(`${appEndpoint}/status`)).status, 405)
      assert.equal((await lookup(trackingKey, headers)).status, 403)
      assert.equal((await lookup(trackedId)).status, 400)
      const unknown = await lookup(unknownKey)
      assert.equal(unknown.status, 404)
      assert.equal((await unknown.json()).code, 'feedback_not_found')
      const trackingResponse = await lookup(trackingKey)
      assert.equal(trackingResponse.status, 200)
      assert.equal(trackingResponse.headers.get('cache-control'), 'no-store')
      const tracking = await trackingResponse.json()
      assert.deepEqual(Object.keys(tracking).sort(), ['canFollowUp', 'createdAt', 'description', 'id', 'replies', 'status'])
      assert.equal(tracking.id, trackedId)
      assert.equal(tracking.status, 'new')
      assert.equal(tracking.canFollowUp, true)
      assert.equal(tracking.description, originalDescription)
      assert.deepEqual(tracking.replies, [])
      assert.equal((await fetch(`${appEndpoint}/updates`)).status, 405)
      assert.equal((await updates([trackingKey], headers)).status, 403)
      assert.equal((await updates([...Array(51).fill(trackingKey)])).status, 400)
      assert.deepEqual(await updates([trackingKey, unknownKey]).then(response => response.json()), [])
      assert.equal((await followUp('仅客户端可发送', {}, headers)).status, 403)
      assert.equal((await followUp('凭据不存在', {trackingKey: unknownKey})).status, 404)
      assert.equal((await followUp('   ')).status, 400)
      assert.equal((await followUp('😀'.repeat(1001))).status, 400)
      assert.equal((await followUp('附带无效诊断', {diagnostic: {cookie: 'private'}})).status, 400)
      assert.equal((await fetch(admin)).status, 401)
      assert.equal((await fetch(`${admin}/${appId}`)).status, 401)
      const login = await fetch(`${admin}/session`, {method: 'POST', headers, body: JSON.stringify({username: 'fixture-admin', password})})
      assert.equal(login.status, 200)
      const Cookie = login.headers.get('set-cookie').split(';', 1)[0]
      const auth = {...headers, Cookie}
      const callAdmin = (path, method, body) => fetch(admin + path, {method, headers: auth, body: JSON.stringify(body)})
      const trackedPath = '/' + trackedId
      assert.equal((await callAdmin(`/${explicitAnonymousId}/replies`, 'POST', {body: '无法发送到匿名回执'})).status, 400)
      assert.equal((await callAdmin(`${trackedPath}/notes`, 'POST', {body: '仅供同事排查', author: '管理员'})).status, 201)
      assert.deepEqual(await updates([trackingKey]).then(response => response.json()), [])
      const openFollowUp = await followUp('未完成时可以主动补充')
      assert.equal(openFollowUp.status, 200)
      const openEntry = (await openFollowUp.json()).followUps[0]
      assert.equal(openEntry.body, '未完成时可以主动补充')
      assert.deepEqual(await updates([trackingKey]).then(response => response.json()), [])
      assert.equal((await callAdmin(`${trackedPath}/replies`, 'POST', {body: '我们已收到这条反馈。'})).status, 201)
      const closingEdit = {category: feedback.category, title: feedback.title, message: feedback.message, status: 'closed', expected_updated_at: null}
      const missingReason = await callAdmin(trackedPath, 'PATCH', closingEdit)
      assert.equal(missingReason.status, 400)
      assert.equal((await missingReason.json()).code, 'feedback_close_reply_required')
      assert.equal((await callAdmin(trackedPath, 'PATCH', {...closingEdit, reply: '关闭原因', expected_updated_at: '2026-11-28T13:00:00.000Z'})).status, 409)
      const beforeClosing = await lookup(trackingKey).then(response => response.json())
      assert.equal(beforeClosing.status, 'new')
      assert.match(beforeClosing.updateRevision, /\.\d{6}Z$/)
      assert.deepEqual(await updates([trackingKey, unknownKey, trackingKey]).then(response => response.json()), [{id: trackedId, updateRevision: beforeClosing.updateRevision}])
      assert.deepEqual(
        beforeClosing.replies.map(reply => reply.body),
        ['我们已收到这条反馈。']
      )
      const closeResponse = await callAdmin(trackedPath, 'PATCH', {...closingEdit, reply: '与已有反馈重复，进度会在原反馈处理。'})
      assert.equal(closeResponse.status, 200)
      const closed = (await closeResponse.json()).item
      assert.equal(closed.tracked, true)
      assert.equal(closed.notes.length, 1)
      assert.equal(closed.replies.length, 2)
      const trackedClosed = await lookup(trackingKey).then(response => response.json())
      assert.deepEqual(Object.keys(trackedClosed).sort(), ['canFollowUp', 'createdAt', 'description', 'followUps', 'id', 'replies', 'status', 'statusChangedAt', 'updateRevision'])
      assert.equal(trackedClosed.description, originalDescription)
      assert.equal(closed.original_message, originalDescription)
      assert.equal(closed.message, closingEdit.message)
      assert.equal(trackedClosed.status, 'closed')
      assert.equal(trackedClosed.canFollowUp, true)
      assert.ok(trackedClosed.statusChangedAt)
      assert.ok(trackedClosed.updateRevision > beforeClosing.updateRevision)
      assert.deepEqual(
        trackedClosed.replies.map(reply => Object.keys(reply).sort()),
        [
          ['body', 'createdAt', 'id'],
          ['body', 'createdAt', 'id']
        ]
      )
      assert.deepEqual(
        trackedClosed.replies.map(reply => reply.body),
        ['我们已收到这条反馈。', '与已有反馈重复，进度会在原反馈处理。']
      )
      const closedFilter = await fetch(`${admin}?status=closed`, {headers: auth}).then(response => response.json())
      assert.deepEqual(
        closedFilter.items.map(entry => entry.id),
        [trackedId]
      )
      const editedClosed = (
        await (
          await callAdmin(trackedPath, 'PATCH', {
            ...closingEdit,
            title: '更新后的反馈标题',
            expected_updated_at: closed.updated_at
          })
        ).json()
      ).item
      assert.equal(editedClosed.status_changed_at, closed.status_changed_at)
      assert.equal((await lookup(trackingKey).then(response => response.json())).updateRevision, trackedClosed.updateRevision)

      const requestId = randomUUID()
      const operation = randomUUID()
      const diagnostic = {schemaVersion: 1, operation, records: [{at: Date.now(), build: '0.4.7.1', event: {operation, area: 'playback', step: 'decode', outcome: 'failed'}}]}
      const supplementInput = {trackingKey, requestId, message: '开发者回复后补交截图和诊断', diagnostic}
      const screenshotImage = new Blob([png], {type: 'image/png'})
      const postAttachment = image => fetch(followUpEndpoint, {method: 'POST', body: upload([image], supplementInput)})
      assert.equal((await postAttachment(new Blob(['<svg/>'], {type: 'image/png'}))).status, 415)
      const supplements = await Promise.all([postAttachment(screenshotImage), postAttachment(screenshotImage)])
      assert.deepEqual(
        supplements.map(response => response.status),
        [200, 200]
      )
      const [supplement, retrySupplement] = await Promise.all(supplements.map(response => response.json()))
      assert.deepEqual(supplement, retrySupplement)
      assert.equal(supplement.updateRevision, trackedClosed.updateRevision)
      assert.deepEqual(supplement.followUps, [
        openEntry,
        {
          id: requestId,
          createdAt: supplement.followUps[1].createdAt,
          body: supplementInput.message,
          imageCount: 1,
          hasDiagnostic: true
        }
      ])
      const conflict = await followUp('重复编号但内容不同', {requestId})
      assert.equal(conflict.status, 409)
      assert.equal((await conflict.json()).code, 'feedback_follow_up_conflict')
      const reencodedPng = await sharp(png).png().toBuffer()
      assert.equal((await postAttachment(new Blob([reencodedPng], {type: 'image/png'}))).status, 409)
      const adminSupplement = (await fetch(`${admin}${trackedPath}`, {headers: auth}).then(response => response.json())).item.follow_ups[1]
      assert.equal(adminSupplement.body, supplementInput.message)
      assert.deepEqual(adminSupplement.diagnostic, diagnostic)
      const supplementalImageUrl = `${admin}${trackedPath}/images/${adminSupplement.images[0].id}`
      assert.equal((await fetch(supplementalImageUrl)).status, 401)
      assert.equal((await fetch(`${admin}/${appId}/images/${adminSupplement.images[0].id}`, {headers: auth})).status, 404)
      const supplementalImage = await fetch(supplementalImageUrl, {headers: auth})
      assert.equal(supplementalImage.headers.get('content-type'), 'image/webp')
      assert.equal((await sharp(Buffer.from(await supplementalImage.arrayBuffer())).metadata()).exif, undefined)
      await isolated.query(`UPDATE feedback_lookup_limits SET count=8 WHERE address_hash=$1`, [`follow-up-item:${trackedId}`])
      const limitedFollowUp = await followUp('单条反馈达到补充上限')
      assert.equal(limitedFollowUp.status, 429)
      assert.ok(Number(limitedFollowUp.headers.get('retry-after')) > 0)
      assert.equal((await postAttachment(screenshotImage)).status, 200)
      await isolated.query("UPDATE feedback_lookup_limits SET count=240 WHERE address_hash LIKE 'updates:%'")
      assert.equal((await updates([trackingKey])).status, 429)
      assert.equal((await lookup(trackingKey)).status, 200)
      const reopened = await callAdmin(trackedPath, 'PATCH', {
        ...closingEdit,
        status: 'in_progress',
        expected_updated_at: editedClosed.updated_at
      })
      assert.equal(reopened.status, 200)
      const trackedReopened = await lookup(trackingKey).then(response => response.json())
      assert.equal(trackedReopened.status, 'in_progress')
      assert.equal(Object.hasOwn(trackedReopened, 'completedAt'), false)
      assert.equal(trackedReopened.replies.length, 2)
      const reopenedItem = (await reopened.json()).item
      const resolveResponse = await callAdmin(trackedPath, 'PATCH', {
        ...closingEdit,
        status: 'resolved',
        expected_updated_at: reopenedItem.updated_at
      })
      assert.equal(resolveResponse.status, 200)
      const trackedResolved = await lookup(trackingKey).then(response => response.json())
      assert.equal(trackedResolved.status, 'resolved')
      assert.equal(trackedResolved.completedAt, trackedResolved.statusChangedAt)
      const firstRevision = trackedResolved.resolutionCheck.completionRevision
      assert.match(firstRevision, /\.\d{6}Z$/)
      assert.equal(trackedResolved.resolutionCheck.answer, undefined)
      const firstAdminVersion = (await resolveResponse.json()).item.updated_at
      const resolutionEndpoint = `${appEndpoint}/resolution`
      const confirm = (patch = {}, requestHeaders = jsonHeaders) => submit(resolutionEndpoint, {trackingKey, completionRevision: firstRevision, answer: 'unresolved', ...patch}, requestHeaders)
      assert.equal((await fetch(resolutionEndpoint)).status, 405)
      assert.equal((await confirm({}, headers)).status, 403)
      assert.equal((await confirm({trackingKey: randomBytes(32).toString('base64url')})).status, 404)
      assert.equal((await confirm({completionRevision: '2026-02-31T00:00:00.000000Z'})).status, 400)
      assert.equal((await confirm({reason: '测试'.repeat(251)})).status, 400)
      assert.equal((await confirm({completionRevision: '2026-01-01T00:00:00.000000Z'})).status, 409)

      const reason = '更新后依然无法起播。'.repeat(20)
      const repeated = await Promise.all([confirm({reason}), confirm({reason})])
      assert.deepEqual(
        repeated.map(response => response.status),
        [200, 200]
      )
      const [unresolved, replayed] = await Promise.all(repeated.map(response => response.json()))
      assert.deepEqual(replayed, unresolved)
      assert.equal(unresolved.status, 'in_progress')
      assert.equal(unresolved.resolutionCheck, undefined)
      assert.equal(unresolved.completedAt, undefined)
      assert.equal(unresolved.resolutionHistory.length, 1)
      assert.deepEqual(unresolved.resolutionHistory[0], {
        completionRevision: firstRevision,
        answer: 'unresolved',
        reason,
        completedAt: trackedResolved.completedAt,
        answeredAt: unresolved.resolutionHistory[0].answeredAt
      })
      assert.equal(unresolved.replies.length, 2)
      assert.equal((await confirm({completionRevision: '2026-01-01T00:00:00.000000Z'})).status, 409)
      const staleAnswer = await confirm({answer: 'resolved'})
      assert.equal(staleAnswer.status, 409)
      assert.equal((await staleAnswer.json()).code, 'feedback_resolution_stale')
      assert.equal(
        (
          await callAdmin(trackedPath, 'PATCH', {
            ...closingEdit,
            status: 'resolved',
            expected_updated_at: firstAdminVersion
          })
        ).status,
        409
      )
      const adminWork = await fetch(`${admin}?status=in_progress`, {headers: auth}).then(response => response.json())
      assert.equal(adminWork.items.find(item => item.id === trackedId).user_resolution, 'unresolved')
      const rework = (await fetch(`${admin}${trackedPath}`, {headers: auth}).then(response => response.json())).item
      assert.deepEqual(rework.resolutions, unresolved.resolutionHistory)
      const completeAgain = await callAdmin(trackedPath, 'PATCH', {
        ...closingEdit,
        status: 'resolved',
        expected_updated_at: rework.updated_at
      })
      assert.equal(completeAgain.status, 200)
      const completedAgain = await lookup(trackingKey).then(response => response.json())
      const secondRevision = completedAgain.resolutionCheck.completionRevision
      assert.notEqual(secondRevision, firstRevision)
      assert.equal(completedAgain.resolutionCheck.answer, undefined)
      assert.equal((await confirm({answer: 'resolved'})).status, 409)
      const confirmation = await confirm({completionRevision: secondRevision, answer: 'resolved'})
      assert.equal(confirmation.status, 200)
      const confirmed = await confirmation.json()
      assert.equal(confirmed.status, 'resolved')
      assert.equal(confirmed.completedAt, completedAgain.completedAt)
      assert.equal(confirmed.resolutionCheck.answer, 'resolved')
      assert.deepEqual(
        confirmed.resolutionHistory.map(entry => entry.answer),
        ['unresolved', 'resolved']
      )
      assert.deepEqual(await confirm({reason}).then(response => response.json()), confirmed)
      await isolated.query("UPDATE feedback_lookup_limits SET count=30 WHERE address_hash LIKE 'resolution:%'")
      assert.equal((await confirm()).status, 429)
      assert.equal((await lookup(trackingKey)).status, 200)
      await isolated.query('UPDATE feedback_lookup_limits SET count=120')
      const lookupLimited = await lookup(trackingKey)
      assert.equal(lookupLimited.status, 429)
      assert.ok(Number(lookupLimited.headers.get('retry-after')) > 0)
      await isolated.query("UPDATE feedback_lookup_limits SET window_start=clock_timestamp()-interval '2 hours'")
      assert.equal((await lookup(trackingKey)).status, 200)
      const accountSearch = await fetch(`${admin}?q=uid%3A${uid}`, {headers: auth}).then(response => response.json())
      assert.deepEqual(new Set(accountSearch.items.map(entry => entry.id)), new Set([appId, trackedId]))
      const emailSearch = async address =>
        fetch(admin, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({q: address})
        }).then(response => response.json())
      const matches = await emailSearch(`email:${email.toLowerCase()}`)
      assert.deepEqual(
        matches.items.map(entry => entry.id),
        [appId]
      )
      assert.equal(Object.hasOwn(matches.items[0], 'contact_email'), false)
      assert.deepEqual(
        (await emailSearch('fixture@example.com')).items.map(entry => entry.id),
        [legacyId]
      )
      const appItem = (await fetch(`${admin}/${appId}`, {headers: auth}).then(response => response.json())).item
      assert.equal(appItem.bilibili_uid, uid)
      assert.equal(appItem.contact_email, email)
      assert.equal(appItem.contact, 'QQ 12345')
      assert.deepEqual(appItem.environment, environment)
      assert.equal(appItem.images.length, 1)
      const oldItem = (await fetch(`${admin}/${legacyId}`, {headers: auth}).then(response => response.json())).item
      assert.equal(oldItem.contact, 'fixture@example.com')
      assert.equal(oldItem.contact_email, null)
      assert.equal(oldItem.bilibili_uid, null)
      const resolvedKey = randomBytes(32).toString('base64url')
      await isolated.query(`UPDATE feedback SET anonymous=false,tracking_key_hash=$1,status='resolved',status_changed_at=clock_timestamp() WHERE id=$2`, [createHash('sha256').update(resolvedKey).digest('hex'), legacyId])
      assert.equal((await lookup(resolvedKey).then(response => response.json())).canFollowUp, false)
      const rejected = await followUp('已完成且还没有开发者回复', {trackingKey: resolvedKey})
      assert.equal(rejected.status, 409)
      assert.equal((await rejected.json()).code, 'feedback_follow_up_closed')
      const anonymousItem = (await fetch(`${admin}/${anonymousId}`, {headers: auth}).then(response => response.json())).item
      assert.equal(anonymousItem.bilibili_uid, null)
      assert.equal(anonymousItem.environment, null)
      const filter = await fetch(`${admin}?q=${id}&category=bug&status=new`, {headers: auth})
      const {items, total} = await filter.json()
      assert.equal(total, 1)
      assert.equal(items[0].image_count, 1)
      const detail = await fetch(`${admin}/${id}`, {headers: auth})
      const {item} = await detail.json()
      const imageUrl = `${admin}/${id}/images/${item.images[0].id}`
      assert.equal((await fetch(imageUrl)).status, 401)
      const image = await fetch(imageUrl, {headers: auth})
      assert.equal(image.status, 200)
      assert.equal(image.headers.get('content-type'), 'image/webp')
      assert.equal(image.headers.get('cache-control'), 'no-store')
      const metadata = await sharp(Buffer.from(await image.arrayBuffer())).metadata()
      assert.equal(metadata.exif, undefined)
      assert.equal(metadata.width, 50)
      const newMessage = '已经复现，后续会检查歌词页的顶部安全区。'
      const patch = await fetch(`${admin}/${id}`, {
        method: 'PATCH',
        headers: auth,
        body: JSON.stringify({title: feedback.title, message: newMessage, status: 'in_progress', category: 'other'})
      })
      assert.equal(patch.status, 200)
      const updated = (await patch.json()).item
      assert.equal(updated.message, newMessage)
      assert.equal(updated.original_message, feedback.message)
      assert.equal(updated.original_category, 'bug')
      await isolated.query('DELETE FROM feedback WHERE id=$1', [id])
      assert.equal((await isolated.query('SELECT id FROM feedback_images WHERE feedback_id=$1', [id])).rowCount, 0)
      assert.equal((await fetch(imageUrl, {headers: auth})).status, 404)
      await isolated.query("UPDATE feedback SET created_at=clock_timestamp()-interval '181 days' WHERE id=$1", [trackedId])
      await removeExpiredFeedback(isolated)
      assert.equal((await lookup(trackingKey)).status, 200)
      await isolated.query(
        `UPDATE feedback SET status_changed_at=clock_timestamp()-interval '181 days'
      WHERE id=$1`,
        [trackedId]
      )
      await removeExpiredFeedback(isolated)
      assert.equal((await lookup(trackingKey)).status, 200)
      await isolated.query(
        `UPDATE feedback SET last_user_reply_at=clock_timestamp()-interval '181 days'
      WHERE id=$1`,
        [trackedId]
      )
      await removeExpiredFeedback(isolated)
      assert.equal((await lookup(trackingKey)).status, 200)
      await isolated.query("UPDATE feedback SET last_follow_up_at=clock_timestamp()-interval '181 days' WHERE id=$1", [trackedId])
      await removeExpiredFeedback(isolated)
      assert.equal((await lookup(trackingKey)).status, 404)
      assert.equal((await confirm()).status, 404)
      assert.equal((await isolated.query('SELECT 1 FROM feedback_resolution_answers WHERE feedback_id=$1', [trackedId])).rowCount, 0)
      assert.equal((await isolated.query('SELECT id FROM feedback_user_replies WHERE feedback_id=$1', [trackedId])).rowCount, 0)
      assert.equal((await isolated.query('SELECT id FROM feedback_follow_ups WHERE feedback_id=$1', [trackedId])).rowCount, 0)
      assert.equal((await isolated.query('SELECT id FROM feedback_follow_up_images WHERE feedback_id=$1', [trackedId])).rowCount, 0)
      assert.equal((await isolated.query('SELECT id FROM feedback_admin_notes WHERE feedback_id=$1', [trackedId])).rowCount, 0)
      assert.equal((await fetch(`${admin}/session`, {method: 'DELETE', headers: auth})).status, 204)
      assert.equal((await fetch(admin, {headers: auth})).status, 401)
    } finally {
      await stopSite(site)
      await isolated.end()
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await db.end()
    }
  }
)
