import {createHash, randomUUID} from 'node:crypto'
import {MAX_IMAGE_BYTES, MAX_IMAGES, normalizeImages, readFeedbackPayload} from './feedback-submission.mjs'
import {feedbackDiagnostic, HttpError} from './validation.mjs'

export const feedbackStatuses = ['new', 'in_progress', 'resolved', 'closed']
export const feedbackStatusTimestamp = (status, next, timestamp, lastReply = 'last_user_reply_at') =>
  `CASE WHEN ${status} IS DISTINCT FROM ${next}
    THEN GREATEST(clock_timestamp(),${timestamp}+interval '1 microsecond',${lastReply}+interval '1 microsecond') ELSE ${timestamp} END`
const LOOKUP_LIMIT = 120
const UPDATE_LOOKUP_LIMIT = 240
const CONFIRMATION_LIMIT = 30
const FOLLOW_UP_ATTEMPT_LIMIT = 20
const FOLLOW_UP_ITEM_LIMIT = 8
const REPLY_LIMIT = 20
const FOLLOW_UP_LIMIT = 20
const MAX_FOLLOW_UP_MESSAGE_LENGTH = 2000
const RESOLUTION_HISTORY_LIMIT = 20
const MAX_RESOLUTION_REASON_LENGTH = 500
const trackingKeyFormat = /^[A-Za-z0-9_-]{43}$/
const requestIdFormat = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i
const completionRevisionFormat = /^(?!0000-)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/
const revisionTimestamp = `YYYY-MM-DD"T"HH24:MI:SS.US"Z"`
const displayTimestamp = `YYYY-MM-DD"T"HH24:MI:SS.MS"Z"`
const completedTimestamp = 'COALESCE(f.status_changed_at,f.created_at)'
const completionRevisionSql = `to_char(${completedTimestamp} AT TIME ZONE 'UTC','${revisionTimestamp}')`
const updateRevisionSql = `to_char(GREATEST(f.status_changed_at,f.last_user_reply_at) AT TIME ZONE 'UTC','${revisionTimestamp}')`
const canFollowUpSql = `(f.status IN ('new','in_progress') OR f.last_user_reply_at IS NOT NULL)`
export const feedbackResolutionHistory = `COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'completionRevision',to_char(answer.completed_at AT TIME ZONE 'UTC','${revisionTimestamp}'),
      'completedAt',to_char(answer.completed_at AT TIME ZONE 'UTC','${displayTimestamp}'),
      'answer',answer.answer,'answeredAt',to_char(answer.created_at AT TIME ZONE 'UTC','${displayTimestamp}'),
      'reason',answer.reason)) ORDER BY answer.completed_at)
    FROM (SELECT completed_at,answer,reason,created_at FROM feedback_resolution_answers
      WHERE feedback_id=f.id ORDER BY completed_at DESC LIMIT ${RESOLUTION_HISTORY_LIMIT}) answer),'[]'::jsonb)`

