//! Pure playback trim bounds (`D-09`, `L-10`) and prefetch trigger calculations.

use serde::{Deserialize, Serialize};

/// Minimum audio span preserved when deriving bounds from intro/outro trim settings.
/// Matches `MIN_PLAYABLE_SPAN_SECONDS = 5` in `src/services/trackTrim.ts`.
pub const MIN_PLAYABLE_SPAN_MS: u64 = 5_000;

/// Maximum per-edge trim clamp (10 hours), matching `clampSeconds` in `src/services/trackTrim.ts`.
pub const MAX_TRIM_MS: u64 = 36_000_000;

/// Default warm prefetch lead window before the effective end boundary (`L-10`).
pub const DEFAULT_PREFETCH_LEAD_MS: u64 = 4_000;

/// Effective playback segment for a queue occurrence or track.
///
/// `start_ms` is the inclusive start offset; `end_ms` is an optional exclusive/stop
/// boundary relative to track start. Invalid bounds (`start_ms >= end_ms`, or
/// `start_ms >= duration_ms` when duration is known) are safely ignored by all
/// evaluation helpers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackBounds {
    pub start_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<u64>,
}

impl PlaybackBounds {
    #[must_use]
    pub const fn new(start_ms: u64, end_ms: Option<u64>) -> Self {
        Self { start_ms, end_ms }
    }

    /// Derive safe [`PlaybackBounds`] from user-configured intro/outro skip durations.
    ///
    /// Guarantees at least [`MIN_PLAYABLE_SPAN_MS`] remains whenever `duration_ms > 0`.
    #[must_use]
    pub fn from_trim_ms(intro_ms: u64, outro_ms: u64, duration_ms: u64) -> Self {
        let raw_intro = intro_ms.min(MAX_TRIM_MS);
        let raw_outro = outro_ms.min(MAX_TRIM_MS);
        if raw_intro == 0 && raw_outro == 0 {
            return Self::default();
        }
        if duration_ms == 0 {
            return Self {
                start_ms: raw_intro,
                end_ms: None,
            };
        }
        let max_total_skip = duration_ms.saturating_sub(MIN_PLAYABLE_SPAN_MS);
        if max_total_skip == 0 {
            return Self::default();
        }
        let start_ms = raw_intro.min(max_total_skip);
        let clamped_outro = raw_outro.min(max_total_skip.saturating_sub(start_ms));
        let end_ms = (clamped_outro > 0).then(|| duration_ms - clamped_outro);
        Self { start_ms, end_ms }
    }

    /// Convenience adapter for whole-second intro/outro trim settings.
    #[must_use]
    pub fn from_trim_seconds(intro_seconds: u64, outro_seconds: u64, duration_ms: u64) -> Self {
        Self::from_trim_ms(
            intro_seconds.saturating_mul(1_000),
            outro_seconds.saturating_mul(1_000),
            duration_ms,
        )
    }
}

/// Normalize `(start_ms, end_ms)` against `duration_ms`.
///
/// If `bounds` are invalid (`start >= effective_end` or `start >= duration_ms`),
/// falls back safely to untrimmed `(0, (duration_ms > 0).then_some(duration_ms))`.
#[must_use]
pub fn resolve_bounds(duration_ms: u64, bounds: Option<PlaybackBounds>) -> (u64, Option<u64>) {
    let default_end = (duration_ms > 0).then_some(duration_ms);
    let Some(bounds) = bounds else {
        return (0, default_end);
    };

    if duration_ms == 0 {
        if let Some(end) = bounds.end_ms
            && bounds.start_ms >= end
        {
            return (0, None);
        }
        return (bounds.start_ms.min(MAX_TRIM_MS), bounds.end_ms);
    }

    let clamped_end = bounds
        .end_ms
        .map_or(duration_ms, |end| end.min(duration_ms));
    if bounds.start_ms >= clamped_end {
        return (0, Some(duration_ms));
    }

    (bounds.start_ms, Some(clamped_end))
}

/// Effective start offset (in milliseconds) to seek to when starting a track.
#[must_use]
pub fn effective_start_ms(duration_ms: u64, bounds: Option<PlaybackBounds>) -> u64 {
    resolve_bounds(duration_ms, bounds).0
}

/// Effective end boundary (in milliseconds), respecting trimmed outro bounds and
/// clamping to `duration_ms` when known.
///
/// Returns `None` only when `duration_ms == 0` and no valid explicit `end_ms` is set.
#[must_use]
pub fn effective_end_ms(duration_ms: u64, bounds: Option<PlaybackBounds>) -> Option<u64> {
    resolve_bounds(duration_ms, bounds).1
}

/// Returns `true` when playback at `position_ms` has reached or passed the effective
/// end boundary (`L-10`, `D-09`).
#[must_use]
pub fn should_skip_to_end(
    position_ms: u64,
    duration_ms: u64,
    bounds: Option<PlaybackBounds>,
) -> bool {
    effective_end_ms(duration_ms, bounds).is_some_and(|end| position_ms >= end)
}

/// Computes the playback position (in milliseconds) at which warm prefetch for the
/// next track should trigger (`L-10`).
///
/// Calculated relative to [`effective_end_ms`] rather than raw `duration_ms`, so
/// tracks with outro trims >= `lead_ms` (e.g. >= 4s) still trigger next-track warm
/// prefetch before advancing. Never returns a position earlier than
/// [`effective_start_ms`].
#[must_use]
pub fn prefetch_trigger_ms(
    duration_ms: u64,
    bounds: Option<PlaybackBounds>,
    lead_ms: u64,
) -> Option<u64> {
    let (start, end) = resolve_bounds(duration_ms, bounds);
    let end = end?;
    if end <= start {
        return None;
    }
    Some(end.saturating_sub(lead_ms).max(start))
}

/// Returns `true` when `position_ms` is inside the warm prefetch window
/// `[prefetch_trigger_ms, effective_end_ms)`.
#[must_use]
pub fn should_trigger_prefetch(
    position_ms: u64,
    duration_ms: u64,
    bounds: Option<PlaybackBounds>,
    lead_ms: u64,
) -> bool {
    let Some(trigger) = prefetch_trigger_ms(duration_ms, bounds, lead_ms) else {
        return false;
    };
    position_ms >= trigger && !should_skip_to_end(position_ms, duration_ms, bounds)
}
