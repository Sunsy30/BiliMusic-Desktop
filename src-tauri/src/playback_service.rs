//! Trusted source resolution and transactional confirmation shared by native owners.
// Desktop builds compile this module only for its unit tests, so the callers of
// its platform entry points are invisible to dead-code analysis there.
#![cfg_attr(
    not(any(target_os = "android", target_os = "ios", target_env = "ohos")),
    allow(dead_code)
)]
use crate::domain::source_title::{SeasonSummary, SourceTitleContext};
use crate::infrastructure::{
    database::Database,
    diagnostics::{Area, Engine, Outcome, Source, Step, Trace},
    providers::bilibili::{BilibiliProvider, VideoParts},
    repositories::{
        library::{LibraryRepository, TrackInput},
        local_music::PREFIX as LOCAL_MUSIC_PREFIX,
    },
};
use crate::interface::commands::validate_track;
use crate::interface::error::CommandError;
use crate::interface::playback::native_playback_plan;
use serde_json::{Value, json};
use tauri::Manager;

#[path = "native_playback/lyrics.rs"]
pub(crate) mod lyrics;
#[path = "native_playback/occurrence.rs"]
mod occurrence;
pub(crate) use crate::mobile_plan;

#[cfg(any(
    target_os = "android",
    target_os = "ios",
    target_env = "ohos",
    bm_output
))]
pub fn save_position(
    app: &tauri::AppHandle,
    expected_session: &str,
    id: &str,
    seconds: f64,
    observed_at: i64,
    collection_ref: Option<&str>,
) {
    let db = app.state::<Database>();
    let Ok(references) = db.write_high(|connection| {
        save_checkpoint(
            connection,
            expected_session,
            id,
            seconds,
            observed_at,
            collection_ref,
        )
    }) else {
        return;
    };
    if let Ok(references) = references {
        crate::interface::playback::emit_collection_progress(app, references);
    }
}

fn save_checkpoint(
    connection: &rusqlite::Connection,
    expected_session: &str,
    id: &str,
    seconds: f64,
    observed_at: i64,
    collection_ref: Option<&str>,
) -> rusqlite::Result<Vec<String>> {
    if id.starts_with(LOCAL_MUSIC_PREFIX)
        || !crate::interface::media::playback_account_matches(connection, expected_session)?
    {
        return Ok(Vec::new());
    }
    crate::infrastructure::repositories::collections::sync_progress_for_track(
        connection,
        collection_ref,
        id,
        seconds,
        observed_at,
    )
}

fn playback_error(code: &'static str, message: &'static str) -> CommandError {
    CommandError::new(code, message, true)
}

pub(crate) fn resolution_response(result: Result<Value, CommandError>) -> Value {
    result.unwrap_or_else(|error| json!({"error":error.message,"errorCode":error.code}))
}

pub(crate) fn resolution_timeout() -> CommandError {
    playback_error("source_timeout", "后台音源解析超时，请重新播放")
}

/// Resolve playlist presentation from the canonical binding, never treat queue
/// display text as a user edit or persist it into the Bilibili source record.
fn imported_presentation(c: &rusqlite::Connection, track: &mut Value) -> Result<(), String> {
    use crate::infrastructure::repositories::imported_entries;
    let Some(entry_id) = track["importedEntry"]["entryId"]
        .as_str()
        .map(str::to_owned)
    else {
        return Ok(());
    };
    let register = imported_entries::read(c, &entry_id)?;
    let selected = imported_entries::selected(&register).filter(|entry| {
        Some(entry.playlist_id.as_str()) == track["importedEntry"]["playlistId"].as_str()
            && entry
                .track
                .as_ref()
                .is_some_and(|t| Some(t.id.as_str()) == track["id"].as_str())
    });
    let Some(entry) = selected else {
        track.as_object_mut().unwrap().remove("importedEntry");
        track
            .as_object_mut()
            .unwrap()
            .remove("importedSourceMetadata");
        return Ok(());
    };
    track["importedEntry"] = json!({"entryId":entry_id,"playlistId":entry.playlist_id,"order":entry.order,"song":entry.song,"trackId":track["id"],"mode":entry.mode,"revision":imported_entries::revision(&register)});
    if track["titleOverridden"].as_bool() == Some(true) {
        track
            .as_object_mut()
            .unwrap()
            .remove("importedSourceMetadata");
        return Ok(());
    }
    track["importedSourceMetadata"] = json!({"title":track["title"],"displayTitle":track["displayTitle"],"artist":track["artist"],"album":track["album"],"coverUrl":track["coverUrl"]});
    track["title"] = json!(entry.song.title);
    track["displayTitle"] = track["title"].clone();
    if !entry.song.artists.is_empty() {
        track["artist"] = json!(entry.song.artists.join(" / "));
    }
    if let Some(album) = entry.song.album.filter(|s| !s.is_empty()) {
        track["album"] = json!(album);
    }
    if let Some(cover) = entry.song.cover_url.filter(|s| !s.is_empty()) {
        track["coverUrl"] = json!(cover);
    }
    Ok(())
}