export async function initializeFeedbackTracking(pool) {
  await pool.query(`ALTER TABLE feedback
    ADD COLUMN IF NOT EXISTS anonymous boolean,
    ADD COLUMN IF NOT EXISTS tracking_key_hash text CHECK (tracking_key_hash ~ '^[0-9a-f]{64}$'),
    ADD COLUMN IF NOT EXISTS status_changed_at timestamptz,
    ADD COLUMN IF NOT EXISTS last_user_reply_at timestamptz,
    ADD COLUMN IF NOT EXISTS last_follow_up_at timestamptz;
    CREATE UNIQUE INDEX IF NOT EXISTS feedback_tracking_key_idx ON feedback(tracking_key_hash);
    CREATE TABLE IF NOT EXISTS feedback_user_replies (
      id uuid PRIMARY KEY,
      feedback_id uuid NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
      body text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX IF NOT EXISTS feedback_user_replies_feedback_idx
      ON feedback_user_replies(feedback_id,created_at DESC,id DESC);
    CREATE TABLE IF NOT EXISTS feedback_follow_ups (
      feedback_id uuid NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
      id uuid NOT NULL,
      request_fingerprint text NOT NULL,
      body text CHECK (char_length(body) <= ${MAX_FOLLOW_UP_MESSAGE_LENGTH}),
      diagnostic jsonb CHECK (jsonb_typeof(diagnostic) = 'object'),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (feedback_id,id)
    );
    CREATE INDEX IF NOT EXISTS feedback_follow_ups_feedback_idx
      ON feedback_follow_ups(feedback_id,created_at DESC,id DESC);
    CREATE TABLE IF NOT EXISTS feedback_follow_up_images (
      id uuid PRIMARY KEY,
      feedback_id uuid NOT NULL,
      follow_up_id uuid NOT NULL,
      position smallint NOT NULL CHECK (position >= 0 AND position < ${MAX_IMAGES}),
      mime_type text NOT NULL,
      byte_size integer NOT NULL CHECK (byte_size > 0 AND byte_size <= ${MAX_IMAGE_BYTES}),
      data bytea NOT NULL CHECK (octet_length(data) = byte_size),
      FOREIGN KEY (feedback_id,follow_up_id) REFERENCES feedback_follow_ups(feedback_id,id) ON DELETE CASCADE,
      UNIQUE (feedback_id,follow_up_id,position)
    );
    CREATE TABLE IF NOT EXISTS feedback_resolution_answers (
      feedback_id uuid NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
      completed_at timestamptz NOT NULL,
      answer text NOT NULL CHECK (answer IN ('resolved','unresolved')),
      reason text CHECK (reason IS NULL OR (answer='unresolved' AND char_length(reason) <= ${MAX_RESOLUTION_REASON_LENGTH})),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (feedback_id,completed_at)
    );
    CREATE TABLE IF NOT EXISTS feedback_lookup_limits (
      address_hash text PRIMARY KEY, count integer NOT NULL, window_start timestamptz NOT NULL
    );`)
}

export async function removeExpiredFeedback(pool) {
  await pool.query(`DELETE FROM feedback f WHERE f.created_at < now() - interval '180 days'
    AND f.category <> 'copyright' AND f.original_category IS DISTINCT FROM 'copyright' AND f.status <> 'in_progress'
    AND (f.last_follow_up_at IS NULL OR f.last_follow_up_at < now() - interval '180 days')
    AND (f.status NOT IN ('closed','resolved') OR
      GREATEST(f.created_at,f.status_changed_at,f.last_user_reply_at) < now() - interval '180 days')`)
}

export function admitFeedbackLookup(pool, addressHash) {
  return admitFeedbackAccess(pool, addressHash, LOOKUP_LIMIT, '查询反馈过于频繁，请稍后再试。')
}

export function admitFeedbackUpdateLookup(pool, addressHash) {
  return admitFeedbackAccess(pool, `updates:${addressHash}`, UPDATE_LOOKUP_LIMIT, '查询反馈更新过于频繁，请稍后再试。')
}

export function admitFeedbackResolution(pool, addressHash) {
  return admitFeedbackAccess(pool, `resolution:${addressHash}`, CONFIRMATION_LIMIT, '确认结果过于频繁，请稍后再试。')
}

export function admitFeedbackFollowUp(pool, addressHash) {
  return admitFeedbackAccess(pool, `follow-up:${addressHash}`, FOLLOW_UP_ATTEMPT_LIMIT, '补充反馈过于频繁，请稍后再试。')
}

export async function admitFeedbackAccess(pool, addressHash, maxAttempts, message) {
  const {
    rows: [allowed]
  } = await pool.query(
    `INSERT INTO feedback_lookup_limits AS limits
    (address_hash,count,window_start) VALUES($1,1,statement_timestamp())
    ON CONFLICT(address_hash) DO UPDATE SET
      count=CASE WHEN limits.window_start <= EXCLUDED.window_start - interval '1 hour' THEN 1 ELSE limits.count+1 END,
      window_start=CASE WHEN limits.window_start <= EXCLUDED.window_start - interval '1 hour' THEN EXCLUDED.window_start ELSE limits.window_start END
    WHERE limits.window_start <= EXCLUDED.window_start - interval '1 hour' OR limits.count < $2
    RETURNING 1`,
    [addressHash, maxAttempts]
  )
  if (allowed) return
  const {
    rows: [limit]
  } = await pool.query(
    `SELECT
    CEIL(EXTRACT(epoch FROM window_start + interval '1 hour' - statement_timestamp()))::integer AS wait
    FROM feedback_lookup_limits WHERE address_hash=$1`,
    [addressHash]
  )
  const error = new HttpError(429, message, 'feedback_rate_limited')
  error.retryAfter = Math.max(1, limit?.wait ?? 0)
  throw error
}

