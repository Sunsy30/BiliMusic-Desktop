struct ExpansionRequest: Decodable {
    let expansionOffset: Int?
    let expansionProtocol: Int?
}

struct ExpansionPage: Encodable {
    let engineInstanceId: String
    let expansionVersion: Int64
    let expansionOffset: Int
    let expandedEntries: [String: [QueueTrack]]

    init(engine: String, version: Int64, groups: [String: [QueueTrack]], offset: Int) {
        engineInstanceId = engine
        expansionVersion = version
        expansionOffset = offset
        var page: [String: [QueueTrack]] = [:]
        var skip = offset, left = 512
        for (id, parts) in groups.sorted(by: { $0.key < $1.key }) {
            let count = max(1, parts.count)
            if skip >= count {
                skip -= count
                continue
            }
            let end = min(count, skip + left)
            page[id] = Array(parts[skip ..< min(end, parts.count)])
            left -= end - skip
            skip = 0
            if left == 0 { break }
        }
        expandedEntries = page
    }
}

struct SavedShuffle: Decodable {
    let version, cursor: Int
    let remaining, played, history: [String]
}

struct QueueArgs: Decodable {
    let shuffleState: SavedShuffle?
    let expansionProtocol: Int?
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
