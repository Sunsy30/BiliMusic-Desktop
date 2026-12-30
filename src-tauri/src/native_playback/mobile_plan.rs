//! Canonical mobile playback planning bridge backed by [`crate::playback_core`] (`ARCH-06`).
//!
//! Unifies trim bounds (`D-09`), catalog presentation preservation (`D-02`),
//! checkpoint resume / intro floor calculation, and single-attempt background
//! refresh recovery (`D-03`) across Android, iOS, and HarmonyOS native players
//! without duplicating domain rules across Kotlin, Swift, and ArkTS.
#![cfg_attr(
    not(any(target_os = "android", target_os = "ios", target_env = "ohos", test)),
    allow(dead_code)
)]

use crate::playback_core::{
    AudioBinding, BindingStatus, DEFAULT_PREFETCH_LEAD_MS, MAX_TRIM_MS, MIN_PLAYABLE_SPAN_MS,
    PlaybackBounds, QueueItem, ResumePolicy, TrackPresentation, calculate_resume_position,
    effective_start_ms, prefetch_trigger_ms, resolve_bounds, should_skip_to_end,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Wire-compatible trim bounds accepted from frontend mirrors (`nativeQueue.ts`),
/// native players (Android/iOS/OHOS), and Rust background resolution.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct MobileBoundsInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intro_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outro_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intro_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outro_seconds: Option<f64>,
}

/// Normalized trim bounds emitted to mobile native players (`D-09`).
///
/// Carries both millisecond (`startMs`/`endMs`, matching `playback_core::bounds`)
/// and second (`introSeconds`/`endSeconds`, matching `AutomaticResumePolicy`) fields.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct MobileBoundsPlan {
    pub start_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<u64>,
    pub intro_seconds: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefetch_trigger_ms: Option<u64>,
}

impl MobileBoundsPlan {
    #[must_use]
    pub fn as_core_bounds(&self) -> PlaybackBounds {
        PlaybackBounds::new(self.start_ms, self.end_ms)
    }

    #[must_use]
    pub fn to_wire_json(&self) -> Value {
        let mut obj = json!({
            "startMs": self.start_ms,
            "introSeconds": self.intro_seconds,
        });
        if let Some(end_ms) = self.end_ms {
            obj["endMs"] = json!(end_ms);
        }
        if let Some(end_seconds) = self.end_seconds {
            obj["endSeconds"] = json!(end_seconds);
        }
        if let Some(trigger_ms) = self.prefetch_trigger_ms {
            obj["prefetchTriggerMs"] = json!(trigger_ms);
        }
        obj
    }
}

/// Planning request shared by Tauri IPC (`mobile_playback_plan`), Android native
/// channel, iOS C-FFI, and HarmonyOS N-API (`ARCH-06`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct MobilePlaybackPlanRequest {
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_position_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explicit_position_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_position_ms: Option<u64>,
    #[serde(default)]
    pub restart: bool,
    #[serde(default)]
    pub refresh: bool,
    #[serde(default)]
    pub local: bool,
    #[serde(default)]
    pub resume_enabled: bool,
    #[serde(default)]
    pub resume_threshold_ms: u64,
    #[serde(default)]
    pub collection: bool,
    #[serde(default)]
    pub recovery_attempted: bool,
    #[serde(default)]
    pub desired_playing: bool,
    #[serde(default)]
    pub offline_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<MobileBoundsInput>,
}

/// Canonical mobile playback execution plan produced by `playback_core` (`ARCH-06`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct MobilePlaybackPlanResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<MobileBoundsPlan>,
    pub start_position_ms: u64,
    pub resumed_from_checkpoint: bool,
    pub should_skip_to_end: bool,
    pub allow_background_recovery: bool,
    pub recovery_position_ms: u64,
}

fn seconds_to_ms(value: f64) -> Option<u64> {
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    Some((value * 1_000.0).round().clamp(0.0, MAX_TRIM_MS as f64) as u64)
}

