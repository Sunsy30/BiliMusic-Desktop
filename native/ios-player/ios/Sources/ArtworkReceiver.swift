import Foundation
import ImageIO

/// One serial URLSession delegate per cover. Never buffer an unbounded response.
final class ArtworkReceiver: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    static let limit = 4 * 1024 * 1024
    private var data = Data()
    private var rejected = false
    private let publish: (CGImage) -> Void

    init(publish: @escaping (CGImage) -> Void) {
        self.publish = publish
    }

    func start(_ request: URLRequest) -> URLSessionDataTask {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        let task = session.dataTask(with: request)
        task.resume()
        session.finishTasksAndInvalidate()
        return task
    }

    func urlSession(_: URLSession, dataTask _: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        let valid = (response as? HTTPURLResponse)?.statusCode == 200 && response.expectedContentLength <= Self.limit
        completionHandler(valid ? .allow : .cancel)
    }

    func append(_ chunk: Data) -> Bool {
        guard !rejected, chunk.count <= Self.limit - data.count else {
            rejected = true
            data.removeAll()
            return false
        }
        data.append(chunk)
        return true
    }

    func urlSession(_: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if !append(data) { dataTask.cancel() }
    }

    func urlSession(_: URLSession, task _: URLSessionTask, didCompleteWithError error: Error?) {
        guard error == nil, !rejected, let image = Self.thumbnail(data) else { return }
        publish(image)
    }

    static func thumbnail(_ data: Data) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: 512
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}
