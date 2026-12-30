package app.bilimusic.player

import app.tauri.annotation.InvokeArg
import org.json.JSONObject
import kotlin.math.roundToLong

internal const val MIN_PLAYABLE_SPAN_MS = 5_000L
internal const val MAX_TRIM_MS = 36_000_000L

@InvokeArg
class PlaybackBoundsArg {
    var startMs: Long = 0L
    var endMs: Long? = null
    var outroMs: Long? = null
    var introSeconds: Double = 0.0
    var endSeconds: Double? = null
}

internal data class PlaybackBounds(
    val startMs: Long = 0L,
    val endMs: Long? = null,
    val outroMs: Long? = null,
)

private fun secondsToTrimMs(value: Double?): Long? {
    if (value == null || !value.isFinite() || value <= 0.0) return null
    return (value * 1000.0).roundToLong().coerceIn(0L, MAX_TRIM_MS)
}

private fun optTrimMs(
    json: JSONObject,
    msKey: String,
    secKey: String,
    cap: Boolean = true,
): Long? {
    if (json.has(msKey) && !json.isNull(msKey)) {
        val raw = json.optLong(msKey, 0L).takeIf { it > 0L } ?: return null
        return if (cap) raw.coerceAtMost(MAX_TRIM_MS) else raw
    }
    if (json.has(secKey) && !json.isNull(secKey)) {
        return secondsToTrimMs(json.optDouble(secKey, 0.0))
    }
    return null
}

internal fun parsePlaybackBounds(json: JSONObject?): PlaybackBounds? {
    if (json == null) return null
    val startMs = optTrimMs(json, "startMs", "introSeconds") ?: 0L
    val endMs = optTrimMs(json, "endMs", "endSeconds", cap = false)
    val outroMs =
        if (json.has("outroMs") && !json.isNull("outroMs")) {
            json.optLong("outroMs", 0L).takeIf { it > 0L }?.coerceAtMost(MAX_TRIM_MS)
        } else {
            null
        }
    if (startMs <= 0L && endMs == null && outroMs == null) return null
    return PlaybackBounds(startMs = startMs, endMs = endMs, outroMs = outroMs)
}

internal fun fromTrimMs(
    introMs: Long,
    outroMs: Long,
    durationMs: Long,
): PlaybackBounds? {
    val rawIntro = introMs.coerceIn(0L, MAX_TRIM_MS)
    val rawOutro = outroMs.coerceIn(0L, MAX_TRIM_MS)
    if (rawIntro == 0L && rawOutro == 0L) return null
    if (durationMs <= 0L) {
        return PlaybackBounds(startMs = rawIntro, endMs = null, outroMs = rawOutro.takeIf { it > 0L })
    }
    val maxTotalSkip = (durationMs - MIN_PLAYABLE_SPAN_MS).coerceAtLeast(0L)
    if (maxTotalSkip == 0L) return null
    val startMs = minOf(rawIntro, maxTotalSkip)
    val clampedOutro = minOf(rawOutro, (maxTotalSkip - startMs).coerceAtLeast(0L))
    val endMs = if (clampedOutro > 0L) durationMs - clampedOutro else null
    if (startMs == 0L && endMs == null) return null
    return PlaybackBounds(startMs = startMs, endMs = endMs)
}

/** Normalize trim bounds against [durationMs], matching `playback_core::bounds` (`D-09`). */
internal fun resolvePlaybackBounds(
    bounds: PlaybackBounds?,
    durationMs: Long,
): PlaybackBounds? {
    if (bounds == null) return null
    val rawStart = bounds.startMs.coerceIn(0L, MAX_TRIM_MS)
    val rawEnd = bounds.endMs?.takeIf { it > 0L }
    val rawOutro = bounds.outroMs?.takeIf { it > 0L }?.coerceAtMost(MAX_TRIM_MS)
    if (durationMs <= 0L) {
        if (rawEnd != null && rawStart >= rawEnd) return null
        if (rawStart == 0L && rawEnd == null && rawOutro == null) return null
        return PlaybackBounds(startMs = rawStart, endMs = rawEnd, outroMs = rawOutro)
    }
    if (durationMs <= MIN_PLAYABLE_SPAN_MS) return null
    if (rawEnd == null && rawOutro != null) return fromTrimMs(rawStart, rawOutro, durationMs)
    if (rawEnd != null) {
        val clampedEnd = minOf(rawEnd, durationMs)
        if (rawStart >= clampedEnd) return null
        if (clampedEnd - rawStart < MIN_PLAYABLE_SPAN_MS) {
            return fromTrimMs(rawStart, (durationMs - clampedEnd).coerceAtLeast(0L), durationMs)
        }
        val effectiveEnd = clampedEnd.takeIf { it < durationMs }
        if (rawStart == 0L && effectiveEnd == null) return null
        return PlaybackBounds(startMs = rawStart, endMs = effectiveEnd)
    }
    return fromTrimMs(rawStart, 0L, durationMs)
}

internal fun shouldAdvanceAtEffectiveEnd(
    positionMs: Long,
    durationMs: Long,
    bounds: PlaybackBounds?,
): Boolean {
    val endMs = resolvePlaybackBounds(bounds, durationMs)?.endMs ?: return false
    return positionMs >= endMs
}

@InvokeArg
class AutomaticResumePolicy {
    var enabled: Boolean = true
    var thresholdSeconds: Double = 0.0
    var collection: Boolean = false
    var durationSeconds: Double = 0.0
    var introSeconds: Double = 0.0
    var endSeconds: Double = 0.0
}

internal fun playbackStartPosition(
    position: Double,
    duration: Double,
    policy: AutomaticResumePolicy?,
): Double {
    if (!position.isFinite() || position < 0) return 0.0
    if (policy == null) return position
    val total = if (duration.isFinite() && duration > 0) duration else policy.durationSeconds
    check(!(position >= 1 && policy.enabled && policy.thresholdSeconds > 0 && !(total.isFinite() && total > 0))) { "无法读取视频总时长，请重新播放" }
    val resume = policy.enabled && (policy.thresholdSeconds <= 0 || (total.isFinite() && total >= policy.thresholdSeconds))
    val end =
        if (policy.endSeconds.isFinite() && policy.endSeconds > 0) {
            if (total.isFinite() && total > 0) minOf(total, policy.endSeconds) else policy.endSeconds
        } else {
            total
        }
    val start = if (resume && position >= 1 && (!end.isFinite() || end <= 0 || position < end - 1)) position else 0.0
    val intro = policy.introSeconds
    val introValid = intro.isFinite() && intro > 0 && (!end.isFinite() || end <= 0 || intro < end - 1)
    return if (introValid) maxOf(start, intro) else start
}