fn resolved_title(
    track: &Value,
    stored: &crate::infrastructure::repositories::library::TrackRecord,
) -> String {
    let chapter = stored
        .source_title_context
        .as_ref()
        .is_some_and(|c| c.season.is_some() || c.chapter_context || c.part_count > 1);
    if stored.title_overridden
        || chapter
        || queued_season(track).is_some_and(|season| season.is_legacy_catalog())
    {
        stored.title.clone()
    } else {
        let source_display = if track["titleOverridden"].as_bool() != Some(true)
            && track["importedSourceMetadata"].is_object()
        {
            track["importedSourceMetadata"]["displayTitle"]
                .as_str()
                .or_else(|| track["importedSourceMetadata"]["title"].as_str())
        } else {
            track["displayTitle"].as_str()
        };
        source_display.unwrap_or(&stored.title).to_owned()
    }
}

fn queued_season(track: &Value) -> Option<SeasonSummary> {
    serde_json::from_value(track["sourceTitleContext"]["season"].clone()).ok()
}

// A native mirror carries only an opaque library identity. Reject malformed
// local rows before any video lookup, including refresh and offline recovery.
fn local_entry(track: &Value) -> Result<bool, CommandError> {
    let id = track["id"].as_str().unwrap_or_default();
    let source = &track["source"];
    let bvid = source["bvid"].as_str().unwrap_or_default();
    if !id.starts_with("local:") && !bvid.starts_with("local:") && source["provider"] != "local" {
        return Ok(false);
    }
    if source["provider"] != "local"
        || !id.starts_with(LOCAL_MUSIC_PREFIX)
        || bvid != id
        || source["cid"] != 1
        || source["page"] != 1
        || track["resolveParts"] == true
    {
        return Err(CommandError::validation("本地歌曲信息无效"));
    }
    Ok(true)
}

fn input(track: &Value) -> Result<TrackInput, String> {
    let source = &track["source"];
    let metadata = if track["titleOverridden"].as_bool() != Some(true)
        && track["importedSourceMetadata"].is_object()
    {
        &track["importedSourceMetadata"]
    } else {
        track
    };
    serde_json::from_value(json!({
        "id": track["id"], "bvid": source["bvid"], "aid": source["aid"],
        "cid": source["cid"], "page": source["page"],
        "sourceTitle": track["videoTitle"].as_str().or_else(||metadata["title"].as_str()).unwrap_or_default(), "title": metadata["title"],
        "sourceTitleContext":track["sourceTitleContext"],
        "artist": metadata["artist"], "album": metadata["album"], "coverUrl": metadata["coverUrl"],
        "durationSeconds": track["durationSeconds"].as_f64().unwrap_or(0.0).round() as i64,
        "uploaderId": source["uploaderId"], "uploaderName": source["uploaderName"]
    }))
    .map_err(|_| "歌曲信息无效".into())
}

fn visibility_allowed(
    c: &rusqlite::Connection,
    payload: &Value,
    track: &Value,
) -> Result<bool, String> {
    if payload["refresh"].as_bool() == Some(true) {
        return Ok(true);
    }
    let Some(scopes) = payload["visibilityScopes"].as_array() else {
        return Ok(true);
    };
    if scopes.is_empty() {
        return Ok(true);
    }
    for scope in scopes {
        let scope = scope.as_str().ok_or("播放来源无效")?;
        if scope.is_empty()
            || crate::sync::visibility::allowed(
                c,
                track["source"]["bvid"].as_str().unwrap_or_default(),
                track["source"]["cid"].as_i64().unwrap_or_default(),
                Some(scope),
            )?
        {
            return Ok(true);
        }
    }
    Ok(false)
}
fn visibility_skip(entry_id: &str) -> Value {
    json!({"skip":true,"entryId":entry_id,"parts":[]})
}

fn read_profile(path: &std::path::Path) -> Result<String, CommandError> {
    match std::fs::read_to_string(path) {
        Ok(profile) => Ok(profile),
        // Guest playback starts before a profile marker has been created.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(_) => Err(playback_error(
            "profile_unavailable",
            "无法读取当前播放账号，请重新播放",
        )),
    }
}

pub(crate) fn current_profile(app: &tauri::AppHandle) -> Result<String, CommandError> {
    read_profile(&app.state::<Database>().1.join("active-profile"))
}

// The caller holds the account gate on every check, including after network I/O.
fn validate_scope(
    app: &tauri::AppHandle,
    profile: Option<&str>,
    expected_session: Option<&str>,
    current: &impl Fn() -> bool,
) -> Result<String, CommandError> {
    let changed = || playback_error("account_changed", "播放账号已变更，请重新播放");
    if !current() {
        return Err(changed());
    }
    let active = current_profile(app)?;
    if profile.is_some_and(|expected| expected != active) {
        return Err(changed());
    }
    if let Some(expected) = expected_session {
        let db = app.state::<Database>();
        let session = db.account_session().map_err(CommandError::database)?;
        if expected != session {
            return Err(changed());
        }
    }
    Ok(active)
}

// One native playback owner per process. Never persist a prepared URL or
// expose the receipt to the WebView. Discard on supersession or process exit.
static HANDOFF: std::sync::Mutex<Option<Value>> = std::sync::Mutex::new(None);
pub(crate) fn cancel_handoff() {
    HANDOFF.lock().unwrap_or_else(|e| e.into_inner()).take();
}

