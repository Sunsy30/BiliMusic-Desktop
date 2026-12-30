//! Canonical domain types separating catalog presentation from audio bindings (`D-02`, `L-12`).

use serde::{Deserialize, Serialize};

use super::bounds::PlaybackBounds;

/// Catalog or user-facing display metadata for a queue item (`D-02`).
///
/// Kept strictly separate from [`AudioBinding`] so refreshing or re-resolving an
/// audio source never overwrites imported catalog metadata (`imported_catalog`) or
/// user-edited titles (`title_overridden`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackPresentation {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_title: Option<String>,
    #[serde(default)]
    pub artist: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<String>,
    /// Marks presentation derived from an imported catalog (`importedPresentation`).
    #[serde(default)]
    pub imported_catalog: bool,
    /// Marks user-edited title/artist/cover overrides.
    #[serde(default)]
    pub title_overridden: bool,
}

impl TrackPresentation {
    /// Returns the preferred human-readable title, falling back to `title`.
    #[must_use]
    pub fn effective_title(&self) -> &str {
        self.display_title
            .as_deref()
            .filter(|value| !value.is_empty())
            .unwrap_or(&self.title)
    }

    /// Returns `true` when this presentation is protected from audio-binding overwrites.
    #[must_use]
    pub const fn is_protected(&self) -> bool {
        self.imported_catalog || self.title_overridden
    }
}

/// Resolution lifecycle status of an [`AudioBinding`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BindingStatus {
    #[default]
    Ready,
    Pending,
    Resolving,
    Unavailable,
}

/// Concrete audio source binding for a queue occurrence (`D-02`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioBinding {
    pub track_id: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub bvid: String,
    #[serde(default)]
    pub cid: u64,
    #[serde(default)]
    pub page: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default)]
    pub binding_version: u64,
    #[serde(default)]
    pub status: BindingStatus,
}

/// A single occurrence in the playback queue (`L-12`, `D-02`, `D-09`).
///
/// Uniquely identified by `queue_entry_id`, allowing the same `binding.track_id`
/// to appear multiple times in one queue without deduplication collisions and
/// cleanly tracking multi-part (`分 P`) placeholder expansion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    pub queue_entry_id: String,
    #[serde(default)]
    pub source_entry_id: String,
    pub presentation: TrackPresentation,
    pub binding: AudioBinding,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<PlaybackBounds>,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub resolve_parts: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_binding: Option<String>,
}

impl QueueItem {
    /// Returns the stable occurrence identity used across queue operations,
    /// shuffle history, and play-next tickets. Falls back to `binding.track_id`
    /// only for legacy snapshots missing `queue_entry_id`.
    #[must_use]
    pub fn occurrence_key(&self) -> &str {
        if self.queue_entry_id.is_empty() {
            &self.binding.track_id
        } else {
            &self.queue_entry_id
        }
    }

    /// Returns `true` when this occurrence is visible and eligible for queue advance.
    #[must_use]
    pub const fn is_visible(&self) -> bool {
        !self.hidden
    }

    /// Merge a refreshed or newly resolved [`AudioBinding`] into this queue item (`D-02`).
    ///
    /// Guarantees:
    /// 1. Rejects stale bindings whose `binding_version` is older than the current binding.
    /// 2. NEVER overwrites `presentation` when `presentation.imported_catalog` or
    ///    `presentation.title_overridden` is set (and never clobbers existing non-empty
    ///    presentation fields even on regular items).
    /// 3. Only backfills empty presentation fields from `fallback_presentation` when
    ///    not protected (e.g. completing an initially empty placeholder).
    /// 4. Preserves `queue_entry_id`, `bounds`, and `checkpoint_binding`.
    pub fn merge_audio_binding(
        &mut self,
        incoming: AudioBinding,
        fallback_presentation: Option<&TrackPresentation>,
    ) -> bool {
        if incoming.binding_version < self.binding.binding_version {
            return false;
        }
        // Pin legacy occurrence identity before replacing `binding.track_id` so
        // `occurrence_key()` never drifts across audio rebinds.
        if self.queue_entry_id.is_empty() && !self.binding.track_id.is_empty() {
            self.queue_entry_id.clone_from(&self.binding.track_id);
        }
        self.binding = incoming;
        if let Some(candidate) = fallback_presentation
            && !self.presentation.is_protected()
        {
            if self.presentation.title.is_empty() && !candidate.title.is_empty() {
                self.presentation.title.clone_from(&candidate.title);
            }
            if self
                .presentation
                .display_title
                .as_deref()
                .is_none_or(str::is_empty)
                && candidate
                    .display_title
                    .as_deref()
                    .is_some_and(|v| !v.is_empty())
            {
                self.presentation
                    .display_title
                    .clone_from(&candidate.display_title);
            }
            if self.presentation.artist.is_empty() && !candidate.artist.is_empty() {
                self.presentation.artist.clone_from(&candidate.artist);
            }
            if self.presentation.album.as_deref().is_none_or(str::is_empty)
                && candidate.album.as_deref().is_some_and(|v| !v.is_empty())
            {
                self.presentation.album.clone_from(&candidate.album);
            }
            if self
                .presentation
                .cover_url
                .as_deref()
                .is_none_or(str::is_empty)
                && candidate
                    .cover_url
                    .as_deref()
                    .is_some_and(|v| !v.is_empty())
            {
                self.presentation.cover_url.clone_from(&candidate.cover_url);
            }
        }
        true
    }

    /// Explicitly replace user-facing presentation metadata (e.g. metadata editor save).
    pub fn update_presentation(&mut self, presentation: TrackPresentation) {
        self.presentation = presentation;
    }

    /// Update per-occurrence trim bounds (`D-09`, `L-10`).
    pub fn set_bounds(&mut self, bounds: Option<PlaybackBounds>) {
        self.bounds = bounds;
    }
}

/// Low-level repeat setting matching frontend/native wire values (`"off"`, `"all"`, `"one"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RepeatMode {
    Off,
    #[default]
    All,
    One,
}

/// Canonical unified playback progression mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PlaybackMode {
    Sequential,
    #[default]
    RepeatAll,
    RepeatOne,
    Shuffle,
}

impl PlaybackMode {
    /// Convert legacy `(repeat_mode, shuffled)` flags into canonical [`PlaybackMode`].
    #[must_use]
    pub const fn from_flags(repeat_mode: RepeatMode, shuffled: bool) -> Self {
        if shuffled {
            Self::Shuffle
        } else {
            match repeat_mode {
                RepeatMode::Off => Self::Sequential,
                RepeatMode::All => Self::RepeatAll,
                RepeatMode::One => Self::RepeatOne,
            }
        }
    }

    /// Convert back to `(RepeatMode, shuffled)` for platform adapters.
    #[must_use]
    pub const fn to_flags(self) -> (RepeatMode, bool) {
        match self {
            Self::Sequential => (RepeatMode::Off, false),
            Self::RepeatAll => (RepeatMode::All, false),
            Self::RepeatOne => (RepeatMode::One, false),
            Self::Shuffle => (RepeatMode::All, true),
        }
    }

    #[must_use]
    pub const fn is_shuffled(self) -> bool {
        matches!(self, Self::Shuffle)
    }
}

/// What caused a queue advance calculation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AdvanceTrigger {
    /// Track naturally ended or hit its effective trimmed end boundary.
    AutoEnd,
    /// User explicitly requested next track.
    ManualNext,
    /// User explicitly requested previous track.
    ManualPrev,
}