export async function lookupFeedback(pool, input) {
  const trackingKey = input?.trackingKey
  if (typeof trackingKey !== 'string' || !trackingKeyFormat.test(trackingKey) || Object.keys(input).length !== 1) throw new HttpError(400, '反馈查询凭据格式不正确。')
  return lookupFeedbackByHash(pool, hashTrackingKey(trackingKey))
}

const hashTrackingKey = key => createHash('sha256').update(key).digest('hex')
const feedbackNotFound = () => new HttpError(404, '没有找到这条反馈。', 'feedback_not_found')

export async function lookupFeedbackUpdates(pool, input) {
  const keys = input?.trackingKeys
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 50 || Object.keys(input).length !== 1 || keys.some(key => typeof key !== 'string' || key.length !== 43 || !trackingKeyFormat.test(key))) {
    throw new HttpError(400, '反馈查询凭据格式不正确。')
  }
  const {rows} = await pool.query(
    `SELECT f.id,${updateRevisionSql} AS "updateRevision" FROM feedback f
    WHERE (f.tracking_key_hash=ANY($1::text[]) OR f.id IN (SELECT feedback_id FROM feedback_device_keys WHERE key_hash=ANY($1::text[]))) AND f.anonymous=false
      AND (f.status_changed_at IS NOT NULL OR f.last_user_reply_at IS NOT NULL)`,
    [[...new Set(keys)].map(hashTrackingKey)]
  )
  return rows
}

async function lookupFeedbackByHash(db, hash) {
  const {
    rows: [item]
  } = await db.query(
    `SELECT f.id,f.status,f.created_at,f.status_changed_at,COALESCE(f.original_message,f.message) AS description,
    ${updateRevisionSql} AS update_revision,${canFollowUpSql} AS can_follow_up,
    CASE WHEN f.status='resolved' THEN ${completionRevisionSql} END AS completion_revision,
    ${feedbackResolutionHistory} AS resolutions,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id',reply.id,'body',reply.body,
      'createdAt',to_char(reply.created_at AT TIME ZONE 'UTC','${displayTimestamp}'))
      ORDER BY reply.created_at,reply.id)
      FROM (SELECT id,body,created_at FROM feedback_user_replies
        WHERE feedback_id=f.id ORDER BY created_at DESC,id DESC LIMIT $2) reply),'[]'::jsonb) AS replies,
    COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',follow_up.id,'body',follow_up.body,
      'createdAt',to_char(follow_up.created_at AT TIME ZONE 'UTC','${displayTimestamp}'),
      'imageCount',(SELECT count(*)::integer FROM feedback_follow_up_images img WHERE img.feedback_id=f.id AND img.follow_up_id=follow_up.id),
      'hasDiagnostic',follow_up.has_diagnostic)) ORDER BY follow_up.created_at,follow_up.id)
      FROM (SELECT id,body,created_at,diagnostic IS NOT NULL AS has_diagnostic FROM feedback_follow_ups
        WHERE feedback_id=f.id ORDER BY created_at DESC,id DESC LIMIT $3) follow_up),'[]'::jsonb) AS follow_ups
    FROM feedback f WHERE (f.tracking_key_hash=$1 OR f.id IN (SELECT feedback_id FROM feedback_device_keys WHERE key_hash=$1)) AND f.anonymous=false`,
    [hash, REPLY_LIMIT, FOLLOW_UP_LIMIT]
  )
  if (!item) throw feedbackNotFound()
  const {id, status, description, created_at: createdAt, status_changed_at: statusChangedAt, replies, completion_revision: completionRevision, resolutions, update_revision: updateRevision, can_follow_up: canFollowUp, follow_ups: followUps} = item
  const confirmation = completionRevision && resolutions.find(entry => entry.completionRevision === completionRevision)
  return {
    id,
    status,
    description,
    createdAt,
    ...(statusChangedAt && {statusChangedAt}),
    ...(updateRevision && {updateRevision}),
    canFollowUp,
    replies,
    ...(followUps.length && {followUps}),
    ...(completionRevision && {
      completedAt: statusChangedAt ?? createdAt,
      resolutionCheck: {
        completionRevision,
        ...(confirmation && {answer: confirmation.answer, answeredAt: confirmation.answeredAt})
      }
    }),
    ...(resolutions.length && {resolutionHistory: resolutions})
  }
}

