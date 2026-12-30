import Foundation

let minPlayableSpanSeconds: Double = 5
let maxTrimSeconds: Double = 36000

struct ResolvedPlaybackBounds: Equatable {
    let startSeconds: Double
    let endSeconds: Double?
}

private func trimSecondsFrom(ms: Int64?, seconds: Double?) -> Double? {
    if let ms, ms > 0 {
        return min(maxTrimSeconds, Double(ms) / 1000.0)
    }
    if let seconds, seconds.isFinite, seconds > 0 {
        return min(maxTrimSeconds, seconds)
    }
    return nil
}

private func boundsFromTrim(introSeconds: Double, outroSeconds: Double, duration: Double) -> ResolvedPlaybackBounds? {
    let rawIntro = introSeconds.isFinite && introSeconds > 0 ? min(maxTrimSeconds, introSeconds) : 0
    let rawOutro = outroSeconds.isFinite && outroSeconds > 0 ? min(maxTrimSeconds, outroSeconds) : 0
    if rawIntro == 0, rawOutro == 0 { return nil }
    guard duration.isFinite, duration > 0 else {
        return ResolvedPlaybackBounds(startSeconds: rawIntro, endSeconds: nil)
    }
    let maxTotalSkip = max(0, duration - minPlayableSpanSeconds)
    if maxTotalSkip <= 0 { return nil }
    let start = min(rawIntro, maxTotalSkip)
    let clampedOutro = min(rawOutro, max(0, maxTotalSkip - start))
    let end: Double? = clampedOutro > 0 ? duration - clampedOutro : nil
    if start == 0, end == nil { return nil }
    return ResolvedPlaybackBounds(startSeconds: start, endSeconds: end)
}

/// Normalize trim bounds against `duration`, matching `playback_core::bounds` (`D-09`).
func resolvePlaybackBounds(
    startMs: Int64?,
    endMs: Int64?,
    outroMs: Int64?,
    introSeconds: Double?,
    endSeconds: Double?,
    duration: Double
) -> ResolvedPlaybackBounds? {
    let rawStart = trimSecondsFrom(ms: startMs, seconds: introSeconds) ?? 0
    let rawEnd = trimSecondsFrom(ms: endMs, seconds: endSeconds)
    let rawOutro = trimSecondsFrom(ms: outroMs, seconds: nil)
    if rawStart == 0, rawEnd == nil, rawOutro == nil { return nil }

    guard duration.isFinite, duration > 0 else {
        if let rawEnd, rawStart >= rawEnd { return nil }
        return ResolvedPlaybackBounds(startSeconds: rawStart, endSeconds: rawEnd)
    }
    if duration <= minPlayableSpanSeconds { return nil }
    if rawEnd == nil, let rawOutro {
        return boundsFromTrim(introSeconds: rawStart, outroSeconds: rawOutro, duration: duration)
    }
    if let rawEnd {
        let clampedEnd = min(rawEnd, duration)
        if rawStart >= clampedEnd { return nil }
        if clampedEnd - rawStart < minPlayableSpanSeconds {
            let outro = max(0, duration - clampedEnd)
            return boundsFromTrim(introSeconds: rawStart, outroSeconds: outro, duration: duration)
        }
        let effectiveEnd: Double? = clampedEnd < duration ? clampedEnd : nil
        if rawStart == 0, effectiveEnd == nil { return nil }
        return ResolvedPlaybackBounds(startSeconds: rawStart, endSeconds: effectiveEnd)
    }
    return boundsFromTrim(introSeconds: rawStart, outroSeconds: 0, duration: duration)
}

struct AutomaticResumePolicy: Codable {
    let enabled: Bool
    let thresholdSeconds: Double
    let collection: Bool
    let durationSeconds: Double
    var introSeconds: Double?
    var endSeconds: Double?
}

enum ResumePositionError: LocalizedError {
    case missingDuration
    var errorDescription: String? {
        "无法读取视频总时长，请重新播放"
    }
}

func playbackStartPosition(_ position: Double, duration: Double, policy: AutomaticResumePolicy?) throws -> Double {
    guard position.isFinite, position >= 0 else { return 0 }
    guard let policy else { return position }
    let total = duration.isFinite && duration > 0 ? duration : policy.durationSeconds
    if position >= 1, policy.enabled, policy.thresholdSeconds > 0, !(total.isFinite && total > 0) {
        throw ResumePositionError.missingDuration
    }
    let resume = policy.enabled && (policy.thresholdSeconds <= 0 || total.isFinite && total >= policy.thresholdSeconds)
    let end: Double
    if let policyEnd = policy.endSeconds, policyEnd.isFinite, policyEnd > 0 {
        end = total.isFinite && total > 0 ? min(total, policyEnd) : policyEnd
    } else {
        end = total
    }
    let start = resume && position >= 1 && (!end.isFinite || end <= 0 || position < end - 1) ? position : 0
    guard let intro = policy.introSeconds, intro.isFinite, intro > 0,
          !end.isFinite || end <= 0 || intro < end - 1 else { return start }
    return max(start, intro)
}
