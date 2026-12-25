import {createHash, createHmac, randomInt, randomUUID} from 'node:crypto'
import {HttpError} from './validation.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
const validKey = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
const invalidCode = () => new HttpError(400, '连接码无效或已过期，请确认两台设备登录了同一个 B 站账号。')

// UID only narrows a pairing. Neither a UID nor a receipt ID grants access.
export async function initializeFeedbackDevices(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS feedback_groups (
      id uuid PRIMARY KEY, uid text NOT NULL, paired boolean NOT NULL DEFAULT false,
      touched timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS feedback_devices (
      device text PRIMARY KEY, group_id uuid NOT NULL REFERENCES feedback_groups ON DELETE CASCADE,
      invite text UNIQUE, expires timestamptz
    );
    CREATE INDEX IF NOT EXISTS feedback_device_group ON feedback_devices(group_id);
    CREATE TABLE IF NOT EXISTS feedback_shared (
      group_id uuid NOT NULL REFERENCES feedback_groups ON DELETE CASCADE,
      feedback_id uuid NOT NULL REFERENCES feedback ON DELETE CASCADE,
      seq bigserial, PRIMARY KEY(group_id,feedback_id), UNIQUE(group_id,seq)
    );
    CREATE TABLE IF NOT EXISTS feedback_device_keys (
      key_hash text PRIMARY KEY, device text NOT NULL REFERENCES feedback_devices ON DELETE CASCADE,
      feedback_id uuid NOT NULL REFERENCES feedback ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS feedback_device_keys_owner ON feedback_device_keys(device);
    CREATE INDEX IF NOT EXISTS feedback_device_keys_item ON feedback_device_keys(feedback_id); `)
}

async function resolveGroup(db, {device, uid, action, code}) {
  let {
    rows: [group]
  } = await db.query('SELECT g.* FROM feedback_groups g JOIN feedback_devices d ON d.group_id=g.id WHERE d.device=$1 AND g.uid=$2 FOR UPDATE', [device, uid])
  let invite
  if (action === 'disconnect') {
    if (group) await db.query('DELETE FROM feedback_groups WHERE id=$1', [group.id])
    group = undefined
  } else if (action === 'join') {
    const {
      rows: [target]
    } = await db.query(
      `SELECT d.group_id FROM feedback_devices d JOIN feedback_groups g ON d.group_id=g.id
      WHERE d.invite=$1 AND d.expires>clock_timestamp() AND d.device<>$2 AND g.uid=$3 FOR UPDATE`,
      [digest(uid + ':' + code), device, uid]
    )
    if (!target) throw invalidCode()
    if (group?.paired) throw new HttpError(400, '这台设备已连接，请在已连接的设备上生成连接码。')
    if (group) await db.query('DELETE FROM feedback_groups WHERE id=$1', [group.id])
    group = {id: target.group_id, paired: true}
    await db.query('UPDATE feedback_devices SET invite=NULL, expires=NULL WHERE group_id=$1', [group.id])
    await db.query('UPDATE feedback_groups SET paired=true WHERE id=$1', [group.id])
    await db.query('INSERT INTO feedback_devices(device,group_id) VALUES ($1,$2)', [device, group.id])
  } else if (action === 'invite') {
    if (!group) {
      group = {id: randomUUID(), paired: false}
      await db.query('INSERT INTO feedback_groups(id,uid) VALUES($1,$2)', [group.id, uid])
      await db.query('INSERT INTO feedback_devices(device,group_id) VALUES ($1,$2)', [device, group.id])
    }
    invite = String(randomInt(1e12)).padStart(12, '0')
    await db.query("UPDATE feedback_devices SET invite=$1, expires=clock_timestamp()+interval '5 minutes' WHERE device=$2", [digest(uid + ':' + invite), device])
  }
  return {group, invite}
}

export async function syncFeedbackDevices(pool, body) {
  const {action, uid, token, code, keys = [], after = 0} = body ?? {}
  if (!['invite', 'join', 'sync', 'disconnect'].includes(action) || typeof uid !== 'string' || !/^[1-9]\d{0,18}$/.test(uid) || !validKey(token) || !Number.isSafeInteger(after) || after < 0 || !Array.isArray(keys) || keys.length > 50 || !keys.every(validKey)) {
    throw new HttpError(400, '反馈同步请求无效。')
  }
  if (action === 'join' && (typeof code !== 'string' || !/^\d{12}$/.test(code))) throw invalidCode()
  const device = digest('feedback-device:' + token)
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    // Serialize group changes and cursor publication (sequence allocation alone
    // does not guarantee commit order). Pairing attempts for one UID are rare.
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1), 21)', [uid])
    const {group, invite} = await resolveGroup(db, {device, uid, action, code})
    if (!group) {
      await db.query('COMMIT')
      return {connected: false, removed: true, items: []}
    }
    if (action === 'sync' && !group.paired) {
      const {
        rows: [pending]
      } = await db.query('SELECT 1 FROM feedback_devices WHERE device=$1 AND expires>clock_timestamp()', [device])
      if (!pending) {
        await db.query('DELETE FROM feedback_groups WHERE id=$1', [group.id])
        await db.query('COMMIT')
        return {connected: false, removed: true, items: []}
      }
    }
    await db.query('UPDATE feedback_groups SET touched=now() WHERE id=$1', [group.id])
    // Import only records whose original capability the caller already holds.
    if (keys.length)
      await db.query(
        `INSERT INTO feedback_shared(group_id,feedback_id)
      SELECT $1,id FROM feedback WHERE anonymous=false AND bilibili_uid=$2 AND tracking_key_hash=ANY($3::text[])
      ON CONFLICT DO NOTHING`,
        [group.id, uid, keys.map(digest)]
      )
    const {rows} = await db.query(
      `SELECT f.id, COALESCE(f.original_title,f.title) AS title, f.created_at AS "createdAt", s.seq::text AS seq
      FROM feedback_shared s JOIN feedback f ON f.id=s.feedback_id
      WHERE s.group_id=$1 AND s.seq>$2 AND f.anonymous=false AND f.bilibili_uid=$3 ORDER BY s.seq LIMIT 51`,
      [group.id, body.group === group.id ? after : 0, uid]
    )
    // Each device gets separate revocable capabilities. Never expose a source key.
    const items = rows.slice(0, 50).map(row => ({
      ...row,
      key: createHmac('sha256', token)
        .update('feedback-item:' + row.id)
        .digest('base64url')
    }))
    if (items.length)
      await db.query(
        `INSERT INTO feedback_device_keys(key_hash,device,feedback_id)
      SELECT k,$1,id FROM unnest($2::text[],$3::uuid[]) AS t(k,id) ON CONFLICT DO NOTHING`,
        [device, items.map(item => digest(item.key)), items.map(item => item.id)]
      )
    const {
      rows: [state]
    } = await db.query('SELECT expires>clock_timestamp() AS waiting FROM feedback_devices WHERE device=$1', [device])
    await db.query('COMMIT')
    return {group: group.id, connected: group.paired, waiting: !!state.waiting, invite, items, more: rows.length > 50}
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally {
    db.release()
  }
}
