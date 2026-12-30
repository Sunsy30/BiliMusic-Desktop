//! Pure, zero-I/O, bounded-memory deterministic playback queue and rules kernel (`ARCH-04`).
//!
//! This module contains no Tokio, Tauri, SQLite, filesystem, or network dependencies.
//! It serves as the single canonical Rust domain engine for:
//! - Occurrence-keyed playback queue modeling & multi-part (`分 P`) expansion (`L-12`)
//! - Strict separation of catalog presentation vs audio bindings (`D-02`)
//! - Effective trim bounds & trimmed warm-prefetch lead calculation (`D-09`, `L-10`)
//! - Deterministic seeded `ShuffleDeck` with bounded history & diversity scoring
//! - Explicit FIFO/priority `play_next` tickets surviving shuffle & queue mutations
//! - Deterministic advance/previous/repeat planning (`Sequential`, `RepeatAll`, `RepeatOne`, `Shuffle`)
//! - Checkpoint resume position & threshold policy calculation

pub mod bounds;
pub mod model;
pub mod queue;
pub mod resume;
pub mod shuffle;

#[cfg(test)]
mod tests;

pub use bounds::{
    DEFAULT_PREFETCH_LEAD_MS, MAX_TRIM_MS, MIN_PLAYABLE_SPAN_MS, PlaybackBounds, effective_end_ms,
    effective_start_ms, prefetch_trigger_ms, resolve_bounds, should_skip_to_end,
    should_trigger_prefetch,
};
pub use model::{
    AdvanceTrigger, AudioBinding, BindingStatus, PlaybackMode, QueueItem, RepeatMode,
    TrackPresentation,
};
pub use queue::{
    AdvancePlan, MAX_PLAY_NEXT_TICKETS, MAX_QUEUE_ITEMS, PlayNextTicket, PlaybackQueue, QueueError,
    ordered_queue_target,
};
pub use resume::{
    MAX_RESUME_THRESHOLD_MS, PREV_RESTART_THRESHOLD_MS, RESUME_END_MARGIN_MS, RESUME_START_MIN_MS,
    ResumeDecision, ResumeError, ResumePolicy, calculate_resume_position,
    calculate_resume_position_strict, normalize_resume_threshold_ms, prev_restarts_current,
    should_resume_track,
};
pub use shuffle::{
    LcgRng, MAX_SHUFFLE_HISTORY, MAX_SHUFFLE_SNAPSHOT_ITEMS, RandomSource, SHUFFLE_CANDIDATE_COUNT,
    SHUFFLE_DIVERSITY_PREFIX, SHUFFLE_RECENCY_WINDOW, SHUFFLE_SNAPSHOT_VERSION, ShuffleDeck,
    ShuffleItem, ShuffleSnapshot,
};
