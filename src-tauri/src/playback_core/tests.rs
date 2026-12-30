use std::collections::HashSet;

use serde::Deserialize;

use super::*;

fn sample_item(entry_id: &str, track_id: &str, artist: &str, bvid: &str) -> QueueItem {
    QueueItem {
        queue_entry_id: entry_id.to_owned(),
        source_entry_id: entry_id.to_owned(),
        presentation: TrackPresentation {
            title: format!("Title {entry_id}"),
            display_title: None,
            artist: artist.to_owned(),
            album: None,
            cover_url: None,
            imported_catalog: false,
            title_overridden: false,
        },
        binding: AudioBinding {
            track_id: track_id.to_owned(),
            provider: "bilibili".to_owned(),
            bvid: bvid.to_owned(),
            cid: 1,
            page: 1,
            part_count: None,
            resolved_url: None,
            local_path: None,
            duration_ms: 180_000,
            binding_version: 1,
            status: BindingStatus::Ready,
        },
        bounds: None,
        hidden: false,
        resolve_parts: false,
        checkpoint_binding: None,
    }
}

// ---------------------------------------------------------------------------
// 1. Canonical Cross-Platform JSON Vector Runner (`playback-core-vectors.json`)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VectorSuite {
    schema_version: u32,
    advance_scenarios: Vec<AdvanceScenario>,
    bounds_vectors: Vec<BoundsVector>,
    presentation_merge_vectors: Vec<PresentationMergeVector>,
    resume_vectors: Vec<ResumeVector>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VectorItem {
    queue_entry_id: String,
    track_id: String,
    #[serde(default)]
    artist: String,
    #[serde(default)]
    bvid: String,
    #[serde(default)]
    page: u32,
    #[serde(default)]
    resolve_parts: bool,
}

