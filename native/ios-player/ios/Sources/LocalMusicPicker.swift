import Tauri
import UIKit
import UniformTypeIdentifiers

struct LocalMusicArgs: Decodable {
    let staging: String
    let directory: Bool
    let reserveBytes: UInt64
}

/// The system picker holds a weak delegate. Retain one request through dismissal and coordinated reads.
final class LocalDocumentPickerHost {
    enum Purpose {
        case backup(LocalBackupArgs?)
        case music(LocalMusicArgs)
    }

    private var active: AnyObject?

    func present(from root: UIViewController?, invoke: Invoke, purpose: Purpose) {
        guard active == nil, var presenter = root else {
            invoke.reject("系统文件选择器暂不可用，请重试")
            return
        }
        while let presented = presenter.presentedViewController {
            presenter = presented
        }
        guard presenter.viewIfLoaded?.window != nil, !presenter.isBeingDismissed else {
            invoke.reject("无法打开系统文件选择器，请重试")
            return
        }
        let finished: () -> Void = { [weak self] in self?.active = nil }
        switch purpose {
        case let .backup(export):
            let picker = LocalBackupPicker(invoke: invoke, export: export, finished: finished)
            active = picker
            picker.present(from: presenter)
        case let .music(args):
            let picker = LocalMusicPicker(invoke: invoke, args: args, finished: finished)
            active = picker
            picker.present(from: presenter)
        }
    }
}

private final class LocalMusicPicker: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private let invoke: Invoke
    private let args: LocalMusicArgs
    private let finished: () -> Void
    private var received = false

    init(invoke: Invoke, args: LocalMusicArgs, finished: @escaping () -> Void) {
        self.invoke = invoke
        self.args = args
        self.finished = finished
    }

    func present(from presenter: UIViewController) {
        let types = LocalMusicImport.audio.compactMap { UTType(filenameExtension: $0) }
        let allowed: [UTType] = args.directory ? [.folder] : [.audio] + types
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: allowed)
        picker.allowsMultipleSelection = !args.directory
        picker.delegate = self
        picker.presentationController?.delegate = self
        presenter.present(picker, animated: true)
    }

    func documentPickerWasCancelled(_: UIDocumentPickerViewController) {
        cancel()
    }

    func presentationControllerDidDismiss(_: UIPresentationController) {
        cancel()
    }

    private func cancel() {
        guard !received else { return }
        received = true
        invoke.resolve(["cancelled": true, "copied": 0, "failed": 0])
        finished()
    }

    func documentPicker(_: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard !received else { return }
        guard !urls.isEmpty else {
            cancel()
            return
        }
        received = true
        DispatchQueue.global(qos: .utility).async { [self] in
            let staging = URL(fileURLWithPath: args.staging, isDirectory: true)
            let job = LocalMusicImport(staging: staging, reserveBytes: args.reserveBytes)
            for url in urls {
                autoreleasepool { read(url, into: job) }
            }
            let result: JsonObject = ["copied": job.copied, "failed": job.failed]
            DispatchQueue.main.async { [self] in
                invoke.resolve(result)
                finished()
            }
        }
    }

    private func read(_ url: URL, into job: LocalMusicImport) {
        let accessed = url.startAccessingSecurityScopedResource()
        defer {
            if accessed {
                url.stopAccessingSecurityScopedResource()
            }
        }
        var coordinationError: NSError?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { selected in
            job.add(selected, directory: self.args.directory)
        }
        if coordinationError != nil {
            job.failed += 1
        }
    }
}
