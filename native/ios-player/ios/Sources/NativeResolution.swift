struct PlayArgs: Decodable {
    let url: String
    let id: String
    let position: Double?
    let volume: Double?
    let playing: Bool?
    let rate: Double?
    let collectionRef: String?
    let seamless: Bool?
    let track: QueueTrack?
    let loudnessGainDb: Double?
    let loudnessEnabled: Bool?
    let loudnessRevision: Double?
    let upgradeUrl: String?
    let automaticResume: AutomaticResumePolicy?
    let bounds: PlaybackBounds?
    let diagnosticId: String?
    let accountSession: String?
}

struct ResolveRequest: Encodable {
    let diagnosticId: String?
    let initialErrorCode: String?
    let offlineOnly: Bool
    let visibilityScopes: [String]
    let accountSession: String?
    let profile: String
    let track: QueueTrack
    let restart: Bool
    let autoResume: Bool
    let resumeThresholdSeconds: Double
    let collectionPlayback: Bool
    let refresh: Bool
    let firstStart: Bool
    let position: Double?
    let subtitles: Bool
    let subtitleLanguage: String
    let subtitleRevision: Int
}

struct ResolvedTrack: Decodable {
    let handoff: String?
    let skip: Bool?
    let loudnessGainDb: Double?
    let url: String?
    let track: QueueTrack?
    let error: String?
    let errorCode: String?
    let upgradeUrl: String?
    let automaticResume: AutomaticResumePolicy?
    let bounds: PlaybackBounds?
    let position: Double?
    let entryId: String?
    let parts: [QueueTrack]?
    let lyrics: NativeSavedLyrics?
    let kind: String?
    let id: String?
    let timeline: NativeSavedLyrics?
    let subtitleRevision: Int?
    let accountSession: String?
}
