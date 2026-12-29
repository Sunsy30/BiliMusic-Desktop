import {deepEqual, equal, throws, rejects} from 'node:assert/strict'
import test from 'node:test'
import {androidTunnel, harmonyTunnel, iosArgs, selectUsbTarget} from './dist/device-usb.mjs'
import {runDevice} from './dist/device.mjs'

test('USB pairing rejects mixed transport options before starting a server', async () => {
  for (const args of [
    ['--host', '127.0.0.1'],
    ['--port', '8888']
  ]) {
    await rejects(runDevice(['device', 'pair', '--usb', 'ios', ...args], '.'), /USB/)
  }
  await rejects(runDevice(['device', 'pair', '--serial', 'a'], '.'), /--usb/)
})
test('iOS uses one local USB device and loopback only', () => {
  throws(() => selectUsbTarget(''), /USB/)
  throws(() => selectUsbTarget('first\nsecond'), /serial/)
  throws(() => selectUsbTarget('first', 'second'), /USB/)
  const id = selectUsbTarget('first\r\nsecond', 'second')
  deepEqual(iosArgs(id, 52001, 53001), ['-l', '-u', 'second', '-s', '127.0.0.1', '52001:53001'])
})
test('ADB allocates a free port and cleans only its own forward', () => {
  const calls: string[] = []
  let listing = 'dev1 tcp:51123 tcp:55222'
  const adb = (...args: string[]) => {
    const cmd = args.join(' ')
    calls.push(cmd)
    if (cmd === '-d get-serialno') return 'dev1'
    if (cmd.endsWith('--list')) return listing
    return '51123'
  }
  const tunnel = androidTunnel(adb, 55222)
  equal(tunnel.port, 51123)
  tunnel.close()
  deepEqual(calls, ['-d get-serialno', '-s dev1 forward --no-rebind tcp:0 tcp:55222', '-s dev1 forward --list', '-s dev1 forward --remove tcp:51123'])
  listing = 'dev2 tcp:51123 tcp:55222'
  tunnel.close()
  equal(calls.at(-1), '-s dev1 forward --list')
  throws(() => androidTunnel(() => 'wifi:5555 device product:phone', 55222, 'wifi:5555'), /USB/)
})
test('HDC ignores wireless and offline devices and removes the exact mapping', () => {
  const calls: string[] = []
  const hdc = (...args: string[]) => {
    calls.push(args.join(' '))
    return args[0] === 'list' ? 'local USB Connected localhost hdc\nother USB Offline\nwifi TCP Connected' : 'Forwardport result:OK'
  }
  const ports = {local: 50000, remote: 55000}
  harmonyTunnel(hdc, ports).close()
  deepEqual(calls, ['list targets -v', '-t local fport tcp:50000 tcp:55000', '-t local fport rm tcp:50000 tcp:55000'])
  throws(() => harmonyTunnel(hdc, ports, 'wifi'), /USB/)
})
