import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile, mkdtemp, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {execFileSync} from 'node:child_process'
import {build} from 'esbuild'
const fixture = JSON.parse(await readFile(new URL('./fixtures/native-playback.json', import.meta.url), 'utf8'))
const built = await build({entryPoints: ['src/features/player/contracts.ts'], write: false, bundle: true, format: 'cjs'})
const m = {exports: {}}
new Function('module', 'exports', built.outputFiles[0].text)(m, m.exports)
test('shared snapshot preserves zero plays, part metadata and separate driver/session/source identities', () => {
  assert.deepEqual(m.exports.normalizeNativeSnapshot(fixture), fixture)
  const legacy = m.exports.normalizeNativeSnapshot({id: 'a', revision: 3})
  assert.equal(legacy.sourceRevision, 3)
  assert.equal(legacy.capabilities.autonomousQueue, false)
})
test('iOS Codable roundtrip preserves the same shared track fixture', {skip: process.platform !== 'darwin' && 'Swift compiler runs in macOS native checks'}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-contract-'))
  try {
    await writeFile(
      join(dir, 'main.swift'),
      `import Foundation
let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let value = try JSONSerialization.jsonObject(with:data) as! [String:Any]
let track = try JSONDecoder().decode(QueueTrack.self, from: JSONSerialization.data(withJSONObject:value["track"]!))
let commands = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2]))) as! [String:Any]
let order = commands["order"] as! [String]
let media = commands["media"] as! [String]
let entries = try order.enumerated().map { index, key -> QueueTrack in
    var item = value["track"] as! [String:Any]
    item["id"] = media[index]
    item["queueEntryId"] = key
    return try JSONDecoder().decode(QueueTrack.self, from: JSONSerialization.data(withJSONObject:item))
}
var current = entries[0].queueKey
for key in commands["next"] as! [String] {
    let next = orderedQueueTarget(order, entries.map { $0.queueKey }, current, 1, false)
    precondition(next == key)
    current = key
}
precondition(orderedQueueTarget(order, entries.map { $0.queueKey }, current, 1, false) == nil)
for key in commands["reverse"] as! [String] {
    precondition(orderedQueueTarget(order, entries.map { $0.queueKey }, current, -1, false) == key)
    current = key
}
var state = PlayerSnapshot()
state.engineInstanceId = value["engineInstanceId"] as! String
state.sessionId = value["sessionId"] as! String
state.sourceRevision = Int64(value["sourceRevision"] as! Int)
state.sequence = Int64(value["sequence"] as! Int)
state.track = track
state.error = "音频加载失败"
state.errorCode = "ios_media:NSURLErrorDomain:-1009"
FileHandle.standardOutput.write(try JSONEncoder().encode(state))
`
    )
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- test helper intentionally uses PATH
    execFileSync('xcrun', ['swiftc', 'native/ios-player/ios/Sources/PlaybackContract.swift', 'native/ios-player/ios/Sources/QueueOrder.swift', join(dir, 'main.swift'), '-o', join(dir, 'contract')], {stdio: 'pipe'})
    const actual = JSON.parse(execFileSync(join(dir, 'contract'), [resolve('tests/fixtures/native-playback.json'), resolve('tests/fixtures/native-occurrences.json')], {encoding: 'utf8'}))
    assert.deepEqual(actual.track, fixture.track)
    assert.equal(actual.errorCode, 'ios_media:NSURLErrorDomain:-1009')
    for (const key of ['engineInstanceId', 'sessionId', 'sourceRevision', 'sequence']) assert.equal(actual[key], fixture[key])

    // Verify iOS Codable roundtrip preserves importedPresentation (D-02) and trim bounds (D-09).
    await writeFile(
      join(dir, 'main.swift'),
      `import Foundation
let sample = """
{"id":"bilibili:BV1x:1","source":{"provider":"bilibili","bvid":"BV1x","cid":1,"page":1},"title":"呓语","displayTitle":"呓语","titleOverridden":false,"artist":"毛不易","album":"小王","coverUrl":"https://music.test/album","durationSeconds":240,"liked":false,"importedEntry":{"entryId":"e1","playlistId":"import:qq","order":0,"song":{"sourceId":"qq:1","title":"呓语","artists":["毛不易"],"album":"小王","coverUrl":"https://music.test/album"},"trackId":"bilibili:BV1x:1","mode":"automatic","revision":"r1"},"importedSourceMetadata":{"title":"原始录屏","displayTitle":"原始录屏","coverUrl":"https://bili.test/raw"},"bounds":{"startMs":10000,"endMs":225000,"introSeconds":10,"endSeconds":225}}
"""
let track = try JSONDecoder().decode(QueueTrack.self, from: Data(sample.utf8))
precondition(track.title == "呓语")
precondition(track.artist == "毛不易")
precondition(track.importedEntry?.entryId == "e1")
precondition(track.importedSourceMetadata?.title == "原始录屏")
precondition(track.bounds?.startMs == 10000 && track.bounds?.endMs == 225000)
let encoded = try JSONEncoder().encode(track)
let roundtripped = try JSONDecoder().decode(QueueTrack.self, from: encoded)
precondition(roundtripped.importedSourceMetadata == track.importedSourceMetadata)
precondition(roundtripped.bounds == track.bounds)
print("ios importedPresentation + bounds roundtrip passed")
`
    )
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- test helper intentionally uses PATH
    execFileSync('xcrun', ['swiftc', 'native/ios-player/ios/Sources/PlaybackContract.swift', join(dir, 'main.swift'), '-o', join(dir, 'contract-d02')], {stdio: 'pipe'})
    const d02Out = execFileSync(join(dir, 'contract-d02'), [], {encoding: 'utf8'})
    assert.match(d02Out, /ios importedPresentation \+ bounds roundtrip passed/)
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
})

test('reconnect accepts a fresh engine but rejects the former clock and duplicate controls', async () => {
  const bundle = await build({entryPoints: ['src/features/player/snapshotOrder.ts'], bundle: true, write: false, format: 'esm'})
  const {createSnapshotOrder} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)
  const order = createSnapshotOrder()
  assert.ok(order.accept(fixture))
  const action = {...fixture, action: 'next', sequence: 9}
  assert.ok(order.accept(action))
  assert.ok(!order.accept(action))
  assert.ok(order.accept({...fixture, engineInstanceId: 'restart', sequence: 1, sourceRevision: 1, status: 'paused'}))
  assert.ok(!order.accept({...fixture, sequence: 10}))
  assert.equal(order.latest.status, 'paused')
  assert.equal(order.latest.track.queueEntryId, 'slot-1')
})
