import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {transform} from 'esbuild'

const require = createRequire(import.meta.url)
const loaders = Object.fromEntries(
  await Promise.all(
    ['context', 'workspace', 'io'].map(async name => {
      const source = await readFile(new URL(`../src/features/plugins/${name}.ts`, import.meta.url), 'utf8')
      const {code} = await transform(source, {loader: 'ts', format: 'cjs'})
      return [name, new Function('module', 'require', code)]
    })
  )
)

function fixture(allowed = ['netease']) {
  const commands = []
  const stubs = {
    '@tauri-apps/api/core': {
      invoke: async (command, args) => {
        commands.push(command === 'extension_user_wait' ? `${command}:${args.waiting}` : command)
      }
    },
    '@tauri-apps/plugin-dialog': {ask: () => assert.fail('used a native permission dialog')},
    '../../services/accountScope': {accountEpoch: () => 1},
    '../../shared/randomUuid': {requireRandomUuid: randomUUID},
    '../../services/recommendations': {webLoginNetease: () => assert.fail('opened the web login without consent')},
    './tasks': {createTaskScheduler: () => ({})}
  }
  for (const name of ['context', 'workspace', 'io']) {
    const module = {exports: {}}
    loaders[name](module, dependency => stubs[dependency] ?? (dependency.startsWith('.') ? {} : require(dependency)))
    stubs[`./${name}`] = module.exports
  }
  const session = new stubs['./context'].PluginSession('session', {id: 'fixture.login'}, [{name: 'accounts.connect', scope: {providers: allowed}}])
  const controller = new AbortController()
  const connect = (userInitiated = true) =>
    stubs['./io'].ioHandlers['accounts.connect'](session, {
      args: ['netease'],
      request: 'login',
      context: {userInitiated},
      signal: controller.signal
    })
  const prompt = () => stubs['./workspace'].useExtensionTools.getState().prompt
  return {commands, connect, controller, prompt}
}

test('connecting NetEase waits for the host login dialog and publishes only a connection reference', async () => {
  const {commands, connect, prompt} = fixture()
  const request = connect()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(commands, ['extension_focus_main', 'extension_user_wait:true'])
  assert.equal(prompt().kind, 'netease-login')
  prompt().finish({id: 'user-id', name: '测试账号', credentialToken: 'private-credential'})
  const connection = await request
  assert.deepEqual(connection, {ref: connection.ref, label: '测试账号', provider: 'netease', state: 'connected'})
  assert.ok(connection.ref)
  assert.equal(prompt(), undefined)
  assert.deepEqual(commands, ['extension_focus_main', 'extension_user_wait:true', 'extension_user_wait:false'])
})

test('cancelling a NetEase login clears the in-app dialog', async () => {
  const {commands, connect, controller, prompt} = fixture()
  const request = connect()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(prompt().kind, 'netease-login')
  controller.abort()
  await assert.rejects(request, {code: 'cancelled'})
  assert.equal(prompt(), undefined)
  assert.deepEqual(commands, ['extension_focus_main', 'extension_user_wait:true', 'extension_user_wait:false'])
})

test('out-of-scope and programmatic account requests cannot display the login dialog', async () => {
  const foreign = fixture(['bilibili'])
  const background = fixture()
  await assert.rejects(foreign.connect(), {code: 'permission_denied'})
  await assert.rejects(background.connect(false), {code: 'permission_denied'})
  assert.deepEqual([...foreign.commands, ...background.commands], [])
})
