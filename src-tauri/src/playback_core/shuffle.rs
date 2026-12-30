//! Pure deterministic shuffle deck and bounded history (`ShuffleDeck`).
//!
//! Preserves exact behavioral parity with `src/domain/shuffle.ts`,
//! `native/ios-player/ios/Sources/ShuffleDeck.swift`, and
//! `native/android-player/android/src/main/java/ShuffleDeck.kt`, including the
//! multi-candidate Fisher–Yates freshness + artist/BV diversity scoring algorithm.

use std::collections::{BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};

/// Current serialized snapshot schema version.
pub const SHUFFLE_SNAPSHOT_VERSION: u32 = 1;

/// Maximum retained shuffle playback history length (bounded memory invariant).
pub const MAX_SHUFFLE_HISTORY: usize = 200;

/// Maximum accepted items per snapshot array when restoring persisted state.
pub const MAX_SHUFFLE_SNAPSHOT_ITEMS: usize = 10_000;

/// Number of recent plays factored into round freshness scoring.
pub const SHUFFLE_RECENCY_WINDOW: usize = 50;

/// Prefix length scored for diversity across candidate permutations.
pub const SHUFFLE_DIVERSITY_PREFIX: usize = 128;

/// Number of unbiased Fisher–Yates candidates scored per round.
pub const SHUFFLE_CANDIDATE_COUNT: usize = 4;

/// Source of unit floats in `[0.0, 1.0)` for deterministic shuffle execution.
pub trait RandomSource {
    fn next_unit(&mut self) -> f64;
}

/// Deterministic 32-bit LCG matching `tests/shuffle.test.mjs` and `tests/fixtures/shuffle.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LcgRng {
    state: u32,
}

impl LcgRng {
    #[must_use]
    pub const fn new(seed: u64) -> Self {
        Self { state: seed as u32 }
    }

    #[must_use]
    pub const fn from_state(state: u32) -> Self {
        Self { state }
    }

    #[must_use]
    pub const fn state(&self) -> u32 {
        self.state
    }
}

impl RandomSource for LcgRng {
    fn next_unit(&mut self) -> f64 {
        self.state = self
            .state
            .wrapping_mul(1_664_525)
            .wrapping_add(1_013_904_223);
        f64::from(self.state) / 4_294_967_296.0
    }
}

/// Minimal metadata required by [`ShuffleDeck`] to score diversity without coupling
/// to transport or storage representations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShuffleItem {
    pub id: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub bvid: String,
}

/// Serializable, bounded snapshot of [`ShuffleDeck`] state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShuffleSnapshot {
    pub version: u32,
    pub remaining: Vec<String>,
    pub played: Vec<String>,
    pub history: Vec<String>,
    pub cursor: i32,
}

/// Deterministic, bounded-memory shuffle deck with round coverage, freshness scoring,
/// and navigable playback history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShuffleDeck {
    remaining: Vec<String>,
    played: BTreeSet<String>,
    history: Vec<String>,
    cursor: i32,
    items: Vec<ShuffleItem>,
}

impl Default for ShuffleDeck {
    fn default() -> Self {
        Self::new()
    }
}

impl ShuffleDeck {
    #[must_use]
    pub fn new() -> Self {
        Self {
            remaining: Vec::new(),
            played: BTreeSet::new(),
            history: Vec::new(),
            cursor: -1,
            items: Vec::new(),
        }
    }

    /// Restore a deck from a persisted [`ShuffleSnapshot`].
    ///
    /// Malformed or out-of-bounds snapshots are safely ignored (returning an empty deck)
    /// so corrupt persisted state can never panic or exceed memory bounds.
    #[must_use]
    pub fn from_snapshot(saved: &ShuffleSnapshot) -> Self {
        let mut deck = Self::new();
        deck.restore(saved);
        deck
    }

    /// Apply a persisted snapshot if valid; otherwise leaves the deck unchanged.
    pub fn restore(&mut self, saved: &ShuffleSnapshot) -> bool {
        if saved.version != SHUFFLE_SNAPSHOT_VERSION {
            return false;
        }
        if saved.remaining.len() > MAX_SHUFFLE_SNAPSHOT_ITEMS
            || saved.played.len() > MAX_SHUFFLE_SNAPSHOT_ITEMS
            || saved.history.len() > MAX_SHUFFLE_SNAPSHOT_ITEMS
        {
            return false;
        }
        let history_len = saved.history.len() as i32;
        if saved.cursor < -1 || saved.cursor >= history_len {
            return false;
        }

        let mut seen = HashSet::with_capacity(saved.remaining.len());
        self.remaining = saved
            .remaining
            .iter()
            .filter(|id| seen.insert((*id).clone()))
            .cloned()
            .collect();
        self.played = saved.played.iter().cloned().collect();

        let drop_count = saved.history.len().saturating_sub(MAX_SHUFFLE_HISTORY);
        self.history = saved.history[drop_count..].to_vec();
        self.cursor = (saved.cursor - drop_count as i32).max(-1);
        true
    }

