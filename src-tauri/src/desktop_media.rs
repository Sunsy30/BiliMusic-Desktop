use serde::{Deserialize, Serialize};
use souvlaki::{
    MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition, PlatformConfig,
    SeekDirection,
};
use std::{sync::Mutex, time::Duration};
use tauri::{Emitter, Manager};

pub struct DesktopMedia(Mutex<Option<MediaControls>>);
#[derive(Serialize, Clone)]
struct RemoteAction {
    action: &'static str,
    seconds: f64,
}
#[derive(Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct MediaSnapshot {
    #[serde(flatten)]
    track: crate::tray_player::Snapshot,
    album: String,
    metadata_changed: bool,
}

pub fn emit_action(
    app: &tauri::AppHandle,
    action: &'static str,
    seconds: f64,
) -> tauri::Result<()> {
    #[cfg(bm_output)]
    if crate::desktop_output::command(app, action, seconds) {
        return Ok(());
    }
    app.emit_to(
        "main",
        "desktop-media-command",
        RemoteAction { action, seconds },
    )
}

pub fn initialize(app: &tauri::AppHandle) {
    #[cfg(target_os = "windows")]
    crate::windows_taskbar::initialize(app);
    #[cfg(target_os = "windows")]
    let hwnd = app
        .get_webview_window("main")
        .and_then(|window| window.hwnd().ok())
        .map(|handle| handle.0);
    #[cfg(not(target_os = "windows"))]
    let hwnd = None;
    let controls = MediaControls::new(PlatformConfig {
        display_name: "BiliMusic",
        dbus_name: "BiliMusic",
        hwnd,
    })
    .ok()
    .and_then(|mut controls| {
        let handle = app.clone();
        controls
            .attach(move |event| {
                let (action, seconds) = match event {
                    MediaControlEvent::Play => ("play", 0.),
                    MediaControlEvent::Pause | MediaControlEvent::Stop => ("pause", 0.),
                    MediaControlEvent::Toggle => ("toggle", 0.),
                    MediaControlEvent::Next => ("next", 0.),
                    MediaControlEvent::Previous => ("previous", 0.),
                    MediaControlEvent::SetPosition(position) => ("seek", position.0.as_secs_f64()),
                    MediaControlEvent::Seek(direction) => (
                        "seekBy",
                        if direction == SeekDirection::Forward {
                            10.
                        } else {
                            -10.
                        },
                    ),
                    MediaControlEvent::SeekBy(direction, duration) => (
                        "seekBy",
                        duration.as_secs_f64()
                            * if direction == SeekDirection::Forward {
                                1.
                            } else {
                                -1.
                            },
                    ),
                    _ => return,
                };
                let _ = emit_action(&handle, action, seconds);
            })
            .ok()?;
        Some(controls)
    });
    app.manage(DesktopMedia(Mutex::new(controls)));
}
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn desktop_media_update(app: tauri::AppHandle, snapshot: MediaSnapshot) -> Result<(), String> {
    #[cfg(all(desktop, feature = "plugin-testbed"))]
    if crate::testbed::is_active() {
        let _ = (&app, &snapshot);
        return Ok(());
    }
    #[cfg(bm_output)]
    {
        if let Ok(mut theme) = THEME.lock() {
            *theme = snapshot.track.theme.clone()
        }
        if crate::desktop_output::active() {
            return Ok(());
        }
    }
    publish(app, snapshot)
}
fn normalized_artist(artist: &str) -> &str {
    let trimmed = artist.trim();
    if trimmed.is_empty() {
        "歌手未知"
    } else {
        trimmed
    }
}

