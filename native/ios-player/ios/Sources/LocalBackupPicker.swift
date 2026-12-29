import Tauri
import UIKit
import UniformTypeIdentifiers

struct LocalBackupArgs: Decodable {
    let folderName: String
    let manifestJson: String
    let backupJson: String
}

final class LocalBackupPicker: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private let invoke: Invoke
    private let export: LocalBackupArgs?
    private let finished: () -> Void
    private var completed = false
    private var readingSelection = false

    init(invoke: Invoke, export: LocalBackupArgs?, finished: @escaping () -> Void) {
        self.invoke = invoke
        self.export = export
        self.finished = finished
    }

    func present(from presenter: UIViewController) {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder])
        picker.delegate = self
        picker.presentationController?.delegate = self
        presenter.present(picker, animated: true)
    }

    func documentPickerWasCancelled(_: UIDocumentPickerViewController) {
        guard !readingSelection else { return }
        complete(["cancelled": true])
    }

    func presentationControllerDidDismiss(_: UIPresentationController) {
        guard !readingSelection else { return }
        complete(["cancelled": true])
    }

    func documentPicker(_: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard !completed, !readingSelection else { return }
        guard let url = urls.first else { complete(["cancelled": true])
            return
        }
        readingSelection = true
        // Access and coordinate file-provider URLs off the main thread.
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            let accessed = url.startAccessingSecurityScopedResource()
            defer {
                if accessed {
                    url.stopAccessingSecurityScopedResource()
                }
            }
            do {
                let result = try withDirectory(url)
                DispatchQueue.main.async { self.complete(result) }
            } catch {
                let message = (error as? BackupError)?.message ?? "无法读写备份，请检查文件夹权限和文件格式"
                DispatchQueue.main.async { self.complete(error: message) }
            }
        }
    }

    private func complete(_ result: JsonObject? = nil, error: String? = nil) {
        guard !completed else { return }
        completed = true
        if let error {
            invoke.reject(error)
        } else if let result {
            invoke.resolve(result)
        }
        finished()
    }

    private func withDirectory(_ url: URL) throws -> JsonObject {
        let coordinator = NSFileCoordinator()
        var coordinationError: NSError?
        var result: Result<JsonObject, Error>?
        let access: (URL) -> Void = { directory in
            result = Result {
                if let export = self.export {
                    return try ["folderName": self.write(export, in: directory)]
                }
                let directory = try self.backupDirectory(in: directory)
                return try [
                    "manifestJson": self.read("manifest.json", max: 64 * 1024, in: directory),
                    "backupJson": self.read("library-backup.json", max: 32 * 1024 * 1024, in: directory)
                ]
            }
        }
        if export != nil {
            coordinator.coordinate(writingItemAt: url, options: [], error: &coordinationError, byAccessor: access)
        } else {
            coordinator.coordinate(readingItemAt: url, options: [], error: &coordinationError, byAccessor: access)
        }
        guard let result, coordinationError == nil else { throw BackupError(message: "无法访问选中的文件夹") }
        return try result.get()
    }

    /// Accept the export destination only when it identifies one unambiguous backup.
    private func backupDirectory(in root: URL) throws -> URL {
        let files = FileManager.default
        if ["manifest.json", "library-backup.json"]
            .contains(where: { files.fileExists(atPath: root.appendingPathComponent($0).path) }) {
            return root
        }
        let children = try files.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey]
        )
        let candidates = children.filter { child in
            guard child.lastPathComponent.range(
                      of: #"^BiliMusic-Backup-[0-9]{8}-[0-9]{4}([0-9]{2})?(-[0-9]+)?$"#,
                      options: .regularExpression
                  ) != nil,
                  let info = try? child.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
            else { return false }
            return info.isDirectory == true && info.isSymbolicLink == false
        }
        guard candidates.count == 1, let folder = candidates.first else {
            throw BackupError(message: "请选择需要导入的 BiliMusic-Backup 文件夹，里面应包含 manifest.json 和 library-backup.json")
        }
        return folder
    }

    private func read(_ name: String, max: Int, in directory: URL) throws -> String {
        let url = directory.appendingPathComponent(name)
        guard FileManager.default.fileExists(atPath: url.path) else { throw BackupError(message: "文件夹内缺少 \(name)") }
        let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard info.isRegularFile == true, info.isSymbolicLink != true, let size = info.fileSize, size <= max else {
            throw BackupError(message: "\(name) 无效或超过大小上限")
        }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        var bytes = Data()
        while let chunk = try file.read(upToCount: min(64 * 1024, max + 1 - bytes.count)), !chunk.isEmpty {
            bytes.append(chunk)
            if bytes.count > max {
                throw BackupError(message: "\(name) 超过大小上限")
            }
        }
        guard let text = String(data: bytes, encoding: .utf8) else { throw BackupError(message: "\(name) 需要 UTF-8 格式") }
        return text
    }

    private func write(_ args: LocalBackupArgs, in directory: URL) throws -> String {
        guard args.folderName.range(of: #"^BiliMusic-Backup-[0-9]{8}-[0-9]{4}$"#, options: .regularExpression) != nil,
              args.manifestJson.utf8.count <= 64 * 1024, args.backupJson.utf8.count <= 32 * 1024 * 1024
        else { throw BackupError(message: "备份名称或大小无效") }
        let files = FileManager.default
        for index in 0 ..< 1000 {
            let name = index == 0 ? args.folderName : "\(args.folderName)-\(index)"
            let folder = directory.appendingPathComponent(name, isDirectory: true)
            do {
                try files.createDirectory(
                    at: folder,
                    withIntermediateDirectories: false,
                    attributes: [.posixPermissions: 0o700]
                )
            } catch let error as NSError
                where error.domain == NSCocoaErrorDomain && error.code == NSFileWriteFileExistsError {
                continue
            }
            do {
                try Data(args.backupJson.utf8).write(
                    to: folder.appendingPathComponent("library-backup.json"),
                    options: .atomic
                )
                try Data(args.manifestJson.utf8).write(
                    to: folder.appendingPathComponent("manifest.json"),
                    options: .atomic
                )
                return name
            } catch {
                try? files.removeItem(at: folder)
                throw error
            }
        }
        throw BackupError(message: "已有过多同名备份文件夹，请选择另一位置")
    }
}

private struct BackupError: Error {
    let message: String
}
