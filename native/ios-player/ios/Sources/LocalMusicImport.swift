import Foundation

final class LocalMusicImport {
    static let audio: Set<String> = ["mp3", "m4a", "flac", "aac", "wav", "ogg", "opus"]
    private static let sidecars: Set<String> = ["lrc", "jpg", "jpeg", "png"]
    private let staging: URL
    private let reserveBytes: UInt64
    private let files = FileManager.default
    private(set) var copied = 0
    var failed = 0

    init(staging: URL, reserveBytes: UInt64) {
        self.staging = staging
        self.reserveBytes = reserveBytes
    }

    func add(_ url: URL, directory: Bool) {
        guard directory else {
            copySong(url, sidecars: [])
            return
        }
        var folders = [url]
        while let folder = folders.popLast() {
            autoreleasepool {
                do {
                    try readFolder(folder, pending: &folders)
                } catch {
                    failed += 1
                }
            }
        }
    }

    private func readFolder(_ folder: URL, pending: inout [URL]) throws {
        let keys: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey]
        let info = try folder.resourceValues(forKeys: keys)
        guard info.isDirectory == true, info.isSymbolicLink != true,
              folder.resolvingSymlinksInPath().path != staging.resolvingSymlinksInPath().path else { return }

        let children = try files.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys))
        var sidecars = [String: [URL]]()
        for child in children {
            guard let values = try? child.resourceValues(forKeys: keys), values.isSymbolicLink != true else { continue }
            if values.isDirectory == true {
                pending.append(child)
            } else if values.isRegularFile == true, Self.sidecars.contains(child.pathExtension.lowercased()) {
                sidecars[child.deletingPathExtension().lastPathComponent, default: []].append(child)
            }
        }
        for child in children where Self.audio.contains(child.pathExtension.lowercased()) {
            autoreleasepool {
                guard (try? child.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory != true else { return }
                copySong(child, sidecars: sidecars[child.deletingPathExtension().lastPathComponent] ?? [])
            }
        }
    }

    private func copySong(_ url: URL, sidecars: [URL]) {
        let name = url.lastPathComponent
        guard Self.audio.contains(url.pathExtension.lowercased()), !name.contains("\\"), !name.contains("/"),
              !name.contains("\0") else {
            failed += 1
            return
        }
        let folder = staging.appendingPathComponent(String(copied + failed), isDirectory: true)
        do {
            try files.createDirectory(at: folder, withIntermediateDirectories: false)
        } catch {
            failed += 1
            return
        }
        guard copy(url, into: folder, as: name) else {
            try? files.removeItem(at: folder)
            failed += 1
            return
        }
        copied += 1
        let stem = url.deletingPathExtension().lastPathComponent
        for sidecar in sidecars {
            _ = copy(sidecar, into: folder, as: stem + "." + sidecar.pathExtension.lowercased())
        }
    }

    private func canCopy(_ url: URL, size: Int) -> Bool {
        let ext = url.pathExtension.lowercased()
        if Self.sidecars.contains(ext), size > (ext == "lrc" ? 2_000_000 : 8 * 1024 * 1024) {
            return false
        }
        guard let disk = try? files.attributesOfFileSystem(forPath: staging.path),
              let free = disk[.systemFreeSize] as? NSNumber else { return true }
        return free.uint64Value > reserveBytes && UInt64(size) <= free.uint64Value - reserveBytes
    }

    private func copy(_ url: URL, into folder: URL, as name: String) -> Bool {
        let temporary = folder.appendingPathComponent(".copying")
        do {
            let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard info.isRegularFile == true, info.isSymbolicLink != true, let size = info.fileSize,
                  size > 0, canCopy(url, size: size) else { return false }
            try files.copyItem(at: url, to: temporary)
            let data = try temporary.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard data.isRegularFile == true, data.isSymbolicLink != true,
                  data.fileSize == size else { throw CocoaError(.fileReadCorruptFile) }
            try files.moveItem(at: temporary, to: folder.appendingPathComponent(name))
            return true
        } catch {
            try? files.removeItem(at: temporary)
            return false
        }
    }
}
