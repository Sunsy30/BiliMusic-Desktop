import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'vitest'
import {Linter} from 'eslint'
import tseslint from 'typescript-eslint'
import publicJsdoc from '../scripts/eslint-plugin-public-jsdoc.mjs'
import {componentDocs} from '../scripts/plugins/contracts.mjs'

const linter = new Linter()
const componentRules = {'public-jsdoc/require-component-jsdoc': 'error'} as const
const legacyRules = {'public-jsdoc/require-public-jsdoc': 'error'} as const

function verify(code: string, rules: Record<string, 'off' | 'warn' | 'error'> = componentRules) {
  return linter.verify(
    code,
    [
      {
        files: ['**/*.mts'],
        languageOptions: {parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module'},
        plugins: {'public-jsdoc': publicJsdoc},
        rules
      }
    ],
    {filename: 'sample.mts'}
  )
}

const messageIds = (messages: import('eslint').Linter.LintMessage[]) => messages.map(message => message.messageId)

test('require-component-jsdoc reports missing public exports including re-exports', () => {
  const messages = verify(`
export const Button = hostComponent('Button')
export const components = {}
export type View<T> = T
export type {Models} from './registry.mjs'
export function element() { return null }
`)
  assert.equal(messages.length, 5)
  assert.ok(messages.every(message => message.ruleId === 'public-jsdoc/require-component-jsdoc'))
  assert.ok(messages.every(message => message.messageId === 'missing'))
  assert.ok(messages.some(message => message.message === 'Public component Button must have a JSDoc comment.'))
  assert.ok(messages.some(message => message.message === 'Public export Models must have a JSDoc comment.'))
})

test('require-component-jsdoc rejects empty, placeholder and name-only summaries', () => {
  assert.deepEqual(messageIds(verify('/** */\nexport const components = {}')), ['empty'])
  assert.deepEqual(messageIds(verify('/** TODO */\nexport const components = {}')), ['weak'])
  assert.deepEqual(messageIds(verify('/** components */\nexport const components = {}')), ['weak'])
})

test('require-component-jsdoc requires a meaningful component summary and @see anchor', () => {
  const missingSee = verify("/**\n * 测试按钮组件。\n */\nexport const Button = hostComponent('Button')")
  assert.deepEqual(messageIds(missingSee), ['see'])
  assert.match(missingSee[0].message, /PROTOCOLS\.md#component-button/)
  assert.deepEqual(messageIds(verify("/**\n * 测试按钮组件。\n *\n * @see docs/plugin-platform/PROTOCOLS.md#component-slider\n */\nexport const Button = hostComponent('Button')")), ['see'])
  assert.deepEqual(verify("/**\n * 测试按钮组件。\n *\n * @see docs/plugin-platform/PROTOCOLS.md#component-button\n */\nexport const Button = hostComponent('Button')"), [])
})

test('require-component-jsdoc requires @param and @returns for public functions', () => {
  const missingParam = verify('/**\n * 创建节点说明。\n *\n * @param first 第一个参数。\n * @returns 创建结果。\n */\nexport function build(first: string, second: string) { return first + second }')
  assert.deepEqual(messageIds(missingParam), ['param'])
  assert.match(missingParam[0].message, /parameter second/)
  const missingReturns = verify('/**\n * 创建节点说明。\n *\n * @param first 第一个参数。\n */\nexport function build(first: string) { return first }')
  assert.deepEqual(messageIds(missingReturns), ['returns'])
  const placeholderParam = verify('/**\n * 创建节点说明。\n *\n * @param first TODO\n * @returns 创建结果。\n */\nexport function build(first: string) { return first }')
  assert.deepEqual(messageIds(placeholderParam), ['tag'])
  const arrowMissingReturns = verify('/**\n * 箭头函数说明。\n *\n * @param input 输入内容说明。\n */\nexport const build = (input: string) => input')
  assert.deepEqual(messageIds(arrowMissingReturns), ['returns'])
  const valid = verify("/**\n * 创建节点说明。\n *\n * @param first 第一个参数。\n * @param rest 其余参数列表。\n * @returns 创建结果。\n */\nexport function build(first: string, ...rest: string[]) { return first + rest.join('') }")
  assert.deepEqual(valid, [])
})

test('require-component-jsdoc allows @internal and checks re-export and type docs', () => {
  assert.deepEqual(verify("/** @internal 内部导出 */\nexport const Internal = hostComponent('Internal')"), [])
  assert.deepEqual(verify('function helper(value: string) { return value }'), [])
  assert.deepEqual(verify("/** 标准组件模型映射说明。 */\nexport type {Models} from './registry.mjs'"), [])
  assert.deepEqual(messageIds(verify("/** Models */\nexport type {Models} from './registry.mjs'")), ['weak'])
  assert.deepEqual(verify('/** 标准页视图函数说明。 */\nexport type View<T> = T'), [])
})

test('require-public-jsdoc keeps its existing behavior and message', () => {
  const missing = verify('export function legacy() {}\n', legacyRules)
  assert.ok(missing.length > 0)
  assert.ok(missing.every(message => message.ruleId === 'public-jsdoc/require-public-jsdoc'))
  assert.ok(missing.some(message => message.message === 'Public export must have a JSDoc comment.'))
  assert.deepEqual(verify('/** 旧版公开函数说明。 */\nexport function legacy() {}\n', legacyRules), [])
})

test('compiled plugin-ui declarations preserve handwritten JSDoc', async () => {
  const preact = await readFile('packages/plugin-ui/preact.d.mts', 'utf8')
  const index = await readFile('packages/plugin-ui/index.d.mts', 'utf8')
  const transfer = await readFile('packages/plugin-ui/transfer.d.mts', 'utf8')
  for (const name of Object.keys(componentDocs)) assert.ok(preact.includes(`@see docs/plugin-platform/PROTOCOLS.md#component-${name.toLowerCase()}`), `${name} @see lost in preact.d.mts`)
  assert.ok(index.includes('@param component'))
  assert.ok(index.includes('@returns'))
  assert.ok(transfer.includes('@returns'))
})

test('the handwritten plugin-ui sources satisfy require-component-jsdoc', async () => {
  for (const file of ['packages/plugin-ui/src/preact.mts', 'packages/plugin-ui/src/index.mts', 'packages/plugin-ui/src/transfer.mts']) {
    const messages = verify(await readFile(file, 'utf8'))
    assert.deepEqual(messages, [], `${file}: ${messages.map(message => message.message).join('; ')}`)
  }
})
