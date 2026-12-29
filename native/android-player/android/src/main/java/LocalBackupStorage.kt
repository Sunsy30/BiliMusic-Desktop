package app.bilimusic.player

import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Intent
import androidx.documentfile.provider.DocumentFile
import app.tauri.annotation.InvokeArg
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction

private const val MANIFEST = "manifest.json"
private const val BACKUP = "library-backup.json"
private const val MAX_MANIFEST = 64 * 1024
private const val MAX_BACKUP = 32 * 1024 * 1024

@InvokeArg
class LocalBackupArgs {
    lateinit var folderName: String
    lateinit var manifestJson: String
    lateinit var backupJson: String
}

internal class LocalBackupStorage(
    private val resolver: ContentResolver,
) {
    fun launchPicker(
        export: Boolean,
        launch: (Intent) -> Unit,
    ) {
        val intent =
            Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION or if (export) Intent.FLAG_GRANT_WRITE_URI_PERMISSION else 0,
            )
        try {
            launch(intent)
        } catch (_: ActivityNotFoundException) {
            throw IllegalStateException("此设备没有系统文件夹选择器，请安装或启用文件管理器后重试")
        }
    }

    fun export(
        root: DocumentFile,
        args: LocalBackupArgs,
    ): String {
        require(Regex("BiliMusic-Backup-[0-9]{8}-[0-9]{4}").matches(args.folderName)) { "备份目录名无效" }
        val backup = args.backupJson.toByteArray(Charsets.UTF_8)
        val manifest = args.manifestJson.toByteArray(Charsets.UTF_8)
        require(backup.size <= MAX_BACKUP && manifest.size <= MAX_MANIFEST) { "备份超过大小上限" }
        val name = (0..999).map { if (it == 0) args.folderName else "${args.folderName}-$it" }.firstOrNull { root.findFile(it) == null }
        checkNotNull(name) { "已有过多同名备份文件夹，请选择另一位置" }
        val folder = checkNotNull(root.createDirectory(name)) { "无法创建备份文件夹，请检查写入权限" }
        try {
            write(folder, BACKUP, backup)
            write(folder, MANIFEST, manifest)
            return folder.name ?: name
        } catch (_: Exception) {
            folder.delete()
            throw IllegalStateException("保存备份失败，请检查文件夹权限与剩余空间")
        }
    }

    private fun write(
        folder: DocumentFile,
        name: String,
        bytes: ByteArray,
    ) {
        val file = checkNotNull(folder.createFile("application/json", name))
        check(file.name == name)
        checkNotNull(resolver.openOutputStream(file.uri, "w")).use { it.write(bytes) }
    }

    fun read(folder: DocumentFile): Pair<String, String> {
        val selected =
            if (folder.findFile(MANIFEST) != null || folder.findFile(BACKUP) != null) {
                folder
            } else {
                val pattern = Regex("BiliMusic-Backup-[0-9]{8}-[0-9]{4}([0-9]{2})?(-[0-9]+)?")
                checkNotNull(folder.listFiles().singleOrNull { pattern.matches(it.name.orEmpty()) && it.isDirectory }) {
                    "请选择需要导入的 BiliMusic-Backup 文件夹，里面应包含 manifest.json 和 library-backup.json"
                }
            }
        return read(selected, MANIFEST, MAX_MANIFEST) to read(selected, BACKUP, MAX_BACKUP)
    }

    private fun read(
        folder: DocumentFile,
        name: String,
        max: Int,
    ): String {
        val file = checkNotNull(folder.findFile(name)) { "文件夹内缺少 $name" }
        check(file.isFile && file.length() <= max) { "$name 无效或超过大小上限" }
        val input = checkNotNull(resolver.openInputStream(file.uri)) { "无法读取 $name" }
        return input.use {
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            var read = it.read(buffer)
            while (read >= 0) {
                check(output.size() + read <= max) { "$name 超过大小上限" }
                output.write(buffer, 0, read)
                read = it.read(buffer)
            }
            Charsets.UTF_8
                .newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(output.toByteArray()))
                .toString()
        }
    }
}
