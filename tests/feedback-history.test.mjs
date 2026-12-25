import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'

const {outputFiles} = await build({
  entryPoints: ['src/features/settings/FeedbackHistory.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external',
  plugins: [
    {
      name: 'feedback-history-loaded-state',
      setup(builder) {
        builder.onResolve({filter: /^react$/}, ({importer}) => {
          // esbuild reports Windows importers with backslashes.
          if (/[\\/]FeedbackHistory\.tsx$/.test(importer)) return {path: 'react-hooks', namespace: 'fixture'}
          return {path: 'react', external: true}
        })
        builder.onResolve({filter: /^(\.\/FeedbackFollowUpComposer|\.\.\/\.\.\/services\/(accountScope|feedback|userErrors))$/}, ({path}) => ({path, namespace: 'fixture'}))
        builder.onLoad({filter: /.*/, namespace: 'fixture'}, ({path}) => ({
          contents: {
            'react-hooks': `export * from 'react'; export const useState = initial => globalThis.feedbackHistoryState(initial)`,
            './FeedbackFollowUpComposer': 'export const FeedbackFollowUpComposer = () => null',
            '../../services/accountScope': 'export const accountEpoch = () => 0',
            '../../services/feedback': 'export const syncFeedbackDevices = null, readTrackedFeedback = null, readTrackedFeedbackStatus = null, confirmTrackedFeedback = null, submitTrackedFeedbackFollowUp = null',
            '../../services/userErrors': 'export const commandErrorMessage = String'
          }[path]
        }))
      }
    }
  ]
})
const compiled = {exports: {}}
new Function('require', 'module', 'exports', outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports)

const item = {localId: 'tracked', title: '反馈标题', createdAt: '2026-11-28T00:00:00Z'}
const status = {status: 'new', replies: [{id: 'reply', body: '开发者的回复', createdAt: item.createdAt}]}
function render(description, detail) {
  const resolvedState = [[{...item, description}], {[item.localId]: detail}]
  globalThis.feedbackHistoryState = initial => [resolvedState.length ? resolvedState.shift() : initial]
  try {
    return renderToStaticMarkup(createElement(compiled.exports.FeedbackHistory, {accountSession: 'test', initiallyExpanded: item.localId}))
  } finally {
    delete globalThis.feedbackHistoryState
  }
}

test('feedback history renders selectable original text even when the status request fails', () => {
  const html = render('首行 <标签>\n\n末行', {error: '暂时无法刷新进度'})
  assert.match(html, /<h3>原始描述<\/h3><p data-native-text-selection="true">首行 &lt;标签&gt;\n\n末行<\/p>/u)
  assert.match(html, /暂时无法刷新进度/u)

  const css = readFileSync(new URL('../src/features/settings/feedback-settings.css', import.meta.url), 'utf8')
  const bodyRules = css.slice(css.indexOf('.feedback-history-description p {')).split('}', 1)[0]
  for (const declaration of ['white-space: pre-wrap', 'overflow-wrap: anywhere', '-webkit-user-select: text', 'user-select: text']) assert.ok(bodyRules.includes(declaration))
})

test('feedback history can read an older record from the server and omits a missing description', () => {
  const remote = render(undefined, {status: {...status, description: '服务端原始描述'}})
  assert.match(remote, /原始描述<\/h3><p data-native-text-selection="true">服务端原始描述<\/p>/u)
  assert.match(remote, /开发者的回复/u)
  const local = render('本机原始描述', {status: {...status, description: '远端内容'}})
  assert.match(local, /本机原始描述/u)
  assert.doesNotMatch(local, /远端内容/u)
  assert.doesNotMatch(render(undefined, {status}), /feedback-history-description/u)
})