/// Resolve and clamp wire trim bounds using `playback_core::bounds`, guaranteeing
/// `MIN_PLAYABLE_SPAN_MS` (5,000 ms) remains playable whenever duration is known (`D-09`).
#[must_use]
pub fn resolve_mobile_bounds(
    input: Option<&MobileBoundsInput>,
    duration_ms: u64,
) -> Option<MobileBoundsPlan> {
    let input = input?;

    let raw_start_ms = input
        .start_ms
        .or(input.intro_ms)
        .or_else(|| input.intro_seconds.and_then(seconds_to_ms))
        .unwrap_or(0)
        .min(MAX_TRIM_MS);

    let raw_end_ms = input
        .end_ms
        .or_else(|| input.end_seconds.and_then(seconds_to_ms));

    let raw_outro_ms = input
        .outro_ms
        .or_else(|| input.outro_seconds.and_then(seconds_to_ms))
        .filter(|value| *value > 0)
        .map(|value| value.min(MAX_TRIM_MS));

    let normalized = if duration_ms == 0 {
        let candidate = PlaybackBounds::new(raw_start_ms, raw_end_ms);
        let (start_ms, end_ms) = resolve_bounds(0, Some(candidate));
        PlaybackBounds::new(start_ms, end_ms)
    } else if duration_ms <= MIN_PLAYABLE_SPAN_MS {
        PlaybackBounds::default()
    } else if raw_end_ms.is_none()
        && let Some(outro_ms) = raw_outro_ms
    {
        PlaybackBounds::from_trim_ms(raw_start_ms, outro_ms, duration_ms)
    } else if let Some(end_ms) = raw_end_ms {
        let (start_ms, resolved_end) = resolve_bounds(
            duration_ms,
            Some(PlaybackBounds::new(raw_start_ms, Some(end_ms))),
        );
        let clamped_end = resolved_end.unwrap_or(duration_ms);
        if clamped_end <= start_ms {
            PlaybackBounds::default()
        } else if clamped_end.saturating_sub(start_ms) < MIN_PLAYABLE_SPAN_MS {
            let outro_ms = duration_ms.saturating_sub(clamped_end);
            PlaybackBounds::from_trim_ms(start_ms, outro_ms, duration_ms)
        } else {
            let effective_end = (clamped_end < duration_ms).then_some(clamped_end);
            PlaybackBounds::new(start_ms, effective_end)
        }
    } else {
        PlaybackBounds::from_trim_ms(raw_start_ms, 0, duration_ms)
    };

    if normalized.start_ms == 0 && normalized.end_ms.is_none() {
        return None;
    }

    let trigger_ms = prefetch_trigger_ms(duration_ms, Some(normalized), DEFAULT_PREFETCH_LEAD_MS);
    Some(MobileBoundsPlan {
        start_ms: normalized.start_ms,
        end_ms: normalized.end_ms,
        intro_seconds: normalized.start_ms as f64 / 1_000.0,
        end_seconds: normalized.end_ms.map(|ms| ms as f64 / 1_000.0),
        prefetch_trigger_ms: trigger_ms,
    })
}

/// Parse trim bounds from a JSON object (supporting both `{startMs, endMs}` and
/// `{introSeconds, endSeconds}` wire shapes) and normalize against `duration_ms`.
#[must_use]
pub fn parse_wire_bounds(raw: &Value, duration_ms: u64) -> Option<MobileBoundsPlan> {
    if !raw.is_object() {
        return None;
    }
    let parsed = serde_json::from_value::<MobileBoundsInput>(raw.clone()).ok()?;
    resolve_mobile_bounds(Some(&parsed), duration_ms)
}