pub(crate) fn confirm_handoff(app: &tauri::AppHandle, scope: &str, id: &str, receipt: &Value) {
    let db = app.state::<Database>();
    let Ok(mut c) = db.lock_high() else { return };
    let mut slot = HANDOFF.lock().unwrap_or_else(|e| e.into_inner());
    let (url, upgrade_url) = slot
        .as_ref()
        .map(|v| {
            (
                v["url"].as_str().map(str::to_owned),
                v["upgradeUrl"].as_str().map(str::to_owned),
            )
        })
        .unwrap_or((None, None));
    match accept(&mut c, &mut slot, scope, id, receipt) {
        Ok(true) => {
            if let Some(url) = url {
                app.state::<crate::infrastructure::media_proxy::MediaProxy>()
                    .decide_playback_plan(&url, upgrade_url.as_deref(), true);
            }
        }
        Ok(false) => {}
        Err(error) => eprintln!("Native handoff failed: {}", error.code),
    }
}

pub(crate) fn accept(
    c: &mut rusqlite::Connection,
    slot: &mut Option<Value>,
    scope: &str,
    id: &str,
    receipt: &Value,
) -> Result<bool, CommandError> {
    let Some(candidate) = slot.as_ref() else {
        return Ok(false);
    };
    let Some(owner) = receipt["owner"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() < 200)
    else {
        return Ok(false);
    };
    let Some(position) = receipt["position"].as_f64().filter(|p| *p >= 0.) else {
        return Ok(false);
    };
    if candidate["ticket"] != receipt["ticket"]
        || candidate["accountSession"] != scope
        || candidate["track"]["id"] != id
    {
        return Ok(false);
    }
    let tx = c.transaction().map_err(CommandError::database)?;
    if crate::infrastructure::database::account_session(&tx).map_err(CommandError::database)?
        != scope
    {
        return Ok(false);
    }
    if candidate["track"].get("queueEntryId").is_some() {
        let mut confirmed = candidate.clone();
        if let Some(deck) = receipt.get("shuffleState") {
            confirmed["shuffleState"] = deck.clone();
        }
        occurrence::confirm(&tx, &confirmed, owner, position)?;
    }
    if candidate["record"] != false && !id.starts_with(LOCAL_MUSIC_PREFIX) {
        LibraryRepository::confirm_play(&tx, id).map_err(CommandError::database)?;
    }
    tx.commit().map_err(CommandError::database)?;
    slot.take();
    Ok(true)
}

// Only an unconfirmed first start can transfer its history obligation to a retry.
// Renewals also carry a receipt so the proxy can move its active route.
fn needs_history(payload: &Value) -> bool {
    payload["refresh"] != true || payload["firstStart"] == true
}

