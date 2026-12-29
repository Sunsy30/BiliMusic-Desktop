package app.bilimusic.player

import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.os.StatFs
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.OpenableColumns
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.JSObject
import java.io.File
import java.util.ArrayDeque

@InvokeArg
class LocalMusicArgs {
    lateinit var staging: String
    var directory: Boolean = false
    var reserveBytes: Long = 0
}

internal fun chooseLocalMusic(
    directory: Boolean,
    launch: (Intent) -> Unit,
) {
    if (directory) {
        launch(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
        return
    }

    fun audio(action: String) =
        Intent(action)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            .setType("audio/*")

    try {
        launch(audio(Intent.ACTION_OPEN_DOCUMENT))
    } catch (_: ActivityNotFoundException) {
        // Some head units ship a media chooser but no DocumentsUI.
        launch(audio(Intent.ACTION_GET_CONTENT))
    }
}

private val audioExtensions = setOf("mp3", "m4a", "flac", "aac", "wav", "ogg", "opus")
private val sidecarExtensions = setOf("lrc", "jpg", "jpeg", "png")
private val childColumns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE)

private fun validName(name: String) =
    name.isNotBlank() && name != "." && name != ".." && name.none { it == '/' || it == '\\' || it == '\u0000' }

/** Copies only user-granted content. No storage permission, durable provider grant or path resolution. */
internal class LocalMusicPicker(
    private val resolver: ContentResolver,
    private val staging: File,
    private val reserveBytes: Long = 0,
) {
    private val buffer = ByteArray(64 * 1024)
    private var copied = 0
    private var failed = 0

    fun importSelection(
        intent: Intent,
        directory: Boolean,
    ): JSObject {
        check(staging.isDirectory)
        val clip = intent.clipData
        if (directory) {
            val tree = requireNotNull(intent.data ?: clip?.takeIf { it.itemCount == 1 }?.getItemAt(0)?.uri)
            require(tree.scheme == "content" && DocumentsContract.isTreeUri(tree))
            importFolder(tree)
        } else if (clip != null && clip.itemCount > 0) {
            for (index in 0 until clip.itemCount) importFile(clip.getItemAt(index).uri)
        } else {
            importFile(intent.data)
        }
        return JSObject().put("copied", copied).put("failed", failed)
    }

    private fun importFile(uri: Uri?) {
        try {
            require(uri != null && uri.scheme == ContentResolver.SCHEME_CONTENT)
            val columns = arrayOf(OpenableColumns.DISPLAY_NAME)
            val name = resolver.query(uri, columns, null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
            require(name != null && validName(name) && name.substringAfterLast('.', "").lowercase() in audioExtensions)
            copySong(uri, name, emptyMap())
        } catch (_: Exception) {
            failed++
        }
    }

    private fun importFolder(tree: Uri) {
        val pending = ArrayDeque<String>()
        val visited = HashSet<String>()
        pending.add(DocumentsContract.getTreeDocumentId(tree))
        while (pending.isNotEmpty()) {
            val id = pending.removeLast()
            if (!visited.add(id)) continue
            try {
                importChildren(tree, id, pending)
            } catch (_: Exception) {
                failed++
            }
        }
    }

    // Two passes over one cursor avoid one provider query per file and a full-library manifest.
    private fun importChildren(
        tree: Uri,
        parentId: String,
        pending: ArrayDeque<String>,
    ) {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId)
        checkNotNull(resolver.query(children, childColumns, null, null, null)).use { cursor ->
            val sidecars = mutableMapOf<String, MutableMap<String, Uri>>()
            while (cursor.moveToNext()) {
                val id = cursor.getString(0) ?: continue
                if (cursor.getString(2) == Document.MIME_TYPE_DIR) {
                    pending.add(id)
                    continue
                }
                val name = cursor.getString(1) ?: continue
                val ext = name.substringAfterLast('.', "").lowercase()
                if (ext in sidecarExtensions && validName(name)) {
                    val siblings = sidecars.getOrPut(name.substringBeforeLast('.')) { mutableMapOf() }
                    siblings[ext] = DocumentsContract.buildDocumentUriUsingTree(tree, id)
                }
            }
            cursor.moveToPosition(-1)
            while (cursor.moveToNext()) {
                if (cursor.getString(2) == Document.MIME_TYPE_DIR) continue
                val name = cursor.getString(1) ?: continue
                if (name.substringAfterLast('.', "").lowercase() !in audioExtensions) continue
                if (!validName(name)) {
                    failed++
                    continue
                }
                val uri = DocumentsContract.buildDocumentUriUsingTree(tree, cursor.getString(0))
                copySong(uri, name, sidecars[name.substringBeforeLast('.')].orEmpty())
            }
        }
    }

    private fun copySong(
        uri: Uri,
        name: String,
        sidecars: Map<String, Uri>,
    ) {
        val folder = staging.resolve((copied + failed).toString())
        if (!folder.mkdir()) {
            failed++
            return
        }
        if (!copy(uri, folder.resolve(name))) {
            folder.delete()
            failed++
            return
        }
        copied++
        val stem = name.substringBeforeLast('.')
        for ((ext, source) in sidecars) copy(source, folder.resolve("$stem.$ext"))
    }

    private fun copy(
        uri: Uri,
        target: File,
    ): Boolean {
        val temporary = target.parentFile!!.resolve(".copying")
        return try {
            // Not all document providers know their length up front (cloud, pipes).
            // Match the shared statvfs budget without counting reclaimable caches.
            val available = StatFs(staging.absolutePath).availableBytes - reserveBytes
            val limit =
                when (target.extension) {
                    "lrc" -> minOf(available, 2_000_000L)
                    in sidecarExtensions -> minOf(available, 8L * 1024 * 1024)
                    else -> available
                }
            if (limit <= 0) return false
            checkNotNull(resolver.openAssetFileDescriptor(uri, "r")).use { descriptor ->
                val expected = descriptor.length
                check(expected <= limit)
                descriptor.createInputStream().use { input ->
                    temporary.outputStream().use { output ->
                        var total = 0L
                        while (true) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            total += count
                            check(total <= limit)
                            output.write(buffer, 0, count)
                        }
                        check(total > 0 && (expected < 0 || total == expected))
                    }
                }
            }
            check(temporary.renameTo(target))
            true
        } catch (_: Exception) {
            temporary.delete()
            false
        }
    }
}
