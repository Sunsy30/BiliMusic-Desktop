//! In-process transport. The window never receives samples or owns the device.
mod advance;
mod controls;
mod device;
pub(crate) use controls::{active, command};
mod owner;
mod projection;
mod queue;
use crate::infrastructure::media_proxy::MediaProxy;
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Mutex;

pub fn install(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    if !device::available() || std::env::var_os("BILIMUSIC_HTML_AUDIO").is_some() {
        return builder;
    }
    builder.manage(Mutex::new(Service::default())).plugin(
        tauri::plugin::Builder::<_, ()>::new("desktop-output")
            .js_init_script("Object.defineProperty(window,'__BM_DESKTOP_OUTPUT__',{value:true})")
            .build(),
    )
}

#[derive(Default)]
struct Service {
    lyric_started: bool,
    lyric_task: Option<tauri::async_runtime::JoinHandle<()>>,
    queue: queue::Queue,
    expansions: std::collections::BTreeMap<String, Vec<Value>>,
    structure: u64,
    pending: Option<advance::Pending>,
    timer: owner::Timer,
    meter: owner::Meter,
    volume: Value,
    collection: Value,
    proposal: Value,
    end: Option<f64>,
    confirmed: bool,
    renew: bool,
    paused: bool,
    finished: bool,
    warmed: bool,
    retried: bool,
    playlist: Value,
    request_id: Value,
    // Fast wake-up while waiting for the first sample, then low-rate snapshots.
    last_end: Option<String>,

    engine: String,
    session: String,
    account: String,
    revision: u64,
    sequence: u64,
    seek: u64,
    track: Value,
    diagnostic: Value,
    state: Value,
    url: String,
    upgrade: Option<String>,
    swap: Option<(String, tokio::sync::oneshot::Sender<bool>)>,
}
fn live(app: &AppHandle, scope: &str) -> bool {
    crate::interface::account::account_session(app.state()).is_ok_and(|s| s == scope)
}
impl Service {
    fn finish_swap(&mut self, app: &AppHandle, accepted: bool) {
        if let Some((url, done)) = self.swap.take() {
            app.state::<MediaProxy>().decide_playback(&url, accepted);
            if accepted {
                self.revision += 1;
                self.url = url;
            }
            let _ = done.send(accepted);
        }
    }
    async fn switch(
        &mut self,
        app: &AppHandle,
        url: String,
        gain: &Value,
    ) -> Result<tokio::sync::oneshot::Receiver<bool>, String> {
        if !app.state::<MediaProxy>().owns_audio_route(&url).await || !live(app, &self.account) {
            return Err("音源已过期".into());
        }
        self.upgrade = None;
        self.finish_swap(app, false);
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.swap = Some((url.clone(), tx));
        self.update(
            app,
            &json!({"action":"upgrade","url":url,"loudnessGainDb":gain}),
        )
        .await?;
        Ok(rx)
    }
    async fn update(&mut self, app: &AppHandle, request: &Value) -> Result<Value, String> {
        let mut value = device::call(app, request).await?;
        if let Some(exchange) = value["exchange"].as_str() {
            self.finish_swap(app, exchange == "accepted");
        }
        self.sequence += 1;
        value["engineInstanceId"] = json!(self.engine);
        value["sessionId"] = json!(self.session);
        value["sourceRevision"] = json!(self.revision);
        value["sequence"] = json!(self.sequence);
        value["seekRevision"] = json!(self.seek);
        value["diagnosticId"] = self.diagnostic.clone();
        value["id"] = self.track["id"].clone();
        value["track"] = self.track.clone();
        value["recoveryAttempted"] = json!(self.retried);
        if value["status"] == "error"
            && self.confirmed
            && !self.retried
            && self.queue.header["offlineOnly"] != true
            && self.track["source"]["provider"] == "bilibili"
        {
            value["status"] = json!("buffering");
            value["renew"] = json!(true);
            value["position"] = self.state["position"].clone();
        }
        if value["status"] == "error" {
            value["error"] = json!("原生音频加载失败");
        }
        let p = value["position"].as_f64().unwrap_or_default();
        self.meter.sample(&value, request["action"] == "seek");
        if !self.confirmed && value["advancing"] == true && p > 0. && !self.commit(app, p) {
            device::call(app, &json!({"action":"pause"})).await?;
            value["status"] = json!("error");
            value["error"] = json!("播放队列或账号已更新");
        }
        if value["status"] == "error" && !self.confirmed {
            app.state::<MediaProxy>().decide_playback(&self.url, false);
        }
        if self.playlist.is_object() {
            value["playlistProgress"] = self.playlist.clone()
        }
        value["sleepDeadline"] = json!(self.timer.deadline);
        value["sleepDuration"] = json!(self.timer.duration);
        value["sleepExpired"] = json!(self.timer.expired);
        value["sleepAfterTrack"] = json!(self.timer.after);
        value["expansionVersion"] = json!(self.structure);
        value["hasExpansions"] = json!(!self.expansions.is_empty());
        value["queueVersion"] = self.queue.header["version"].clone();
        value["queueLength"] = json!(self.queue.rows.len());
        value["capabilities"] = json!({"autonomousQueue":true,"seamlessSourceSwitch":true,"nativeSleepTimer":true,"snapshotRebind":true});
        value["autonomousQueue"] = json!(true);
        value["awaitingHandoff"] = json!(!self.confirmed);
        value["confirmed"] = json!(self.confirmed);
        if self.confirmed && self.proposal.is_object() && self.state["confirmed"] != true {
            value["shuffleState"] = self.proposal.clone();
        }
        self.publish(app, &value);
        self.state = value.clone();
        if self.meter.seconds >= 8.
            || request["action"] == "pause"
            || value["ended"] == true && !self.finished
        {
            self.flush(app)
        }
        let _ = app.emit_to("main", "desktop-audio-state", &value);
        Ok(value)
    }
    async fn stop(&mut self, app: &AppHandle) -> Result<(), String> {
        self.flush(app);
        controls::set_active(false);
        self.release_lyrics();
        self.pending = None;
        self.confirmed = false;
        self.timer = owner::Timer::default();
        self.queue = queue::Queue::default();
        self.expansions.clear();
        self.structure += 1;
        device::call(app, &json!({"action":"stop"})).await?;
        self.finish_swap(app, false);
        self.upgrade = None;
        self.request_id = Value::Null;
        self.last_end = None;
        self.track = Value::Null;
        self.state = json!({"stopped":true});
        self.playlist = Value::Null;
        self.account.clear();
        self.url.clear();
        self.session.clear();
        Ok(())
    }
}

