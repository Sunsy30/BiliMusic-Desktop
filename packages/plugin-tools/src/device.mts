// The pairing process owns the only LAN socket. Other CLI invocations use a
// loopback-only authenticated control endpoint. Debug data stays in memory.
import {createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID} from 'node:crypto'
import {createServer as httpServer} from 'node:http'
import {createServer, type Socket, type AddressInfo} from 'node:net'
import {hostname, homedir, networkInterfaces} from 'node:os'
import {watch} from 'node:fs'
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import {basename, dirname, join, resolve} from 'node:path'
import {parseArgs} from 'node:util'
import {setTimeout as sleep} from 'node:timers/promises'
import {readPluginArchive} from '../dist/archive.js'
import {buildProject} from './project.mjs'
import {openUsb} from './device-usb.mjs'

const limit = 24 * 1024 * 1024
const home = join(homedir(), '.bilimusic')
type Data = Record<string, unknown>
type Result = {ok: boolean; error?: string; value?: unknown; request?: string}
const failure = (error: string): Result => ({ok: false, error})
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const credentials = new Set(['cookie', 'setcookie', 'authorization', 'proxyauthorization', 'accesstoken', 'refreshtoken', 'idtoken', 'token', 'password', 'secret', 'sessionid', 'sessdata', 'bilijct', 'musicu', 'csrf', 'csrftoken', 'apikey', 'credential'])
const credential = (key: string) => credentials.has(key.toLowerCase().replace(/[-_]/g, ''))
const inlineSecret = /\b([a-z_][\w-]*)["']?\s*[:=]\s*["']?[^&;"'\s,}]+/gi
export function clean(value: unknown, depth = 0): unknown {
  if (depth > 40) return '[depth limit]'
  if (Array.isArray(value)) return value.map(item => clean(item, depth + 1))
  if (value && typeof value === 'object') {
    const data = value as Data
    const sensitive = typeof data.key === 'string' && credential(data.key)
    return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, credential(k) || (sensitive && k === 'value') ? '[redacted]' : clean(v, depth + 1)]))
  }
  if (typeof value !== 'string') return value
  return value
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [redacted]')
    .replace(/\b((?:set-)?cookie|authorization|proxy-authorization)["']?\s*[:=]\s*[^\n]*/gi, '$1: [redacted]')
    .replace(inlineSecret, (all, key: string) => (credential(key) ? key + '=[redacted]' : all))
}

export async function serveDevice(socket: Socket, secret: Buffer, receive: (data: Data) => Promise<Data>) {
  let buffer = Buffer.alloc(0)
  const chunks = socket[Symbol.asyncIterator]()
  async function read(n: number) {
    const result = Buffer.allocUnsafe(n)
    for (let offset = 0; offset < n;) {
      if (!buffer.length) {
        const part = await chunks.next()
        if (part.done) throw new Error('disconnected')
        buffer = part.value
      }
      const size = Math.min(buffer.length, n - offset)
      buffer.copy(result, offset, 0, size)
      buffer = buffer.subarray(size)
      offset += size
    }
    return result
  }
  const key = Buffer.from(hkdfSync('sha256', secret, await read(32), 'bilimusic-device-v1', 32))
  let sequence = 0
  function iv() {
    const value = Buffer.alloc(12)
    value.writeBigUInt64BE(BigInt(++sequence), 4)
    return value
  }
  while (!socket.destroyed) {
    const size = (await read(4)).readUInt32BE()
    if (size < 16 || size > limit) throw new Error('invalid_frame')
    const data = await read(size)
    const decipher = createDecipheriv('aes-256-gcm', key, iv())
    decipher.setAuthTag(data.subarray(-16))
    const request = JSON.parse(Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString())
    const answer = await receive(request)
    const cipher = createCipheriv('aes-256-gcm', key, iv())
    const payload = Buffer.concat([cipher.update(JSON.stringify(answer)), cipher.final(), cipher.getAuthTag()])
    if (payload.length > limit) throw new Error('frame_too_large')
    const header = Buffer.alloc(4)
    header.writeUInt32BE(payload.length)
    socket.write(Buffer.concat([header, payload]))
  }
}

export const deviceHelp = `device pair [--plugin author.name] [--host 192.168.1.2] [--port 0]
dev [project] --device
USB: add --usb android|ios|harmony [--serial ID] to device pair or dev --device
device list | status | inspect | reload | rollback | disconnect
device install file.bmplugin [--watch]
device open --entry command | action --id command
device logs [--follow] | network [inspect id] | trace --operation id
device storage list | wait --event stage [--timeout 10s]
Append --json for automation. Use --session NAME to select a separate pairing process.`

async function watchPackage(path: string, publish: () => Promise<void>, project: boolean) {
  let queued = false
  let timer: NodeJS.Timeout | undefined
  let running = false
  async function run() {
    if (running) {
      queued = true
      return
    }
    running = true
    do {
      queued = false
      try {
        await publish()
      } catch (error) {
        console.error(message(error))
      }
    } while (queued)
    running = false
  }
  const watcher = watch(project ? path : dirname(path), {recursive: project}, (_, file) => {
    if (!project && file && file !== basename(path)) return
    if (file && /(^|[/\\])(?:node_modules|\.git|\.bilimusic|vendor)(?:[/\\]|$)/.test(file)) return
    clearTimeout(timer)
    timer = setTimeout(() => void run(), 200)
  })
  void run()
  return watcher
}

function options(args: string[], cwd: string) {
  const {positionals: pos, values: v} = parseArgs({
    args,
    allowPositionals: true,
    options: {
      port: {type: 'string'},
      host: {type: 'string'},
      session: {type: 'string'},
      device: {type: 'boolean'},
      usb: {type: 'string'},
      serial: {type: 'string'},
      plugin: {type: 'string'},
      after: {type: 'string'},
      entry: {type: 'string'},
      id: {type: 'string'},
      event: {type: 'string'},
      operation: {type: 'string'},
      timeout: {type: 'string'},
      json: {type: 'boolean'},
      watch: {type: 'boolean'},
      follow: {type: 'boolean'},
      help: {type: 'boolean', short: 'h'}
    }
  })
  const project = pos[0] === 'dev'
  const op = project ? 'pair' : pos[1]

  if (v.usb !== undefined && (op !== 'pair' || !['android', 'ios', 'harmony'].includes(v.usb) || v.host !== undefined || v.port !== undefined)) throw new Error('USB 仅支持 dev --device 或 device pair，请指定 --usb android|ios|harmony，不能同时指定 --host 或 --port')
  if (v.serial !== undefined && (!v.usb || !v.serial)) throw new Error('--serial 需要与 --usb 同时使用')
  const session = v.session ?? 'default'
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(session)) throw new Error('invalid session')
  const path = join(home, 'device-' + session + '.json')
  const output = (data: unknown) => console.log(JSON.stringify(data, null, v.json ? 0 : 2))
  const dir = resolve(cwd, pos[1] ?? '.')
  return {op, project, v, pos, dir, session, path, output}
}
type Options = ReturnType<typeof options>
type Request = (data: Data) => Promise<Result>
async function pair({project, v, dir, session, path, output}: Options) {
  const initial = project ? await buildProject(dir, {write: false}) : undefined
  const target = initial?.manifest.id ?? v.plugin
  const secret = randomBytes(16)
  const auth = randomBytes(32).toString('hex')
  const address =
    v.host ??
    Object.values(networkInterfaces())
      .flat()
      .find(i => i?.family === 'IPv4' && !i.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address))?.address ??
    '127.0.0.1'
  const pending = new Map<string, (result: Result) => void>()
  const queue: Data[] = []
  const events: Data[] = []
  let total = 0,
    cursor = 0
  let watcher: ReturnType<typeof watch> | undefined
  let peer: Socket | undefined
  let plugin: string | undefined
  let finished = false
  const enqueue = (command: Data) =>
    new Promise<Result>(resolve => {
      if (!plugin || pending.size >= 8) return resolve(failure(plugin ? 'busy' : 'not_connected'))
      const request = randomUUID()
      const timer = setTimeout(() => {
        pending.delete(request)
        const index = queue.findIndex(item => item.request === request)
        if (index >= 0) queue.splice(index, 1)
        resolve({ok: false, error: 'timeout', request})
      }, 90000)
      pending.set(request, result => {
        clearTimeout(timer)
        resolve(result)
      })
      queue.push({...command, request})
    })
  const control = httpServer(async (req, res) => {
    const send = (value: unknown) => res.end(JSON.stringify(value))
    if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + auth || req.headers.origin) {
      res.writeHead(403)
      res.end()
      return
    }
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const part of req) {
        raw += part
        if (raw.length > limit) throw new Error('too_large')
      }
      const data = JSON.parse(raw)
      if (data.op === 'list') {
        send({ok: true, value: plugin ? [{session, plugin}] : []})
        return
      }
      if (data.op === 'logs') {
        send({ok: true, value: events.filter(e => Number(e.cursor) > Number(data.after ?? 0))})
        return
      }
      if (data.op === 'disconnect') {
        send({ok: true})
        setTimeout(stop, 50)
        return
      }
      send(await enqueue(data))
    } catch (error) {
      send(failure(message(error)))
    }
  })
  function startWatcher() {
    let last = ''
    void watchPackage(
      dir,
      async () => {
        const build = await buildProject(dir, {write: false})
        if (last === build.sha256) return
        if (build.manifest.id !== plugin) throw new Error('plugin_changed')
        const result = await enqueue({op: 'install', bytes: Buffer.from(build.bytes).toString('base64')})
        if (result.ok) last = build.sha256
        output(result)
      },
      true
    )
      .then(w => {
        if (finished) w.close()
        else watcher = w
        return w
      })
      .catch(error => output(failure(message(error))))
  }
  let usb: Awaited<ReturnType<typeof openUsb>> | undefined
  const lan = createServer({allowHalfOpen: false}, socket => {
    void accept(socket)
  })
  function stopListening() {
    if (lan.listening) lan.close()
  }
  function accept(socket: Socket) {
    socket.setTimeout(usb ? 2000 : 10000, () => socket.destroy())
    return serveDevice(socket, secret, async data => {
      if (finished) throw new Error('closed')
      if (!peer && data.hello === 1) {
        peer = socket
        socket.setTimeout(100000)
        stopListening()
        return {computer: hostname(), plugin: target}
      }
      if (socket !== peer || typeof data.plugin !== 'string' || (target && target !== data.plugin)) throw new Error('bad_session')
      if (!plugin) {
        plugin = data.plugin
        output({connected: true, plugin, session})
        if (project) startWatcher()
      }
      clearTimeout(expiry)
      if (data.dropped) data.events = [{kind: 'dropped', count: data.dropped}, ...((data.events ?? []) as Data[])]
      for (const row of (data.events ?? []) as Data[]) {
        const event = {...(clean(row) as Data), cursor: ++cursor, plugin, at: Date.now()}
        events.push(event)
        total += JSON.stringify(event).length
        while (events.length > 1024 || total > 8 * 1024 * 1024) {
          total -= JSON.stringify(events.shift()).length
        }
      }
      const reply = clean(data.reply) as Result | null
      if (reply?.request) {
        pending.get(reply.request)?.(reply)
        pending.delete(reply.request)
      }
      if (!queue.length) await sleep(250)
      return queue.shift() ?? {}
    })
      .catch(() => undefined)
      .finally(() => {
        socket.destroy()
        if (peer === socket) stop()
      })
  }
  function stop() {
    if (finished) return
    finished = true
    clearTimeout(expiry)
    watcher?.close()
    for (const done of pending.values()) done(failure('disconnected'))
    pending.clear()
    events.length = 0
    peer?.destroy()
    usb?.close()
    stopListening()
    control.close()
    void rm(path, {force: true})
  }
  const expiry = setTimeout(stop, 120000)
  await mkdir(home, {recursive: true, mode: 0o700})
  try {
    await new Promise<void>((resolve, reject) => control.once('error', reject).listen(0, '127.0.0.1', resolve))
    const existing = await readFile(path, 'utf8').catch(() => null)
    if (existing) {
      const pid = Number(JSON.parse(existing).pid)
      try {
        process.kill(pid, 0)
        throw new Error('此会话已启动，请先断开或指定 --session')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
      }
      await rm(path)
    }
    if (v.usb)
      usb = await openUsb(v, () => {
        console.error('USB 转发进程意外退出，请检查连接')
        process.exitCode = 1
        stop()
      })
    else await new Promise<void>((resolve, reject) => lan.once('error', reject).listen(Number(v.port ?? 0), address, resolve))
    await writeFile(path, JSON.stringify({port: (control.address() as AddressInfo).port, auth, pid: process.pid}), {mode: 0o600, flag: 'wx'})
  } catch (error) {
    clearTimeout(expiry)
    usb?.close()
    stopListening()
    control.close()
    throw error
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  if (finished) {
    await rm(path, {force: true})
    return
  }
  const endpoint = usb?.address ?? address + ':' + (lan.address() as AddressInfo).port
  const code = endpoint + '/' + secret.toString('base64url')
  if (usb)
    void usb.run(accept).catch(error => {
      console.error(message(error))
      stop()
    })
  console.error('配对码（两分钟内有效，请勿分享） ' + code)
}
export async function runDevice(args: string[], cwd: string) {
  const config = options(args, cwd)
  const {op, v, pos, path, output} = config
  if (!op || v.help) {
    console.log(deviceHelp)
    return
  }
  if (op === 'pair') return pair(config)
  const request = async (data: Data): Promise<Result> => {
    const info = JSON.parse(
      await readFile(path, 'utf8').catch(() => {
        throw new Error('请先在另一个终端启动 device pair 或 dev --device')
      })
    )
    const res = await fetch('http://127.0.0.1:' + Number(info.port), {method: 'POST', redirect: 'error', headers: {Authorization: 'Bearer ' + info.auth}, body: JSON.stringify(data), signal: AbortSignal.timeout(95000)})
    return (await res.json()) as Result
  }
  const report = (result: Result) => {
    output(result)
    if (!result.ok) process.exitCode = 1
  }
  if (op === 'install') {
    const file = resolve(cwd, pos[2] ?? '')
    const install = async () => {
      const bytes = await readFile(file)
      readPluginArchive(bytes)
      report(await request({op, bytes: bytes.toString('base64')}))
    }
    if (v.watch) await watchPackage(file, install, false)
    else await install()
    return
  }
  if (['logs', 'network', 'trace', 'wait'].includes(op)) return readEvents(config, request, report)

  if (!['status', 'inspect', 'action', 'open', 'reload', 'rollback', 'storage', 'list', 'disconnect'].includes(op)) throw new Error(deviceHelp)
  report(await request({op, id: v.entry ?? v.id}))
}