/// Apply normalized trim bounds from an incoming resolution payload onto the
/// resolved track JSON so Android, iOS, and HarmonyOS receive identical bounds (`D-09`).
pub fn apply_resolution_bounds(
    track: &mut Value,
    payload_bounds: Option<&Value>,
    duration_seconds: f64,
) -> Option<MobileBoundsPlan> {
    let duration_ms = if duration_seconds.is_finite() && duration_seconds > 0.0 {
        (duration_seconds * 1_000.0).round() as u64
    } else {
        0
    };
    let source = payload_bounds
        .filter(|value| value.is_object())
        .or_else(|| track.get("bounds").filter(|value| value.is_object()));
    let plan = source.and_then(|raw| parse_wire_bounds(raw, duration_ms));
    if let Some(ref plan) = plan {
        track["bounds"] = plan.to_wire_json();
    } else if let Some(obj) = track.as_object_mut() {
        obj.remove("bounds");
    }
    plan
}

/// Single-attempt background recovery policy shared across Android, iOS, and HarmonyOS (`D-03`).
///
/// Allows one `refresh: true` re-resolution at the preserved playback position when
/// background playback of an online track encounters an expired CDN URL or stall,
/// while strictly preventing infinite retry loops, paused auto-starts, or offline retries.
#[must_use]
pub fn should_attempt_background_recovery(
    desired_playing: bool,
    recovery_attempted: bool,
    offline_only: bool,
    local: bool,
    provider: Option<&str>,
) -> bool {
    if !desired_playing || recovery_attempted || offline_only || local {
        return false;
    }
    match provider {
        Some("local") => false,
        Some("bilibili") | None => true,
        Some(_) => false,
    }
}

/// Compute a canonical mobile playback plan via `playback_core` (`ARCH-06`).
#[must_use]
pub fn plan_mobile_playback(request: &MobilePlaybackPlanRequest) -> MobilePlaybackPlanResponse {
    let bounds_plan = resolve_mobile_bounds(request.bounds.as_ref(), request.duration_ms);
    let core_bounds = bounds_plan.as_ref().map(MobileBoundsPlan::as_core_bounds);

    let (start_position_ms, resumed_from_checkpoint) =
        if let Some(explicit) = request.explicit_position_ms {
            (explicit, false)
        } else if request.restart || request.local {
            (effective_start_ms(request.duration_ms, core_bounds), false)
        } else {
            let policy = ResumePolicy {
                enabled: request.resume_enabled,
                threshold_ms: request.resume_threshold_ms,
                collection: request.collection,
            };
            let decision = calculate_resume_position(
                request.saved_position_ms.unwrap_or(0),
                request.duration_ms,
                core_bounds,
                policy,
            );
            (decision.position_ms, decision.resumed_from_checkpoint)
        };

    let observed_ms = request.current_position_ms.unwrap_or(start_position_ms);
    let skip_to_end = bounds_plan.as_ref().and_then(|plan| plan.end_ms).is_some()
        && should_skip_to_end(observed_ms, request.duration_ms, core_bounds);

    let allow_recovery = should_attempt_background_recovery(
        request.desired_playing,
        request.recovery_attempted,
        request.offline_only,
        request.local,
        request.provider.as_deref(),
    );

    let recovery_position_ms = request
        .current_position_ms
        .or(request.explicit_position_ms)
        .unwrap_or(start_position_ms);

    MobilePlaybackPlanResponse {
        bounds: bounds_plan,
        start_position_ms,
        resumed_from_checkpoint,
        should_skip_to_end: skip_to_end,
        allow_background_recovery: allow_recovery,
        recovery_position_ms,
    }
}

/// JSON entrypoint used by native mobile bridges (Android channel, iOS FFI, OHOS N-API).
#[must_use]
pub fn plan_mobile_playback_json(payload: Value) -> Value {
    let request = serde_json::from_value::<MobilePlaybackPlanRequest>(payload).unwrap_or_default();
    let plan = plan_mobile_playback(&request);
    let mut value = serde_json::to_value(plan).unwrap_or(Value::Null);
    if let Some(obj) = value.as_object_mut() {
        obj.insert("kind".to_owned(), json!("mobile-plan"));
    }
    value
}

