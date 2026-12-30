//! Deterministic playback queue state machine (`L-12`, `D-02`, `D-09`, `L-10`).
//!
//! Pure, zero-I/O, bounded-memory Rust state machine unifying:
//! - Occurrence-keyed queue identity (`queue_entry_id`, supporting duplicates & multi-part expansion)
//! - Explicit FIFO/priority `play_next` tickets surviving shuffle and queue removals
//! - Deterministic `ShuffleDeck` + bounded history + reproducible `LcgRng`
//! - `Sequential`, `RepeatAll`, `RepeatOne`, and `Shuffle` advance planning for
//!   `AutoEnd`, `ManualNext`, and `ManualPrev`.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::bounds::PlaybackBounds;
use super::model::{AdvanceTrigger, AudioBinding, PlaybackMode, QueueItem, TrackPresentation};
use super::shuffle::{LcgRng, ShuffleDeck, ShuffleItem, ShuffleSnapshot};

/// Upper bound on queue items (matches sync/playlist/native mirror capacity).
pub const MAX_QUEUE_ITEMS: usize = 10_000;

/// Upper bound on queued `play_next` priority tickets.
pub const MAX_PLAY_NEXT_TICKETS: usize = 1_000;

/// A single queued "Play Next" request keyed by occurrence identity (`queue_entry_id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayNextTicket {
    pub queue_entry_id: String,
    pub ticket: u64,
}

/// Errors returned by validated queue structural mutations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QueueError {
    EntryNotFound,
    EntryHidden,
    InvalidPermutation,
    PlayNextCapacityExceeded,
    NotExpandablePlaceholder,
}

/// Output of [`PlaybackQueue::plan_next`] and [`PlaybackQueue::apply_advance`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvancePlan {
    pub target_entry_id: Option<String>,
    pub restart_current: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consumed_play_next: Option<PlayNextTicket>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deck_snapshot: Option<ShuffleSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_rng_state: Option<u32>,
}

/// Resolve the next/previous visible entry in source order while retaining the
/// audible row's position even if it was hidden from `visible`.
///
/// Mirrors `orderedQueueTarget` in `src/domain/contentVisibility.ts` and
/// `native/ios-player/ios/Sources/QueueOrder.swift`.
#[must_use]
pub fn ordered_queue_target(
    order: &[&str],
    visible: &[&str],
    current: &str,
    direction: i32,
    wrap: bool,
) -> Option<String> {
    if visible.is_empty() {
        return None;
    }
    let sequence = if visible.contains(&current) {
        visible
    } else {
        order
    };
    let Some(index) = sequence.iter().position(|id| *id == current) else {
        return if direction > 0 {
            visible.first().map(|s| (*s).to_owned())
        } else {
            visible.last().map(|s| (*s).to_owned())
        };
    };

    let available: HashSet<&str> = visible.iter().copied().collect();
    let candidate = if direction > 0 {
        sequence[index + 1..]
            .iter()
            .find(|id| available.contains(*id))
    } else {
        sequence[..index]
            .iter()
            .rev()
            .find(|id| available.contains(*id))
    };

    if let Some(next) = candidate {
        return Some((*next).to_owned());
    }

    if wrap {
        if direction > 0 {
            visible.first().map(|s| (*s).to_owned())
        } else {
            visible.last().map(|s| (*s).to_owned())
        }
    } else {
        None
    }
}

/// Pure deterministic playback queue state machine.
#[derive(Debug, Clone)]
pub struct PlaybackQueue {
    items: Vec<QueueItem>,
    current_entry_id: Option<String>,
    mode: PlaybackMode,
    play_next: Vec<PlayNextTicket>,
    next_ticket_seq: u64,
    shuffle_deck: ShuffleDeck,
    rng: LcgRng,
    revision: u64,
}

impl PlaybackQueue {
    #[must_use]
    pub fn new(seed: u64) -> Self {
        Self {
            items: Vec::new(),
            current_entry_id: None,
            mode: PlaybackMode::RepeatAll,
            play_next: Vec::new(),
            next_ticket_seq: 0,
            shuffle_deck: ShuffleDeck::new(),
            rng: LcgRng::new(seed),
            revision: 1,
        }
    }

