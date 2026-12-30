import AVFoundation
import Foundation

func resolveTrackBounds(_ track: QueueTrack?, duration: Double) -> ResolvedPlaybackBounds? {
    guard let bounds = track?.bounds else { return nil }
    let fallbackDuration = track?.durationSeconds ?? 0
    let resolvedDuration = duration > 0 ? duration : fallbackDuration
    return resolvePlaybackBounds(
        startMs: bounds.startMs,
        endMs: bounds.endMs,
        outroMs: bounds.outroMs,
        introSeconds: bounds.introSeconds,
        endSeconds: bounds.endSeconds,
        duration: resolvedDuration
    )
}

func resolveActivePlayTrack(
    args: PlayArgs,
    tracks: [QueueTrack],
    key: String,
    prepared: QueueTrack?
) -> QueueTrack? {
    let supplied = args.track?.id == args.id ? args.track : nil
    let current = prepared?.id == args.id ? prepared : nil
    let matched = tracks.first { $0.queueKey == key } ?? supplied ?? current
    return mergedTrackBounds(matched, fallbacks: [args.bounds, supplied?.bounds, current?.bounds])
}

func mergedTrackBounds(_ track: QueueTrack?, fallbacks: [PlaybackBounds?]) -> QueueTrack? {
    guard var resolved = track else { return nil }
    if resolved.bounds == nil {
        resolved.bounds = fallbacks.compactMap { $0 }.first
    }
    return resolved
}

func shouldAdvanceAtBoundsEnd(_ track: QueueTrack?, duration: Double, position: Double) -> Bool {
    guard let end = resolveTrackBounds(track, duration: duration)?.endSeconds else { return false }
    return position >= end
}

func shouldRestartOnResume(_ track: QueueTrack?, _ duration: Double, _ position: Double, _ didFinish: Bool) -> Bool {
    if didFinish { return true }
    let end = resolveTrackBounds(track, duration: duration)?.endSeconds ?? duration
    return end > 0 && position.isFinite && position >= end - 0.25
}

func applyBoundsToResumePolicy(
    _ policy: AutomaticResumePolicy?,
    bounds: ResolvedPlaybackBounds?
) -> AutomaticResumePolicy? {
    guard var updated = policy else { return nil }
    let currentIntro = updated.introSeconds ?? 0
    if let intro = bounds?.startSeconds, intro > currentIntro {
        updated.introSeconds = intro
    }
    if let end = bounds?.endSeconds {
        updated.endSeconds = min(end, updated.endSeconds ?? end)
    }
    return updated
}

func resolveTrackStartPosition(
    _ startPosition: Double,
    duration: Double,
    policy: AutomaticResumePolicy?,
    bounds: ResolvedPlaybackBounds?,
    applyStandaloneIntro: Bool
) throws -> Double {
    let effectivePolicy = applyBoundsToResumePolicy(policy, bounds: bounds)
    let position = try playbackStartPosition(startPosition, duration: duration, policy: effectivePolicy)
    guard effectivePolicy == nil, applyStandaloneIntro, position == 0 else { return position }
    guard let intro = bounds?.startSeconds, intro > 0 else { return position }
    return intro
}

func effectiveRestartPosition(for track: QueueTrack?, duration: Double) -> Double {
    resolveTrackBounds(track, duration: duration)?.startSeconds ?? 0
}

func displayTitle(for track: QueueTrack?) -> String {
    if let title = track?.displayTitle, !title.isEmpty {
        return title
    }
    return track?.title ?? "BiliMusic"
}

func logPlaybackItemFailure(_ item: AVPlayerItem) {
    guard let error = item.error as NSError? else { return }
    NSLog("BiliMusic audio item failed: %@ (%ld)", error.domain, error.code)
    var underlying = error
    for _ in 0 ..< 4 {
        if let failedURL = underlying.userInfo[NSURLErrorFailingURLErrorKey] as? URL {
            NSLog(
                "BiliMusic failing endpoint: host=%@ port=%ld",
                failedURL.host ?? "",
                failedURL.port ?? 0
            )
        }
        guard let next = underlying.userInfo[NSUnderlyingErrorKey] as? NSError else { break }
        NSLog("BiliMusic underlying audio error: %@ (%ld)", next.domain, next.code)
        underlying = next
    }
}
