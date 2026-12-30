import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {runSwiftFixture} from './helpers/swift.mjs'

test('iOS notification lyrics follow the native clock, saved bias, subtitle gaps and track isolation without a toggle', {skip: process.platform !== 'darwin'}, async () => {
  const folder = await mkdtemp(join(tmpdir(), 'bilimusic-native-lyrics-'))
  try {
    await writeFile(
      join(folder, 'main.swift'),
      String.raw`
import Foundation
let lyrics=NotificationLyrics()
func update(_ value:String){lyrics.update(try! JSONDecoder().decode(NativeLyricsRequest.self,from:Data(value.utf8)))}
func expect(_ position:Double,_ text:String?,id:String="a"){precondition(lyrics.line(for:id,at:position)==text,"Incorrect lyric at \(position)")}
update(#"{"action":"update","id":"a","biasMs":500,"lines":[{"timeMs":1000,"endTimeMs":2000,"text":"第一句"},{"timeMs":4000,"text":"下一句"}]}"#)
expect(1.499,nil);expect(1.5,"第一句");expect(4.499,"第一句");expect(4.5,"下一句");expect(2,"第一句");expect(2,nil,id:"b")
precondition(lyrics.line(for:"a",at:1.5,carAudio:true)==nil)
precondition(lyrics.line(for:"a",at:4.5,carAudio:true)==nil)
expect(4.5,"下一句")
update(#"{"action":"update","id":"a","subtitles":true,"biasMs":0,"lines":[{"timeMs":1000,"endTimeMs":2000,"text":"AI字幕"},{"timeMs":4000,"endTimeMs":5000,"text":"第二段"}]}"#)
expect(1,"AI字幕");expect(2,nil);expect(3.9,nil);expect(4,"第二段");expect(5,nil);expect(1.5,"AI字幕")
update(#"{"action":"update","id":"b","lines":[{"timeMs":0,"text":"换歌"}]}"#)
expect(1,nil);expect(1,"换歌",id:"b");expect(.nan,nil,id:"b")
lyrics.clear();expect(1,nil,id:"b")
let setting=try! JSONDecoder().decode(NativeLyricsRequest.self,from:Data(#"{"action":"system-title","enabled":true}"#.utf8))
precondition(setting.enabled == true)
precondition(notificationMediaText(title:"歌名",artist:"演唱者",lyric:"歌词").title == "歌名")
precondition(notificationMediaText(title:"歌名",artist:"演唱者",lyric:"歌词").artist == "歌词")
precondition(notificationMediaText(title:"歌名",artist:"演唱者",lyric:nil).title == "歌名")
precondition(notificationMediaText(title:"歌名",artist:"演唱者",lyric:nil).artist == "演唱者")
update(#"{"action":"update","id":"a","lines":[{"timeMs":360000000,"text":"♪ 很晚的字幕 ♫"}]}"#);expect(360001,"很晚的字幕")
update(#"{"action":"update","id":"a","lines":[{"timeMs":0,"text":" "}]}"#);expect(1,nil)
let native=try! JSONDecoder().decode(NativeSavedLyrics.self,from:Data(#"{"rawText":"old","parsedJson":"[]","biasMs":0,"lines":[{"timeMs":0,"text":"后台歌词"}]}"#.utf8))
let old=try! JSONDecoder().decode(NativeSavedLyrics.self,from:Data(#"{"lines":"broken","biasMs":0}"#.utf8))
precondition(old.lines.isEmpty)
lyrics.seed(NativeLyricsRequest(action:"update",id:"b",lines:native.lines,biasMs:native.biasMs,subtitles:false))
update(#"{"action":"update","id":"b","lines":[]}"#)
expect(1,"后台歌词",id:"b");expect(1,nil)
update(#"{"action":"update","id":"b","lines":[{"timeMs":0,"text":"新匹配的歌词"}]}"#)
lyrics.seed(NativeLyricsRequest(action:"update",id:"b",lines:native.lines,biasMs:native.biasMs,subtitles:false))
expect(1,"新匹配的歌词",id:"b")
lyrics.clear();expect(1,nil,id:"b")
let caption=try! JSONDecoder().decode(NativeSavedLyrics.self,from:Data(#"{"subtitles":true,"lines":[{"timeMs":1000,"endTimeMs":2000,"text":"Background caption"}]}"#.utf8))
lyrics.setSubtitlePreference(enabled:true,language:"ai-en")
let requestRevision=lyrics.subtitleRevision
lyrics.seedBackground(caption,id:"b",revision:requestRevision)
expect(1.5,"Background caption",id:"b");expect(2,nil,id:"b");expect(1.5,nil,id:"a")
lyrics.setSubtitlePreference(enabled:true,language:"ai-ja")
lyrics.seedBackground(caption,id:"b",revision:requestRevision)
expect(1.5,nil,id:"b")
lyrics.setSubtitlePreference(enabled:false,language:"ai-ja")
lyrics.seedBackground(caption,id:"b",revision:lyrics.subtitleRevision)
expect(1.5,nil,id:"b")
print("native notification lyric cases passed")
`
    )
    const target = `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos12.0`
    const output = runSwiftFixture(folder, ['native/ios-player/ios/Sources/NotificationLyrics.swift'], ['-target', target])
    assert.match(output, /cases passed/)
  } finally {
    await rm(folder, {recursive: true, force: true})
  }
})
