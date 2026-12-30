package app.bilimusic.player

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.ProviderInfo
import android.database.MatrixCursor
import android.net.Uri
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import androidx.documentfile.provider.DocumentFile
import app.tauri.annotation.Command
import app.tauri.plugin.Invoke
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowContentResolver
import java.io.File
import java.io.FileNotFoundException

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28, 35], manifest = Config.NONE)
class LocalBackupStorageTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private lateinit var storage: LocalBackupStorage
    private lateinit var provider: BackupDocumentProvider
    private lateinit var tree: DocumentFile
    private val args =
        LocalBackupArgs().apply {
            folderName = "BiliMusic-Backup-20261202-1215"
            manifestJson = """{"schemaVersion":1}"""
            backupJson = """{"name":"测试歌单"}"""
        }

    @Before fun setup() {
        provider = BackupDocumentProvider(app)
        provider.attachInfo(app, ProviderInfo().apply { authority = "test.backup" })
        ShadowContentResolver.registerProviderInternal("test.backup", provider)
        tree = requireNotNull(DocumentFile.fromTreeUri(app, Uri.parse("content://test.backup/tree/root")))
        storage = LocalBackupStorage(app.contentResolver)
    }

    @Test fun acceptsOneGrantedTreeButRejectsAmbiguousOrInvalidBackupSelections() {
        val uri = Uri.parse("content://test.backup/tree/root")
        val clip = ClipData.newRawUri("backup", uri)
        val intent = Intent().apply { clipData = clip }
        assertEquals(uri, intent.selectedDirectoryUri())
        clip.addItem(ClipData.Item(uri))
        assertThrows(IllegalArgumentException::class.java) { intent.selectedDirectoryUri() }
        assertThrows(IllegalArgumentException::class.java) { Intent().selectedDirectoryUri() }
        assertThrows(IllegalArgumentException::class.java) { Intent().setData(Uri.parse("file:///tree/root")).selectedDirectoryUri() }
        val file = Intent().setData(Uri.parse("content://test.backup/document/file"))
        assertThrows(IllegalArgumentException::class.java) { file.selectedDirectoryUri() }
    }

    @Test fun exportsAndReadsBackupThroughSelectedDocumentTree() {
        assertEquals(args.folderName, storage.export(tree, args))
        val folder = requireNotNull(tree.findFile(args.folderName))
        assertTrue(folder.isDirectory)
        assertEquals(args.manifestJson to args.backupJson, storage.read(tree))
        assertEquals(listOf("library-backup.json", "manifest.json"), folder.listFiles().map { it.name })
        assertEquals(args.manifestJson to args.backupJson, storage.read(folder))

        args.backupJson = """{"name":"第二份备份"}"""
        val second = storage.export(tree, args)
        assertEquals("${args.folderName}-1", second)
        assertThrows(IllegalStateException::class.java) { storage.read(tree) }
        assertEquals(args.manifestJson to args.backupJson, storage.read(requireNotNull(tree.findFile(second))))
        assertEquals("""{"name":"测试歌单"}""", storage.read(folder).second)
    }

    @Test fun failedExportRemovesIncompleteDirectory() {
        provider.failWrite = "manifest.json"
        val error = assertThrows(IllegalStateException::class.java) { storage.export(tree, args) }
        assertTrue(error.message.orEmpty().contains("保存备份失败"))
        assertNull(tree.findFile(args.folderName))
    }

    @Test fun missingSafReportsActionableErrorInBothModes() {
        for (export in listOf(false, true)) {
            val error =
                assertThrows(IllegalStateException::class.java) {
                    storage.launchPicker(export) { intent ->
                        assertEquals(Intent.ACTION_OPEN_DOCUMENT_TREE, intent.action)
                        val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or if (export) Intent.FLAG_GRANT_WRITE_URI_PERMISSION else 0
                        assertEquals(flags, intent.flags)
                        throw ActivityNotFoundException()
                    }
                }
            assertTrue(error.message.orEmpty().contains("文件管理器"))
        }
        assertTrue(tree.listFiles().isEmpty())
    }

    @Test fun tauriCanDispatchBothBackupCommandsFromTheWebView() {
        for (name in listOf("exportLocalBackupToDirectory", "pickLocalBackupFromDirectory")) {
            val method = PlayerPlugin::class.java.getDeclaredMethod(name, Invoke::class.java)
            assertTrue(method.isAnnotationPresent(Command::class.java))
        }
    }
}

internal class BackupDocumentProvider(
    app: Context,
) : ContentProvider() {
    private val root = app.cacheDir.resolve("backup-documents").apply { mkdirs() }
    var failWrite: String? = null

    override fun onCreate() = true

    private fun file(uri: Uri) = root.resolve(DocumentsContract.getDocumentId(uri).removePrefix("root").trimStart('/'))

    private fun mime(file: File) = if (file.isDirectory) DocumentsContract.Document.MIME_TYPE_DIR else "application/json"

    override fun getType(uri: Uri) = mime(file(uri))

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        args: Array<out String>?,
        sort: String?,
    ) = MatrixCursor(projection!!).apply {
        val file = file(uri)
        val entries = if (uri.lastPathSegment == "children") file.listFiles().orEmpty().sortedBy { it.name } else listOf(file)
        for (entry in entries.filter { it.exists() }) {
            addRow(
                projection.map {
                    when (it) {
                        DocumentsContract.Document.COLUMN_DOCUMENT_ID -> "root/${entry.relativeTo(root).invariantSeparatorsPath}"
                        DocumentsContract.Document.COLUMN_DISPLAY_NAME -> entry.name
                        DocumentsContract.Document.COLUMN_MIME_TYPE -> mime(entry)
                        DocumentsContract.Document.COLUMN_SIZE -> entry.length()
                        else -> null
                    }
                },
            )
        }
    }

    override fun openFile(
        uri: Uri,
        mode: String,
    ): ParcelFileDescriptor {
        val item = file(uri)
        if (mode == "w" && item.name == failWrite) throw FileNotFoundException()
        return ParcelFileDescriptor.open(item, ParcelFileDescriptor.parseMode(mode))
    }

    override fun call(
        method: String,
        arg: String?,
        extras: Bundle?,
    ): Bundle {
        val args = requireNotNull(extras)

        @Suppress("DEPRECATION")
        val parent = requireNotNull(args.getParcelable<Uri>("uri"))
        val target = file(parent)
        return when (method) {
            "android:createDocument" -> {
                val child = target.resolve(requireNotNull(args.getString(DocumentsContract.Document.COLUMN_DISPLAY_NAME)))
                if (args.getString(DocumentsContract.Document.COLUMN_MIME_TYPE) == DocumentsContract.Document.MIME_TYPE_DIR) {
                    check(child.mkdir())
                } else {
                    check(child.createNewFile())
                }
                val id = "root/${child.relativeTo(root).invariantSeparatorsPath}"
                Bundle().apply { putParcelable("uri", DocumentsContract.buildDocumentUriUsingTree(parent, id)) }
            }

            "android:deleteDocument" -> {
                check(target.deleteRecursively())
                Bundle()
            }

            else -> {
                error("Unexpected document operation: $method")
            }
        }
    }

    override fun insert(
        uri: Uri,
        values: ContentValues?,
    ): Uri? = null

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        args: Array<out String>?,
    ) = 0

    override fun delete(
        uri: Uri,
        selection: String?,
        args: Array<out String>?,
    ) = 0
}
