//! Best-effort companion fetches run independently of audio transfer and playback.
use super::{
    database::Database,
    media_proxy::MediaProxy,
    offline_subtitles::SubtitleRequest,
    playback_cache::PlaybackCache,
    providers::lrclib::{LrclibProvider, LyricCandidate},
    repositories::{
        library::{LibraryRepository, TrackRecord},
        lyrics::{LyricsRepository, SaveLyricsInput},
        offline_subtitle::OfflineSubtitleRepository,
    },
};
use crate::domain::lyrics::parse_timed_lrc;
use std::sync::{Mutex, atomic::Ordering};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Semaphore;

pub(crate) struct OfflineMedia {
    preference: Mutex<Option<String>>,
    slots: Semaphore,
}

impl Default for OfflineMedia {
    fn default() -> Self {
        Self {
            preference: Mutex::new(None),
            slots: Semaphore::new(2),
        }
    }
}

impl OfflineMedia {
    pub fn set_preference(&self, language: Option<String>) {
        if let Ok(mut saved) = self.preference.lock() {
            *saved = language.filter(|tag| {
                (1..=48).contains(&tag.len())
                    && tag
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            });
        }
    }
}

pub(crate) fn schedule(
    app: &AppHandle,
    track_id: String,
    bvid: String,
    cid: i64,
    session: String,
    generation: Option<u64>,
) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<OfflineMedia>();
        let Ok(_permit) = state.slots.acquire().await else {
            return;
        };
        let database = app.state::<Database>();
        let proxy = app.state::<MediaProxy>();
        let cache = proxy.cache().ok().map(|cache| cache.as_ref());
        let Ok(request) = SubtitleRequest::new(&database, cache, bvid, cid, Some(&session)) else {
            return;
        };
        if generation.is_some_and(|expected| {
            !cache.is_some_and(|cache| expected == cache.generation.load(Ordering::Acquire))
        }) {
            return;
        }
        let language = state.preference.lock().ok().and_then(|saved| saved.clone());
        let (track, need_captions) = {
            let Ok(c) = request.connection(&database) else {
                return;
            };
            // The caller has just resolved local audio or stored a cache block.
            // Revalidate the audio reference when committing companion data.
            let track = if matches!(LyricsRepository::get(&c, &track_id), Ok(None)) {
                LibraryRepository::get(&c, &track_id).ok().flatten()
            } else {
                None
            };
            let choices = OfflineSubtitleRepository::choices(&c, &request.bvid, request.cid)
                .unwrap_or_default();
            let need_captions = match language.as_deref() {
                Some(language) => !choices.iter().any(|choice| choice.language == language),
                None => choices.is_empty(),
            };
            (track, need_captions)
        };
        tokio::join!(
            async {
                if let Some(track) = track {
                    let provider = app.state::<LrclibProvider>();
                    if let Some(input) = find_lyrics(&provider, &track).await {
                        let save_app = app.clone();
                        let request = request.clone();
                        let track_id = track.id.clone();
                        let saved = tauri::async_runtime::spawn_blocking(move || {
                            let database = save_app.state::<Database>();
                            let proxy = save_app.state::<MediaProxy>();
                            let cache = proxy.cache().ok().map(|cache| cache.as_ref());
                            save_lyrics(&database, cache, &request, &track, &input)
                        })
                        .await
                        .unwrap_or(false);
                        if saved {
                            let _ = app.emit("offline-media-lyrics-saved", &track_id);
                            super::lyric_sidecar::export(&app, &track_id).await;
                        }
                    }
                }
            },
            async {
                if need_captions {
                    request.prefetch(&app, language.as_deref()).await;
                }
            },
        );
    });
}

async fn find_lyrics(provider: &LrclibProvider, track: &TrackRecord) -> Option<SaveLyricsInput> {
    let title = track.title.trim();
    if title.is_empty() || title.len() > 512 {
        return None;
    }
    let artist = matching_artist(track);
    let result = provider.search(title, artist).await.ok()?;
    automatic_lyrics(track, result.candidates)
}

