import Foundation

struct Source: Codable {
    let provider: String
    let bvid: String
    let cid: Int64
    let page: Int
    let aid: Int64?
    let uploaderId: Int64?
    let uploaderName: String?
}

struct PlaybackBounds: Codable, Equatable {
    var startMs: Int64?
    var endMs: Int64?
    var outroMs: Int64?
    var introSeconds: Double?
    var endSeconds: Double?
}

struct ImportedSourceMetadata: Codable, Equatable {
    var title: String?
    var displayTitle: String?
    var artist: String?
    var album: String?
    var coverUrl: String?
}

struct ImportedSong: Codable, Equatable {
    var sourceId: String?
    var title: String
    var artists: [String]
    var aliases: [String]?
    var durationSeconds: Double?
    var album: String?
    var coverUrl: String?
}

struct ImportedEntry: Codable, Equatable {
    var entryId: String
    var playlistId: String
    var order: Int?
    var song: ImportedSong?
    var trackId: String?
    var mode: String?
    var revision: String?
    var message: String?
}

struct QueueTrack: Codable {
    let id: String
    let source: Source
    var title: String
    var artist: String?
    var album: String?
    var coverUrl: String?
    var displayTitle: String?
    var titleOverridden: Bool?
    var chapterContext: Bool?
    var publishedAt: Int64?
    var playCount: Int64?
    var durationSeconds: Double
    var liked: Bool?
    var queueId: String?
    var queueRevision: Int64?
    var queueEntryId: String?
    var bindingVersion: Int64?
    var bindingStatus: String?
    var queueKey: String { queueEntryId ?? id }
    var resolveParts: Bool?
    var videoTitle: String?
    var partCount: Int?
    var importedEntry: ImportedEntry?
    var importedSourceMetadata: ImportedSourceMetadata?
    var bounds: PlaybackBounds?
}

struct PlaybackCapabilities: Encodable { var autonomousQueue = false
    var seamlessSourceSwitch = true
    var nativeSleepTimer = true
    var snapshotRebind = true
}

struct PlayerSnapshot: Encodable {
    var action: String?
    var capabilities = PlaybackCapabilities()
    var engineInstanceId = ""
    var sessionId = ""
    var awaitingHandoff: Bool?
    var diagnosticId: String?
    var sourceRevision: Int64 = 0
    var autonomousQueue = false
    var queueVersion: Int64 = 0
    var id: String?
    var status = "paused"
    var rate: Double = 1
    var position: Double = 0
    var duration: Double = 0
    var stopped = true
    var floatingLyricsEnabled = false
    var error: String?
    var errorCode: String?
    var track: QueueTrack?
    var revision: Int64 = 0
    var sequence: Int64 = 0
    var seekRevision = 0
    var advancing = false
    var recoveryAttempted = false
    var expansionVersion: Int64?
    var hasExpansions: Bool?
    var expandedEntries: [String: [QueueTrack]]?
    var sleepDeadline: Double = 0
    var sleepDuration: Double = 0
    var sleepExpired = false
    var sleepAfterTrack = false
}