    /// Construct a queue initialized with `items`, optional `current_entry_id`,
    /// playback `mode`, and deterministic PRNG `seed`.
    ///
    /// Deduplicates strictly by `occurrence_key()` (`queue_entry_id`), NEVER by
    /// `binding.track_id` (`L-12`), so repeated occurrences of the same track are
    /// preserved cleanly.
    #[must_use]
    pub fn with_items(
        items: Vec<QueueItem>,
        current_entry_id: Option<String>,
        mode: PlaybackMode,
        seed: u64,
    ) -> Self {
        let mut queue = Self::new(seed);
        queue.mode = mode;
        let mut seen = HashSet::with_capacity(items.len().min(MAX_QUEUE_ITEMS));
        for item in items {
            if queue.items.len() >= MAX_QUEUE_ITEMS {
                break;
            }
            let key = item.occurrence_key().to_owned();
            if key.is_empty() || !seen.insert(key) {
                continue;
            }
            queue.items.push(item);
        }
        queue.current_entry_id = current_entry_id.filter(|id| seen.contains(id));
        if queue.mode.is_shuffled() {
            queue.observe_shuffle();
        }
        queue
    }

    #[must_use]
    pub fn items(&self) -> &[QueueItem] {
        &self.items
    }

    #[must_use]
    pub fn visible_items(&self) -> Vec<&QueueItem> {
        self.items.iter().filter(|item| item.is_visible()).collect()
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.items.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    #[must_use]
    pub const fn revision(&self) -> u64 {
        self.revision
    }

    #[must_use]
    pub const fn mode(&self) -> PlaybackMode {
        self.mode
    }

    #[must_use]
    pub fn current_entry_id(&self) -> Option<&str> {
        self.current_entry_id.as_deref()
    }

    #[must_use]
    pub fn current_item(&self) -> Option<&QueueItem> {
        let id = self.current_entry_id.as_deref()?;
        self.find_by_entry_id(id)
    }

    #[must_use]
    pub fn find_by_entry_id(&self, queue_entry_id: &str) -> Option<&QueueItem> {
        self.items
            .iter()
            .find(|item| item.occurrence_key() == queue_entry_id)
    }

    pub fn find_by_entry_id_mut(&mut self, queue_entry_id: &str) -> Option<&mut QueueItem> {
        self.items
            .iter_mut()
            .find(|item| item.occurrence_key() == queue_entry_id)
    }

    #[must_use]
    pub fn play_next_tickets(&self) -> &[PlayNextTicket] {
        &self.play_next
    }

    #[must_use]
    pub fn shuffle_snapshot(&self) -> Option<ShuffleSnapshot> {
        self.mode
            .is_shuffled()
            .then(|| self.shuffle_deck.snapshot())
    }

    /// Change playback progression mode.
    ///
    /// Enabling `Shuffle` resets the deck and immediately pins the current item at
    /// history index 0 so it is excluded from the remaining round. Leaving `Shuffle`
    /// resets the deck.
    pub fn set_mode(&mut self, mode: PlaybackMode) {
        if self.mode == mode {
            return;
        }
        let was_shuffled = self.mode.is_shuffled();
        self.mode = mode;
        if mode.is_shuffled() && !was_shuffled {
            self.shuffle_deck.reset();
            self.observe_shuffle();
        } else if !mode.is_shuffled() && was_shuffled {
            self.shuffle_deck.reset();
        }
        self.revision += 1;
    }

    /// Restore a persisted [`ShuffleSnapshot`] into the deck.
    pub fn restore_shuffle_snapshot(&mut self, snapshot: &ShuffleSnapshot) -> bool {
        let ok = self.shuffle_deck.restore(snapshot);
        if ok && self.mode.is_shuffled() {
            self.observe_shuffle();
        }
        ok
    }

    /// Explicitly select the currently playing occurrence by `queue_entry_id`.
    ///
    /// Consumes any matching `play_next` ticket and records the jump in shuffle history.
    pub fn set_current(&mut self, queue_entry_id: &str) -> bool {
        if self.find_by_entry_id(queue_entry_id).is_none() {
            return false;
        }
        self.current_entry_id = Some(queue_entry_id.to_owned());
        self.play_next
            .retain(|ticket| ticket.queue_entry_id != queue_entry_id);
        if self.mode.is_shuffled() {
            self.observe_shuffle();
        }
        self.revision += 1;
        true
    }

    /// Append a `queue_entry_id` to the FIFO `play_next` priority queue.
    ///
    /// Duplicate requests for the same `queue_entry_id` return the existing ticket
    /// without duplicating entries.
    pub fn enqueue_play_next(
        &mut self,
        queue_entry_id: &str,
    ) -> Result<PlayNextTicket, QueueError> {
        let item = self
            .find_by_entry_id(queue_entry_id)
            .ok_or(QueueError::EntryNotFound)?;
        if !item.is_visible() {
            return Err(QueueError::EntryHidden);
        }
        if let Some(existing) = self
            .play_next
            .iter()
            .find(|entry| entry.queue_entry_id == queue_entry_id)
        {
            return Ok(existing.clone());
        }
        if self.play_next.len() >= MAX_PLAY_NEXT_TICKETS {
            return Err(QueueError::PlayNextCapacityExceeded);
        }
        self.next_ticket_seq += 1;
        let ticket = PlayNextTicket {
            queue_entry_id: queue_entry_id.to_owned(),
            ticket: self.next_ticket_seq,
        };
        self.play_next.push(ticket.clone());
        self.revision += 1;
        Ok(ticket)
    }

    /// Prepend a batch of `queue_entry_id`s at the front of `play_next` in their given
    /// order (matching "Play Next" insertion of a multi-selection ahead of older tickets).
    ///
    /// Runs in `O(N + M)` time and caps both the returned tickets and `next_ticket_seq`
    /// increments to [`MAX_PLAY_NEXT_TICKETS`].
    pub fn prepend_play_next_batch(&mut self, queue_entry_ids: &[&str]) -> Vec<PlayNextTicket> {
        let visible_keys: HashSet<&str> = self
            .items
            .iter()
            .filter(|item| item.is_visible())
            .map(QueueItem::occurrence_key)
            .collect();
        let cap = queue_entry_ids.len().min(MAX_PLAY_NEXT_TICKETS);
        let mut inserted = Vec::with_capacity(cap);
        let mut seen = HashSet::with_capacity(cap);
        for &id in queue_entry_ids {
            if inserted.len() >= MAX_PLAY_NEXT_TICKETS {
                break;
            }
            if !visible_keys.contains(id) || !seen.insert(id) {
                continue;
            }
            self.next_ticket_seq += 1;
            inserted.push(PlayNextTicket {
                queue_entry_id: id.to_owned(),
                ticket: self.next_ticket_seq,
            });
        }
        if inserted.is_empty() {
            return inserted;
        }
        let inserted_ids: HashSet<&str> =
            inserted.iter().map(|t| t.queue_entry_id.as_str()).collect();
        let mut combined = inserted.clone();
        for existing in &self.play_next {
            if combined.len() >= MAX_PLAY_NEXT_TICKETS {
                break;
            }
            if !inserted_ids.contains(existing.queue_entry_id.as_str()) {
                combined.push(existing.clone());
            }
        }
        self.play_next = combined;
        self.revision += 1;
        inserted
    }

    /// Remove a single entry from `play_next` without removing it from the queue.
    pub fn remove_play_next(&mut self, queue_entry_id: &str) -> bool {
        let before = self.play_next.len();
        self.play_next
            .retain(|entry| entry.queue_entry_id != queue_entry_id);
        let removed = self.play_next.len() != before;
        if removed {
            self.revision += 1;
        }
        removed
    }

    /// Clear all queued `play_next` tickets.
    pub fn clear_play_next(&mut self) {
        if !self.play_next.is_empty() {
            self.play_next.clear();
            self.revision += 1;
        }
    }

    /// Append items to the end of the queue, deduplicating strictly by `occurrence_key()`.
    pub fn append(&mut self, items: Vec<QueueItem>) -> usize {
        self.insert_at(self.items.len(), items)
    }

    /// Insert items at `index` (clamped to `self.items.len()`), deduplicating strictly
    /// by `occurrence_key()` and respecting [`MAX_QUEUE_ITEMS`].
    pub fn insert_at(&mut self, index: usize, items: Vec<QueueItem>) -> usize {
        let mut existing: HashSet<String> = self
            .items
            .iter()
            .map(|item| item.occurrence_key().to_owned())
            .collect();
        let capacity_left = MAX_QUEUE_ITEMS.saturating_sub(self.items.len());
        let mut accepted = Vec::new();
        for item in items {
            if accepted.len() >= capacity_left {
                break;
            }
            let key = item.occurrence_key().to_owned();
            if key.is_empty() || !existing.insert(key) {
                continue;
            }
            accepted.push(item);
        }
        let added = accepted.len();
        if added == 0 {
            return 0;
        }
        let pos = index.min(self.items.len());
        self.items.splice(pos..pos, accepted);
        if self.mode.is_shuffled() {
            self.observe_shuffle();
        }
        self.revision += 1;
        added
    }

    /// Remove occurrences strictly by `queue_entry_id` (`L-12`).
    ///
    /// Prunes removed entries from `play_next` and `shuffle_deck`, and clears
    /// `current_entry_id` if the current occurrence was removed.
    pub fn remove(&mut self, queue_entry_ids: &[&str]) -> usize {
        if queue_entry_ids.is_empty() {
            return 0;
        }
        let drop_set: HashSet<&str> = queue_entry_ids.iter().copied().collect();
        let before = self.items.len();
        self.items
            .retain(|item| !drop_set.contains(item.occurrence_key()));
        let removed = before - self.items.len();
        if removed == 0 {
            return 0;
        }
        self.play_next
            .retain(|ticket| !drop_set.contains(ticket.queue_entry_id.as_str()));
        if self
            .current_entry_id
            .as_deref()
            .is_some_and(|id| drop_set.contains(id))
        {
            self.current_entry_id = None;
        }
        if self.mode.is_shuffled() {
            self.observe_shuffle();
        }
        self.revision += 1;
        removed
    }

    /// Reorder queue occurrences according to an exact permutation of existing
    /// `queue_entry_id`s.
    ///
    /// Atomic: validates the full permutation before mutating `self.items` so any
    /// [`QueueError::InvalidPermutation`] leaves the queue completely untouched.
    /// Preserves the active shuffle round and valid `play_next` tickets.
    pub fn reorder(&mut self, ordered_entry_ids: &[&str]) -> Result<(), QueueError> {
        if ordered_entry_ids.len() != self.items.len() {
            return Err(QueueError::InvalidPermutation);
        }
        let existing: HashSet<&str> = self.items.iter().map(QueueItem::occurrence_key).collect();
        let mut seen = HashSet::with_capacity(ordered_entry_ids.len());
        for &id in ordered_entry_ids {
            if !seen.insert(id) || !existing.contains(id) {
                return Err(QueueError::InvalidPermutation);
            }
        }
        let mut by_id: HashMap<String, QueueItem> = self
            .items
            .drain(..)
            .map(|item| (item.occurrence_key().to_owned(), item))
            .collect();
        let mut next = Vec::with_capacity(ordered_entry_ids.len());
        for &id in ordered_entry_ids {
            if let Some(item) = by_id.remove(id) {
                next.push(item);
            }
        }
        self.items = next;
        if self.mode.is_shuffled() {
            self.observe_shuffle();
        }
        self.revision += 1;
        Ok(())
    }

    /// Toggle visibility of a single occurrence while retaining its source-order slot.
    pub fn set_hidden(&mut self, queue_entry_id: &str, hidden: bool) -> bool {
        let Some(item) = self.find_by_entry_id_mut(queue_entry_id) else {
            return false;
        };
        if item.hidden == hidden {
            return true;
        }
        item.hidden = hidden;
        if hidden {
            self.play_next
                .retain(|ticket| ticket.queue_entry_id != queue_entry_id);
        }
        if self.mode.is_shuffled() {
            self.observe_shuffle();
        }
        self.revision += 1;
        true
    }

    /// Merge a refreshed/resolved [`AudioBinding`] into a specific occurrence (`D-02`).
    ///
    /// Preserves catalog presentation metadata (`imported_catalog` / `title_overridden`)
    /// and per-item `bounds`.
    pub fn merge_audio_binding(
        &mut self,
        queue_entry_id: &str,
        binding: AudioBinding,
        fallback_presentation: Option<&TrackPresentation>,
    ) -> bool {
        let Some(item) = self.find_by_entry_id_mut(queue_entry_id) else {
            return false;
        };
        let merged = item.merge_audio_binding(binding, fallback_presentation);
        if merged {
            self.revision += 1;
        }
        merged
    }

    /// Update trim bounds for a single occurrence (`D-09`, `L-10`).
    pub fn set_item_bounds(
        &mut self,
        queue_entry_id: &str,
        bounds: Option<PlaybackBounds>,
    ) -> bool {
        let Some(item) = self.find_by_entry_id_mut(queue_entry_id) else {
            return false;
        };
        item.set_bounds(bounds);
        self.revision += 1;
        true
    }

    /// Update trim bounds for every occurrence sharing `track_id` (`L-10`).
    pub fn set_track_bounds(&mut self, track_id: &str, bounds: Option<PlaybackBounds>) -> usize {
        let mut updated = 0;
        for item in &mut self.items {
            if item.binding.track_id == track_id {
                item.set_bounds(bounds);
                updated += 1;
            }
        }
        if updated > 0 {
            self.revision += 1;
        }
        updated
    }

    /// Expand a multi-part (`分 P`) placeholder occurrence in-place (`L-12`).
    ///
    /// - Replaces the placeholder with `parts` (empty `parts` removes the placeholder).
    /// - Deduplicates strictly by `queue_entry_id`, NEVER by `binding.track_id`.
    /// - Updates `current_entry_id` to the first inserted part if the placeholder was current.
    /// - Expands any `play_next` ticket targeting the placeholder into tickets for its parts.
    /// - Synchronizes `shuffle_deck` without resetting the active round.
    pub fn expand_parts(
        &mut self,
        placeholder_entry_id: &str,
        parts: Vec<QueueItem>,
    ) -> Result<Vec<String>, QueueError> {
        let Some(index) = self
            .items
            .iter()
            .position(|item| item.occurrence_key() == placeholder_entry_id)
        else {
            return Err(QueueError::EntryNotFound);
        };
        if !self.items[index].resolve_parts {
            return Err(QueueError::NotExpandablePlaceholder);
        }

        let mut other_keys: HashSet<String> = self
            .items
            .iter()
            .enumerate()
            .filter(|(idx, _)| *idx != index)
            .map(|(_, item)| item.occurrence_key().to_owned())
            .collect();
        let max_insert = MAX_QUEUE_ITEMS.saturating_sub(self.items.len() - 1);
        let mut accepted = Vec::new();
        let mut inserted_ids = Vec::new();
        let mut visible_inserted_ids = Vec::new();
        for mut part in parts {
            if accepted.len() >= max_insert {
                break;
            }
            part.resolve_parts = false;
            let key = part.occurrence_key().to_owned();
            if key.is_empty() || !other_keys.insert(key.clone()) {
                continue;
            }
            if part.is_visible() {
                visible_inserted_ids.push(key.clone());
            }
            inserted_ids.push(key);
            accepted.push(part);
        }

        self.items.splice(index..=index, accepted);

        if self.current_entry_id.as_deref() == Some(placeholder_entry_id) {
            self.current_entry_id = visible_inserted_ids
                .first()
                .or_else(|| inserted_ids.first())
                .cloned();
        }

        if let Some(pos) = self
            .play_next
            .iter()
            .position(|ticket| ticket.queue_entry_id == placeholder_entry_id)
        {
            let existing_play_next: HashSet<String> = self
                .play_next
                .iter()
                .filter(|ticket| ticket.queue_entry_id != placeholder_entry_id)
                .map(|ticket| ticket.queue_entry_id.clone())
                .collect();
            let remaining_cap = MAX_PLAY_NEXT_TICKETS.saturating_sub(self.play_next.len() - 1);
            let mut replacement_tickets = Vec::new();
            for id in &visible_inserted_ids {
                if replacement_tickets.len() >= remaining_cap {
                    break;
                }
                if !existing_play_next.contains(id) {
                    self.next_ticket_seq += 1;
                    replacement_tickets.push(PlayNextTicket {
                        queue_entry_id: id.clone(),
                        ticket: self.next_ticket_seq,
                    });
                }
            }
            self.play_next.splice(pos..=pos, replacement_tickets);
        }

        if self.mode.is_shuffled() {
            self.observe_shuffle();
        }
        self.revision += 1;
        Ok(inserted_ids)
    }

    /// Deterministically plan the next target without mutating `self`.
    ///
    /// Safe for speculative warm prefetch and previewing upcoming tracks; callers
    /// can later confirm via [`PlaybackQueue::commit_plan`] or mutate atomically via
    /// [`PlaybackQueue::apply_advance`].
    #[must_use]
    pub fn plan_next(&self, trigger: AdvanceTrigger) -> AdvancePlan {
        self.compute_advance(trigger).0
    }

    /// Deterministically compute and atomically commit an advance transition.
    pub fn apply_advance(&mut self, trigger: AdvanceTrigger) -> AdvancePlan {
        let (plan, next_deck, next_rng) = self.compute_advance(trigger);
        self.rng = next_rng;
        if let Some(deck) = next_deck {
            self.shuffle_deck = deck;
        }
        if let Some(consumed) = &plan.consumed_play_next {
            self.play_next
                .retain(|ticket| ticket.queue_entry_id != consumed.queue_entry_id);
        }
        if let Some(target_id) = &plan.target_entry_id {
            self.current_entry_id = Some(target_id.clone());
            self.play_next
                .retain(|ticket| ticket.queue_entry_id != *target_id);
            self.revision += 1;
        }
        plan
    }

    /// Commit a previously generated [`AdvancePlan`] after async source resolution succeeds.
    ///
    /// Returns `false` if the target entry is no longer present or was hidden after planning.
    /// Guards shuffle deck & RNG state restoration with `self.mode.is_shuffled()`.
    pub fn commit_plan(&mut self, plan: &AdvancePlan) -> bool {
        let Some(target_id) = plan.target_entry_id.as_deref() else {
            return false;
        };
        let Some(target_item) = self.find_by_entry_id(target_id) else {
            return false;
        };
        if !target_item.is_visible() {
            return false;
        }
        if self.mode.is_shuffled() {
            if let Some(snapshot) = &plan.deck_snapshot {
                self.shuffle_deck.restore(snapshot);
            }
            if let Some(next_state) = plan.next_rng_state {
                self.rng = LcgRng::from_state(next_state);
            }
        }
        if let Some(consumed) = &plan.consumed_play_next {
            self.play_next
                .retain(|ticket| ticket.queue_entry_id != consumed.queue_entry_id);
        }
        self.current_entry_id = Some(target_id.to_owned());
        self.play_next
            .retain(|ticket| ticket.queue_entry_id != target_id);
        if self.mode.is_shuffled() {
            self.observe_shuffle();
        }
        self.revision += 1;
        true
    }

    fn compute_advance(
        &self,
        trigger: AdvanceTrigger,
    ) -> (AdvancePlan, Option<ShuffleDeck>, LcgRng) {
        let visible_items = self.visible_items();
        if visible_items.is_empty() {
            return (
                AdvancePlan {
                    target_entry_id: None,
                    restart_current: false,
                    consumed_play_next: None,
                    deck_snapshot: None,
                    next_rng_state: None,
                },
                None,
                self.rng,
            );
        }

        let current = self.current_entry_id.as_deref().unwrap_or("");
        let visible_ids: Vec<&str> = visible_items
            .iter()
            .map(|item| item.occurrence_key())
            .collect();
        let all_ids: Vec<&str> = self
            .items
            .iter()
            .map(|item| item.occurrence_key())
            .collect();

        // RepeatOne on natural/trimmed end always replays the current visible entry
        // without consuming play-next tickets.
        if trigger == AdvanceTrigger::AutoEnd
            && self.mode == PlaybackMode::RepeatOne
            && !current.is_empty()
            && visible_ids.contains(&current)
        {
            return (
                AdvancePlan {
                    target_entry_id: Some(current.to_owned()),
                    restart_current: true,
                    consumed_play_next: None,
                    deck_snapshot: None,
                    next_rng_state: None,
                },
                None,
                self.rng,
            );
        }

        // Forward triggers check explicit play-next tickets before regular order or shuffle.
        if matches!(
            trigger,
            AdvanceTrigger::AutoEnd | AdvanceTrigger::ManualNext
        ) && let Some(ticket) = self.next_valid_play_next(&visible_ids, current)
        {
            let mut next_rng = self.rng;
            let (next_deck, deck_snapshot) = if self.mode.is_shuffled() {
                let shuffle_items = self.visible_shuffle_items();
                let mut draft = self.shuffle_deck.fork();
                if !current.is_empty() {
                    draft.observe(&shuffle_items, current, &mut next_rng);
                }
                draft.observe(&shuffle_items, &ticket.queue_entry_id, &mut next_rng);
                let snap = draft.snapshot();
                (Some(draft), Some(snap))
            } else {
                (None, None)
            };
            let next_rng_state = (next_rng != self.rng).then_some(next_rng.state());
            return (
                AdvancePlan {
                    target_entry_id: Some(ticket.queue_entry_id.clone()),
                    restart_current: false,
                    consumed_play_next: Some(ticket),
                    deck_snapshot,
                    next_rng_state,
                },
                next_deck,
                next_rng,
            );
        }

        if self.mode.is_shuffled() {
            let direction = match trigger {
                AdvanceTrigger::AutoEnd | AdvanceTrigger::ManualNext => 1,
                AdvanceTrigger::ManualPrev => -1,
            };
            let shuffle_items = self.visible_shuffle_items();
            let mut draft = self.shuffle_deck.fork();
            let mut next_rng = self.rng;
            let target = draft.target(&shuffle_items, current, direction, None, &mut next_rng);
            let restart_current = target
                .as_deref()
                .is_some_and(|id| !current.is_empty() && id == current);
            let snap = draft.snapshot();
            let next_rng_state = (next_rng != self.rng).then_some(next_rng.state());
            return (
                AdvancePlan {
                    target_entry_id: target,
                    restart_current,
                    consumed_play_next: None,
                    deck_snapshot: Some(snap),
                    next_rng_state,
                },
                Some(draft),
                next_rng,
            );
        }

        let (direction, wrap) = match trigger {
            AdvanceTrigger::AutoEnd => (1, self.mode == PlaybackMode::RepeatAll),
            AdvanceTrigger::ManualNext => (1, true),
            AdvanceTrigger::ManualPrev => (-1, true),
        };
        let target = ordered_queue_target(&all_ids, &visible_ids, current, direction, wrap);
        let restart_current = target
            .as_deref()
            .is_some_and(|id| !current.is_empty() && id == current);
        (
            AdvancePlan {
                target_entry_id: target,
                restart_current,
                consumed_play_next: None,
                deck_snapshot: None,
                next_rng_state: None,
            },
            None,
            self.rng,
        )
    }

    fn next_valid_play_next(&self, visible_ids: &[&str], current: &str) -> Option<PlayNextTicket> {
        let visible_set: HashSet<&str> = visible_ids.iter().copied().collect();
        self.play_next
            .iter()
            .find(|ticket| {
                ticket.queue_entry_id != current
                    && visible_set.contains(ticket.queue_entry_id.as_str())
            })
            .cloned()
    }

    fn visible_shuffle_items(&self) -> Vec<ShuffleItem> {
        self.items
            .iter()
            .filter(|item| item.is_visible())
            .map(|item| ShuffleItem {
                id: item.occurrence_key().to_owned(),
                artist: item.presentation.artist.clone(),
                bvid: if item.binding.bvid.is_empty() {
                    item.source_entry_id.clone()
                } else {
                    item.binding.bvid.clone()
                },
            })
            .collect()
    }

    fn observe_shuffle(&mut self) {
        let items = self.visible_shuffle_items();
        let current = self.current_entry_id.as_deref().unwrap_or("");
        self.shuffle_deck.observe(&items, current, &mut self.rng);
    }
}