impl VectorItem {
    fn into_queue_item(self) -> QueueItem {
        let mut item = sample_item(
            &self.queue_entry_id,
            &self.track_id,
            &self.artist,
            &self.bvid,
        );
        item.binding.page = if self.page == 0 { 1 } else { self.page };
        item.resolve_parts = self.resolve_parts;
        item
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdvanceScenario {
    name: String,
    seed: u64,
    mode: PlaybackMode,
    current: Option<String>,
    items: Vec<VectorItem>,
    steps: Vec<AdvanceStep>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum AdvanceStep {
    #[serde(rename_all = "camelCase")]
    Advance {
        trigger: AdvanceTrigger,
        expect_target: Option<String>,
        expect_restart: bool,
        #[serde(default)]
        expect_consumed_play_next: Option<String>,
        #[serde(default)]
        expect_play_next_remaining: Option<Vec<String>>,
    },
    #[serde(rename_all = "camelCase")]
    EnqueuePlayNext { queue_entry_id: String },
    #[serde(rename_all = "camelCase")]
    Remove { queue_entry_ids: Vec<String> },
    #[serde(rename_all = "camelCase")]
    SetMode { mode: PlaybackMode },
    #[serde(rename_all = "camelCase")]
    SetHidden {
        queue_entry_id: String,
        hidden: bool,
    },
    #[serde(rename_all = "camelCase")]
    ExpandParts {
        placeholder_entry_id: String,
        parts: Vec<VectorItem>,
        expect_order: Vec<String>,
        #[serde(default)]
        expect_play_next_remaining: Option<Vec<String>>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BoundsProbe {
    position_ms: u64,
    expect_skip_to_end: bool,
    expect_prefetch: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BoundsVector {
    name: String,
    duration_ms: u64,
    bounds: Option<PlaybackBounds>,
    lead_ms: u64,
    expect_start_ms: u64,
    expect_end_ms: Option<u64>,
    expect_prefetch_trigger_ms: Option<u64>,
    probes: Vec<BoundsProbe>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PresentationMergeVector {
    name: String,
    initial: QueueItem,
    incoming_binding: AudioBinding,
    incoming_presentation: Option<TrackPresentation>,
    expect_merged: bool,
    expect_presentation: TrackPresentation,
    expect_track_id: String,
    expect_resolved_url: Option<String>,
    expect_bounds: Option<PlaybackBounds>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumeVector {
    name: String,
    saved_position_ms: u64,
    duration_ms: u64,
    bounds: Option<PlaybackBounds>,
    policy: ResumePolicy,
    expect_position_ms: u64,
    expect_resumed: bool,
    #[serde(default)]
    expect_strict_error: Option<ResumeError>,
}

#[test]
fn shared_playback_core_vectors_pass_100_percent() {
    let suite: VectorSuite = serde_json::from_str(include_str!(
        "../../../tests/fixtures/playback-core-vectors.json"
    ))
    .expect("valid playback-core-vectors.json");
    assert_eq!(suite.schema_version, 1);

    for scenario in suite.advance_scenarios {
        let items: Vec<QueueItem> = scenario
            .items
            .into_iter()
            .map(VectorItem::into_queue_item)
            .collect();
        let mut queue =
            PlaybackQueue::with_items(items, scenario.current, scenario.mode, scenario.seed);

        for (step_idx, step) in scenario.steps.into_iter().enumerate() {
            match step {
                AdvanceStep::Advance {
                    trigger,
                    expect_target,
                    expect_restart,
                    expect_consumed_play_next,
                    expect_play_next_remaining,
                } => {
                    let preview = queue.plan_next(trigger);
                    let applied = queue.apply_advance(trigger);
                    assert_eq!(
                        preview, applied,
                        "scenario {} step {}: plan_next must match apply_advance",
                        scenario.name, step_idx
                    );
                    assert_eq!(
                        applied.target_entry_id, expect_target,
                        "scenario {} step {}: target mismatch",
                        scenario.name, step_idx
                    );
                    assert_eq!(
                        applied.restart_current, expect_restart,
                        "scenario {} step {}: restart mismatch",
                        scenario.name, step_idx
                    );
                    if let Some(expected_consumed) = expect_consumed_play_next {
                        assert_eq!(
                            applied
                                .consumed_play_next
                                .as_ref()
                                .map(|ticket| ticket.queue_entry_id.as_str()),
                            Some(expected_consumed.as_str()),
                            "scenario {} step {}: consumed playNext mismatch",
                            scenario.name,
                            step_idx
                        );
                    }
                    if let Some(expected_remaining) = expect_play_next_remaining {
                        let actual: Vec<String> = queue
                            .play_next_tickets()
                            .iter()
                            .map(|t| t.queue_entry_id.clone())
                            .collect();
                        assert_eq!(
                            actual, expected_remaining,
                            "scenario {} step {}: remaining playNext mismatch",
                            scenario.name, step_idx
                        );
                    }
                }
                AdvanceStep::EnqueuePlayNext { queue_entry_id } => {
                    queue
                        .enqueue_play_next(&queue_entry_id)
                        .expect("enqueue playNext should succeed");
                }
                AdvanceStep::Remove { queue_entry_ids } => {
                    let refs: Vec<&str> = queue_entry_ids.iter().map(String::as_str).collect();
                    queue.remove(&refs);
                }
                AdvanceStep::SetMode { mode } => {
                    queue.set_mode(mode);
                }
                AdvanceStep::SetHidden {
                    queue_entry_id,
                    hidden,
                } => {
                    assert!(queue.set_hidden(&queue_entry_id, hidden));
                }
                AdvanceStep::ExpandParts {
                    placeholder_entry_id,
                    parts,
                    expect_order,
                    expect_play_next_remaining,
                } => {
                    let part_items: Vec<QueueItem> =
                        parts.into_iter().map(VectorItem::into_queue_item).collect();
                    queue
                        .expand_parts(&placeholder_entry_id, part_items)
                        .expect("expand_parts should succeed");
                    let actual_order: Vec<String> = queue
                        .items()
                        .iter()
                        .map(|item| item.occurrence_key().to_owned())
                        .collect();
                    assert_eq!(
                        actual_order, expect_order,
                        "scenario {} step {}: order after expandParts mismatch",
                        scenario.name, step_idx
                    );
                    if let Some(expected_remaining) = expect_play_next_remaining {
                        let actual: Vec<String> = queue
                            .play_next_tickets()
                            .iter()
                            .map(|t| t.queue_entry_id.clone())
                            .collect();
                        assert_eq!(actual, expected_remaining);
                    }
                }
            }
        }
    }

    for vector in suite.bounds_vectors {
        assert_eq!(
            effective_start_ms(vector.duration_ms, vector.bounds),
            vector.expect_start_ms,
            "bounds vector {} start_ms mismatch",
            vector.name
        );
        assert_eq!(
            effective_end_ms(vector.duration_ms, vector.bounds),
            vector.expect_end_ms,
            "bounds vector {} end_ms mismatch",
            vector.name
        );
        assert_eq!(
            prefetch_trigger_ms(vector.duration_ms, vector.bounds, vector.lead_ms),
            vector.expect_prefetch_trigger_ms,
            "bounds vector {} prefetch_trigger_ms mismatch",
            vector.name
        );
        for probe in vector.probes {
            assert_eq!(
                should_skip_to_end(probe.position_ms, vector.duration_ms, vector.bounds),
                probe.expect_skip_to_end,
                "bounds vector {} probe {} should_skip_to_end mismatch",
                vector.name,
                probe.position_ms
            );
            assert_eq!(
                should_trigger_prefetch(
                    probe.position_ms,
                    vector.duration_ms,
                    vector.bounds,
                    vector.lead_ms
                ),
                probe.expect_prefetch,
                "bounds vector {} probe {} should_trigger_prefetch mismatch",
                vector.name,
                probe.position_ms
            );
        }
    }

    for vector in suite.presentation_merge_vectors {
        let mut item = vector.initial;
        let merged = item.merge_audio_binding(
            vector.incoming_binding,
            vector.incoming_presentation.as_ref(),
        );
        assert_eq!(
            merged, vector.expect_merged,
            "presentation vector {} merged mismatch",
            vector.name
        );
        assert_eq!(
            item.presentation, vector.expect_presentation,
            "presentation vector {} presentation mismatch",
            vector.name
        );
        assert_eq!(
            item.binding.track_id, vector.expect_track_id,
            "presentation vector {} track_id mismatch",
            vector.name
        );
        assert_eq!(
            item.binding.resolved_url, vector.expect_resolved_url,
            "presentation vector {} resolved_url mismatch",
            vector.name
        );
        assert_eq!(
            item.bounds, vector.expect_bounds,
            "presentation vector {} bounds mismatch",
            vector.name
        );
    }

    for vector in suite.resume_vectors {
        let decision = calculate_resume_position(
            vector.saved_position_ms,
            vector.duration_ms,
            vector.bounds,
            vector.policy,
        );
        assert_eq!(
            decision.position_ms, vector.expect_position_ms,
            "resume vector {} position_ms mismatch",
            vector.name
        );
        assert_eq!(
            decision.resumed_from_checkpoint, vector.expect_resumed,
            "resume vector {} resumed mismatch",
            vector.name
        );
        let strict = calculate_resume_position_strict(
            vector.saved_position_ms,
            vector.duration_ms,
            vector.bounds,
            vector.policy,
        );
        match vector.expect_strict_error {
            Some(expected_err) => assert_eq!(
                strict,
                Err(expected_err),
                "resume vector {} strict error mismatch",
                vector.name
            ),
            None => assert_eq!(
                strict,
                Ok(decision),
                "resume vector {} strict result mismatch",
                vector.name
            ),
        }
    }
}

// ---------------------------------------------------------------------------
// 2. Existing Cross-Platform Fixture Parity Tests
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct LegacyShuffleFixture {
    seed: u64,
    items: Vec<ShuffleItem>,
    operations: Vec<LegacyShuffleOp>,
}

#[derive(Debug, Deserialize)]
struct LegacyShuffleOp {
    ids: Vec<String>,
    current: String,
    direction: i32,
    result: String,
}

#[test]
fn shuffle_deck_matches_existing_cross_platform_shuffle_fixture_bit_for_bit() {
    let fixture: LegacyShuffleFixture =
        serde_json::from_str(include_str!("../../../tests/fixtures/shuffle.json"))
            .expect("valid shuffle.json");
    let mut rng = LcgRng::new(fixture.seed);
    let mut deck = ShuffleDeck::new();

    for (idx, op) in fixture.operations.iter().enumerate() {
        let subset: Vec<ShuffleItem> = op
            .ids
            .iter()
            .filter_map(|id| fixture.items.iter().find(|item| item.id == *id).cloned())
            .collect();
        let actual = deck.target(&subset, &op.current, op.direction, None, &mut rng);
        assert_eq!(
            actual.as_deref(),
            Some(op.result.as_str()),
            "shuffle.json operation #{idx} diverged"
        );
    }
}

#[test]
fn resume_policy_matches_existing_cross_platform_resume_fixture() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("../../../tests/fixtures/resume-policy.json"))
            .expect("valid resume-policy.json");
    for case in cases.as_array().unwrap() {
        let threshold = &case["threshold"];
        let policy = ResumePolicy {
            enabled: !threshold.is_null(),
            threshold_ms: threshold.as_u64().unwrap_or(0) * 1_000,
            collection: case["collection"].as_bool().unwrap_or(false),
        };
        let duration_ms = case["duration"].as_u64().unwrap() * 1_000;
        assert_eq!(
            should_resume_track(duration_ms, policy),
            case["resume"].as_bool().unwrap(),
            "resume-policy.json case failed: {case}"
        );
    }
}

#[test]
fn native_occurrences_fixture_preserves_duplicate_media_ids() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/native-occurrences.json"
    ))
    .expect("valid native-occurrences.json");
    let order = fixture["order"].as_array().unwrap();
    let media = fixture["media"].as_array().unwrap();
    let items: Vec<QueueItem> = order
        .iter()
        .zip(media.iter())
        .map(|(slot, track)| {
            let slot_id = slot.as_str().unwrap();
            let media_id = track.as_str().unwrap();
            sample_item(slot_id, media_id, "Artist", media_id)
        })
        .collect();
    let mut queue = PlaybackQueue::with_items(
        items,
        Some(order[0].as_str().unwrap().to_owned()),
        PlaybackMode::Sequential,
        1,
    );
    assert_eq!(queue.len(), order.len());

    for expected_next in fixture["next"].as_array().unwrap() {
        let plan = queue.apply_advance(AdvanceTrigger::AutoEnd);
        assert_eq!(plan.target_entry_id.as_deref(), expected_next.as_str());
    }
    for expected_prev in fixture["reverse"].as_array().unwrap() {
        let plan = queue.apply_advance(AdvanceTrigger::ManualPrev);
        assert_eq!(plan.target_entry_id.as_deref(), expected_prev.as_str());
    }
}

// ---------------------------------------------------------------------------
// 3. Property & Edge-Case Tests
// ---------------------------------------------------------------------------

#[test]
fn empty_queue_handles_all_modes_and_triggers_gracefully() {
    for mode in [
        PlaybackMode::Sequential,
        PlaybackMode::RepeatAll,
        PlaybackMode::RepeatOne,
        PlaybackMode::Shuffle,
    ] {
        let mut queue = PlaybackQueue::with_items(Vec::new(), None, mode, 1);
        for trigger in [
            AdvanceTrigger::AutoEnd,
            AdvanceTrigger::ManualNext,
            AdvanceTrigger::ManualPrev,
        ] {
            let plan = queue.apply_advance(trigger);
            assert_eq!(plan.target_entry_id, None);
            assert!(!plan.restart_current);
            assert!(plan.consumed_play_next.is_none());
        }
    }
}

#[test]
fn singleton_queue_handles_all_modes_and_triggers() {
    for (mode, trigger, expected_target, expected_restart) in [
        (
            PlaybackMode::Sequential,
            AdvanceTrigger::AutoEnd,
            None,
            false,
        ),
        (
            PlaybackMode::Sequential,
            AdvanceTrigger::ManualNext,
            Some("only"),
            true,
        ),
        (
            PlaybackMode::Sequential,
            AdvanceTrigger::ManualPrev,
            Some("only"),
            true,
        ),
        (
            PlaybackMode::RepeatAll,
            AdvanceTrigger::AutoEnd,
            Some("only"),
            true,
        ),
        (
            PlaybackMode::RepeatOne,
            AdvanceTrigger::AutoEnd,
            Some("only"),
            true,
        ),
        (
            PlaybackMode::Shuffle,
            AdvanceTrigger::AutoEnd,
            Some("only"),
            true,
        ),
        (
            PlaybackMode::Shuffle,
            AdvanceTrigger::ManualNext,
            Some("only"),
            true,
        ),
        (
            PlaybackMode::Shuffle,
            AdvanceTrigger::ManualPrev,
            Some("only"),
            true,
        ),
    ] {
        let mut queue = PlaybackQueue::with_items(
            vec![sample_item("only", "bilibili:BV1only:1", "Solo", "BV1only")],
            Some("only".into()),
            mode,
            9,
        );
        let plan = queue.apply_advance(trigger);
        assert_eq!(
            plan.target_entry_id.as_deref(),
            expected_target,
            "mode={mode:?} trigger={trigger:?}"
        );
        assert_eq!(
            plan.restart_current, expected_restart,
            "mode={mode:?} trigger={trigger:?}"
        );
    }
}

#[test]
fn all_removed_play_next_falls_back_cleanly() {
    let mut queue = PlaybackQueue::with_items(
        vec![
            sample_item("e1", "t1", "A", "BV1"),
            sample_item("e2", "t2", "B", "BV2"),
            sample_item("e3", "t3", "C", "BV3"),
            sample_item("e4", "t4", "D", "BV4"),
        ],
        Some("e1".into()),
        PlaybackMode::Sequential,
        3,
    );
    queue.enqueue_play_next("e3").unwrap();
    queue.enqueue_play_next("e4").unwrap();
    assert_eq!(queue.play_next_tickets().len(), 2);

    assert_eq!(queue.remove(&["e3", "e4"]), 2);
    assert!(queue.play_next_tickets().is_empty());

    let plan = queue.apply_advance(AdvanceTrigger::AutoEnd);
    assert_eq!(plan.target_entry_id.as_deref(), Some("e2"));
    assert!(plan.consumed_play_next.is_none());
}

#[test]
fn shuffle_multi_seed_coverage_no_boundary_repeat_and_bounded_history() {
    let items: Vec<QueueItem> = (0..40)
        .map(|i| {
            sample_item(
                &format!("slot-{i}"),
                &format!("bilibili:BV{}:{}", i / 4, i),
                &format!("artist-{}", i % 6),
                &format!("BV{}", i / 4),
            )
        })
        .collect();

    for seed in 1..=25_u64 {
        let mut queue = PlaybackQueue::with_items(
            items.clone(),
            Some("slot-0".into()),
            PlaybackMode::Shuffle,
            seed,
        );
        // Current item must be pinned at index 0 immediately upon enabling Shuffle.
        let initial_snap = queue.shuffle_snapshot().unwrap();
        assert_eq!(initial_snap.history, vec!["slot-0"]);
        assert_eq!(initial_snap.cursor, 0);
        assert!(!initial_snap.remaining.contains(&"slot-0".to_owned()));

        let mut current = "slot-0".to_owned();
        let mut first_round = HashSet::from([current.clone()]);
        for _ in 1..items.len() {
            let next = queue
                .apply_advance(AdvanceTrigger::AutoEnd)
                .target_entry_id
                .unwrap();
            assert_ne!(next, current);
            first_round.insert(next.clone());
            current = next;
        }
        assert_eq!(
            first_round.len(),
            items.len(),
            "seed {seed} missed items in round 1"
        );

        // Next 5 full rounds (240 total plays > MAX_SHUFFLE_HISTORY) must cover every track
        // without consecutive boundary duplicates and keep history bounded at 200.
        for round in 0..5 {
            let mut round_seen = HashSet::new();
            for _ in 0..items.len() {
                let next = queue
                    .apply_advance(AdvanceTrigger::AutoEnd)
                    .target_entry_id
                    .unwrap();
                assert_ne!(
                    next, current,
                    "seed {seed} round {round} repeated at boundary"
                );
                round_seen.insert(next.clone());
                current = next;
            }
            assert_eq!(round_seen.len(), items.len());
        }

        // Total steps > 200 -> history must remain strictly bounded at MAX_SHUFFLE_HISTORY.
        let final_snap = queue.shuffle_snapshot().unwrap();
        assert_eq!(final_snap.history.len(), MAX_SHUFFLE_HISTORY);
        assert_eq!(final_snap.cursor as usize, MAX_SHUFFLE_HISTORY - 1);
    }
}

#[test]
fn shuffle_handles_append_remove_reorder_without_resetting_round() {
    let items: Vec<QueueItem> = (0..10)
        .map(|i| sample_item(&format!("e{i}"), &format!("t{i}"), "A", &format!("BV{i}")))
        .collect();
    let mut queue = PlaybackQueue::with_items(items, Some("e0".into()), PlaybackMode::Shuffle, 19);
    let first_next = queue
        .apply_advance(AdvanceTrigger::AutoEnd)
        .target_entry_id
        .unwrap();
    let before_remaining: Vec<String> = queue
        .shuffle_snapshot()
        .unwrap()
        .remaining
        .into_iter()
        .filter(|id| id != "e5")
        .collect();

    assert_eq!(queue.remove(&["e5"]), 1);
    let added = (10..14)
        .map(|i| sample_item(&format!("e{i}"), &format!("t{i}"), "B", &format!("BV{i}")))
        .collect();
    assert_eq!(queue.append(added), 4);

    // Reorder visible list completely; active shuffle round must stay intact.
    let reversed: Vec<String> = queue
        .items()
        .iter()
        .rev()
        .map(|item| item.occurrence_key().to_owned())
        .collect();
    let refs: Vec<&str> = reversed.iter().map(String::as_str).collect();
    queue.reorder(&refs).unwrap();

    let after_remaining: Vec<String> = queue
        .shuffle_snapshot()
        .unwrap()
        .remaining
        .into_iter()
        .filter(|id| {
            id.strip_prefix('e')
                .and_then(|n| n.parse::<usize>().ok())
                .is_some_and(|n| n < 10)
        })
        .collect();
    assert_eq!(after_remaining, before_remaining);
    assert!(
        !queue
            .shuffle_snapshot()
            .unwrap()
            .history
            .contains(&"e5".to_owned())
    );
    assert_eq!(queue.current_entry_id(), Some(first_next.as_str()));

    // Drain remainder of round: all newly appended tracks (e10..e13) must appear before reshuffle.
    let expected_left = queue.shuffle_snapshot().unwrap().remaining.len();
    let mut seen = HashSet::new();
    for _ in 0..expected_left {
        let next = queue
            .apply_advance(AdvanceTrigger::AutoEnd)
            .target_entry_id
            .unwrap();
        assert!(seen.insert(next));
    }
    for id in ["e10", "e11", "e12", "e13"] {
        assert!(seen.contains(id), "appended item {id} was starved");
    }
}

#[test]
fn shuffle_snapshot_rejects_malformed_and_clamps_long_history() {
    let mut deck = ShuffleDeck::new();
    // Wrong version
    assert!(!deck.restore(&ShuffleSnapshot {
        version: 99,
        remaining: vec!["a".into()],
        played: vec![],
        history: vec![],
        cursor: -1,
    }));
    // Cursor out of range
    assert!(!deck.restore(&ShuffleSnapshot {
        version: 1,
        remaining: vec![],
        played: vec![],
        history: vec!["a".into()],
        cursor: 5,
    }));
    // Oversized array
    assert!(
        !deck.restore(&ShuffleSnapshot {
            version: 1,
            remaining: (0..=MAX_SHUFFLE_SNAPSHOT_ITEMS)
                .map(|i| i.to_string())
                .collect(),
            played: vec![],
            history: vec![],
            cursor: -1,
        })
    );
    // History > 200 slices tail and shifts cursor accurately
    let long_history: Vec<String> = (0..250).map(|i| format!("h{i}")).collect();
    assert!(deck.restore(&ShuffleSnapshot {
        version: 1,
        remaining: vec!["r1".into(), "r1".into(), "r2".into()],
        played: vec!["h249".into()],
        history: long_history,
        cursor: 240,
    }));
    let snap = deck.snapshot();
    assert_eq!(snap.history.len(), MAX_SHUFFLE_HISTORY);
    assert_eq!(snap.history[0], "h50");
    assert_eq!(snap.cursor, 190);
    assert_eq!(snap.remaining, vec!["r1", "r2"]);
}

#[test]
fn bounds_from_trim_guarantees_min_playable_span() {
    // 10s track with 8s intro and 8s outro -> max total skip is 5s, intro gets 5s, outro gets 0s
    let b = PlaybackBounds::from_trim_seconds(8, 8, 10_000);
    assert_eq!(b.start_ms, 5_000);
    assert_eq!(b.end_ms, None);

    // 4s track (< 5s MIN_PLAYABLE_SPAN_MS) -> no trim applied
    let short = PlaybackBounds::from_trim_seconds(2, 2, 4_000);
    assert_eq!(short, PlaybackBounds::default());

    // 180s track with 10s intro and 15s outro -> [10_000, 165_000), prefetch at 161_000
    let normal = PlaybackBounds::from_trim_seconds(10, 15, 180_000);
    assert_eq!(normal.start_ms, 10_000);
    assert_eq!(normal.end_ms, Some(165_000));
    assert_eq!(
        prefetch_trigger_ms(180_000, Some(normal), DEFAULT_PREFETCH_LEAD_MS),
        Some(161_000)
    );
}

#[test]
fn track_bounds_update_propagates_to_all_duplicate_occurrences() {
    let mut queue = PlaybackQueue::with_items(
        vec![
            sample_item("slot-0", "bilibili:BV1dup:1", "A", "BV1dup"),
            sample_item("slot-1", "bilibili:BV1dup:1", "A", "BV1dup"),
            sample_item("slot-2", "bilibili:BV1other:2", "B", "BV1other"),
        ],
        Some("slot-0".into()),
        PlaybackMode::Sequential,
        1,
    );
    let bounds = Some(PlaybackBounds::new(10_000, Some(160_000)));
    assert_eq!(queue.set_track_bounds("bilibili:BV1dup:1", bounds), 2);
    assert_eq!(queue.find_by_entry_id("slot-0").unwrap().bounds, bounds);
    assert_eq!(queue.find_by_entry_id("slot-1").unwrap().bounds, bounds);
    assert_eq!(queue.find_by_entry_id("slot-2").unwrap().bounds, None);

    // Per-occurrence override only touches the targeted queue_entry_id.
    let single = Some(PlaybackBounds::new(20_000, Some(150_000)));
    assert!(queue.set_item_bounds("slot-1", single));
    assert_eq!(queue.find_by_entry_id("slot-0").unwrap().bounds, bounds);
    assert_eq!(queue.find_by_entry_id("slot-1").unwrap().bounds, single);
}

#[test]
fn prev_restart_and_normalize_resume_threshold_helpers() {
    let bounds = Some(PlaybackBounds::new(10_000, Some(170_000)));
    // At 14_000ms (4_000ms after intro), does not restart; at 14_001ms (>4s), restarts.
    assert!(!prev_restarts_current(14_000, 180_000, bounds));
    assert!(prev_restarts_current(14_001, 180_000, bounds));
    assert!(!prev_restarts_current(4_000, 180_000, None));
    assert!(prev_restarts_current(4_001, 180_000, None));

    assert_eq!(normalize_resume_threshold_ms(None), None);
    assert_eq!(normalize_resume_threshold_ms(Some(0)), Some(0));
    assert_eq!(normalize_resume_threshold_ms(Some(10_000)), Some(60_000));
    assert_eq!(normalize_resume_threshold_ms(Some(600_000)), Some(600_000));
    assert_eq!(
        normalize_resume_threshold_ms(Some(9_999_999)),
        Some(MAX_RESUME_THRESHOLD_MS)
    );
}

#[test]
fn prepend_play_next_batch_and_commit_plan_work_consistently() {
    let mut queue = PlaybackQueue::with_items(
        vec![
            sample_item("e1", "t1", "A", "BV1"),
            sample_item("e2", "t2", "B", "BV2"),
            sample_item("e3", "t3", "C", "BV3"),
            sample_item("e4", "t4", "D", "BV4"),
        ],
        Some("e1".into()),
        PlaybackMode::Shuffle,
        12,
    );
    queue.enqueue_play_next("e4").unwrap();
    queue.prepend_play_next_batch(&["e2", "e3"]);
    let order: Vec<&str> = queue
        .play_next_tickets()
        .iter()
        .map(|t| t.queue_entry_id.as_str())
        .collect();
    assert_eq!(order, vec!["e2", "e3", "e4"]);

    let plan = queue.plan_next(AdvanceTrigger::AutoEnd);
    assert_eq!(plan.target_entry_id.as_deref(), Some("e2"));
    assert!(queue.commit_plan(&plan));
    assert_eq!(queue.current_entry_id(), Some("e2"));
    let remaining: Vec<&str> = queue
        .play_next_tickets()
        .iter()
        .map(|t| t.queue_entry_id.as_str())
        .collect();
    assert_eq!(remaining, vec!["e3", "e4"]);
}

#[test]
fn expand_parts_empty_removes_placeholder_and_rejects_non_placeholder() {
    let mut placeholder = sample_item("ph", "bilibili:BV1x:0", "UP", "BV1x");
    placeholder.resolve_parts = true;
    let regular = sample_item("reg", "bilibili:BV1y:1", "UP", "BV1y");
    let mut queue = PlaybackQueue::with_items(
        vec![placeholder, regular],
        Some("ph".into()),
        PlaybackMode::Sequential,
        1,
    );
    assert_eq!(
        queue.expand_parts("reg", Vec::new()),
        Err(QueueError::NotExpandablePlaceholder)
    );
    assert_eq!(queue.expand_parts("ph", Vec::new()), Ok(Vec::new()));
    assert_eq!(queue.len(), 1);
    assert_eq!(queue.current_entry_id(), None);
}

#[test]
fn shuffle_manual_prev_with_empty_or_hidden_history_returns_none_and_valid_snapshot() {
    // Case A: Shuffle enabled with no current item and no history.
    let mut queue = PlaybackQueue::with_items(
        vec![
            sample_item("e1", "t1", "A", "BV1"),
            sample_item("e2", "t2", "B", "BV2"),
        ],
        None,
        PlaybackMode::Shuffle,
        42,
    );
    let plan = queue.apply_advance(AdvanceTrigger::ManualPrev);
    assert_eq!(plan.target_entry_id, None);
    let snap = queue.shuffle_snapshot().unwrap();
    assert_eq!(snap.cursor, -1);
    assert!(snap.history.is_empty());
    assert!(ShuffleDeck::new().restore(&snap));

    // Case B: Current item is hidden before any visible history exists.
    let mut hidden_current = sample_item("h1", "th1", "H", "BVh");
    hidden_current.hidden = true;
    let mut queue_hidden = PlaybackQueue::with_items(
        vec![hidden_current, sample_item("v1", "tv1", "V", "BVv")],
        Some("h1".into()),
        PlaybackMode::Shuffle,
        42,
    );
    let plan_hidden = queue_hidden.apply_advance(AdvanceTrigger::ManualPrev);
    assert_eq!(plan_hidden.target_entry_id, None);
    let snap_hidden = queue_hidden.shuffle_snapshot().unwrap();
    assert_eq!(snap_hidden.cursor, -1);
    assert!(snap_hidden.history.is_empty());
    assert!(ShuffleDeck::new().restore(&snap_hidden));
}

#[test]
fn reorder_invalid_permutation_is_atomic_and_preserves_exact_order() {
    let mut queue = PlaybackQueue::with_items(
        vec![
            sample_item("e1", "t1", "A", "BV1"),
            sample_item("e2", "t2", "B", "BV2"),
            sample_item("e3", "t3", "C", "BV3"),
        ],
        Some("e1".into()),
        PlaybackMode::Sequential,
        1,
    );
    let rev_before = queue.revision();
    let expected_order = vec!["e1", "e2", "e3"];

    for invalid in [
        vec!["e3", "e1", "missing"],
        vec!["e1", "e1", "e2"],
        vec!["e1", "e2"],
    ] {
        assert_eq!(queue.reorder(&invalid), Err(QueueError::InvalidPermutation));
        let actual: Vec<&str> = queue
            .items()
            .iter()
            .map(QueueItem::occurrence_key)
            .collect();
        assert_eq!(actual, expected_order);
        assert_eq!(queue.revision(), rev_before);
    }
}

#[test]
fn prepend_play_next_batch_is_bounded_and_handles_large_queue_efficiently() {
    let mut items: Vec<QueueItem> = (0..MAX_QUEUE_ITEMS)
        .map(|i| sample_item(&format!("slot-{i}"), &format!("t-{i}"), "A", "BV1"))
        .collect();
    items[0].hidden = true;
    let mut queue =
        PlaybackQueue::with_items(items, Some("slot-1".into()), PlaybackMode::Sequential, 1);

    let batch_owned: Vec<String> = (0..1_500)
        .map(|i| format!("slot-{i}"))
        .chain(std::iter::once("slot-1".to_owned()))
        .collect();
    let batch_refs: Vec<&str> = batch_owned.iter().map(String::as_str).collect();

    let inserted = queue.prepend_play_next_batch(&batch_refs);
    assert_eq!(inserted.len(), MAX_PLAY_NEXT_TICKETS);
    assert_eq!(queue.play_next_tickets().len(), MAX_PLAY_NEXT_TICKETS);
    assert_eq!(inserted.as_slice(), queue.play_next_tickets());
    // Hidden slot-0 skipped; ticket sequence matches actual kept tickets 1..=1000.
    assert_eq!(inserted[0].queue_entry_id, "slot-1");
    assert_eq!(inserted[0].ticket, 1);
    assert_eq!(
        inserted.last().unwrap().ticket,
        MAX_PLAY_NEXT_TICKETS as u64
    );
}

#[test]
fn expand_parts_filters_hidden_parts_from_play_next_and_prefers_visible_current() {
    let mut placeholder = sample_item("ph", "bilibili:BV1x:0", "UP", "BV1x");
    placeholder.resolve_parts = true;
    let mut queue = PlaybackQueue::with_items(
        vec![sample_item("e0", "t0", "A", "BV0"), placeholder],
        Some("ph".into()),
        PlaybackMode::Sequential,
        1,
    );
    queue.enqueue_play_next("ph").unwrap();

    let mut p1 = sample_item("p1-hidden", "bilibili:BV1x:1", "UP", "BV1x");
    p1.hidden = true;
    let p2 = sample_item("p2-visible", "bilibili:BV1x:2", "UP", "BV1x");
    let mut p3 = sample_item("p3-hidden", "bilibili:BV1x:3", "UP", "BV1x");
    p3.hidden = true;
    let p4 = sample_item("p4-visible", "bilibili:BV1x:4", "UP", "BV1x");

    queue.expand_parts("ph", vec![p1, p2, p3, p4]).unwrap();
    assert_eq!(queue.current_entry_id(), Some("p2-visible"));
    let tickets: Vec<&str> = queue
        .play_next_tickets()
        .iter()
        .map(|t| t.queue_entry_id.as_str())
        .collect();
    assert_eq!(tickets, vec!["p2-visible", "p4-visible"]);
}

#[test]
fn commit_plan_advances_rng_identically_to_apply_advance_and_rejects_hidden_or_mode_drift() {
    let items: Vec<QueueItem> = (0..8)
        .map(|i| {
            sample_item(
                &format!("s{i}"),
                &format!("t{i}"),
                &format!("A{i}"),
                &format!("BV{i}"),
            )
        })
        .collect();
    let mut q_plan =
        PlaybackQueue::with_items(items.clone(), Some("s0".into()), PlaybackMode::Shuffle, 77);
    let mut q_apply =
        PlaybackQueue::with_items(items, Some("s0".into()), PlaybackMode::Shuffle, 77);

    // Run across 3 full rounds (24 steps) to cross reshuffles and verify RNG parity.
    for _ in 0..24 {
        let planned = q_plan.plan_next(AdvanceTrigger::AutoEnd);
        assert!(q_plan.commit_plan(&planned));
        let applied = q_apply.apply_advance(AdvanceTrigger::AutoEnd);
        assert_eq!(planned.target_entry_id, applied.target_entry_id);
    }
    assert_eq!(q_plan.shuffle_snapshot(), q_apply.shuffle_snapshot());

    // Hidden target after planning must be rejected by commit_plan.
    let stale_plan = q_plan.plan_next(AdvanceTrigger::AutoEnd);
    let target = stale_plan.target_entry_id.clone().unwrap();
    let prev_current = q_plan.current_entry_id().unwrap().to_owned();
    assert!(q_plan.set_hidden(&target, true));
    assert!(!q_plan.commit_plan(&stale_plan));
    assert_eq!(q_plan.current_entry_id(), Some(prev_current.as_str()));

    // Switching out of Shuffle before committing a shuffle plan must not pollute deck.
    let shuffle_plan = q_apply.plan_next(AdvanceTrigger::AutoEnd);
    q_apply.set_mode(PlaybackMode::Sequential);
    assert!(q_apply.commit_plan(&shuffle_plan));
    assert_eq!(q_apply.shuffle_snapshot(), None);
}

#[test]
fn merge_audio_binding_pins_legacy_empty_entry_id_and_backfills_empty_optional_fields() {
    let mut legacy_item = QueueItem {
        queue_entry_id: String::new(),
        source_entry_id: "legacy-src".into(),
        presentation: TrackPresentation {
            title: String::new(),
            display_title: Some(String::new()),
            artist: String::new(),
            album: Some(String::new()),
            cover_url: Some(String::new()),
            imported_catalog: false,
            title_overridden: false,
        },
        binding: AudioBinding {
            track_id: "bilibili:BV1old:100".into(),
            provider: "bilibili".into(),
            bvid: "BV1old".into(),
            cid: 100,
            page: 1,
            part_count: None,
            resolved_url: None,
            local_path: None,
            duration_ms: 180_000,
            binding_version: 1,
            status: BindingStatus::Ready,
        },
        bounds: None,
        hidden: false,
        resolve_parts: false,
        checkpoint_binding: None,
    };

    let incoming = AudioBinding {
        track_id: "bilibili:BV1new:200".into(),
        provider: "bilibili".into(),
        bvid: "BV1new".into(),
        cid: 200,
        page: 1,
        part_count: None,
        resolved_url: Some("http://127.0.0.1:43210/media/new".into()),
        local_path: None,
        duration_ms: 181_000,
        binding_version: 2,
        status: BindingStatus::Ready,
    };
    let fallback = TrackPresentation {
        title: "七里香".into(),
        display_title: Some("七里香".into()),
        artist: "周杰伦".into(),
        album: Some("七里香".into()),
        cover_url: Some("https://bili.invalid/qlx.jpg".into()),
        imported_catalog: false,
        title_overridden: false,
    };

    assert!(legacy_item.merge_audio_binding(incoming, Some(&fallback)));
    assert_eq!(legacy_item.occurrence_key(), "bilibili:BV1old:100");
    assert_eq!(legacy_item.binding.track_id, "bilibili:BV1new:200");
    assert_eq!(legacy_item.presentation.title, "七里香");
    assert_eq!(
        legacy_item.presentation.display_title.as_deref(),
        Some("七里香")
    );
    assert_eq!(legacy_item.presentation.artist, "周杰伦");
    assert_eq!(legacy_item.presentation.album.as_deref(), Some("七里香"));
    assert_eq!(
        legacy_item.presentation.cover_url.as_deref(),
        Some("https://bili.invalid/qlx.jpg")
    );
}