#[cfg(bm_output)]
static THEME: Mutex<String> = Mutex::new(String::new());
#[cfg(bm_output)]
fn driver_snapshot(
    t: &serde_json::Value,
    v: &serde_json::Value,
) -> (crate::tray_player::Snapshot, String) {
    let text = |k: &str| t[k].as_str().unwrap_or_default().to_owned();
    let artist = normalized_artist(&text("artist")).to_owned();
    let track = crate::tray_player::Snapshot {
        id: t["id"].as_str().map(str::to_owned),
        title: text("title"),
        artist,
        cover_url: t["coverUrl"].as_str().map(str::to_owned),
        duration: v["duration"].as_f64().unwrap_or_default(),
        position: v["position"].as_f64().unwrap_or_default(),
        playing: v["status"] == "playing",
        advancing: v["advancing"] == true,
        rate: v["rate"].as_f64().unwrap_or(1.),
        captured_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        theme: THEME.lock().map(|t| t.clone()).unwrap_or_default(),
    };
    (track, text("album"))
}
#[cfg(bm_output)]
pub(crate) fn publish_driver(
    app: &tauri::AppHandle,
    t: &serde_json::Value,
    v: &serde_json::Value,
    metadata_changed: bool,
) {
    let (track, album) = driver_snapshot(t, v);
    let _ = publish(
        app.clone(),
        MediaSnapshot {
            track,
            album,
            metadata_changed,
        },
    );
}
#[cfg(bm_output)]
fn cleared_snapshot() -> MediaSnapshot {
    let track = crate::tray_player::Snapshot {
        captured_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        theme: THEME.lock().map(|t| t.clone()).unwrap_or_default(),
        ..Default::default()
    };
    MediaSnapshot {
        track,
        album: String::new(),
        metadata_changed: true,
    }
}
#[cfg(bm_output)]
pub(crate) fn clear_driver(app: &tauri::AppHandle) {
    let _ = publish(app.clone(), cleared_snapshot());
}
fn publish(app: tauri::AppHandle, snapshot: MediaSnapshot) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        crate::tray_player::update(&handle, &snapshot.track);
        #[cfg(target_os = "windows")]
        crate::windows_taskbar::update(&snapshot.track);
        let state = handle.state::<DesktopMedia>();
        let Ok(mut guard) = state.0.lock() else {
            return;
        };
        let Some(controls) = guard.as_mut() else {
            return;
        };
        let track = snapshot.track;
        if track.id.is_none() {
            let _ = controls.set_metadata(MediaMetadata {
                title: None,
                artist: None,
                album: None,
                cover_url: None,
                duration: None,
            });
            let _ = controls.set_playback(MediaPlayback::Stopped);
            return;
        }
        if snapshot.metadata_changed {
            let _ = controls.set_metadata(MediaMetadata {
                title: Some(&track.title),
                artist: Some(normalized_artist(&track.artist)),
                album: Some(&snapshot.album),
                cover_url: track.cover_url.as_deref(),
                duration: (track.duration.is_finite() && track.duration > 0.)
                    .then(|| Duration::from_secs_f64(track.duration)),
            });
        }
        let progress = Some(MediaPosition(Duration::from_secs_f64(
            if track.position.is_finite() {
                track.position.max(0.)
            } else {
                0.
            },
        )));
        let _ = controls.set_playback(if track.playing {
            MediaPlayback::Playing { progress }
        } else {
            MediaPlayback::Paused { progress }
        });
    })
    .map_err(|e| e.to_string())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn desktop_audio(
    window: tauri::WebviewWindow,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    if window.label() != "main" {
        return Err("仅限主播放页面".into());
    }
    #[cfg(bm_output)]
    // Journal queries are read-only. Queue pages carry their own validated
    // owner. Native media keys bypass this WebView boundary.
    if !matches!(
        request["action"].as_str(),
        Some("queue" | "queuePage" | "bindingChanges")
    ) && request["sender"].as_str().is_none()
    {
        return Err("缺少播放窗口身份".into());
    }
    #[cfg(bm_output)]
    if request["action"] == "parkView"
        && (window.is_visible().unwrap_or(true)
            || !matches!(
                std::env::var("BILIMUSIC_TRAY_GRACE").as_deref(),
                Ok("30" | "120")
            ))
    {
        return Ok(serde_json::Value::Bool(false));
    }
    #[cfg(bm_output)]
    return crate::desktop_output::dispatch(window.app_handle().clone(), request).await;
    #[cfg(not(bm_output))]
    {
        let _ = request;
        Err("当前设备使用网页音频".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_artist_falls_back_to_unknown_and_clear_snapshot_resets_media_state() {
        assert_eq!(normalized_artist(""), "歌手未知");
        assert_eq!(normalized_artist("   "), "歌手未知");
        assert_eq!(normalized_artist("  米津玄師 "), "米津玄師");

        #[cfg(bm_output)]
        {
            let (snap, album) = driver_snapshot(
                &serde_json::json!({"id": "t1", "title": "Song", "artist": "", "album": "Alb"}),
                &serde_json::json!({"status": "playing", "advancing": true, "duration": 180.0, "position": 12.0}),
            );
            assert_eq!(snap.id.as_deref(), Some("t1"));
            assert_eq!(snap.artist, "歌手未知");
            assert_eq!(album, "Alb");

            let cleared = cleared_snapshot();
            assert!(cleared.track.id.is_none());
            assert!(cleared.track.title.is_empty());
            assert!(cleared.track.artist.is_empty());
            assert!(!cleared.track.playing);
            assert!(cleared.metadata_changed);
            assert!(cleared.track.captured_at > 0);
        }
    }
}