type Report = (value: Result) => void
function showNetwork(rows: Data[], {pos, output}: Options, report: Report) {
  const network = rows.filter(r => r.kind === 'network' || /^(http\.|accounts\.request|services?\.|network\.)/.test(String(r.method)))
  if (pos[2] === 'inspect') {
    const value = network.find(r => String(r.cursor) === pos[3])
    return report(value ? {ok: true, value} : failure('not_found'))
  }
  output(network.map(({cursor, method, operation, at, status, code, durationMs, route}) => ({id: cursor, method, operation, at, status, code, durationMs, route})))
}
function eventQuery({op, v}: Options) {
  const timeout = /^(\d+)(ms|s)?$/.exec(v.timeout ?? '10s')
  if (!timeout) throw new Error('invalid_timeout')
  const until = Date.now() + Number(timeout[1]) * (timeout[2] === 's' ? 1000 : 1)
  const after = Number(v.after ?? 0)
  if (!Number.isSafeInteger(after) || after < 0 || (op === 'wait' && !v.event) || (op === 'trace' && !v.operation)) throw new Error(deviceHelp)
  return {until, after}
}
function waitResult(rows: Data[], event: string | undefined, until: number): Result | undefined {
  const match = rows.find(r => r.stage === event || r.kind === event)
  if (match) return {ok: true, value: match}
  if (Date.now() >= until) return failure('timeout')
}
function nextEvents(rows: Data[], {op, v, output}: Options, until: number) {
  if (op === 'wait') return waitResult(rows, v.event, until)
  rows.forEach(output)
}
function eventCursor(rows: Data[], fallback: number) {
  return Number(rows.at(-1)?.cursor ?? fallback)
}
async function readEvents(config: Options, request: Request, report: Report) {
  const {op, v, output} = config
  const query = eventQuery(config)
  for (;;) {
    const logged = await request({op: 'logs', after: query.after})
    if (!logged.ok) return report(logged)
    const rows = logged.value as Data[]
    query.after = eventCursor(rows, query.after)
    if (op === 'network') return showNetwork(rows, config, report)
    if (op === 'trace') return output(rows.filter(r => r.operation === v.operation))
    const result = nextEvents(rows, config, query.until)
    if (result) return report(result)
    if (op === 'logs' && !v.follow) return
    await sleep(300)
  }
}