fn identity(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn matching_artist(track: &TrackRecord) -> Option<&str> {
    track.artist.as_deref().map(str::trim).filter(|artist| {
        let normalized = identity(artist);
        !normalized.is_empty()
            && !matches!(
                normalized.as_str(),
                "未知" | "未知歌手" | "歌手未知" | "unknown" | "unknownartist"
            )
            && !track
                .uploader_name
                .as_ref()
                .is_some_and(|name| identity(name) == normalized)
    })
}

fn automatic_lyrics(
    track: &TrackRecord,
    candidates: Vec<LyricCandidate>,
) -> Option<SaveLyricsInput> {
    let title = identity(&track.title);
    let artist = matching_artist(track).map(identity);
    let duration = track.duration_seconds as f64;
    let mut matches = candidates
        .into_iter()
        .filter(|item| {
            !item.instrumental
                && !title.is_empty()
                && identity(&item.track_name) == title
                && artist
                    .as_ref()
                    .is_none_or(|artist| identity(&item.artist_name) == *artist)
                && (duration <= 0.0
                    || item.duration <= 0.0
                    || (duration - item.duration).abs() <= 15.0_f64.max(duration * 0.08))
        })
        .collect::<Vec<_>>();
    // A title alone can identify several different songs from different performers.
    if artist.is_none()
        && matches.first().is_some_and(|first| {
            matches
                .iter()
                .any(|item| identity(&item.artist_name) != identity(&first.artist_name))
        })
    {
        return None;
    }
    matches.sort_by(|left, right| {
        let delta = |candidate: &LyricCandidate| {
            if candidate.duration > 0.0 && duration > 0.0 {
                (candidate.duration - duration).abs()
            } else {
                f64::INFINITY
            }
        };
        delta(left).total_cmp(&delta(right))
    });
    matches
        .iter()
        .find_map(|item| {
            let raw = item.synced_lyrics.as_deref()?;
            lyric_input(item, raw, parse_timed_lrc(raw))
        })
        .or_else(|| {
            matches.iter().find_map(|item| {
                let raw = item
                    .plain_lyrics
                    .as_deref()
                    .filter(|raw| raw.len() <= 2_000_000)?;
                let lines = raw
                    .lines()
                    .filter(|line| !line.trim().is_empty())
                    .enumerate()
                    .map(|(index, text)| serde_json::json!({"timeMs":index * 4000,"text":text}))
                    .collect();
                lyric_input(item, raw, lines)
            })
        })
}

fn lyric_input(
    candidate: &LyricCandidate,
    raw: &str,
    lines: Vec<serde_json::Value>,
) -> Option<SaveLyricsInput> {
    if lines.is_empty() {
        return None;
    }
    let parsed_json = serde_json::to_string(&lines).ok()?;
    (parsed_json.len() <= 2_000_000).then(|| SaveLyricsInput {
        provider: candidate.provider.clone(),
        provider_lyric_id: candidate.id.to_string(),
        raw_text: raw.to_owned(),
        parsed_json,
    })
}

fn save_lyrics(
    database: &Database,
    cache: Option<&PlaybackCache>,
    request: &SubtitleRequest,
    track: &TrackRecord,
    lyrics: &SaveLyricsInput,
) -> bool {
    let Ok(c) = request.connection(database) else {
        return false;
    };
    if !request.has_audio(&c, cache) {
        return false;
    }
    let Ok(Some(current)) = LibraryRepository::get(&c, &track.id) else {
        return false;
    };
    if current.title != track.title
        || current.artist != track.artist
        || current.uploader_name != track.uploader_name
        || current.duration_seconds != track.duration_seconds
        || current.bvid != track.bvid
        || current.cid != track.cid
    {
        return false;
    }
    matches!(
        LyricsRepository::insert_automatic_for_session(&c, &request.session, &track.id, lyrics),
        Ok(Some(_))
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::{migrations, repositories::downloads::DownloadRepository};
    use rusqlite::Connection;

    #[test]
    fn downloads_companion_matching_respects_selections_and_session_at_commit() {
        let c = Connection::open_in_memory().unwrap();
        migrations::migrate(&c).unwrap();
        c.execute_batch(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('source','bilibili','BV1test12345',42);
             INSERT INTO tracks(id,source_item_id,title,artist,duration_seconds)
             VALUES('bilibili:BV1test12345:42','source','示例歌曲','示例歌手',120);",
        ).unwrap();
        let id = "bilibili:BV1test12345:42";
        let track = LibraryRepository::get(&c, id).unwrap().unwrap();
        let path =
            std::env::temp_dir().join(format!("bilimusic-download-{}.m4a", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"audio fixture").unwrap();
        DownloadRepository::create(&c, "download", id, path.to_str().unwrap()).unwrap();
        DownloadRepository::complete(&c, "download", 13).unwrap();
        let db = Database::from_connection(c, std::path::PathBuf::new());
        let request = SubtitleRequest::new(&db, None, track.bvid.clone(), track.cid, None).unwrap();
        let candidate: LyricCandidate = serde_json::from_value(serde_json::json!({
            "id":7,"trackName":"示例歌曲","artistName":"示例歌手","duration":120,"syncedLyrics":"[00:01.20]离线歌词"
        })).unwrap();
        let mut unrelated = candidate.clone();
        unrelated.duration = 500.0;
        assert!(automatic_lyrics(&track, vec![unrelated]).is_none());
        assert!(automatic_lyrics(&track, vec![]).is_none());
        {
            let c = db.0.lock().unwrap();
            assert!(DownloadRepository::existing_file(&c, id).unwrap().is_some());
            assert!(LyricsRepository::get(&c, id).unwrap().is_none());
        }
        let found = automatic_lyrics(&track, vec![candidate]).unwrap();
        assert!(save_lyrics(&db, None, &request, &track, &found));
        let manual = SaveLyricsInput {
            provider_lyric_id: "manual".into(),
            ..found.clone()
        };
        {
            let c = db.0.lock().unwrap();
            assert!(
                LyricsRepository::get(&c, id)
                    .unwrap()
                    .unwrap()
                    .parsed_json
                    .contains("离线歌词")
            );
            LyricsRepository::save(&c, id, &manual, true).unwrap();
        }
        assert!(!save_lyrics(&db, None, &request, &track, &found));
        {
            let c = db.0.lock().unwrap();
            let current = LyricsRepository::get(&c, id).unwrap().unwrap();
            assert_eq!(current.provider_lyric_id, "manual");
            LyricsRepository::clear_if_current(&c, &current)
                .unwrap()
                .unwrap();
        }
        assert!(!save_lyrics(&db, None, &request, &track, &found));
        {
            let c = db.0.lock().unwrap();
            assert_eq!(
                LyricsRepository::get(&c, id)
                    .unwrap()
                    .unwrap()
                    .provider_lyric_id,
                "cleared"
            );
            c.execute("DELETE FROM lyrics WHERE track_id=?1", [id])
                .unwrap();
            c.execute("UPDATE account_session SET token='new-session'", [])
                .unwrap();
        }
        assert!(!save_lyrics(&db, None, &request, &track, &found));
        std::fs::remove_file(path).unwrap();
    }
}