function validateFollowUp(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['trackingKey', 'requestId', 'message', 'diagnostic'].includes(key))) {
    throw new HttpError(400, '补充反馈格式不正确。')
  }
  const {trackingKey, requestId, message, diagnostic} = input
  if (typeof trackingKey !== 'string' || trackingKey.length !== 43 || !trackingKeyFormat.test(trackingKey) || typeof requestId !== 'string' || requestId.length !== 36 || !requestIdFormat.test(requestId)) {
    throw new HttpError(400, '反馈查询凭据或提交编号格式不正确。')
  }
  // eslint-disable-next-line no-control-regex -- Reject non-text control characters before saving the message.
  if (message !== undefined && (typeof message !== 'string' || message.length > MAX_FOLLOW_UP_MESSAGE_LENGTH || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(message))) {
    throw new HttpError(400, `请填写 ${MAX_FOLLOW_UP_MESSAGE_LENGTH} 字以内的补充说明。`)
  }
  return {hash: hashTrackingKey(trackingKey), requestId: requestId.toLowerCase(), body: message?.trim() || null, diagnostic: diagnostic === undefined ? null : feedbackDiagnostic(diagnostic)}
}

export function readFeedbackFollowUp(req) {
  return readFeedbackPayload(req, validateFollowUp)
}

async function findFollowUpTarget(db, hash, lock = false) {
  const {
    rows: [item]
  } = await db.query(
    `SELECT f.id,${canFollowUpSql} AS allowed FROM feedback f
    WHERE (f.tracking_key_hash=$1 OR f.id IN (SELECT feedback_id FROM feedback_device_keys WHERE key_hash=$1)) AND f.anonymous=false${lock ? ' FOR UPDATE' : ''}`,
    [hash]
  )
  if (!item) throw feedbackNotFound()
  return item
}

async function existingFollowUp(db, item, requestId, fingerprint) {
  const {
    rows: [prior]
  } = await db.query('SELECT request_fingerprint FROM feedback_follow_ups WHERE feedback_id=$1 AND id=$2', [item.id, requestId])
  if (prior) {
    if (prior.request_fingerprint !== fingerprint) {
      throw new HttpError(409, '这次补充已提交，修改后请重新提交。', 'feedback_follow_up_conflict')
    }
    return true
  }
  if (!item.allowed) throw new HttpError(409, '当前反馈已结束，请刷新查看最新状态。', 'feedback_follow_up_closed')
  return false
}

