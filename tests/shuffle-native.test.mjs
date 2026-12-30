import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile, mkdtemp, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {execFileSync} from 'node:child_process'
import {build} from 'esbuild'
const fixture = JSON.parse(await readFile('tests/fixtures/shuffle.json', 'utf8'))
for (const [name, path] of [
  ['shared', 'src/domain/shuffle.ts'],
  ['Harmony', 'native/ohos-player/ohos/NativeQueue.ets']
])
  test(`${name} shuffle matches the portable fixture with round boundaries, history and queue edits`, async () => {
    const built = await build({entryPoints: [path], bundle: true, write: false, format: 'cjs', loader: {'.ets': 'ts'}, resolveExtensions: ['.ets', '.ts']})
    const m = {exports: {}}
    new Function('module', 'exports', built.outputFiles[0].text)(m, m.exports)
    let seed = fixture.seed
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 4294967296
    }
    // Harmony imports the actual shared class. Verify source identity as well as its queue integration below.
    if (name === 'Harmony') {
      assert.match(await readFile(path, 'utf8'), /import \{ ShuffleDeck, ShuffleItem \} from '\.\.\/\.\.\/\.\.\/src\/domain\/shuffle'/)
      const q = new m.exports.NativeQueue()
      let current = '0'
      const seen = [current]
      q.update({tracks: fixture.items.map(i => ({...i, title: i.id, durationSeconds: 20, source: {provider: 'bilibili', bvid: i.bvid, cid: 1, page: 1}})), repeatMode: 'all', shuffled: true, accountSession: 'a', owner: 'web', version: 1})
      for (let i = 1; i < 12; i++) {
        const before = q.snapshotDeck()
        current = q.target(current, 1, false).id
        assert.deepEqual(q.snapshotDeck(), before)
        q.observe(current)
        const saved = q.snapshotDeck()
        assert.equal(saved.history[saved.cursor], current)
        seen.push(current)
      }
      assert.equal(new Set(seen).size, 12)
      assert.equal(q.target(current, -1, false).id, seen.at(-2))
      return
    }
    const d = new m.exports.ShuffleDeck(random)
    for (const op of fixture.operations) {
      if (op === fixture.operations[35]) {
        d.observe(
          fixture.items.filter(i => op.ids.includes(i.id)),
          op.current
        )
      }
      assert.equal(
        d.target(
          fixture.items.filter(i => op.ids.includes(i.id)),
          op.current,
          op.direction
        ),
        op.result
      )
    }
  })
