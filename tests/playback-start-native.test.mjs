import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile, mkdtemp, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {runSwiftFixture} from './helpers/swift.mjs'

const rows = JSON.parse(await readFile('tests/fixtures/playback-start.json', 'utf8'))
const policy = row => ({enabled: row.threshold !== null, thresholdSeconds: row.threshold ?? 0, collection: !!row.collection, durationSeconds: row.listed ?? 0, introSeconds: row.intro ?? 0})
const introRows = [
  {name: 'short video keeps intro floor when resume threshold rejects checkpoint', threshold: 600, duration: 180, position: 42, intro: 42, expected: 42},
  {name: 'disabled resume keeps intro floor', threshold: null, duration: 180, position: 42, intro: 42, expected: 42},
  {name: 'rejected checkpoint falls back to intro floor', threshold: 600, duration: 180, position: 85, intro: 42, expected: 42},
  {name: 'accepted checkpoint longer than intro wins', threshold: 600, duration: 1800, position: 85, intro: 42, expected: 85},
  {name: 'resume-all keeps intro floor without a checkpoint', threshold: 0, duration: 180, position: 0, intro: 42, expected: 42},
  {name: 'intro floor beyond actual duration is ignored', threshold: 600, duration: 30, position: 10, intro: 42, expected: 0}
]

test('Harmony native start policy executes the shared duration and checkpoint cases', async () => {
  const output = await build({entryPoints: ['native/ohos-player/ohos/ResumePolicy.ets'], loader: {'.ets': 'ts'}, bundle: true, write: false, platform: 'node', format: 'cjs'})
  const m = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), m, m.exports)
  for (const row of rows) assert.equal(m.exports.playbackStartPosition(row.position, row.duration, row.explicit ? undefined : policy(row)), row.expected, row.name)
  for (const row of introRows) assert.equal(m.exports.playbackStartPosition(row.position, row.duration, policy(row)), row.expected, row.name)
  assert.equal(m.exports.playbackStartPosition(NaN, 120), 0)
  assert.throws(() => m.exports.playbackStartPosition(85, 0, {enabled: true, thresholdSeconds: 600, collection: false, durationSeconds: 0}), /无法读取视频总时长/)
  // Trim bounds parity with playback_core::bounds (MIN_PLAYABLE_SPAN_MS = 5000).
  assert.deepEqual(m.exports.resolvePlaybackBounds({startMs: 10_000, endMs: 165_000}, 180_000), {startMs: 10_000, endMs: 165_000})
  assert.equal(m.exports.resolvePlaybackBounds({startMs: 2_000, endMs: 4_000}, 5_000), undefined)
  assert.deepEqual(m.exports.resolvePlaybackBounds({startMs: 8_000, endMs: 10_000}, 12_000), {startMs: 7_000})
  assert.deepEqual(m.exports.resolvePlaybackBounds({startMs: 5_000, outroMs: 15_000}, 120_000), {startMs: 5_000, endMs: 105_000})
  assert.equal(m.exports.shouldAdvanceAtEffectiveEnd(164_999, 180_000, {startMs: 10_000, endMs: 165_000}), false)
  assert.equal(m.exports.shouldAdvanceAtEffectiveEnd(165_000, 180_000, {startMs: 10_000, endMs: 165_000}), true)
  assert.equal(m.exports.playbackStartPosition(169.5, 180, {enabled: true, thresholdSeconds: 0, collection: false, durationSeconds: 180, introSeconds: 5, endSeconds: 170}), 5)
})

test('iOS native start policy compiles and executes the same shared cases', {skip: process.platform !== 'darwin'}, async () => {
  const folder = await mkdtemp(join(tmpdir(), 'bilimusic-playback-start-'))
  try {
    const decoded = row => `try! JSONDecoder().decode(AutomaticResumePolicy.self, from: Data(#"${JSON.stringify(policy(row))}"#.utf8))`
    const cases = [...rows, ...introRows].map(row => `precondition(try! playbackStartPosition(${row.position},duration:${row.duration},policy:${row.explicit ? 'nil' : decoded(row)}) == ${row.expected}, ${JSON.stringify(row.name)})`).join('\n')
    await writeFile(
      join(folder, 'main.swift'),
      'import Foundation\n' +
        cases +
        '\nprecondition(try! playbackStartPosition(.nan,duration:120,policy:nil)==0)\ndo { _ = try playbackStartPosition(85,duration:0,policy:AutomaticResumePolicy(enabled:true,thresholdSeconds:600,collection:false,durationSeconds:0)); preconditionFailure("missing duration must preserve checkpoint") } catch ResumePositionError.missingDuration {}\n' +
        'precondition(resolvePlaybackBounds(startMs: 10000, endMs: 165000, outroMs: nil, introSeconds: nil, endSeconds: nil, duration: 180) == ResolvedPlaybackBounds(startSeconds: 10, endSeconds: 165))\n' +
        'precondition(resolvePlaybackBounds(startMs: 2000, endMs: 4000, outroMs: nil, introSeconds: nil, endSeconds: nil, duration: 5) == nil)\n' +
        'precondition(resolvePlaybackBounds(startMs: 8000, endMs: 10000, outroMs: nil, introSeconds: nil, endSeconds: nil, duration: 12) == ResolvedPlaybackBounds(startSeconds: 7, endSeconds: nil))\n' +
        'precondition(resolvePlaybackBounds(startMs: 5000, endMs: nil, outroMs: 15000, introSeconds: nil, endSeconds: nil, duration: 120) == ResolvedPlaybackBounds(startSeconds: 5, endSeconds: 105))\n' +
        'precondition(try! playbackStartPosition(169.5, duration: 180, policy: AutomaticResumePolicy(enabled: true, thresholdSeconds: 0, collection: false, durationSeconds: 180, introSeconds: 5, endSeconds: 170)) == 5)\n' +
        'print("native resume cases passed")\n'
    )
    const output = runSwiftFixture(folder, ['native/ios-player/ios/Sources/ResumePolicy.swift'])
    assert.match(output, /native resume cases passed/)
  } finally {
    await rm(folder, {recursive: true, force: true})
  }
})

test('macOS desktop output policy safely handles missing duration without failing', {skip: process.platform !== 'darwin'}, async () => {
  const folder = await mkdtemp(join(tmpdir(), 'bilimusic-desktop-output-'))
  try {
    await writeFile(join(folder, 'main.swift'), await readFile('tests/native/desktop-output/main.swift', 'utf8'))
    const output = runSwiftFixture(folder, ['src-tauri/macos/Policy.swift', 'native/ios-player/ios/Sources/ShuffleDeck.swift', 'native/ios-player/ios/Sources/QueueOrder.swift', 'native/ios-player/ios/Sources/ResumePolicy.swift'])
    assert.match(output, /desktop output policy cases passed/)
  } finally {
    await rm(folder, {recursive: true, force: true})
  }
})
