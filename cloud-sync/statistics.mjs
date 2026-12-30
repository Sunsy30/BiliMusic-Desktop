import {createHash} from 'node:crypto'
import {gunzipSync} from 'node:zlib'
import {ApiError} from './protocol.mjs'
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const indexPattern = new RegExp(`^index-(${uuid})\\.json$`)
const monthPattern = new RegExp(`^(${uuid})/(baseline|[0-9]{4}-(?:0[1-9]|1[0-2]))\\.json\\.gz$`)
const monthKeyPattern = /^(baseline|\d{4}-(0[1-9]|1[0-2]))$/
const dayKeyPattern = /^\d{4}-\d{2}-\d{2}$/
const allowedMonthFields = ['schema', 'uid', 'source', 'month', 'revision', 'tracks', 'days', 'daily', 'names', 'plays', 'day_plays', 'daily_plays']
const MAX_MONTHS = 1200
const MAX_DAYS = 36600
const MAX_COUNTERS = 50000
const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_GUNZIP_BYTES = 8 * 1024 * 1024
function object(v) {
  return v && typeof v === 'object' && !Array.isArray(v)
}
function counters(v, max, key) {
  return object(v) && Object.keys(v).length <= max && Object.entries(v).every(([k, n]) => key(k) && Number.isFinite(n) && n >= 0)
}
const counterKey = k => typeof k === 'string' && k.length <= 240
function validDayKey(k) {
  if (typeof k !== 'string' || !dayKeyPattern.test(k)) return false
  const year = Number(k.slice(0, 4))
  const month = Number(k.slice(5, 7))
  const day = Number(k.slice(8, 10))
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}
function dailyCounters(v) {
  return object(v) && Object.keys(v).length <= MAX_DAYS && Object.entries(v).every(([d, ts]) => validDayKey(d) && counters(ts, MAX_COUNTERS, counterKey))
}
function nameEntries(v) {
  return object(v) && Object.keys(v).length <= MAX_COUNTERS && Object.entries(v).every(([k, n]) => counterKey(k) && Array.isArray(n) && n.length === 2 && n.every(t => typeof t === 'string' && Buffer.byteLength(t) <= 4096))
}
function validateIndex(value) {
  if (!object(value) || Object.keys(value).join() !== 'months' || !object(value.months) || Object.keys(value.months).length > MAX_MONTHS) throw new ApiError(400, '统计索引无效')
  for (const [month, revision] of Object.entries(value.months)) if (!monthKeyPattern.test(month) || !Number.isSafeInteger(revision) || revision < 0) throw new ApiError(400, '统计索引无效')
}
function validateMonth(value, uid, month) {
  if (
    !object(value) ||
    Object.keys(value).some(k => !allowedMonthFields.includes(k)) ||
    value.schema !== 1 ||
    value.uid !== uid ||
    value.source !== month[1] ||
    value.month !== month[2] ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    !counters(value.tracks, MAX_COUNTERS, counterKey) ||
    !counters(value.days, MAX_DAYS, validDayKey) ||
    !dailyCounters(value.daily) ||
    !nameEntries(value.names)
  )
    throw new ApiError(400, '统计内容无效')
  if (value.plays !== undefined && !counters(value.plays, MAX_COUNTERS, counterKey)) throw new ApiError(400, '统计次数无效')
  if (value.day_plays !== undefined && !counters(value.day_plays, MAX_DAYS, validDayKey)) throw new ApiError(400, '统计次数无效')
  if (value.daily_plays !== undefined && !dailyCounters(value.daily_plays)) throw new ApiError(400, '逐日次数无效')
}
async function readBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new ApiError(413, '统计文件过大')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
function parseBody(data, index) {
  try {
    return JSON.parse(index ? data.toString() : gunzipSync(data, {maxOutputLength: MAX_GUNZIP_BYTES}).toString())
  } catch {
    throw new ApiError(400, '统计文件编码无效')
  }
}
async function sendStatistics(req, res, store, uid, name, index) {
  const v = await store.statisticsRead(uid, name)
  if (!v) throw new ApiError(404, '统计文件不存在')
  const headers = {ETag: `"${v.etag}"`, 'Cache-Control': 'private, no-cache', 'Content-Type': index ? 'application/json' : 'application/gzip'}
  const notModified = req.headers['if-none-match'] === headers.ETag
  res.writeHead(notModified ? 304 : 200, headers)
  if (notModified) res.end()
  else res.end(v.data)
  return true
}
async function writeStatistics(req, res, store, uid, name, index, month, tokenHash) {
  const data = await readBody(req)
  const value = parseBody(data, index)
  let revision = 0
  if (index) validateIndex(value)
  else {
    validateMonth(value, uid, month)
    revision = value.revision
  }
  const etag = createHash('sha256').update(data).digest('hex')
  await store.statisticsWrite(uid, name, index?.[1] || month[1], data, etag, revision, index ? value.months : null, tokenHash)
  res.writeHead(200, {ETag: `"${etag}"`, 'Content-Type': 'application/json'})
  res.end('{"ok":true}')
  return true
}
export async function statisticsRequest(req, res, store, uid, path, tokenHash) {
  if (!path.startsWith('/statistics/')) return false
  const name = path.slice('/statistics/'.length)
  if (!name && req.method === 'GET') {
    const sources = await store.statisticsSources(uid)
    res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'})
    res.end(JSON.stringify(sources))
    return true
  }
  const index = name.match(indexPattern),
    month = name.match(monthPattern)
  if (!index && !month) throw new ApiError(400, '统计路径无效')
  if (req.method === 'GET') return sendStatistics(req, res, store, uid, name, index)
  if (req.method !== 'PUT') throw new ApiError(405, '不支持的统计操作')
  return writeStatistics(req, res, store, uid, name, index, month, tokenHash)
}
