import test from 'node:test'
import assert from 'node:assert/strict'
import {buildPlayerFixture} from './fixtures/extension-player.mjs'
import {validateArgs} from '../packages/plugin-sdk/contract.mjs'

const {materialize, materializeWithGrants, musicHandlers, PluginSession} = await buildPlayerFixture()
const track = {id: 'bilibili:BV1234567890:101', title: '晴天', artist: '周杰伦', durationSeconds: 269, source: {provider: 'bilibili', bvid: 'BV1234567890', cid: 101, page: 1}}

test('existing track references resolve without search or scoring import', async () => {
  let searches = 0
  globalThis.extensionPlayerFixture = {
    findImportCandidates: async () => {
      searches++
      return []
    }
  }
  const signal = new AbortController().signal
  const session = new PluginSession('instance', {id: 'demo.music'}, [])
  const events = []
  await assert.rejects(materialize(session, {kind: 'track', track: 'missing'}, signal), {code: 'stale_context'})
  // The session's stored track handle is read directly, never searched.
  const stored = session.handle('track', track, track.id)
  assert.equal(await materialize(session, {kind: 'track', track: stored}, signal), track)
  assert.equal(await materializeWithGrants([], signal, {kind: 'track', track: stored}, signal, ref => (ref === stored ? track : undefined)), track)
  assert.equal(searches, 0)
  assert.deepEqual(events, [])
})

test('manual video selection returns the bound candidate with zero search', async () => {
  let searches = 0
  globalThis.extensionPlayerFixture = {
    invoke: async () => null,
    findImportCandidates: async () => {
      searches++
      return []
    }
  }
  const session = new PluginSession('instance', {id: 'demo.music'}, [{name: 'catalog.search', scope: {providers: ['bilibili'], kinds: ['video']}}])
  const stored = session.handle('track', track, track.id)
  const result = await musicHandlers['catalog.matchExternal'](session, {
    args: [{title: '晴天', artists: ['周杰伦'], durationMs: 269000}, {candidate: stored}],
    context: {userInitiated: true},
    signal: new AbortController().signal
  })
  assert.equal(result.decision, 'matched')
  assert.equal(result.chosen, stored)
  assert.equal(searches, 0)
  // Argument validation still uses the shared contract source.
  assert.throws(() => validateArgs('extensions.call', [{provider: 'Bad', contract: 'r25.echo', version: 1, method: 'echo', input: {}}]), /provider|扩展|invalid|参数/i)
})
