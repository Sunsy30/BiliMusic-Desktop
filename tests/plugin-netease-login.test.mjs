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

function fixture(allowed = ['netease'], {invoke} = {}) {
  const commands = []
  const stubs = {
    '@tauri-apps/api/core': {
      invoke: async (command, args) => {
        commands.push(command === 'extension_user_wait' ? `${command}:${args.waiting}` : command)
        return invoke?.(command, args)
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
  return {commands, connect, controller, prompt, workspace: stubs['./workspace']}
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

test('a second prompt conflicts while the first prompt is waiting for its wait report', async () => {
  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const {commands, prompt, workspace} = fixture(['netease'], {
    invoke: (command, args) => (command === 'extension_user_wait' && args.waiting ? gate : undefined)
  })
  const session = {check() {}, onStop: () => () => {}, manifest: {id: 'author.prompt'}}
  const first = workspace.requestServiceSecret(session, {request: 'first', context: {userInitiated: true}, signal: new AbortController().signal}, '输入密钥', '详情')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(prompt().title, '输入密钥')
  assert.deepEqual(commands, ['extension_focus_main', 'extension_user_wait:true'])
  const second = workspace.requestServiceSecret(session, {request: 'second', context: {userInitiated: true}, signal: new AbortController().signal}, '另一个密钥', '详情')
  await assert.rejects(second, {code: 'conflict'})
  assert.equal(prompt().title, '输入密钥')
  assert.deepEqual(commands, ['extension_focus_main', 'extension_user_wait:true', 'extension_focus_main'])
  release()
  await new Promise(resolve => setImmediate(resolve))
  prompt().finish('value')
  assert.equal(await first, 'value')
  assert.equal(prompt(), undefined)
  assert.deepEqual(commands, ['extension_focus_main', 'extension_user_wait:true', 'extension_focus_main', 'extension_user_wait:false'])
})

test('a prompt whose wait report fails clears its dialog and listeners', async () => {
  const {commands, prompt, workspace} = fixture(['netease'], {
    invoke: (command, args) => {
      if (command === 'extension_user_wait' && args.waiting) throw Object.assign(new Error('插件请求超时'), {code: 'timeout'})
    }
  })
  let unsubscribed = 0
  const session = {
    check() {},
    onStop: () => () => {
      unsubscribed += 1
    },
    manifest: {id: 'author.prompt'}
  }
  const controller = new AbortController()
  await assert.rejects(workspace.requestServiceSecret(session, {request: 'failed', context: {userInitiated: true}, signal: controller.signal}, '输入密钥', '详情'), {code: 'timeout'})
  assert.equal(prompt(), undefined)
  assert.equal(unsubscribed, 1)
  controller.abort()
  assert.equal(prompt(), undefined)
  assert.deepEqual(commands, ['extension_focus_main', 'extension_user_wait:true'])
})