    /// Export a serializable snapshot of the current deck state.
    #[must_use]
    pub fn snapshot(&self) -> ShuffleSnapshot {
        ShuffleSnapshot {
            version: SHUFFLE_SNAPSHOT_VERSION,
            remaining: self.remaining.clone(),
            played: self.played.iter().cloned().collect(),
            history: self.history.clone(),
            cursor: self.cursor,
        }
    }

    /// Clone deck state without mutating the original (used for speculative planning).
    #[must_use]
    pub fn fork(&self) -> Self {
        Self {
            remaining: self.remaining.clone(),
            played: self.played.clone(),
            history: self.history.clone(),
            cursor: self.cursor,
            items: Vec::new(),
        }
    }

    /// Clear all rounds, history, and cached item metadata.
    pub fn reset(&mut self) {
        self.remaining.clear();
        self.played.clear();
        self.history.clear();
        self.cursor = -1;
        self.items.clear();
    }

    #[must_use]
    pub fn remaining(&self) -> &[String] {
        &self.remaining
    }

    #[must_use]
    pub fn history(&self) -> &[String] {
        &self.history
    }

    #[must_use]
    pub fn cursor(&self) -> i32 {
        self.cursor
    }

    /// Synchronize deck state with the current queue items and active occurrence ID.
    ///
    /// - Deduplicates items by first occurrence of non-empty `id`.
    /// - Prunes removed items from `history`, `played`, and `remaining` while preserving
    ///   existing relative order.
    /// - Inserts newly added items into `remaining` without resetting the active round.
    /// - Pins `current` at the history cursor (branching forward history on manual jump)
    ///   and removes it from `remaining`.
    pub fn observe<R: RandomSource>(
        &mut self,
        incoming: &[ShuffleItem],
        current: &str,
        rng: &mut R,
    ) {
        let mut seen = HashSet::with_capacity(incoming.len());
        self.items = incoming
            .iter()
            .filter(|item| !item.id.is_empty() && seen.insert(item.id.as_str()))
            .cloned()
            .collect();

        let valid: HashSet<&str> = self.items.iter().map(|item| item.id.as_str()).collect();

        let prefix_end = usize::try_from(self.cursor + 1)
            .unwrap_or(0)
            .min(self.history.len());
        let before = self.history[..prefix_end]
            .iter()
            .filter(|id| valid.contains(id.as_str()))
            .count();
        self.history.retain(|id| valid.contains(id.as_str()));
        self.cursor = before as i32 - 1;

        self.played.retain(|id| valid.contains(id.as_str()));
        self.remaining
            .retain(|id| valid.contains(id.as_str()) && !self.played.contains(id));

        let pending: HashSet<&str> = self.remaining.iter().map(String::as_str).collect();
        let added: Vec<String> = self
            .items
            .iter()
            .filter(|item| !self.played.contains(&item.id) && !pending.contains(item.id.as_str()))
            .map(|item| item.id.clone())
            .collect();

        let ordered = self.order(&added, current, rng);
        if self.remaining.is_empty() {
            self.remaining = ordered;
        } else {
            for id in ordered {
                let pos = draw_index(self.remaining.len() + 1, rng);
                self.remaining.insert(pos, id);
            }
        }

        let current_matches_cursor = usize::try_from(self.cursor)
            .ok()
            .and_then(|idx| self.history.get(idx))
            .is_some_and(|id| id == current);

        if valid.contains(current) && !current_matches_cursor {
            let keep = usize::try_from(self.cursor + 1)
                .unwrap_or(0)
                .min(self.history.len());
            self.history.truncate(keep);
            self.history.push(current.to_owned());
            self.cursor = self.history.len() as i32 - 1;
            self.played.insert(current.to_owned());
            self.remaining.retain(|id| id != current);
            self.trim_history();
        }
    }