async fn watch(app: AppHandle, mut session: String) {
    let mut interval = 30;
    loop {
        tokio::time::sleep(std::time::Duration::from_millis(interval)).await;
        let service = app.state::<Mutex<Service>>();
        let mut service = service.lock().await;
        if session != service.session {
            return;
        }
        if !live(&app, &service.account) {
            let _ = service.stop(&app).await;
            return;
        }
        if service.state["renew"] == true && !service.retried {
            service.retried = true;
            service.pending = None;
            let paused = service.paused;
            let _ = service.advance(&app, 0, false, false).await;
            service.paused = paused;
        }
        if service.complete(&app).await.is_err() {
            service.state["status"] = json!("error");
            service.state["error"] = json!("未能取得下一首音源");
            service.sequence += 1;
            service.state["sequence"] = json!(service.sequence);
            let _ = app.emit_to("main", "desktop-audio-state", &service.state);
        }
        session = service.session.clone();
        interval = if service.confirmed
            || service.paused
            || service.state["status"] == "error"
            || service.pending.is_some()
        {
            200
        } else {
            (interval + 15).min(200)
        };
        let pos = service.state["position"].as_f64().unwrap_or(0.);
        let duration = service.state["duration"].as_f64().unwrap_or(0.);
        let ended = service.state["ended"] == true
            || service
                .end
                .is_some_and(|e| pos >= e && service.state["advancing"] == true);
        if service.timer.due(owner::now(), ended) {
            service.paused = true;
            service.finished = ended;
            service.pending = None;
            let _ = service.update(&app, &json!({"action":"pause"})).await;
            continue;
        }
        if ended && !service.finished && !service.paused {
            service.last_end = Some(service.session.clone());
            service.finished = true;
            let _ = service.advance(&app, 1, true, false).await;
            continue;
        }
        if service.confirmed
            && !service.warmed
            && duration > 0.
            && duration - pos < 4.
            && !service.timer.after
            && service.state["advancing"] == true
            && service.swap.is_none()
            && service.upgrade.is_none()
        {
            service.warmed = true;
            let _ = service.advance(&app, 1, true, true).await;
        }
        if service.state["status"] == "playing"
            && service.state["position"].as_f64().unwrap_or_default() > 0.75
            && let Some(url) = service.upgrade.take()
        {
            let _ = service.switch(&app, url, &Value::Null).await;
        }
        if service.swap.is_some()
            || (service.state["status"] != "paused" && service.state["status"] != "error")
        {
            let _ = service.update(&app, &json!({"action":"sample"})).await;
        }
    }
}

