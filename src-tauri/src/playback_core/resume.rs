//! Pure checkpoint resume position and threshold calculations.
//!
//! Aligns with `src-tauri/src/domain/playback.rs`, `src/features/player/resumePolicy.ts`,
//! and `native/ios-player/ios/Sources/ResumePolicy.swift`, extended to respect
//! effective [`PlaybackBounds`] (`D-09`, `L-10`).

use serde::{Deserialize, Serialize};

use super::bounds::{PlaybackBounds, effective_end_ms, effective_start_ms};

/// Maximum configurable duration threshold (60 minutes).
pub const MAX_RESUME_THRESHOLD_MS: u64 = 60 * 60 * 1_000;

/// Minimum saved offset eligible for automatic resume (1 second).
pub const RESUME_START_MIN_MS: u64 = 1_000;

/// Tail safety margin before effective track end where resume resets to start (1 second).
pub const RESUME_END_MARGIN_MS: u64 = 1_000;

/// Elapsed playback threshold after which pressing "Previous" restarts the current track
/// instead of navigating to the previous entry (4 seconds).
pub const PREV_RESTART_THRESHOLD_MS: u64 = 4_000;

/// Automatic checkpoint resume configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumePolicy {
    pub enabled: bool,
    /// Duration threshold in milliseconds. `0` resumes tracks of any duration when `enabled`.
    pub threshold_ms: u64,
    #[serde(default)]
    pub collection: bool,
}

impl Default for ResumePolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            threshold_ms: 0,
            collection: false,
        }
    }
}

/// Errors returned by strict resume calculation when media duration is required
/// to evaluate a positive duration threshold.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResumeError {
    MissingDuration,
}

/// Result of resolving the starting playback position for a track.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeDecision {
    pub position_ms: u64,
    pub resumed_from_checkpoint: bool,
}

/// Normalize a user-provided resume threshold (in milliseconds) to the repo's
/// canonical discrete steps: `None` (disabled), `Some(0)` (all), or `1..=60` minutes.
#[must_use]
pub fn normalize_resume_threshold_ms(threshold_ms: Option<u64>) -> Option<u64> {
    let ms = threshold_ms?;
    if ms == 0 {
        return Some(0);
    }
    let minutes = (ms.saturating_add(30_000)) / 60_000;
    let clamped = minutes.clamp(1, 60);
    Some(clamped * 60_000)
}

/// Returns `true` when automatic checkpoint resume is enabled for a track of `duration_ms`.
#[must_use]
pub const fn should_resume_track(duration_ms: u64, policy: ResumePolicy) -> bool {
    policy.enabled && (policy.threshold_ms == 0 || duration_ms >= policy.threshold_ms)
}

/// Strict resume position calculation matching mobile native players (`ResumePolicy.swift`).
///
/// Returns `Err(ResumeError::MissingDuration)` when `saved_position_ms >= 1_000`,
/// `policy.enabled`, `policy.threshold_ms > 0`, and `duration_ms == 0`.
pub fn calculate_resume_position_strict(
    saved_position_ms: u64,
    duration_ms: u64,
    bounds: Option<PlaybackBounds>,
    policy: ResumePolicy,
) -> Result<ResumeDecision, ResumeError> {
    if saved_position_ms >= RESUME_START_MIN_MS
        && policy.enabled
        && policy.threshold_ms > 0
        && duration_ms == 0
    {
        return Err(ResumeError::MissingDuration);
    }
    Ok(calculate_resume_position(
        saved_position_ms,
        duration_ms,
        bounds,
        policy,
    ))
}

/// Pure deterministic resume start position calculation respecting track duration,
/// threshold policy, short tracks, and effective [`PlaybackBounds`].
///
/// Unlike [`calculate_resume_position_strict`], unknown duration (`duration_ms == 0`)
/// with a positive threshold safely falls back to the effective intro start rather than
/// failing (matching desktop `Policy.swift::desktopStartPosition`).
#[must_use]
pub fn calculate_resume_position(
    saved_position_ms: u64,
    duration_ms: u64,
    bounds: Option<PlaybackBounds>,
    policy: ResumePolicy,
) -> ResumeDecision {
    let start_ms = effective_start_ms(duration_ms, bounds);
    let end_ms = effective_end_ms(duration_ms, bounds);

    // Reject checkpoints within the tail margin of the effective end (including short tracks).
    let within_end = end_ms.is_none_or(|end| {
        end > RESUME_END_MARGIN_MS && saved_position_ms < end - RESUME_END_MARGIN_MS
    });

    let qualifies = should_resume_track(duration_ms, policy)
        && saved_position_ms >= RESUME_START_MIN_MS
        && within_end;

    if qualifies && saved_position_ms > start_ms {
        return ResumeDecision {
            position_ms: saved_position_ms,
            resumed_from_checkpoint: true,
        };
    }

    ResumeDecision {
        position_ms: start_ms,
        resumed_from_checkpoint: false,
    }
}

/// Returns `true` if pressing "Previous" at `position_ms` should restart the current
/// track at its effective start offset rather than moving to the previous queue item.
#[must_use]
pub fn prev_restarts_current(
    position_ms: u64,
    duration_ms: u64,
    bounds: Option<PlaybackBounds>,
) -> bool {
    let start_ms = effective_start_ms(duration_ms, bounds);
    position_ms.saturating_sub(start_ms) > PREV_RESTART_THRESHOLD_MS
}
