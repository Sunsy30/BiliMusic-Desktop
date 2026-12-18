import assert from 'node:assert/strict'
import {test} from 'node:test'
import {capabilityIssues, cspIssues, publicIpv4Issues, sourceIssues, unsafeIssues, workflowIssues} from '../scripts/security-audit.mjs'

const CSP = "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; connect-src 'self' ipc: http://ipc.localhost"

test('the shipped CSP shape passes', () => {
  assert.deepEqual(cspIssues(CSP), [])
})

test('a CSP may not enable eval or widen script/default sources', () => {
  assert.match(cspIssues("default-src 'self'; script-src 'self' 'unsafe-eval'").join('\n'), /unsafe-eval/)
  assert.match(cspIssues('default-src *').join('\n'), /default-src allows every origin/)
  assert.match(cspIssues("default-src 'self'; script-src https:").join('\n'), /script-src allows https:/)
  assert.match(cspIssues('').join('\n'), /missing/)
})

test('capabilities are limited to reviewed permission namespaces', () => {
  const capability = {
    identifier: 'main-window',
    description: 'main window',
    windows: ['main'],
    permissions: ['core:default', 'dialog:allow-open', 'notification:default', 'android-player:default']
  }
  assert.deepEqual(capabilityIssues(capability), [])
  assert.match(capabilityIssues({...capability, remote: {urls: ['https://example.com']}}).join('\n'), /remote content/)
  assert.match(capabilityIssues({...capability, permissions: ['*']}).join('\n'), /wildcard/)
  assert.match(capabilityIssues({...capability, permissions: ['shell:allow-execute']}).join('\n'), /unreviewed namespace/)
  assert.match(capabilityIssues({...capability, windows: []}).join('\n'), /windows is empty/)
})

test('renderer injection sinks and plain-HTTP origins are reported', () => {
  const svg = "document.createElementNS('http://www.w3.org/2000/svg', 'svg')"
  assert.deepEqual(sourceIssues('src/a.ts', svg), [])
  assert.deepEqual(sourceIssues('src/a.ts', svg + '; fetch("http://www.w3.org/2000/svg")'), ['src/a.ts:1: plain-HTTP origin www.w3.org'])
  assert.equal(sourceIssues('src/a.ts', svg.replace('/svg', '/svg/extra')).length, 1)
  assert.deepEqual(sourceIssues('src/clean.tsx', 'const view = <div>{title}</div>'), [])
  assert.match(sourceIssues('src/a.tsx', 'return <div dangerouslySetInnerHTML={{__html: html}} />').join('\n'), /dangerouslySetInnerHTML/)
  assert.match(sourceIssues('src/a.ts', 'element.innerHTML = value').join('\n'), /HTML string assignment/)
  assert.match(sourceIssues('src/a.ts', 'eval(input)').join('\n'), /eval/)
  assert.deepEqual(sourceIssues('src/a.ts', 'fetch("http://api.example.com")'), ['src/a.ts:1: plain-HTTP origin api.example.com'])
  assert.deepEqual(sourceIssues('src/a.ts', 'fetch("http://127.0.0.1:1420")'), [])
  // Prose about a sink is not a sink.
  assert.deepEqual(sourceIssues('src/a.ts', '// never use innerHTML = value'), [])
  assert.deepEqual(sourceIssues('src/a.ts', '/** innerHTML = value is unsafe */'), [])
})

test('workflows must declare least-privilege permissions', () => {
  assert.deepEqual(workflowIssues('ok.yml', 'name: ok\npermissions:\n  contents: read\non: push\n'), [])
  assert.match(workflowIssues('no.yml', 'name: no\non: push\n').join('\n'), /no top-level permissions/)
  assert.match(workflowIssues('target.yml', 'on:\n  pull_request_target:\npermissions:\n  contents: read\n').join('\n'), /pull_request_target/)
  assert.match(workflowIssues('all.yml', 'permissions: write-all\n').join('\n'), /write-all/)
})

test('unsafe files must stay allowlisted and the allowlist must stay current', () => {
  const allowlist = {'ffi.rs': 'Win32 calls'}
  assert.deepEqual(unsafeIssues(['ffi.rs'], allowlist), [])
  assert.match(unsafeIssues(['ffi.rs', 'new.rs'], allowlist).join('\n'), /new\.rs: uses unsafe/)
  assert.match(unsafeIssues([], allowlist).join('\n'), /stale/)
})

test('public IPv4 audit rejects bare addresses and SSH hosts without echoing the address', () => {
  const address = [8, 8, 4, 4].join('.')
  for (const line of [`host: ${address}`, `ssh root@${address}`, `https://${address}:443/`, `server ${address}.`]) {
    const findings = publicIpv4Issues('deploy.md', line)
    assert.equal(findings.length, 1)
    assert.match(findings[0], /^deploy\.md:1: hardcoded public IPv4/)
    assert.equal(findings[0].includes(address), false)
  }
  assert.deepEqual(publicIpv4Issues('test.md', '127.0.0.1 0.0.0.0 10.1.2.3 172.16.2.3 192.168.1.2 192.0.2.10 198.51.100.5 203.0.113.7'), [])
  assert.deepEqual(publicIpv4Issues('test.md', 'Chrome/123.0.1.0, ArkWeb 7.0.0.105, version="6.0.0.0", v2.1.4.5, 1.2.3.4.5'), [])
})

test('public IPv4 audit accepts compact validated SVG geometry and still scans malformed theme resources', () => {
  const address = [8, 8, 4, 4].join('.')
  const path = 'plugins/desktop/example.icons/themes/example.json'
  const document = {format: 'vector-v1', icons: {play: [{d: `M${address} 9Z`, fill: '#777'}]}}
  assert.equal(publicIpv4Issues('geometry.json', JSON.stringify(document)).length, 1)
  assert.deepEqual(publicIpv4Issues(path, JSON.stringify(document)), [])

  document.icons.play[0].fill = `url(https://${address}/paint)`
  assert.equal(publicIpv4Issues(path, JSON.stringify(document)).length, 1)
  assert.equal(publicIpv4Issues('plugins/desktop/example.icons/manifest.json', JSON.stringify({host: address})).length, 1)
})