/// Build a canonical `playback_core::QueueItem` from a mirrored mobile track JSON and
/// merge a refreshed audio binding without overwriting protected catalog metadata (`D-02`).
#[must_use]
pub fn merge_binding_preserving_presentation(
    existing: &Value,
    incoming_track: &Value,
    binding_version: u64,
) -> QueueItem {
    let imported_catalog = existing["importedEntry"].is_object();
    let title_overridden = existing["titleOverridden"].as_bool() == Some(true);
    let mut item = QueueItem {
        queue_entry_id: existing["queueEntryId"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        source_entry_id: existing["sourceEntryId"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        presentation: TrackPresentation {
            title: existing["title"].as_str().unwrap_or_default().to_owned(),
            display_title: existing["displayTitle"].as_str().map(str::to_owned),
            artist: existing["artist"].as_str().unwrap_or_default().to_owned(),
            album: existing["album"].as_str().map(str::to_owned),
            cover_url: existing["coverUrl"].as_str().map(str::to_owned),
            imported_catalog,
            title_overridden,
        },
        binding: AudioBinding {
            track_id: existing["id"].as_str().unwrap_or_default().to_owned(),
            provider: existing["source"]["provider"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            bvid: existing["source"]["bvid"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            cid: existing["source"]["cid"].as_u64().unwrap_or_default(),
            page: existing["source"]["page"].as_u64().unwrap_or_default() as u32,
            part_count: existing["partCount"].as_u64().map(|v| v as u32),
            resolved_url: existing["resolvedUrl"].as_str().map(str::to_owned),
            local_path: existing["localPath"].as_str().map(str::to_owned),
            duration_ms: (existing["durationSeconds"].as_f64().unwrap_or_default() * 1_000.0)
                .round()
                .max(0.0) as u64,
            binding_version: existing["bindingVersion"].as_u64().unwrap_or_default(),
            status: BindingStatus::Ready,
        },
        bounds: existing
            .get("bounds")
            .and_then(|raw| {
                let dur = (existing["durationSeconds"].as_f64().unwrap_or_default() * 1_000.0)
                    .round()
                    .max(0.0) as u64;
                parse_wire_bounds(raw, dur)
            })
            .map(|plan| plan.as_core_bounds()),
        hidden: existing["hidden"].as_bool() == Some(true),
        resolve_parts: existing["resolveParts"].as_bool() == Some(true),
        checkpoint_binding: existing["checkpointBinding"].as_str().map(str::to_owned),
    };

    let incoming_binding = AudioBinding {
        track_id: incoming_track["id"]
            .as_str()
            .unwrap_or(&item.binding.track_id)
            .to_owned(),
        provider: incoming_track["source"]["provider"]
            .as_str()
            .unwrap_or(&item.binding.provider)
            .to_owned(),
        bvid: incoming_track["source"]["bvid"]
            .as_str()
            .unwrap_or(&item.binding.bvid)
            .to_owned(),
        cid: incoming_track["source"]["cid"]
            .as_u64()
            .unwrap_or(item.binding.cid),
        page: incoming_track["source"]["page"]
            .as_u64()
            .map(|v| v as u32)
            .unwrap_or(item.binding.page),
        part_count: incoming_track["partCount"]
            .as_u64()
            .map(|v| v as u32)
            .or(item.binding.part_count),
        resolved_url: incoming_track["resolvedUrl"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| item.binding.resolved_url.clone()),
        local_path: incoming_track["localPath"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| item.binding.local_path.clone()),
        duration_ms: incoming_track["durationSeconds"]
            .as_f64()
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| (v * 1_000.0).round() as u64)
            .unwrap_or(item.binding.duration_ms),
        binding_version,
        status: BindingStatus::Ready,
    };

    let fallback = TrackPresentation {
        title: incoming_track["title"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        display_title: incoming_track["displayTitle"].as_str().map(str::to_owned),
        artist: incoming_track["artist"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        album: incoming_track["album"].as_str().map(str::to_owned),
        cover_url: incoming_track["coverUrl"].as_str().map(str::to_owned),
        imported_catalog: false,
        title_overridden: false,
    };

    item.merge_audio_binding(incoming_binding, Some(&fallback));
    item
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_bounds_bridge_matches_playback_core_vectors_and_min_span() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/playback-core-vectors.json"
        ))
        .unwrap();

        for case in vectors["resumeVectors"].as_array().unwrap() {
            let bounds = case
                .get("bounds")
                .filter(|v| v.is_object())
                .map(|b| MobileBoundsInput {
                    start_ms: b["startMs"].as_u64(),
                    end_ms: b["endMs"].as_u64(),
                    ..Default::default()
                });
            let req = MobilePlaybackPlanRequest {
                duration_ms: case["durationMs"].as_u64().unwrap(),
                saved_position_ms: case["savedPositionMs"].as_u64(),
                resume_enabled: case["policy"]["enabled"].as_bool().unwrap(),
                resume_threshold_ms: case["policy"]["thresholdMs"].as_u64().unwrap(),
                collection: case["policy"]["collection"].as_bool().unwrap(),
                bounds,
                ..Default::default()
            };
            let plan = plan_mobile_playback(&req);
            assert_eq!(
                plan.start_position_ms,
                case["expectPositionMs"].as_u64().unwrap(),
                "vector: {}",
                case["name"]
            );
            assert_eq!(
                plan.resumed_from_checkpoint,
                case["expectResumed"].as_bool().unwrap(),
                "vector: {}",
                case["name"]
            );
        }

        // Tracks <= 5s collapse to untrimmed (MIN_PLAYABLE_SPAN_MS = 5000).
        let short_bounds = resolve_mobile_bounds(
            Some(&MobileBoundsInput {
                start_ms: Some(3_000),
                end_ms: Some(4_000),
                ..Default::default()
            }),
            5_000,
        );
        assert!(short_bounds.is_none());

        // Over-trimmed bounds re-clamp to preserve at least 5,000 ms playable span.
        let clamped = resolve_mobile_bounds(
            Some(&MobileBoundsInput {
                start_ms: Some(8_000),
                end_ms: Some(10_000),
                ..Default::default()
            }),
            12_000,
        )
        .unwrap();
        assert_eq!(clamped.start_ms, 7_000);
        assert_eq!(clamped.end_ms, None);
        assert_eq!(clamped.intro_seconds, 7.0);

        // Deferred outroMs resolves cleanly once duration is known.
        let deferred = resolve_mobile_bounds(
            Some(&MobileBoundsInput {
                start_ms: Some(10_000),
                outro_ms: Some(15_000),
                ..Default::default()
            }),
            180_000,
        )
        .unwrap();
        assert_eq!(deferred.start_ms, 10_000);
        assert_eq!(deferred.end_ms, Some(165_000));
        assert_eq!(deferred.intro_seconds, 10.0);
        assert_eq!(deferred.end_seconds, Some(165.0));
        assert_eq!(deferred.prefetch_trigger_ms, Some(161_000));
    }

    #[test]
    fn mobile_plan_restart_and_local_apply_intro_bound_and_detect_outro_end() {
        let req = MobilePlaybackPlanRequest {
            duration_ms: 180_000,
            restart: true,
            current_position_ms: Some(165_000),
            bounds: Some(MobileBoundsInput {
                intro_seconds: Some(12.0),
                end_seconds: Some(165.0),
                ..Default::default()
            }),
            ..Default::default()
        };
        let plan = plan_mobile_playback(&req);
        assert_eq!(plan.start_position_ms, 12_000);
        assert!(!plan.resumed_from_checkpoint);
        assert!(plan.should_skip_to_end);

        // Explicit refresh recovery keeps current position instead of rewinding to intro.
        let recovery_req = MobilePlaybackPlanRequest {
            duration_ms: 180_000,
            explicit_position_ms: Some(64_000),
            refresh: true,
            desired_playing: true,
            recovery_attempted: false,
            offline_only: false,
            provider: Some("bilibili".to_owned()),
            bounds: Some(MobileBoundsInput {
                start_ms: Some(12_000),
                end_ms: Some(165_000),
                ..Default::default()
            }),
            ..Default::default()
        };
        let recovery_plan = plan_mobile_playback(&recovery_req);
        assert_eq!(recovery_plan.start_position_ms, 64_000);
        assert!(!recovery_plan.should_skip_to_end);
        assert!(recovery_plan.allow_background_recovery);
        assert_eq!(recovery_plan.recovery_position_ms, 64_000);
    }

    #[test]
    fn background_recovery_policy_is_strictly_single_attempt_and_online_only() {
        assert!(should_attempt_background_recovery(
            true,
            false,
            false,
            false,
            Some("bilibili")
        ));
        assert!(!should_attempt_background_recovery(
            true,
            true,
            false,
            false,
            Some("bilibili")
        ));
        assert!(!should_attempt_background_recovery(
            false,
            false,
            false,
            false,
            Some("bilibili")
        ));
        assert!(!should_attempt_background_recovery(
            true,
            false,
            true,
            false,
            Some("bilibili")
        ));
        assert!(!should_attempt_background_recovery(
            true,
            false,
            false,
            true,
            Some("local")
        ));
        assert!(!should_attempt_background_recovery(
            true,
            false,
            false,
            false,
            Some("local")
        ));
    }

    #[test]
    fn imported_catalog_presentation_survives_audio_binding_re_resolution() {
        let existing = json!({
            "queueEntryId": "entry-1",
            "id": "bilibili:BV1old:1",
            "title": "呓语",
            "displayTitle": "呓语",
            "artist": "毛不易",
            "album": "小王",
            "coverUrl": "https://music.test/album.jpg",
            "durationSeconds": 240,
            "bindingVersion": 1,
            "source": {"provider": "bilibili", "bvid": "BV1old", "cid": 1, "page": 1},
            "importedEntry": {"entryId": "e1", "playlistId": "import:qq"},
            "bounds": {"startMs": 10_000, "endMs": 225_000}
        });
        let incoming = json!({
            "id": "bilibili:BV1new:2",
            "title": "毛不易《呓语》官方MV 录屏",
            "artist": "搬运UP主",
            "coverUrl": "https://bili.test/raw.jpg",
            "durationSeconds": 245,
            "source": {"provider": "bilibili", "bvid": "BV1new", "cid": 2, "page": 1}
        });
        let merged = merge_binding_preserving_presentation(&existing, &incoming, 2);
        assert_eq!(merged.presentation.title, "呓语");
        assert_eq!(merged.presentation.artist, "毛不易");
        assert_eq!(
            merged.presentation.cover_url.as_deref(),
            Some("https://music.test/album.jpg")
        );
        assert_eq!(merged.binding.track_id, "bilibili:BV1new:2");
        assert_eq!(merged.binding.binding_version, 2);
        assert_eq!(
            merged.bounds,
            Some(PlaybackBounds::new(10_000, Some(225_000)))
        );
    }

    #[test]
    fn json_bridge_embeds_kind_and_normalizes_wire_payload() {
        let out = plan_mobile_playback_json(json!({
            "durationMs": 180_000,
            "savedPositionMs": 5_000,
            "resumeEnabled": true,
            "resumeThresholdMs": 0,
            "desiredPlaying": true,
            "provider": "bilibili",
            "bounds": { "introSeconds": 15, "endSeconds": 170 }
        }));
        assert_eq!(out["kind"], "mobile-plan");
        assert_eq!(out["startPositionMs"], 15_000);
        assert_eq!(out["bounds"]["startMs"], 15_000);
        assert_eq!(out["bounds"]["endMs"], 170_000);
        assert_eq!(out["allowBackgroundRecovery"], true);
    }
}