test('Swift uses the same shuffle fixture as desktop and Android', {skip: process.platform !== 'darwin'}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-shuffle-'))
  try {
    await writeFile(
      join(dir, 'main.swift'),
      `import Foundation
let f=try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:CommandLine.arguments[1]))) as! [String:Any]
let items=(f["items"] as! [[String:Any]]).map{ShuffleItem(id:$0["id"] as! String,artist:$0["artist"] as! String,bvid:$0["bvid"] as! String)}
var seed=UInt32(f["seed"] as! Int)
let d=ShuffleDeck(random:{seed=seed &* 1664525 &+ 1013904223;return Double(seed)/4294967296})
for (index,op) in (f["operations"] as! [[String:Any]]).enumerated(){
 let queue=items.filter{(op["ids"] as! [String]).contains($0.id)},current=op["current"] as! String
 if index==35{d.observe(queue,current)}
 let result=d.target(queue,current,op["direction"] as! Int)
 precondition(result==op["result"] as? String,"Shuffle differs at operation \\(index): \\(String(describing:result))")
}
print("\\((f["operations"] as! [[String:Any]]).count) operations matched")`
    )
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- test helper intentionally uses PATH
    execFileSync('xcrun', ['swiftc', 'native/ios-player/ios/Sources/ShuffleDeck.swift', join(dir, 'main.swift'), '-o', join(dir, 'shuffle')], {stdio: 'pipe'})
    assert.match(execFileSync(join(dir, 'shuffle'), [resolve('tests/fixtures/shuffle.json')], {encoding: 'utf8'}), /72 operations matched/)
  } finally {
    await rm(dir, {force: true, recursive: true})
  }
})
test('autonomous native drivers route foreground next and previous into the same queue as system controls', async () => {
  const swift = await readFile('native/ios-player/ios/Sources/PlayerPlugin.swift', 'utf8')
  assert.match(swift, /case "next": advance\(1\)/)
  assert.match(swift, /case "previous": advance\(-1\)/)
  const android = await readFile('native/android-player/android/src/main/java/PlaybackService.kt', 'utf8')
  // ktlint may wrap a single-statement `when` branch into a block body.
  assert.match(android, /"next" ->\s*(?:\{\s*|)advance\(1\)/)
  assert.match(android, /"previous" ->\s*(?:\{\s*|)advance\(-1\)/)
  const harmony = await readFile('native/ohos-player/ohos/PlayerPlugin.ets', 'utf8')
  assert.match(harmony, /case 'next': await this.advance\(1\)/)
  assert.match(harmony, /case 'previous': await this.advance\(-1\)/)
})
test('native driver assertions accept an optional block body and reject other calls', () => {
  const pattern = /"next" ->\s*(?:\{\s*|)advance\(1\)/
  assert.match('"next" -> advance(1)', pattern)
  assert.match('"next" -> {\n    advance(1)', pattern)
  assert.doesNotMatch('"next" -> advance(2)', pattern)
  assert.doesNotMatch('"next" -> other(1)', pattern)
  // Long whitespace between the branch and the call must not backtrack.
  assert.match(`"next" -> ${' '.repeat(50000)}advance(1)`, pattern)
})

test('Swift shuffle playNext preserves current track in history and played set without premature mutation', {skip: process.platform !== 'darwin'}, async () => {
  const plugin = await readFile('native/ios-player/ios/Sources/PlayerPlugin.swift', 'utf8')
  assert.match(plugin, /shuffleDeck\.proposeOverride\(shuffleItems\(\), current, requested\.queueKey\)/)
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-swift-playnext-'))
  try {
    await writeFile(
      join(dir, 'main.swift'),
      `import Foundation
let items = ["1", "2", "3", "4"].map { ShuffleItem(id: $0, artist: "", bvid: "BV\\($0)") }
let d = ShuffleDeck()
let beforeHistory = d.snapshot()["history"] as! [String]
precondition(beforeHistory.isEmpty)
d.proposeOverride(items, "1", "4")
// Unconfirmed proposal must not mutate the deck.
precondition((d.snapshot()["history"] as! [String]).isEmpty)
d.confirm(items, "4")
precondition(d.snapshot()["history"] as! [String] == ["1", "4"])
let played1 = Set(d.snapshot()["played"] as! [String])
precondition(played1 == Set(["1", "4"]))
// Previous from "4" must return to "1".
precondition(d.propose(items, "4", -1) == "1")
// Chain a second playNext "3", then verify only "2" remains in the round.
d.proposeOverride(items, "4", "3")
d.confirm(items, "3")
precondition(d.propose(items, "3", -1) == "4")
precondition(d.propose(items, "3", 1) == "2")
print("swift-playnext-ok")
`
    )
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- test helper intentionally uses PATH
    execFileSync('xcrun', ['swiftc', 'native/ios-player/ios/Sources/ShuffleDeck.swift', join(dir, 'main.swift'), '-o', join(dir, 'playnext')], {stdio: 'pipe'})
    assert.match(execFileSync(join(dir, 'playnext'), {encoding: 'utf8'}), /swift-playnext-ok/)
  } finally {
    await rm(dir, {force: true, recursive: true})
  }
})

test('Swift ExpansionPage paginates dictionary groups in deterministic sorted key order', {skip: process.platform !== 'darwin'}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-swift-pages-'))
  try {
    await writeFile(
      join(dir, 'main.swift'),
      `import Foundation
struct PlayNextEntry: Decodable { let id: String; let ticket: Int64 }
func makeTrack(_ id: String) -> QueueTrack {
    let data = Data("{\\"id\\":\\"\\(id)\\",\\"title\\":\\"\\(id)\\",\\"durationSeconds\\":10,\\"source\\":{\\"provider\\":\\"bilibili\\",\\"bvid\\":\\"BV\\(id)\\",\\"cid\\":1,\\"page\\":1}}".utf8)
    return try! JSONDecoder().decode(QueueTrack.self, from: data)
}
let groups: [String: [QueueTrack]] = [
    "g-c": (0..<300).map { makeTrack("c-\\($0)") },
    "g-a": (0..<300).map { makeTrack("a-\\($0)") },
    "g-b": (0..<300).map { makeTrack("b-\\($0)") }
]
let p0 = ExpansionPage(engine: "e", version: 1, groups: groups, offset: 0)
let p1 = ExpansionPage(engine: "e", version: 1, groups: groups, offset: 512)
precondition(p0.expandedEntries["g-a"]?.count == 300)
precondition(p0.expandedEntries["g-b"]?.count == 212)
precondition(p0.expandedEntries["g-c"] == nil)
precondition(p1.expandedEntries["g-a"] == nil)
precondition(p1.expandedEntries["g-b"]?.count == 88)
precondition(p1.expandedEntries["g-c"]?.count == 300)
print("swift-pages-ok")
`
    )
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- test helper intentionally uses PATH
    execFileSync('xcrun', ['swiftc', 'native/ios-player/ios/Sources/PlaybackContract.swift', 'native/ios-player/ios/Sources/QueuePages.swift', join(dir, 'main.swift'), '-o', join(dir, 'pages')], {stdio: 'pipe'})
    assert.match(execFileSync(join(dir, 'pages'), {encoding: 'utf8'}), /swift-pages-ok/)
  } finally {
    await rm(dir, {force: true, recursive: true})
  }
})