pub(crate) async fn dispatch(app: AppHandle, request: Value) -> Result<Value, String> {
    let service = app.try_state::<Mutex<Service>>().ok_or("桌面输出不可用")?;
    let mut s = service.lock().await;
    let action = request["action"].as_str().ok_or("无效播放操作")?;
    if !s.account.is_empty() && !live(&app, &s.account) {
        s.stop(&app).await?;
    }
    if let Some(id) = request["expectedSession"].as_str()
        && id != s.session
        && !matches!(action, "stop" | "play")
    {
        return Err("播放已切换".into());
    }
    match action {
        "supports" => {
            if !device::available() {
                return Ok(json!(false));
            }
            let Some(ids) = request["locals"].as_array() else {
                return Ok(json!(false));
            };
            if ids.is_empty() {
                return Ok(json!(true));
            }
            let db = app.state::<crate::infrastructure::database::Database>();
            let c = db.0.lock().map_err(|_| "数据库正忙")?;
            let unsupported:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM local_audio WHERE track_id IN (SELECT value FROM json_each(?1)) AND (lower(path) LIKE '%.ogg' OR lower(path) LIKE '%.opus'))",[request["locals"].to_string()],|r|r.get(0)).map_err(|e|e.to_string())?;
            return Ok(json!(!unsupported));
        }
        "queue" => {
            let page = &request["page"];
            let account = page["accountSession"].as_str().ok_or("缺少账号会话")?;
            if !live(&app, account) {
                return Err("账号已更新".into());
            }
            if s.queue.header["accountSession"].is_string()
                && s.queue.header["accountSession"] != account
            {
                s.queue = queue::Queue::default()
            }
            if s.queue.page(page.clone())? {
                // Any in-flight proposal was computed against the previous ordering.
                s.pending = None;
                s.warmed = false;
                s.structure += 1;
                s.expansions.clear();
                let current = s.track.clone();
                s.end = s
                    .queue
                    .row(&current)
                    .and_then(|r| r["bounds"]["endSeconds"].as_f64());
            }
            return Ok(Value::Null);
        }
        "next" | "previous" => {
            if action == "next" && s.last_end.as_ref() == Some(&s.session) && s.pending.is_some() {
                return Ok(Value::Null);
            }
            if !s.track.is_null() {
                s.advance(&app, if action == "next" { 1 } else { -1 }, false, false)
                    .await?
            }
            return Ok(Value::Null);
        }
        "pause" => s.paused = true,
        "resume" | "resume-user" => {
            s.paused = false;
            if s.pending.as_ref().is_some_and(|p| !p.warm) {
                return Ok(Value::Null);
            }
        }
        "volume" => s.volume = request["value"].clone(),
        "collection" => s.collection = request["collectionRef"].clone(),
        a if a.starts_with("sleep") => s
            .timer
            .set(a, request["value"].as_f64().unwrap_or_default()),
        "expansions" => {
            return Ok(
                s.expansion_page(request["expansionOffset"].as_u64().unwrap_or_default() as usize)
            );
        }
        "bindingChanges" => {
            let db = app.state::<crate::infrastructure::database::Database>();
            let c = db.0.lock().map_err(|_| "数据库正忙")?;
            return crate::infrastructure::playback_queue::binding_changes(&c, &request)
                .map_err(|e| e.to_string());
        }
        "queuePage" => {
            let db = app.state::<crate::infrastructure::database::Database>();
            let c = db.0.lock().map_err(|_| "数据库正忙")?;
            let offset = request["offset"].as_u64().unwrap_or(0) as usize;
            let mut page = crate::infrastructure::playback_queue::read_range(
                &c,
                false,
                Some((offset, if offset == 0 { 64 } else { 512 })),
            )
            .map_err(|e| e.to_string())?;
            if page["session"] == s.account && !s.track.is_null() {
                page["playback"] = s.state.clone();
            }
            return Ok(page);
        }
        "snapshot" => {
            return Ok(if s.track.is_null() {
                json!({"stopped":true})
            } else {
                s.state.clone()
            });
        }
        "prepare" => {
            let timer = std::mem::take(&mut s.timer);
            let old = s.track["id"].clone();
            let confirmed = s.confirmed;
            s.stop(&app).await?;
            s.timer = timer;
            s.request_id = request["diagnosticId"].clone();
            s.renew = confirmed && request["renew"] == true && old == request["id"];
            return Ok(Value::Null);
        }
        "stop" => {
            s.stop(&app).await?;
            return Ok(Value::Null);
        }
        "play" if request["seamless"] == true => {
            if request["track"]["id"] != s.track["id"] || request["expectedSession"] != s.session {
                return Err("播放已切换".into());
            }
            let result = s
                .switch(
                    &app,
                    request["url"].as_str().unwrap_or_default().into(),
                    &request["loudnessGainDb"],
                )
                .await?;
            drop(s);
            return if result.await.unwrap_or(false) {
                Ok(Value::Null)
            } else {
                Err("音质切换未完成，已保留原音源".into())
            };
        }
        "play" => {
            if !s.request_id.is_string() || s.request_id != request["diagnosticId"] {
                return Err("起播操作已更新".into());
            }
            s.request_id = Value::Null;
            s.start(&app, &request).await?;
            tauri::async_runtime::spawn(watch(app.clone(), s.session.clone()));
        }
        "seek" => {
            s.pending = None;
            s.finished = false;
            s.warmed = false;
            if s.end
                .is_some_and(|e| request["value"].as_f64().unwrap_or(0.) >= e)
            {
                s.end = None
            }
            s.seek += 1;
            s.finish_swap(&app, false);
            s.upgrade = None;
        }
        "upgrade" | "target" => return Err("无效音频操作".into()),
        _ => {}
    }
    if s.track.is_null() {
        return Ok(Value::Null);
    }
    s.update(&app, &request).await
}