    /// Compute the next (`direction >= 0`) or previous (`direction < 0`) target ID,
    /// updating deck state deterministically.
    pub fn target<R: RandomSource>(
        &mut self,
        incoming: &[ShuffleItem],
        current: &str,
        direction: i32,
        skipped: Option<&BTreeSet<String>>,
        rng: &mut R,
    ) -> Option<String> {
        self.observe(incoming, current, rng);
        if self.items.is_empty() {
            return None;
        }

        if direction < 0 {
            if self.history.is_empty() {
                self.cursor = -1;
                return None;
            }
            self.cursor = (self.cursor - 1).max(0);
            return usize::try_from(self.cursor)
                .ok()
                .and_then(|idx| self.history.get(idx).cloned());
        }

        let start = usize::try_from(self.cursor + 1).unwrap_or(0);
        for idx in start..self.history.len() {
            let candidate = &self.history[idx];
            if skipped.is_some_and(|set| set.contains(candidate)) {
                continue;
            }
            self.cursor = idx as i32;
            return Some(candidate.clone());
        }

        let remaining_exhausted = self.remaining.is_empty()
            || skipped.is_some_and(|set| {
                !set.is_empty() && self.remaining.iter().all(|id| set.contains(id))
            });
        if remaining_exhausted {
            self.played.clear();
            let all_ids: Vec<String> = self.items.iter().map(|item| item.id.clone()).collect();
            self.remaining = self.order(&all_ids, current, rng);
        }

        let next_index = match skipped {
            Some(set) if !set.is_empty() => self.remaining.iter().position(|id| !set.contains(id)),
            _ => (!self.remaining.is_empty()).then_some(0),
        }?;

        let next = self.remaining.remove(next_index);
        self.played.insert(next.clone());
        let keep = usize::try_from(self.cursor + 1)
            .unwrap_or(0)
            .min(self.history.len());
        self.history.truncate(keep);
        self.history.push(next.clone());
        self.cursor = self.history.len() as i32 - 1;
        self.trim_history();
        Some(next)
    }

    fn trim_history(&mut self) {
        if self.history.len() > MAX_SHUFFLE_HISTORY {
            let extra = self.history.len() - MAX_SHUFFLE_HISTORY;
            self.history.drain(..extra);
            self.cursor -= extra as i32;
        }
    }

    fn order<R: RandomSource>(&self, ids: &[String], current: &str, rng: &mut R) -> Vec<String> {
        if ids.len() < 2 {
            return ids.to_vec();
        }
        let by_id: HashMap<&str, &ShuffleItem> = self
            .items
            .iter()
            .map(|item| (item.id.as_str(), item))
            .collect();

        let mut recent: HashMap<&str, usize> = HashMap::new();
        if self.cursor >= 0 {
            let end = (self.cursor as usize + 1).min(self.history.len());
            let start = end.saturating_sub(SHUFFLE_RECENCY_WINDOW);
            for (offset, id) in self.history[start..end].iter().enumerate() {
                recent.insert(id.as_str(), offset + 1);
            }
        }

        let mut best: Vec<String> = Vec::new();
        let mut best_score = f64::INFINITY;

        for _ in 0..SHUFFLE_CANDIDATE_COUNT {
            let mut rows = ids.to_vec();
            for i in (1..rows.len()).rev() {
                let j = draw_index(i + 1, rng);
                rows.swap(i, j);
            }
            if rows[0] == current
                && let Some(swap_idx) = rows.iter().position(|id| id != current)
                && swap_idx > 0
            {
                rows.swap(0, swap_idx);
            }

            let mut score = 0.0_f64;
            let mut previous = by_id.get(current).copied();
            let prefix = rows.len().min(SHUFFLE_DIVERSITY_PREFIX);
            for (index, row_id) in rows.iter().enumerate().take(prefix) {
                let item = by_id.get(row_id.as_str()).copied();
                let weight = (prefix - index) as f64;
                let recency = recent.get(row_id.as_str()).copied().unwrap_or(0) as f64;
                score += weight * recency * 4.0;
                if let Some(current_item) = item {
                    if !current_item.bvid.is_empty()
                        && previous.is_some_and(|prev| prev.bvid == current_item.bvid)
                    {
                        score += weight * 240.0;
                    }
                    let artist = normalized_artist(&current_item.artist);
                    if !artist.is_empty()
                        && previous.is_some_and(|prev| normalized_artist(&prev.artist) == artist)
                    {
                        score += weight * 100.0;
                    }
                }
                previous = item;
            }

            if score < best_score {
                best = rows;
                best_score = score;
            }
        }

        best
    }
}

fn draw_index<R: RandomSource>(upper_exclusive: usize, rng: &mut R) -> usize {
    let n = rng.next_unit();
    let unit = if n.is_finite() {
        n.clamp(0.0, 0.999_999_999_999_999_9)
    } else {
        0.0
    };
    let idx = (unit * upper_exclusive as f64).floor() as usize;
    idx.min(upper_exclusive.saturating_sub(1))
}

fn normalized_artist(artist: &str) -> String {
    let value = artist.trim().to_lowercase();
    match value.as_str() {
        "歌手未知" | "未知歌手" | "unknown" | "unknown artist" => String::new(),
        _ => value,
    }
}