pub(crate) async fn resolve_with_guard(
    app: &tauri::AppHandle,
    payload: Value,
    current: impl Fn() -> bool + Sync,
) -> Result<Value, CommandError> {
    let mut trace = None;
    let scope = payload["accountSession"].clone();
    let record = needs_history(&payload);
    let mut result = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        occurrence::transition(app, payload, &current, &mut trace),
    )
    .await
    .unwrap_or_else(|_| Err(resolution_timeout()));
    if let Ok(answer) = &mut result
        && answer["skip"] != true
        && scope.is_string()
    {
        let replaced_url = {
            let mut slot = HANDOFF.lock().unwrap_or_else(|e| e.into_inner());
            if current() {
                let prefix = if record { "start:" } else { "renew:" };
                let ticket = format!("{prefix}{}", uuid::Uuid::new_v4());
                let previous = slot.replace(
                    json!({"ticket":ticket,"accountSession":scope,"track":answer["track"],"record":record,"url":answer["url"],"upgradeUrl":answer["upgradeUrl"]}),
                );
                answer["handoff"] = json!(ticket);
                previous
                    .and_then(|v| v["url"].as_str().map(str::to_owned))
                    .filter(|old| answer["url"].as_str() != Some(old.as_str()))
            } else {
                answer["url"].as_str().map(str::to_owned)
            }
        };
        if let Some(url) = replaced_url {
            app.state::<crate::infrastructure::media_proxy::MediaProxy>()
                .decide_playback(&url, false);
        }
    }
    if let Some(trace) = trace {
        let (outcome, code) = match &result {
            Ok(result) if result["skip"] == true => (Outcome::Skipped, None),
            Ok(_) => (Outcome::Succeeded, None),
            Err(error) if error.code == "account_changed" => (Outcome::Cancelled, Some(error.code)),
            Err(error) => (Outcome::Failed, Some(error.code)),
        };
        trace.emit(Step::Resolve, outcome, code);
    }
    result
}
async fn resolve_inner(
    app: &tauri::AppHandle,
    payload: Value,
    current: impl Fn() -> bool + Sync,
    diagnostic: &mut Option<Trace>,
) -> Result<Value, CommandError> {
    let expected_session = payload["accountSession"].as_str();
    let mut track = payload["track"].clone();
    let local = local_entry(&track)?;
    if local && expected_session.is_none() {
        return Err(CommandError::validation("缺少本地播放会话"));
    }
    // Check briefly under the account gate; sync network requests must not block playback.
    let sync = app.state::<crate::sync::SyncState>();
    let gate = sync.account_gate.lock().await;
    let profile = validate_scope(app, payload["profile"].as_str(), expected_session, &current)?;
    drop(gate);
    let mut trace = Trace::for_profile(app, profile.clone(), Area::Playback);
    if let Some(id) = payload["diagnosticId"].as_str() {
        trace.event.operation = id.to_owned();
    }
    if !local {
        trace.event.bvid = track["source"]["bvid"].as_str().map(str::to_owned);
        trace.event.cid = track["source"]["cid"].as_u64();
    }
    trace.event.engine = if cfg!(bm_portable) {
        None
    } else {
        Some(if cfg!(target_os = "android") {
            Engine::AndroidExoplayer
        } else if cfg!(any(target_os = "ios", target_os = "macos")) {
            Engine::AvPlayer
        } else {
            Engine::OhosAvplayer
        })
    };
    trace.event.initial_code = payload["initialErrorCode"].as_str().map(str::to_owned);
    if track["importedEntry"].is_object() {
        trace.event.origin = Some(Source::Imported);
    }
    trace.emit(Step::Resolve, Outcome::Started, None);
    let trace = diagnostic.insert(trace);
    let entry_id = track["id"].as_str().unwrap_or_default().to_owned();
    let mut parts = Vec::new();
    if track["resolveParts"].as_bool() == Some(true) {
        let source = &track["source"];
        if let Some(bvid) = source["bvid"].as_str() {
            let provider = app.state::<BilibiliProvider>();
            let season = queued_season(&track);
            let legacy_catalog = season
                .as_ref()
                .is_some_and(SeasonSummary::is_legacy_catalog);
            let resolve_parts = async {
                let aid = source["aid"].as_i64().unwrap_or_default();
                if aid <= 0 {
                    return provider.video_parts(bvid).await;
                }
                let pages = provider.video_pagelist(bvid).await?;
                Ok(VideoParts {
                    access: None,
                    play_count: None,
                    comment_count: None,
                    published_at: track["publishedAt"].as_u64(),
                    bvid: bvid.to_owned(),
                    aid,
                    title: track["videoTitle"]
                        .as_str()
                        .or_else(|| track["title"].as_str())
                        .unwrap_or_default()
                        .to_owned(),
                    cover_url: track["coverUrl"].as_str().unwrap_or_default().to_owned(),
                    uploader_id: source["uploaderId"].as_i64().unwrap_or_default(),
                    uploader_name: source["uploaderName"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                    parts: pages,
                    season: season.filter(|_| !legacy_catalog),
                })
            };
            let video =
                match tokio::time::timeout(std::time::Duration::from_secs(10), resolve_parts).await
                {
                    Ok(Ok(video)) => video,
                    Ok(Err(error)) => {
                        let _gate = sync.account_gate.lock().await;
                        validate_scope(app, Some(&profile), expected_session, &current)?;
                        let error = CommandError::audio_source(error);
                        if error.code == "source_expired" {
                            return Ok(visibility_skip(&entry_id));
                        }
                        return Err(error);
                    }
                    Err(_) => {
                        let _gate = sync.account_gate.lock().await;
                        validate_scope(app, Some(&profile), expected_session, &current)?;
                        return Err(CommandError::new("source_timeout", "获取分 P 超时", true));
                    }
                };
            {
                let chapter = video.season.is_some()
                    || !legacy_catalog && track["chapterContext"].as_bool().unwrap_or(false);
                parts = video
                    .parts
                    .iter()
                    .map(|part| {
                        let context = SourceTitleContext {
                            video_title: video.title.clone(),
                            part_title: part.title.clone(),
                            part_count: video.parts.len(),
                            part_page: Some(part.page),
                            season: video.season.clone(),
                            chapter_context: chapter,
                        };
                        let title = context.title();
                        json!({
                            "id": format!("bilibili:{}:{}", video.bvid, part.cid),
                            "source": {"provider":"bilibili", "bvid":video.bvid, "cid":part.cid,
                                       "page":part.page, "aid":video.aid,
                                       "uploaderId":video.uploader_id, "uploaderName":video.uploader_name},
                            "title":title, "displayTitle":title,
                            "publishedAt":video.published_at,"playCount":video.play_count,
                            "chapterContext":chapter,
                            "videoTitle":video.title, "partCount":video.parts.len(),
                            "sourceTitleContext":context,
                            "coverUrl":if video.cover_url.is_empty() { &part.cover_url } else { &video.cover_url },
                            "durationSeconds":part.duration_seconds, "liked":false,
                        })
                    })
                    .collect();
                let _gate = sync.account_gate.lock().await;
                validate_scope(app, Some(&profile), expected_session, &current)?;
                let db = app.state::<Database>();
                let selected = db
                    .read(|c| -> Result<Option<Value>, CommandError> {
                        for part in &parts {
                            if visibility_allowed(c, &payload, part)
                                .map_err(CommandError::database)?
                            {
                                return Ok(Some(part.clone()));
                            }
                        }
                        Ok(None)
                    })
                    .map_err(CommandError::database)??;
                if let Some(first) = selected {
                    track = first
                } else {
                    return Ok(visibility_skip(&entry_id));
                }
            }
        }
    }
    let gate = sync.account_gate.lock().await;
    validate_scope(app, Some(&profile), expected_session, &current)?;
    if track["source"]["provider"] == "bilibili"
        && track["source"]["cid"].as_i64().unwrap_or_default() <= 0
    {
        return Err(CommandError::validation("无法读取合集中的这个视频"));
    }
    {
        let db = app.state::<Database>();
        if !db
            .read(|c| visibility_allowed(c, &payload, &track))
            .map_err(CommandError::database)?
            .map_err(CommandError::database)?
        {
            return Ok(visibility_skip(&entry_id));
        }
    }
    let refresh = payload["refresh"].as_bool() == Some(true);
    let offline = payload["offlineOnly"].as_bool();
    let stored = if local {
        let db = app.state::<Database>();
        let Some(record) = db
            .read(|connection| LibraryRepository::get_playable(connection, &entry_id))
            .map_err(CommandError::database)?
            .map_err(CommandError::database)?
        else {
            return Ok(visibility_skip(&entry_id));
        };
        drop(gate);
        record
    } else if refresh {
        let db = app.state::<Database>();
        let existing = db
            .read(|connection| LibraryRepository::get(connection, &entry_id))
            .map_err(CommandError::database)?
            .map_err(CommandError::database)?;
        drop(gate);
        if let Some(record) = existing {
            record
        } else {
            trace.emit(Step::TrackRecord, Outcome::Started, Some("track_missing"));
            if offline == Some(true) {
                return Ok(visibility_skip(&entry_id));
            }
            let mut source = input(&track).map_err(CommandError::validation)?;
            validate_track(&source)?;
            let pages = app
                .state::<BilibiliProvider>()
                .video_pagelist(&source.bvid)
                .await;
            let _gate = sync.account_gate.lock().await;
            validate_scope(app, Some(&profile), expected_session, &current)?;
            let pages = match pages {
                Ok(pages) => pages,
                Err(error) => {
                    let error = CommandError::audio_source(error);
                    if error.code == "source_expired" {
                        return Ok(visibility_skip(&entry_id));
                    }
                    return Err(error);
                }
            };
            let part = pages
                .iter()
                .find(|part| part.cid == source.cid)
                .ok_or_else(|| {
                    playback_error("cid_mismatch", "播放队列中的分 P 已变更，请重新选择")
                })?;
            source.page = part.page as i32;
            if part.duration_seconds > 0 {
                source.duration_seconds = part.duration_seconds.min(i64::MAX as u64) as i64;
            }
            let maybe_record = db
                .write_high(
                    |connection| -> Result<
                        Option<crate::infrastructure::repositories::library::TrackRecord>,
                        CommandError,
                    > {
                        if !visibility_allowed(connection, &payload, &track)
                            .map_err(CommandError::database)?
                        {
                            return Ok(None);
                        }
                        // A concurrent sync may already have restored this record and its overrides.
                        let record = match LibraryRepository::get(connection, &entry_id)
                            .map_err(CommandError::database)?
                        {
                            Some(record) => record,
                            None => LibraryRepository::upsert(connection, &source)
                                .map_err(CommandError::database)?,
                        };
                        Ok(Some(record))
                    },
                )
                .map_err(CommandError::database)??;
            let Some(record) = maybe_record else {
                return Ok(visibility_skip(&entry_id));
            };
            record
        }
    } else {
        let source = input(&track).map_err(CommandError::validation)?;
        validate_track(&source)?;
        let db = app.state::<Database>();
        let record = db
            .write_high(|c| LibraryRepository::upsert(c, &source))
            .map_err(CommandError::database)?
            .map_err(CommandError::database)?;
        drop(gate);
        record
    };
    if !local {
        trace.event.bvid = Some(stored.bvid.clone());
        trace.event.cid = u64::try_from(stored.cid).ok();
    }
    trace.emit(Step::TrackRecord, Outcome::Succeeded, None);
    trace.emit(Step::Source, Outcome::Started, None);
    let compatible = cfg!(target_os = "android")
        && !local
        && refresh
        && offline != Some(true)
        && payload["compatibleAudio"] == true;
    let plan = native_playback_plan(
        app,
        stored.id.clone(),
        refresh,
        offline.unwrap_or(false),
        compatible,
        &current,
        expected_session,
    )
    .await;
    let _gate = sync.account_gate.lock().await;
    validate_scope(app, Some(&profile), expected_session, &current)?;
    let plan = match plan {
        Ok(plan) => plan,
        Err(error) if matches!(error.code, "offline_unavailable" | "source_expired") => {
            trace.emit(Step::Source, Outcome::Skipped, Some(error.code));
            return Ok(visibility_skip(&entry_id));
        }
        Err(error) => {
            trace.emit(Step::Source, Outcome::Failed, Some(error.code));
            return Err(error);
        }
    };
    trace.event.source = Some(plan.source);
    trace.event.codec = plan.codec.clone();
    trace.event.requested_quality = plan.requested_quality;
    trace.event.actual_quality = plan.actual_quality;
    trace.emit(Step::Source, Outcome::Succeeded, None);
    {
        let db = app.state::<Database>();
        if !db
            .read(|c| visibility_allowed(c, &payload, &track))
            .map_err(CommandError::database)?
            .map_err(CommandError::database)?
        {
            return Ok(visibility_skip(&entry_id));
        }
    }
    track["title"] = if local {
        json!(stored.title)
    } else {
        json!(resolved_title(&track, &stored))
    };
    track["videoTitle"] = json!(stored.source_video_title);
    if stored.source_title_context.is_some() {
        track["sourceTitleContext"] = json!(stored.source_title_context);
    }
    track["displayTitle"] = track["title"].clone();
    track["titleOverridden"] = json!(stored.title_overridden);
    track["artist"] = json!(stored.artist);
    track["album"] = json!(stored.album);
    track["coverUrl"] = json!(stored.cover_url);
    track["durationSeconds"] = json!(stored.duration_seconds);
    track["liked"] = json!(stored.liked);
    if !local {
        let db = app.state::<Database>();
        db.read(|c| imported_presentation(c, &mut track))
            .map_err(CommandError::database)?
            .map_err(CommandError::database)?;
    }
    let bounds_plan = mobile_plan::apply_resolution_bounds(
        &mut track,
        payload["track"].get("bounds"),
        stored.duration_seconds as f64,
    );
    let intro_seconds = bounds_plan
        .as_ref()
        .map_or(0.0, |bounds| bounds.intro_seconds);
    // Select the saved checkpoint here, but apply duration policy only after
    // AVPlayer/ExoPlayer has read this video's real media duration. No cloud read is needed.
    let explicit = payload["position"]
        .as_f64()
        .filter(|p| refresh && p.is_finite() && *p >= 0.0);
    let restart = payload["restart"].as_bool() == Some(true);
    let position = if let Some(position) = explicit {
        position
    } else if restart || local {
        intro_seconds
    } else {
        let db = app.state::<Database>();
        db.read(|connection| LibraryRepository::playback_position(connection, &stored.id))
            .map_err(CommandError::database)?
            .map_err(CommandError::database)?
    };
    let automatic_resume = if explicit.is_some() || restart || local {
        Value::Null
    } else {
        let mut policy = json!({
            "enabled": payload["autoResume"].as_bool() != Some(false),
            "thresholdSeconds": payload["resumeThresholdSeconds"].as_f64().unwrap_or_default(),
            "collection": payload["collectionPlayback"].as_bool() == Some(true)
                || track["partCount"].as_u64().unwrap_or_default() > 1
                || track["source"]["page"].as_u64().unwrap_or_default() > 1,
            "durationSeconds": stored.duration_seconds,
            "introSeconds": intro_seconds,
        });
        if let Some(end_seconds) = bounds_plan.as_ref().and_then(|bounds| bounds.end_seconds) {
            policy["endSeconds"] = json!(end_seconds);
        }
        policy
    };
    #[cfg(not(target_os = "android"))]
    let lyrics = {
        let db = app.state::<Database>();
        db.read_with_session(|connection, session| {
            crate::infrastructure::repositories::lyrics::LyricsRepository::get_with_session(
                connection, &stored.id, session,
            )
        })
        .map_err(CommandError::database)?
        .ok()
        .flatten()
    };
    #[cfg(not(target_os = "android"))]
    let lyrics = lyrics.as_ref().and_then(lyrics::saved_timeline);
    let mut result = json!({"url":plan.url, "source":plan.source, "upgradeUrl":plan.upgrade_url, "loudnessGainDb":plan.loudness_gain_db, "track":track, "position":position, "automaticResume":automatic_resume, "entryId":entry_id, "parts":parts});
    if let Some(bounds) = bounds_plan.as_ref() {
        result["bounds"] = bounds.to_wire_json();
    }
    #[cfg(not(target_os = "android"))]
    {
        result["lyrics"] = json!(lyrics);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_failure_supersession_and_duplicate_handoff() {
        let mut c = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let session = crate::infrastructure::database::account_session(&c).unwrap();
        let track = json!({"id":"bilibili:BVnative:3","source":{"provider":"bilibili","bvid":"BVnative","cid":3,"page":1},"title":"Native","durationSeconds":120});
        let source = input(&track).unwrap();
        LibraryRepository::upsert(&mut c, &source).unwrap();
        let count = |db: &rusqlite::Connection| {
            db.query_row("SELECT count(*) FROM play_history", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
        };
        assert_eq!(count(&c), 0);
        let mut slot = Some(json!({"ticket":"new","accountSession":session,"track":track}));
        let mut ack = json!({"ticket":"old","owner":"engine:one","position":0});
        assert!(!accept(&mut c, &mut slot, &session, &source.id, &ack).unwrap());
        ack["ticket"] = json!("new");
        assert!(!accept(&mut c, &mut slot, "old", &source.id, &ack).unwrap());
        assert_eq!(count(&c), 0);
        assert!(needs_history(&json!({"refresh":true,"firstStart":true})));
        c.execute_batch("CREATE TRIGGER abort_history BEFORE INSERT ON play_history BEGIN SELECT RAISE(ABORT,'fault'); END").unwrap();
        assert!(accept(&mut c, &mut slot, &session, &source.id, &ack).is_err());
        assert!(slot.is_some());
        c.execute_batch("DROP TRIGGER abort_history").unwrap();
        assert!(accept(&mut c, &mut slot, &session, &source.id, &ack).unwrap());
        assert!(!accept(&mut c, &mut slot, &session, &source.id, &ack).unwrap());
        assert_eq!(count(&c), 1);
        let record = needs_history(&json!({"refresh":true,"firstStart":false}));
        assert!(!record);
        slot =
            Some(json!({"ticket":"renew","accountSession":session,"track":track,"record":record}));
        ack["ticket"] = json!("renew");
        assert!(accept(&mut c, &mut slot, &session, &source.id, &ack).unwrap());
        assert_eq!(count(&c), 1);
    }

    #[test]
    fn local_mirrors_cannot_be_reinterpreted_as_videos() {
        let id = "local:music:00000000-0000-4000-8000-000000000001";
        let row = json!({"id":id, "source":{"provider":"local", "bvid":id, "cid":1, "page":1}});
        assert!(local_entry(&row).unwrap());
        let mut stale = row.clone();
        stale["source"]["provider"] = json!("bilibili");
        assert!(local_entry(&stale).is_err());
        stale = row.clone();
        stale["resolveParts"] = json!(true);
        assert!(local_entry(&stale).is_err());
        stale = row;
        stale["source"]["bvid"] = json!("BV1VV4y157pr");
        assert!(local_entry(&stale).is_err());
        assert!(!local_entry(&json!({"id":"bilibili:BV1VV4y157pr:1","source":{"provider":"bilibili","bvid":"BV1VV4y157pr"}})).unwrap());
    }

    #[test]
    fn native_offline_checkpoint_updates_saved_catalogs_only_in_the_current_session() {
        use crate::infrastructure::repositories::collections::progress;

        let c = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c.execute_batch(
            r#"INSERT INTO collections(bvid) VALUES ('BVnative'), ('season:7:2'), ('up:42');
             INSERT INTO collection_snapshots VALUES
               ('season:7:2', '{"tracks":[{"id":"bilibili:BVnative:1","source":{"bvid":"BVnative"}}]}');"#,
        ).unwrap();
        let session = crate::infrastructure::database::account_session(&c).unwrap();
        let id = "bilibili:BVnative:3";
        assert!(
            save_checkpoint(&c, "old-session", id, 90.0, 1000, None)
                .unwrap()
                .is_empty()
        );
        assert!(progress(&c, "BVnative").unwrap().is_none());
        assert_eq!(
            save_checkpoint(&c, &session, id, 42.5, 1000, Some("season:42:1")).unwrap(),
            ["season:42:1", "BVnative", "season:7:2"],
        );
        for reference in ["BVnative", "season:7:2", "up:42"] {
            let saved = progress(&c, reference).unwrap().unwrap();
            assert_eq!((saved.cid, saved.position_ms), (3, 42_500));
        }
        assert_eq!(
            save_checkpoint(&c, &session, id, 0.0, 1100, None).unwrap(),
            ["BVnative", "season:7:2"]
        );
        assert_eq!(progress(&c, "season:7:2").unwrap().unwrap().position_ms, 0);
    }

    #[test]
    fn missing_profile_starts_as_guest_but_unreadable_profile_keeps_its_diagnostic() {
        let dir = std::env::temp_dir().join(format!("bilimusic-profile-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let profile = dir.join("active-profile");
        assert_eq!(read_profile(&profile).unwrap(), "");
        std::fs::write(&profile, "42").unwrap();
        assert_eq!(read_profile(&profile).unwrap(), "42");
        std::fs::write(&profile, [0xff]).unwrap();
        let failure = resolution_response(read_profile(&profile).map(|p| json!(p)));
        assert_eq!(failure["errorCode"], "profile_unavailable");
        assert_eq!(
            resolution_response(Err(resolution_timeout()))["errorCode"],
            "source_timeout"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn imported_queue_presentation_uses_canonical_binding_without_changing_recording_or_manual_edits()
     {
        use crate::infrastructure::repositories::imported_entries::{self, Change, SeedRow};
        let c = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let rows: Vec<SeedRow> = serde_json::from_value(json!([{"order":0,"song":{"sourceId":"qq:1","title":"呓语","artists":["毛不易"],"coverUrl":"https://music.test/album"}}])).unwrap();
        imported_entries::seed(&c, "import:test", "歌单", "qq", &rows).unwrap();
        let entry = imported_entries::list(&c, "import:test").unwrap().remove(0);
        let source: TrackInput = serde_json::from_value(json!({"id":"bilibili:BV1GJ411x7h7:1","bvid":"BV1GJ411x7h7","cid":1,"page":1,"sourceTitle":"呓语 录屏","title":"呓语 录屏","coverUrl":"https://bili.test/cover","durationSeconds":240})).unwrap();
        imported_entries::bind(
            &c,
            "import:test",
            &[Change {
                entry_id: entry.entry_id.clone(),
                expected_revision: entry.revision,
                track: source.clone(),
                mode: "automatic".into(),
            }],
        )
        .unwrap();
        let original = json!({"id":source.id,"source":{"provider":"bilibili","bvid":source.bvid,"cid":1,"page":1},"title":source.title,"coverUrl":source.cover_url,"durationSeconds":240,"importedEntry":{"entryId":entry.entry_id,"playlistId":"import:test"}});
        let mut queued = original.clone();
        imported_presentation(&c, &mut queued).unwrap();
        assert_eq!(queued["title"], "呓语");
        assert_eq!(queued["artist"], "毛不易");
        assert_eq!(queued["coverUrl"], "https://music.test/album");
        let recorded = input(&queued).unwrap();
        assert_eq!(recorded.title, source.title);
        assert_eq!(recorded.cover_url, source.cover_url);
        assert_eq!(recorded.artist, None);
        queued["titleOverridden"] = json!(true);
        queued["title"] = json!("我修改的名称");
        queued["coverUrl"] = json!("https://custom.test/cover");
        imported_presentation(&c, &mut queued).unwrap();
        assert_eq!(queued["title"], "我修改的名称");
        assert_eq!(queued["coverUrl"], "https://custom.test/cover");
        let ids = std::collections::BTreeSet::from([source.id.clone()]);
        assert_eq!(imported_entries::track_contexts(&c, &ids).unwrap().len(), 1);
        imported_entries::seed(&c, "import:other", "另一个歌单", "qq", &rows).unwrap();
        let other = imported_entries::list(&c, "import:other")
            .unwrap()
            .remove(0);
        imported_entries::bind(
            &c,
            "import:other",
            &[Change {
                entry_id: other.entry_id,
                expected_revision: other.revision,
                track: source.clone(),
                mode: "manual".into(),
            }],
        )
        .unwrap();
        assert!(
            imported_entries::track_contexts(&c, &ids)
                .unwrap()
                .is_empty()
        );
        imported_entries::remove(&c, "import:other", Some(&source.id)).unwrap();
        assert_eq!(imported_entries::track_contexts(&c, &ids).unwrap().len(), 1);
        imported_entries::remove(&c, "import:test", Some(&source.id)).unwrap();
        assert!(
            imported_entries::track_contexts(&c, &ids)
                .unwrap()
                .is_empty()
        );
        let mut removed = original;
        imported_presentation(&c, &mut removed).unwrap();
        assert!(removed.get("importedEntry").is_none());
        assert_eq!(removed["title"], source.title);

        // Catalog displayTitle must not overwrite source metadata during background re-resolution (D-02).
        let stored = LibraryRepository::get(&c, &source.id).unwrap().unwrap();
        let mirrored_catalog = json!({
            "id": source.id,
            "title": "呓语",
            "displayTitle": "呓语",
            "artist": "毛不易",
            "coverUrl": "https://music.test/album",
            "titleOverridden": false,
            "importedSourceMetadata": {
                "title": source.title,
                "displayTitle": source.title,
                "coverUrl": source.cover_url
            }
        });
        assert_eq!(resolved_title(&mirrored_catalog, &stored), source.title);
    }
    #[test]
    fn old_native_queue_titles_cannot_replace_cached_chapters_or_manual_names() {
        let mut c = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let input: TrackInput=serde_json::from_value(json!({"id":"bilibili:BV123:4","bvid":"BV123","cid":4,"page":1,
            "sourceTitle":"完整系列 第一章","title":"完整系列 第一章","durationSeconds":100,
            "sourceTitleContext":{"videoTitle":"完整系列 第一章","partTitle":"第一章","partCount":1,"chapterContext":true}
        })).unwrap();
        let stored = LibraryRepository::upsert(&mut c, &input).unwrap();
        let queued = json!({"displayTitle":"完整系列 第一章"});
        assert_eq!(resolved_title(&queued, &stored), "第一章");
        let edited = LibraryRepository::update_metadata(
            &c,
            &input.id,
            &crate::infrastructure::repositories::library::MetadataPatch {
                title: "我的章节".into(),
                artist: None,
                album: None,
                cover_url: None,
            },
        )
        .unwrap();
        assert_eq!(resolved_title(&queued, &edited), "我的章节");
    }

    #[test]
    fn android_and_ios_queue_tracks_use_the_same_recording_input() {
        let track = json!({"id":"bilibili:BV123:4", "title":"第二部分", "durationSeconds":125.4,
            "source":{"bvid":"BV123","aid":1,"cid":4,"page":2},"coverUrl":"https://example.com/cover.jpg"});
        let input = input(&track).unwrap();
        assert_eq!(input.id, "bilibili:BV123:4");
        assert_eq!(input.cid, 4);
        assert_eq!(input.page, 2);
        assert_eq!(input.title, "第二部分");
        assert_eq!(input.duration_seconds, 125);
        assert!(super::input(&json!({"id":"broken"})).is_err());
    }
}

#[cfg(test)]
mod visibility_tests {
    use super::*;
    #[test]
    fn native_background_resolver_matches_the_shared_visibility_fixture() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let fixture: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/content-visibility.json"))
                .unwrap();
        let actor = uuid::Uuid::new_v4().to_string();
        for (index, rule) in fixture["rules"].as_array().unwrap().iter().enumerate() {
            let dot = crate::sync::causal::Dot {
                actor: actor.clone(),
                seq: index as u64 + 1,
            };
            let mut seen = crate::sync::causal::Context::default();
            seen.insert(&dot);
            let register = crate::sync::causal::Register {
                seen,
                values: vec![crate::sync::causal::Candidate {
                    dot,
                    cell: crate::sync::causal::Cell::Value(rule["hidden"].clone()),
                }],
            };
            c.execute(
                "INSERT INTO content_visibility VALUES(?1,?2,?3)",
                rusqlite::params![
                    rule["scope"].as_str().unwrap(),
                    rule["target"].as_str().unwrap(),
                    serde_json::to_string(&register).unwrap()
                ],
            )
            .unwrap();
        }
        for case in fixture["cases"].as_array().unwrap() {
            let track = json!({"source":{"bvid":case["bvid"],"cid":case["cid"]}});
            assert_eq!(
                visibility_allowed(&c, &json!({"visibilityScopes":case["scopes"]}), &track)
                    .unwrap(),
                case["allowed"].as_bool().unwrap(),
                "{case}"
            );
        }
    }
}
