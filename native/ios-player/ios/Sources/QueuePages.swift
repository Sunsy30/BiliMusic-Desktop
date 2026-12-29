struct SavedShuffle: Decodable {
    let version, cursor: Int
    let remaining, played, history: [String]
}

struct QueueArgs: Decodable {
    let shuffleState: SavedShuffle?
    let currentQueueEntryId: String?
    let offlineOnly: Bool?
    let accountSession: String?
    let version: Int64?
    let owner: String?
    let entryOrigins: [String: [String]]?
    let entryOrder: [String]?
    let playNextEntries: [PlayNextEntry]?
    var tracks: [QueueTrack]
    let pageOffset: Int?
    let pageTotal: Int?
    let repeatMode: String
    let shuffled: Bool
    let autoResume: Bool?
    let resumeThresholdSeconds: Double?
    let collectionPlayback: Bool?
}

/// Called on the main queue. The previous mirror stays live until the final page.
final class QueuePages {
    private enum PageError: Error { case invalid }
    private var first: QueueArgs?
    private var pending: [QueueTrack] = []

    func accept(_ page: QueueArgs) throws -> QueueArgs? {
        guard let offset = page.pageOffset else {
            first = nil
            pending = []
            guard page.tracks.count <= 10000 || page.tracks.lazy.filter({ $0.source.provider != "local" })
                .prefix(10001).count <= 10000 else { throw PageError.invalid }
            return page
        }
        guard let total = page.pageTotal, offset >= 0, offset < total,
              !page.tracks.isEmpty, page.tracks.count <= 512, page.tracks.count <= total - offset,
              page.owner != nil, page.accountSession != nil, page.version != nil else {
            throw PageError.invalid
        }
        if offset == 0 {
            first = page
            pending = []
        }
        guard let start = first, start.owner == page.owner, start.version == page.version,
              start.accountSession == page.accountSession, start.pageTotal == total,
              pending.count == offset else { throw PageError.invalid }
        pending.append(contentsOf: page.tracks)
        guard pending.count == total else { return nil }
        var complete = page
        complete.tracks = pending
        first = nil
        pending = []
        return complete
    }
}
