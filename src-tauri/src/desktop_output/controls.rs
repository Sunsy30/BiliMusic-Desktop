use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

static ACTIVE: AtomicBool = AtomicBool::new(false);
pub(crate) fn active() -> bool {
    ACTIVE.load(Ordering::Acquire)
}
pub(super) fn set_active(value: bool) {
    ACTIVE.store(value, Ordering::Release)
}

fn translate(action: &str, value: f64, state: &Value, volume: f64) -> Option<Value> {
    let pos = state["position"].as_f64().unwrap_or_default();
    let (name, n) = match action {
        "toggle" => (
            if matches!(state["status"].as_str(), Some("playing" | "buffering")) {
                "pause"
            } else {
                "resume-user"
            },
            0.,
        ),
        "play" => ("resume-user", 0.),
        "pause" | "previous" | "next" => (action, 0.),
        "seek" => ("seek", value),
        "seekBy" => ("seek", pos + value),
        "seekBack" => ("seek", pos - 10.),
        "seekForward" => ("seek", pos + 10.),
        "volume" => ("volume", value.min(1.)),
        "volumeUp" => ("volume", (volume + 0.05).min(1.)),
        "volumeDown" => ("volume", volume - 0.05),
        _ => return None,
    };
    Some(json!({"action":name,"value":n.max(0.),"expectedSession":state["sessionId"]}))
}

#[derive(Clone, Debug)]
pub(crate) struct PlaybackSnapshot {
    pub track: Value,
    pub state: Value,
    pub volume: f64,
    pub muted: bool,
    pub queue_header: Value,
    pub queue_rows: Vec<Value>,
}

pub(crate) async fn snapshot(app: &AppHandle, expected_account: &str) -> Option<PlaybackSnapshot> {
    if !active() {
        return None;
    }
    let service = app.try_state::<Mutex<Service>>()?;
    let guard = service.lock().await;
    if guard.account.is_empty() || guard.account != expected_account || !live(app, &guard.account) {
        return None;
    }
    let volume = guard.volume.as_f64().unwrap_or(1.0);
    let muted = guard.state["muted"].as_bool().unwrap_or(volume <= 0.0);
    Some(PlaybackSnapshot {
        track: guard.track.clone(),
        state: guard.state.clone(),
        volume,
        muted,
        queue_header: guard.queue.header.clone(),
        queue_rows: guard.queue.rows.clone(),
    })
}
pub(crate) fn command(app: &AppHandle, action: &str, value: f64) -> bool {
    if !active() || translate(action, value, &Value::Null, 0.).is_none() {
        return false;
    }
    let app = app.clone();
    let action = action.to_owned();
    tauri::async_runtime::spawn(async move {
        let request = {
            let service = app.state::<Mutex<Service>>();
            let s = service.lock().await;
            translate(&action, value, &s.state, s.volume.as_f64().unwrap_or(1.))
        };
        if let Some(r) = request {
            let _ = dispatch(app, r).await;
        }
    });
    true
}
impl Service {
    fn lyric_lookup(&self) -> Value {
        json!({
            "id": self.track["id"],
            "accountSession": self.account,
            "offlineOnly": self.queue.header["offlineOnly"],
            "subtitles": self.subtitles,
            "subtitleLanguage": self.subtitle_language,
        })
    }
    pub(super) fn publish(&mut self, app: &AppHandle, v: &Value) {
        if !self.confirmed {
            return;
        }
        let changed = self.state["confirmed"] != true
            || self.state["status"] != v["status"]
            || self.state["duration"] != v["duration"];
        if changed
            || self.state["rate"] != v["rate"]
            || self.state["seekRevision"] != v["seekRevision"]
            || self.sequence.is_multiple_of(20)
        {
            crate::desktop_media::publish_driver(app, &self.track, v, changed);
        }
        if app.get_webview_window("floating-lyrics").is_none() {
            self.lyric_started = false;
            return;
        }
        let fresh = !self.lyric_started;
        self.lyric_started = true;
        crate::floating_lyrics::driver_frame(app, v, None);
        if fresh {
            let lookup = self.lyric_lookup();
            let session = self.session.clone();
            let app = app.clone();
            self.lyric_task = Some(tauri::async_runtime::spawn(async move {
                let result = tokio::time::timeout(
                    std::time::Duration::from_secs(12),
                    crate::playback_service::lyrics::resolve(&app, &lookup),
                )
                .await;
                if let Ok(Some(timeline)) = result {
                    let service = app.state::<Mutex<Service>>();
                    let s = service.lock().await;
                    if s.session == session && s.confirmed && live(&app, &s.account) {
                        crate::floating_lyrics::driver_frame(&app, &s.state, Some(&timeline));
                    }
                }
            }));
        }
    }
    pub(super) fn release_lyrics(&mut self) {
        if let Some(task) = self.lyric_task.take() {
            task.abort()
        }
        self.lyric_started = false;
    }
}
#[test]
fn commands_bind_to_the_current_playback() {
    let s = json!({"sessionId":"a","position":3,"status":"playing"});
    assert_eq!(
        translate("toggle", 0., &s, 1.).unwrap(),
        json!({"action":"pause","value":0.0,"expectedSession":"a"})
    );
    assert_eq!(translate("seekBack", 0., &s, 1.).unwrap()["value"], 0.);
    assert!(translate("show", 0., &s, 1.).is_none());
    let request = translate("play", 0., &s, 1.).unwrap();
    assert_eq!(request["expectedSession"], "a");
    let mut service = Service {
        finished: true,
        paused: true,
        ..Default::default()
    };
    service.timer.expired = true;
    assert!(service.resume_request(false).is_none());
    assert_eq!(
        service
            .resume_request(request["action"] == "resume-user")
            .unwrap()["action"],
        "seek"
    );
    service.track = json!({"id":"bilibili:BV1test12345:1"});
    service.account = "acc".into();
    service.queue.header = json!({"offlineOnly": true});
    service.set_subtitle_preference(&json!({"enabled": true, "language": "ai-zh"}));
    let lookup = service.lyric_lookup();
    assert_eq!(lookup["id"], "bilibili:BV1test12345:1");
    assert_eq!(lookup["accountSession"], "acc");
    assert_eq!(lookup["offlineOnly"], true);
    assert_eq!(lookup["subtitles"], true);
    assert_eq!(lookup["subtitleLanguage"], "ai-zh");
}
