package app.bilimusic.player

import org.junit.Assert.assertEquals
import org.junit.Test

class ResumePolicyTest {
    @Test fun totalMediaDurationOverridesMissingAndStaleListMetadata() {
        val policy = AutomaticResumePolicy().apply { thresholdSeconds = 600.0 }
        assertEquals(85.0, playbackStartPosition(85.0, 1800.0, policy), 0.0)
        policy.durationSeconds = 1800.0
        assertEquals(0.0, playbackStartPosition(85.0, 300.0, policy), 0.0)
        assertEquals(0.0, playbackStartPosition(85.0, 599.0, policy), 0.0)
        assertEquals(85.0, playbackStartPosition(85.0, 600.0, policy), 0.0)
        assertEquals(85.0, playbackStartPosition(85.0, 601.0, policy), 0.0)
        assertEquals(85.0, playbackStartPosition(85.0, 0.0, policy), 0.0)
    }

    @Test fun disabledAutomaticCollectionsRestartButExplicitStartsRemainIndependent() {
        val policy = AutomaticResumePolicy().apply { enabled = false }
        assertEquals(0.0, playbackStartPosition(85.0, 1800.0, policy), 0.0)
        policy.collection = true
        assertEquals(0.0, playbackStartPosition(85.0, 120.0, policy), 0.0)
        assertEquals(85.0, playbackStartPosition(85.0, 120.0, null), 0.0)
        policy.enabled = true
        policy.collection = false
        assertEquals(0.0, playbackStartPosition(119.0, 120.0, policy), 0.0)
        assertEquals(0.0, playbackStartPosition(Double.NaN, 120.0, policy), 0.0)
    }

    @Test fun introFloorSurvivesRejectedAutomaticResume() {
        val policy = AutomaticResumePolicy()
        policy.thresholdSeconds = 600.0
        policy.introSeconds = 42.0
        assertEquals(42.0, playbackStartPosition(42.0, 180.0, policy), 0.0)
        assertEquals(42.0, playbackStartPosition(85.0, 180.0, policy), 0.0)
        assertEquals(42.0, playbackStartPosition(0.0, 180.0, policy), 0.0)
        assertEquals(85.0, playbackStartPosition(85.0, 1800.0, policy), 0.0)
        policy.enabled = false
        assertEquals(42.0, playbackStartPosition(85.0, 180.0, policy), 0.0)
        assertEquals(0.0, playbackStartPosition(10.0, 30.0, policy), 0.0)
    }

    @Test fun playbackBoundsHonorMinPlayableSpanAndOutroAdvance() {
        val trimmed = PlaybackBounds(startMs = 10_000L, endMs = 165_000L)
        val resolved = resolvePlaybackBounds(trimmed, 180_000L)!!
        assertEquals(10_000L, resolved.startMs)
        assertEquals(165_000L, resolved.endMs)
        assertEquals(false, shouldAdvanceAtEffectiveEnd(164_999L, 180_000L, trimmed))
        assertEquals(true, shouldAdvanceAtEffectiveEnd(165_000L, 180_000L, trimmed))

        // Tracks <= 5s collapse to untrimmed (MIN_PLAYABLE_SPAN_MS = 5000).
        assertEquals(null, resolvePlaybackBounds(PlaybackBounds(startMs = 2_000L, endMs = 4_000L), 5_000L))

        // Over-trimmed bounds clamp to preserve at least 5s playable span.
        val clamped = resolvePlaybackBounds(PlaybackBounds(startMs = 8_000L, endMs = 10_000L), 12_000L)!!
        assertEquals(7_000L, clamped.startMs)
        assertEquals(null, clamped.endMs)

        // Deferred outroMs resolves once media duration is known.
        val deferred = resolvePlaybackBounds(PlaybackBounds(startMs = 5_000L, outroMs = 15_000L), 120_000L)!!
        assertEquals(5_000L, deferred.startMs)
        assertEquals(105_000L, deferred.endMs)

        // Saved checkpoint within 1s of trimmed end resets to intro floor.
        val policy =
            AutomaticResumePolicy().apply {
                enabled = true
                thresholdSeconds = 0.0
                introSeconds = 5.0
                endSeconds = 170.0
            }
        assertEquals(5.0, playbackStartPosition(169.5, 180.0, policy), 0.0)
        assertEquals(45.0, playbackStartPosition(45.0, 180.0, policy), 0.0)
    }
}