export async function saveFeedbackFollowUp(pool, {feedback: {hash, requestId, body, diagnostic}, images}) {
  if (!body && !diagnostic && !images.length) throw new HttpError(400, '请添加补充说明、截图或诊断。')
  const target = await findFollowUpTarget(pool, hash)
  const imageHashes = []
  for (const image of images)
    imageHashes.push(
      createHash('sha256')
        .update(Buffer.from(await image.arrayBuffer()))
        .digest('hex')
    )
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([body, diagnostic, imageHashes]))
    .digest('hex')
  if (await existingFollowUp(pool, target, requestId, fingerprint)) return lookupFeedbackByHash(pool, hash)

  const normalized = images.length ? await normalizeImages(images) : []
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const item = await findFollowUpTarget(client, hash, true)
    // Read after acquiring the parent lock so another transaction's receipt is visible on a simultaneous retry.
    if (!(await existingFollowUp(client, item, requestId, fingerprint))) {
      await admitFeedbackAccess(client, `follow-up-item:${item.id}`, FOLLOW_UP_ITEM_LIMIT, '这条反馈的补充过于频繁，请稍后再试。')
      await client.query(
        `WITH saved AS (
          INSERT INTO feedback_follow_ups(feedback_id,id,request_fingerprint,body,diagnostic)
          VALUES($1,$2,$3,$4,$5) RETURNING created_at
        ) UPDATE feedback SET last_follow_up_at=GREATEST(last_follow_up_at,saved.created_at) FROM saved WHERE id=$1`,
        [item.id, requestId, fingerprint, body, diagnostic]
      )
      for (const [position, data] of normalized.entries()) {
        await client.query(
          `INSERT INTO feedback_follow_up_images(id,feedback_id,follow_up_id,position,mime_type,byte_size,data)
          VALUES($1,$2,$3,$4,'image/webp',$5,$6)`,
          [randomUUID(), item.id, requestId, position, data.length, data]
        )
      }
    }
    const result = await lookupFeedbackByHash(client, hash)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

function validateResolution(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['trackingKey', 'completionRevision', 'answer', 'reason'].includes(key))) {
    throw new HttpError(400, '反馈确认格式不正确。')
  }
  const {trackingKey, completionRevision, answer, reason} = input
  if (typeof trackingKey !== 'string' || !trackingKeyFormat.test(trackingKey) || typeof completionRevision !== 'string' || !completionRevisionFormat.test(completionRevision) || !['resolved', 'unresolved'].includes(answer)) {
    throw new HttpError(400, '反馈确认格式不正确。')
  }
  const displayRevision = `${completionRevision.slice(0, 23)}Z`
  const completedDate = new Date(displayRevision)
  if (!Number.isFinite(completedDate.getTime()) || completedDate.toISOString() !== displayRevision) {
    throw new HttpError(400, '反馈完成时间不正确。')
  }
  // eslint-disable-next-line no-control-regex -- Reject non-text control characters before saving the explanation.
  if (reason !== undefined && (answer !== 'unresolved' || typeof reason !== 'string' || reason.length > MAX_RESOLUTION_REASON_LENGTH || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(reason))) {
    throw new HttpError(400, '请填写 500 字以内的说明。')
  }
  return {hash: hashTrackingKey(trackingKey), completionRevision, answer, reason: reason?.trim() || null}
}

export async function confirmFeedbackResolution(pool, input) {
  const {hash, completionRevision, answer, reason} = validateResolution(input)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const {
      rows: [item]
    } = await client.query(
      `SELECT f.id,f.status,${completionRevisionSql} AS completion_revision
      FROM feedback f WHERE (f.tracking_key_hash=$1 OR f.id IN (SELECT feedback_id FROM feedback_device_keys WHERE key_hash=$1)) AND f.anonymous=false FOR UPDATE`,
      [hash]
    )
    if (!item) throw feedbackNotFound()

    // Check the recorded response first, since a successful reopen already changed the status.
    const {
      rows: [existing]
    } = await client.query(
      `SELECT answer FROM feedback_resolution_answers
      WHERE feedback_id=$1 AND completed_at=$2::timestamptz`,
      [item.id, completionRevision]
    )
    if (existing ? existing.answer !== answer : item.status !== 'resolved' || item.completion_revision !== completionRevision) {
      throw new HttpError(409, '反馈状态已更新，请刷新后再操作。', 'feedback_resolution_stale')
    }
    if (!existing) {
      await client.query(
        `INSERT INTO feedback_resolution_answers(feedback_id,completed_at,answer,reason)
        VALUES($1,$2::timestamptz,$3,$4)`,
        [item.id, completionRevision, answer, reason]
      )
      const status = answer === 'unresolved' ? 'in_progress' : 'resolved'
      await client.query(
        `UPDATE feedback SET status=$2,
        status_changed_at=${feedbackStatusTimestamp('status', '$2', 'status_changed_at')},
        updated_at=GREATEST(clock_timestamp(),updated_at+interval '1 microsecond') WHERE id=$1`,
        [item.id, status]
      )
    }
    const result = await lookupFeedbackByHash(client, hash)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
