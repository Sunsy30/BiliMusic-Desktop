import {invoke} from '@tauri-apps/api/core'
import {create} from 'zustand'
import {createCallContext} from '../plugins/callContext'
import {accountEpoch} from '../../services/accountScope'
import {readPluginSnapshot, requestPermissionConsent, usePluginStore, type PluginPermissionRequest} from '../../services/pluginRegistry'

type Status = {enabled: boolean; active: null | {id: string; version: string; alias: string; sha256: string; rollback: boolean}}
type Preview = {id: string; version: string; sha256: string; permissions: PluginPermissionRequest[]}
type Link = {session: string; computer: string; id: string; abort: AbortController; consent?: Map<string, boolean>}
type State = {status?: Status; connected?: string; error?: string; busy: boolean; notice?: string}
type Command = {op: string; request: string; id?: string; bytes?: string}
export const useDevice = create<State>(() => ({busy: false}))
const set = useDevice.setState
const native = <T = void>(action: string, data: Record<string, unknown> = {}) => invoke<T>('plugin_device', {action, data})
function message(e: unknown) {
  if (e instanceof Error) return e.message
  return typeof e === 'string' ? e : JSON.stringify(e)
}
let live: Link | undefined
let prompt: AbortController | undefined
let revision = 0
async function confirm(title: string, name: string, description: string, accept: string, permissions: PluginPermissionRequest[] = []) {
  const abort = new AbortController()
  prompt = abort
  try {
    return await requestPermissionConsent({name, action: 'install', permissions, device: {title, description, confirm: accept}}, abort.signal)
  } finally {
    if (prompt === abort) prompt = undefined
  }
}
export async function readDevice() {
  const current = revision
  const status = await native<Status>('status')
  if (current === revision) set({status})
  return status
}
async function refresh() {
  const epoch = accountEpoch()
  const current = ++revision
  for (let i = 0; i < 3; i++) {
    const {snapshot: before, applyRecoveredSnapshot} = usePluginStore.getState()
    const snapshot = await readPluginSnapshot()
    if (epoch !== accountEpoch() || current !== revision || applyRecoveredSnapshot(before, snapshot)) return
  }
}
export async function deviceTask(task: () => Promise<void>) {
  if (useDevice.getState().busy) return
  set({busy: true, error: undefined, notice: undefined})
  try {
    await task()
  } catch (e) {
    set({error: message(e)})
  } finally {
    set({busy: false})
  }
}
export async function unlockDevice() {
  if ((await readDevice()).enabled) {
    set({notice: '插件开发者模式已开启，请前往插件设置。'})
    return
  }
  if (!(await confirm('开启插件开发者模式？', '仅导入自己构建或信任的插件', '本地包未经市场审核，可按授权读写真实账号的数据。关闭模式可恢复市场版，但无法撤销对账号的修改。电脑调试需单独开启。', '开启'))) return
  await native('enable')
  await readDevice()
  set({notice: '已开启，请前往插件设置。'})
}
export async function disconnect() {
  const old = live
  live = undefined
  old?.abort.abort()
  prompt?.abort()
  set({connected: undefined})
  await native('disconnect', {session: old?.session}).catch(() => undefined)
}
export async function disableDevice() {
  if (!(await confirm('关闭插件开发者模式？', '恢复市场版', '将断开电脑、移除本地包和它的私有设置。需要保留的内容请先备份。', '关闭并移除'))) return
  await disconnect()
  await native('disable')
  await readDevice()
  await refresh()
}
function check(link: Link | undefined, epoch: number) {
  if (epoch !== accountEpoch() || (link && link !== live)) throw new Error('调试会话已失效')
}
async function install(bytes: string, link?: Link) {
  const epoch = accountEpoch()
  const data = {session: link?.session, bytes}
  const p = await native<Preview>('preview', data)
  check(link, epoch)
  const key = (g: PluginPermissionRequest) => JSON.stringify([g.name, g.scope, g.required])
  const approved = link?.consent
  let selected: ReadonlySet<string> | undefined
  if (!approved || p.permissions.some(g => !approved.has(key(g)))) {
    const active = useDevice.getState().status?.active
    let previous = ''
    if (active) previous = active.id === p.id ? '将沿用此本地插件的数据和登录状态。' : '将移除之前的本地包和私有设置。'
    selected = await confirm('安装本地插件？', p.id + ' · ' + p.version, previous + '此包未经市场审核，确认来源和权限后再安装。仅影响本机，真实账号操作仍会生效。', '确认安装', p.permissions)
    if (!selected) throw new Error('已取消安装')
  }
  check(link, epoch)
  const grants = p.permissions.filter(g => (selected ? selected.has(g.name) : approved?.get(key(g)))).map(({name, scope}) => ({name, scope}))
  const status = await native<Status>('install', {...data, sha256: p.sha256, grants})
  if (link) link.consent = new Map(p.permissions.map(g => [key(g), grants.some(x => x.name === g.name)]))
  set({status})
  await refresh()
  return status.active
}
export async function importDevice(file: File) {
  if (file.size > 16 * 1024 * 1024 || !file.size) throw new Error('请选择不超过 16 MB 的插件包')
  const bytes = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result !== 'string') return reject(new Error('无法读取插件包'))
      resolve(reader.result.split(',')[1])
    }
    reader.onabort = () => reject(new Error('已取消读取'))
    reader.onerror = () => reject(new Error('无法读取插件包'))
    reader.readAsDataURL(file)
  })
  await install(bytes)
}
async function run(link: Link, cmd: Command) {
  const epoch = accountEpoch()
  const {session} = link
  const {active} = await readDevice()
  check(link, epoch)
  if (cmd.op === 'status') return {id: link.id, installed: active?.id === link.id ? active : null, platform: usePluginStore.getState().snapshot?.platform}
  if (cmd.op === 'install' && typeof cmd.bytes === 'string') return install(cmd.bytes, link)
  if (!active || active.id !== link.id) throw new Error('请先导入本地包')
  switch (cmd.op) {
    case 'storage':
      return native('storage', {session})
    case 'rollback': {
      const {bytes} = await native<{bytes: string}>('rollback', {session})
      check(link, epoch)
      return install(bytes, link)
    }
    case 'reload':
      await native('reload', {session})
      await refresh()
      return active
    case 'inspect':
    case 'open':
    case 'action': {
      const {invokeExtension} = await import('../plugins/host')
      const row = usePluginStore.getState().snapshot?.installed.find(item => item.package.id === active.alias)
      const manifest = row?.manifest
      if (!manifest) throw new Error('插件不可用')
      if (cmd.op === 'inspect') return {active, manifest, enabled: row.enabled, grants: row.grants}
      if (!cmd.id || !manifest.contributes?.commands?.some(c => c.id === cmd.id)) throw new Error('请指定目标插件已声明的命令 ID')
      check(link, epoch)
      const context = createCallContext({signal: link.abort.signal, requestId: cmd.request})
      return invokeExtension(active.alias, 'command', {id: cmd.id, args: null, context: {trigger: 'menu', userInitiated: false, deviceOpen: cmd.op === 'open'}}, undefined, context)
    }
    default:
      throw new Error('unsupported_command')
  }
}
async function pump(link: Link) {
  let reply: unknown = null
  try {
    while (live === link) {
      const cmd = await native<Command>('exchange', {session: link.session, reply})
      reply = null
      if (live !== link || typeof cmd.request !== 'string') continue
      const request = cmd.request
      try {
        reply = {request, ok: true, value: await run(link, cmd)}
      } catch (error) {
        reply = {request, ok: false, error: message(error)}
      }
    }
  } catch (e) {
    if (live === link) {
      set({error: message(e)})
      await disconnect()
    }
  }
}
export async function connectDevice(code: string) {
  const epoch = accountEpoch()
  const candidate: Link = {...(await native<Link>('pair', {code: code.trim()})), abort: new AbortController()}
  try {
    check(undefined, epoch)
    if (!(await confirm('允许这台电脑调试？', candidate.computer + ' · ' + candidate.id, '电脑可以更新并操作此插件，查看异常、日志、请求和响应、私有存储等真实账号数据。常见凭据会遮盖，内容仍可能包含隐私。仅连接信任的电脑。', '允许本次连接'))) return
    check(undefined, epoch)
    await native('approve', {session: candidate.session})
    check(undefined, epoch)
    live = candidate
    set({connected: candidate.computer + ' · ' + candidate.id})
    void pump(candidate)
  } finally {
    if (live !== candidate) await native('disconnect', {session: candidate.session}).catch(() => undefined)
  }
}
if (typeof window !== 'undefined') {
  const reset = () => {
    if (live || prompt) void disconnect()
  }
  window.addEventListener('bilimusic-account-changing', reset)
  window.addEventListener('bilimusic-plugin-safe-mode-changed', reset)
  window.addEventListener('pagehide', reset)
}
