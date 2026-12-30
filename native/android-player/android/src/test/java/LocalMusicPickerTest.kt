package app.bilimusic.player

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.content.pm.ProviderInfo
import android.net.Uri
import android.provider.DocumentsContract
import app.tauri.annotation.Command
import app.tauri.plugin.Invoke
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowContentResolver
import org.robolectric.shadows.ShadowStatFs

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28, 35], manifest = Config.NONE)
class LocalMusicPickerTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private val source get() = app.cacheDir.resolve("backup-documents")
    private val staging get() = app.cacheDir.resolve("music-staging")
    private val tree get() = Uri.parse("content://test.backup/tree/root")

    @Before fun setup() {
        val provider = BackupDocumentProvider(app)
        provider.attachInfo(app, ProviderInfo().apply { authority = "test.backup" })
        ShadowContentResolver.registerProviderInternal("test.backup", provider)
        staging.mkdirs()
        ShadowStatFs.registerStats(staging, 2000, 1000, 1000)
    }

    @Test fun handlesNestedNamesAndSidecarsWithoutTruncatingOrKeepingPartialFiles() {
        val album = source.resolve("合辑").also { it.mkdir() }
        for (index in 1..125) album.resolve("曲目$index.FLAC").writeText("song-$index")
        source.resolve("曲目1.FLAC").writeText("different")
        source.resolve("曲目1.LRC").writeText("lyrics")
        source.resolve("曲目1.JpEG").writeText("cover")
        source.resolve("not-music.txt").writeText("other")
        source.resolve("empty.wav").createNewFile()
        source.resolve("bad\\path.mp3").writeText("invalid")
        val result = LocalMusicPicker(app.contentResolver, staging).importSelection(Intent().setData(tree), true)
        assertEquals(126, result.getInt("copied"))
        assertEquals(2, result.getInt("failed"))
        assertEquals(126, staging.listFiles()!!.size)
        val withLyrics = staging.listFiles()!!.single { it.resolve("曲目1.lrc").exists() }
        assertEquals("lyrics", withLyrics.resolve("曲目1.lrc").readText())
        assertEquals("cover", withLyrics.resolve("曲目1.jpeg").readText())
        assertEquals("different", withLyrics.resolve("曲目1.FLAC").readText())
        assertEquals("different", source.resolve("曲目1.FLAC").readText())
    }

    @Test fun directoryAcceptsASingleTreeGrantInClipData() {
        source.resolve("song.mp3").writeText("audio")
        val intent = Intent().apply { clipData = ClipData.newRawUri("folder", tree) }
        val result = LocalMusicPicker(app.contentResolver, staging).importSelection(intent, true)
        assertEquals(1, result.getInt("copied"))
    }

    @Test fun mixedClipUsesContentUrisAndKeepsSuccesses() {
        fun uri(name: String) = DocumentsContract.buildDocumentUriUsingTree(tree, "root/$name")
        source.resolve("one.ogg").writeText("one")
        source.resolve("two.opus").writeText("two")
        val clip = ClipData.newRawUri("songs", uri("one.ogg"))
        clip.addItem(ClipData.Item(uri("missing.wav")))
        clip.addItem(ClipData.Item(Uri.fromFile(source.resolve("one.ogg"))))
        clip.addItem(ClipData.Item(uri("two.opus")))
        val intent = Intent().also { it.clipData = clip }
        val result = LocalMusicPicker(app.contentResolver, staging).importSelection(intent, false)
        assertEquals(2, result.getInt("copied"))
        assertEquals(2, result.getInt("failed"))
        assertEquals("two", staging.resolve("3/two.opus").readText())
    }

    @Test fun protectsFreeSpaceWithoutTouchingOriginals() {
        val file = source.resolve("track.mp3").also { it.writeText("source") }
        val uri = DocumentsContract.buildDocumentUriUsingTree(tree, "root/track.mp3")
        val budget = ShadowStatFs.BLOCK_SIZE * 1000L - 3L
        val picker = LocalMusicPicker(app.contentResolver, staging, budget)
        val result = picker.importSelection(Intent().setData(uri), false)
        assertEquals(1, result.getInt("failed"))
        assertEquals(0, result.getInt("copied"))
        assertTrue(staging.listFiles()!!.isEmpty())
        assertEquals("source", file.readText())
    }

    @Test fun pickerRequestsOnlyReadAccessAndFallsBackOnHeadUnits() {
        val method = PlayerPlugin::class.java.getDeclaredMethod("pick_local_music", Invoke::class.java)
        assertTrue(method.isAnnotationPresent(Command::class.java))
        chooseLocalMusic(true) {
            assertEquals(Intent.ACTION_OPEN_DOCUMENT_TREE, it.action)
            assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, it.flags)
        }
        val actions = mutableListOf<String?>()
        chooseLocalMusic(false) {
            assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, it.flags)
            assertTrue(it.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false))
            actions.add(it.action)
            if (actions.size == 1) throw ActivityNotFoundException()
        }
        assertEquals(listOf(Intent.ACTION_OPEN_DOCUMENT, Intent.ACTION_GET_CONTENT), actions)
    }
}
