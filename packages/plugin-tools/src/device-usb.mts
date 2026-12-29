// A USB bridge only carries the existing encrypted device protocol. Never
// substitute a network target if a tool, device or USB authorization is missing.
import {execFileSync, spawn} from 'node:child_process'
import {randomInt} from 'node:crypto'
import {existsSync} from 'node:fs'
import {connect, createServer, type AddressInfo, type Socket} from 'node:net'
import {homedir} from 'node:os'
import {delimiter, isAbsolute, join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

const local = '127.0.0.1'
type Tunnel = {port: number; close: () => void}
type Tool = (...args: string[]) => string
function executable(name: string) {
  if (name === 'adb') {
    const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? join(homedir(), 'Library', 'Android', 'sdk')
    const path = join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
    if (existsSync(path)) return path
  }
  if (name === 'hdc' && process.platform === 'darwin') {
    const path = '/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc'
    if (existsSync(path)) return path
  }
  const file = process.platform === 'win32' ? name + '.exe' : name
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (isAbsolute(dir) && existsSync(join(dir, file))) return join(dir, file)
  }
  throw new Error('未找到 ' + name + '，请安装并加入 PATH')
}
function tool(name: string): Tool {
  const path = executable(name)
  return (...args) => {
    try {
      return execFileSync(path, args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000, windowsHide: true}).trim()
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('未找到 ' + name + '，请安装并加入 PATH')
      throw new Error(name + ' 连接失败，请检查数据线、设备授权和设备选择')
    }
  }
}
export function selectUsbTarget(lines: string, serial?: string) {
  const ids = lines
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
  if (serial && ids.includes(serial)) return serial
  if (serial || !ids.length) throw new Error('未找到已授权的 USB 设备，请确认数据线、设备信任和调试设置')
  if (ids.length !== 1) throw new Error('检测到多台设备，请使用 --serial 指定目标')
  return ids[0]
}
export function androidTunnel(adb: Tool, remote: number, serial?: string): Tunnel {
  // -d selects USB even when wireless ADB is active. Allow explicitly
  // named local emulators for development and automation.
  const id = serial ?? adb('-d', 'get-serialno')
  if (!id || id === 'unknown') throw new Error('请连接一台已授权 USB 调试的安卓设备')
  if (serial) {
    const usb = adb('devices', '-l')
      .split(/\r?\n/)
      .filter(s => /^\S+\s+device\s/.test(s) && (/\busb:/.test(s) || /^emulator-\d+\s/.test(s)))
      .map(s => s.split(/\s/)[0])
    selectUsbTarget(usb.join('\n'), serial)
  }
  const forward = (...args: string[]) => adb('-s', id, 'forward', ...args)
  const port = Number(forward('--no-rebind', 'tcp:0', 'tcp:' + remote))
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('ADB 建立端口转发失败，请更新 Platform Tools')
  return {
    port,
    close() {
      const expected = [id, 'tcp:' + port, 'tcp:' + remote].join(' ')
      if (
        forward('--list')
          .split(/\r?\n/)
          .some(s => s.trim().replace(/\s+/g, ' ') === expected)
      )
        forward('--remove', 'tcp:' + port)
    }
  }
}
export function harmonyTunnel(hdc: Tool, ports: {local: number; remote: number}, serial?: string): Tunnel {
  const devices = hdc('list', 'targets', '-v')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(s => /^\S+\s+USB\s+Connected\b/i.test(s))
    .map(s => s.split(/\s/)[0])
  const id = selectUsbTarget(devices.join('\n'), serial)
  const nodes = ['tcp:' + ports.local, 'tcp:' + ports.remote]
  const forward = (...args: string[]) => hdc('-t', id, 'fport', ...args)
  if (!/result:\s*OK/i.test(forward(...nodes))) throw new Error('HDC 端口转发失败')
  return {
    port: ports.local,
    close() {
      forward('rm', ...nodes)
    }
  }
}
async function unusedPort() {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, local, resolve))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}
export function iosArgs(id: string, port: number, remote: number) {
  return ['-l', '-u', id, '-s', local, port + ':' + remote]
}
async function iosTunnel(remote: number, onExit: () => void, serial?: string): Promise<Tunnel> {
  const id = selectUsbTarget(tool('idevice_id')('-l'), serial)
  const port = await unusedPort()
  const child = spawn(executable('iproxy'), iosArgs(id, port, remote), {stdio: 'ignore', windowsHide: true})
  await new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(new Error('无法启动 iproxy，请安装 libusbmuxd 并检查 PATH')))
    child.once('spawn', resolve)
  })
  let closing = false
  child.once('exit', () => {
    if (!closing) onExit()
  })
  return {
    port,
    close() {
      closing = true
      child.kill()
    }
  }
}
export async function openUsb(options: {usb?: string; serial?: string}, onExit: () => void) {
  const remote = randomInt(49152, 65536)
  let tunnel: Tunnel
  switch (options.usb) {
    case 'android':
      tunnel = androidTunnel(tool('adb'), remote, options.serial)
      break
    case 'ios':
      tunnel = await iosTunnel(remote, onExit, options.serial)
      break
    case 'harmony':
      tunnel = harmonyTunnel(tool('hdc'), {local: await unusedPort(), remote}, options.serial)
      break
    default:
      throw new Error('请指定 --usb android、--usb ios 或 --usb harmony')
  }
  let stopped = false
  let socket: Socket | undefined
  return {
    address: 'usb:' + remote,
    async run(accept: (socket: Socket) => Promise<void>) {
      // The phone opens its loopback listener only after the user submits
      // the code. Some USB tools accept early then immediately close.
      while (!stopped) {
        socket = connect(tunnel.port, local)
        await accept(socket)
        if (!stopped) await sleep(500)
      }
    },
    close() {
      if (stopped) return
      stopped = true
      socket?.destroy()
      try {
        tunnel.close()
      } catch {
        console.error('USB 转发清理失败，请检查端口 ' + tunnel.port)
      }
    }
  }
}
