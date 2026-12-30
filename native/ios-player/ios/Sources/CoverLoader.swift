import UIKit

final class CoverLoader {
    private let artworkCache = NSCache<NSString, UIImage>()
    private var artworkTask: URLSessionDataTask?
    private var coverGeneration = UUID()
    private var artworkURL: String?

    init() {
        artworkCache.totalCostLimit = 4 * 1024 * 1024
        artworkCache.countLimit = 8
    }

    func cancel() {
        artworkTask?.cancel()
        artworkTask = nil
        artworkURL = nil
        coverGeneration = UUID()
    }

    func purge() {
        artworkCache.removeAllObjects()
    }

    func load(_ url: URL, value: String, publish: @escaping (UIImage?) -> Void) {
        guard artworkURL != value else { return }
        artworkTask?.cancel()
        artworkTask = nil
        artworkURL = value
        publish(nil)
        if let cached = artworkCache.object(forKey: value as NSString) {
            publish(cached)
            return
        }
        var request = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 12)
        request.setValue("https://www.bilibili.com/", forHTTPHeaderField: "Referer")
        request.setValue("Mozilla/5.0 BiliMusic/iOS", forHTTPHeaderField: "User-Agent")
        let generation = UUID()
        coverGeneration = generation
        artworkTask = ArtworkReceiver { [weak self] cgImage in
            DispatchQueue.main.async {
                guard let self, self.coverGeneration == generation,
                      self.artworkURL == value else { return }
                let image = UIImage(cgImage: cgImage)
                let cost = cgImage.bytesPerRow * cgImage.height
                self.artworkCache.setObject(image, forKey: value as NSString, cost: cost)
                publish(image)
                self.artworkTask = nil
            }
        }.start(request)
    }
}
