import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import test from 'node:test'
import {runSwiftFixture} from './helpers/swift.mjs'

test('Swift playback fixtures use the selected developer directory and macOS SDK', t => {
  const selected = '/Custom Toolchains/Xcode.app/Contents/Developer'
  const previous = process.env.DEVELOPER_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.DEVELOPER_DIR
    else process.env.DEVELOPER_DIR = previous
  })
  process.env.DEVELOPER_DIR = selected
  const exec = t.mock.method(childProcess, 'execFileSync', () => 'cases passed')
  assert.equal(runSwiftFixture('fixture', ['Policy.swift']), 'cases passed')

  const [command, args, options] = exec.mock.calls[0].arguments
  assert.equal(command, '/usr/bin/xcrun')
  assert.deepEqual(args.slice(0, 3), ['--sdk', 'macosx', 'swiftc'])
  assert.equal((options.env ?? process.env).DEVELOPER_DIR, selected)
})
