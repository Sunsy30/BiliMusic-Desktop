//! In-process transport. The window never receives samples or owns the device.
mod advance;
mod controls;
mod decode;
mod device;
#[cfg(bm_portable)]
mod endpoints;
pub(crate) use controls::{active, command, snapshot};
mod owner;
mod projection;
mod queue;
use crate::infrastructure::media_proxy::MediaProxy;
use crate::playback_core::{
    DEFAULT_PREFETCH_LEAD_MS, PlaybackBounds, ResumePolicy, calculate_resume_position,
    effective_start_ms, prefetch_trigger_ms,
};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Mutex;

pub fn install(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    if std::env::var("BILIMUSIC_RUST_AUDIO").as_deref() != Ok("1")
        || (!cfg!(bm_portable) && !device::available())
        || std::env::var_os("BILIMUSIC_HTML_AUDIO").is_some()
    {
        return builder;
    }
    let plugin = tauri::plugin::Builder::<_, ()>::new("desktop-output");
    #[cfg(bm_portable)]
    let plugin = plugin.setup(|app, _| endpoints::init(app));
    #[cfg(not(bm_portable))]
    let plugin = plugin.setup(|app, _| {
        device::ensure_observer(app);
        Ok(())
    });
    let init = if cfg!(bm_portable) {
        "Object.defineProperty(window,'__BM_ENDPOINTS__',{value:true});Object.defineProperty(window,'__BM_DESKTOP_OUTPUT__',{value:true})"
    } else {
        "Object.defineProperty(window,'__BM_DESKTOP_OUTPUT__',{value:true})"
    };
    builder
        .manage(Mutex::new(Service::default()))
        .plugin(plugin.js_init_script(init).build())
}

#[derive(Default)]
struct Service {
    #[cfg(bm_portable)]
    web_owner: Option<String>,
    queued_steps: i32,
    authority: Option<crate::interface::queue_resolution::ResolutionFence>,
    output: device::Output,
    exchange_id: u64,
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
    bounds: Option<PlaybackBounds>,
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
    swap: Option<Exchange>,
    subtitles: bool,
    subtitle_language: String,
}
struct Exchange {
    session: String,
    operation: u64,
    revision: u64,
    id: u64,
    url: String,
    done: tokio::sync::oneshot::Sender<bool>,
}
fn seconds_to_ms(seconds: f64) -> u64 {
    if seconds.is_finite() && seconds > 0. {
        (seconds * 1000.0).round() as u64
    } else {
        0
    }
}

fn resolve_start_position(request: &Value) -> f64 {
    let raw_pos = request["position"].as_f64().unwrap_or(0.);
    let position = if raw_pos.is_finite() && raw_pos >= 0. {
        raw_pos
    } else {
        0.
    };
    let Some(policy_obj) = request["automaticResume"].as_object() else {
        return position;
    };
    let enabled = policy_obj
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let threshold_secs = policy_obj
        .get("thresholdSeconds")
        .and_then(Value::as_f64)
        .unwrap_or(0.);
    let collection = policy_obj
        .get("collection")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let duration_secs = policy_obj
        .get("durationSeconds")
        .and_then(Value::as_f64)
        .unwrap_or(0.);
    let intro_secs = policy_obj
        .get("introSeconds")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0. && (duration_secs <= 0. || *v < duration_secs - 1.))
        .unwrap_or(0.);
    let bounds = (intro_secs > 0.).then(|| PlaybackBounds::new(seconds_to_ms(intro_secs), None));
    let decision = calculate_resume_position(
        seconds_to_ms(position),
        seconds_to_ms(duration_secs),
        bounds,
        ResumePolicy {
            enabled,
            threshold_ms: seconds_to_ms(threshold_secs),
            collection,
        },
    );
    decision.position_ms as f64 / 1000.0
}

fn should_prefetch_next(pos_secs: f64, duration_secs: f64, bounds: Option<PlaybackBounds>) -> bool {
    if !pos_secs.is_finite() || pos_secs < 0. {
        return false;
    }
    let duration_ms = seconds_to_ms(duration_secs);
    let Some(trigger_ms) = prefetch_trigger_ms(duration_ms, bounds, DEFAULT_PREFETCH_LEAD_MS)
    else {
        return false;
    };
    seconds_to_ms(pos_secs) >= trigger_ms
}

fn live(app: &AppHandle, scope: &str) -> bool {
    crate::interface::account::account_session(app.state()).is_ok_and(|s| s == scope)
}
impl Service {
    fn set_subtitle_preference(&mut self, r: &Value) {
        self.subtitles = r["enabled"].as_bool() == Some(true);
        self.subtitle_language = r["language"].as_str().unwrap_or_default().trim().to_owned();
    }
    fn consume_early_setting(&mut self, r: &Value) -> bool {
        // Gain is bound to the track selected when the async lookup began.
        // expectedSession alone may describe a newer playback by delivery.
        if r["action"] == "loudness-gain"
            && (r["id"] != self.track["id"]
                || r["session"] != format!("{}:{}", self.engine, self.session))
        {
            return true;
        }
        if !self.track.is_null()
            || !matches!(
                r["action"].as_str(),
                Some("loudness" | "analysis" | "loudness-gain")
            )
        {
            return false;
        }
        self.output.configure(r, true);
        true
    }
    fn finish_swap(&mut self, app: &AppHandle, accepted: bool) {
        self.output.cancel();
        if let Some(Exchange { url, done, .. }) = self.swap.take() {
            if !accepted {
                app.state::<MediaProxy>().decide_playback(&url, false);
            }
            if accepted {
                app.state::<MediaProxy>().adopt_output_route(&url);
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
        self.exchange_id += 1;
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.swap = Some(Exchange {
            session: self.session.clone(),
            operation: self.seek,
            revision: self.revision,
            id: self.exchange_id,
            url: url.clone(),
            done: tx,
        });
        self.update(
            app,
            &json!({"action":"upgrade","url":url,"loudnessGainDb":gain}),
        )
        .await?;
        Ok(rx)
    }
    fn revoke_output(&mut self) {
        self.output.stop();
        self.pending = None;
        self.paused = true;
        self.queued_steps = 0;
        self.sequence += 1;
        self.state["status"] = json!("error");
        self.state["advancing"] = json!(false);
        self.state["error"] = json!("播放授权已过期");
        self.state["sequence"] = json!(self.sequence);
    }
    fn pause_if_due(&mut self, time: i64, ended: bool) -> bool {
        if !self.timer.due(time, ended) {
            return false;
        }
        self.paused = true;
        self.finished |= ended;
        self.pending = None;
        self.queued_steps = 0;
        true
    }
    fn seek_to(&mut self, position: f64) {
        self.pending = None;
        self.queued_steps = 0;
        self.finished = false;
        self.warmed = false;
        self.last_end = None;
        if self.end.is_some_and(|end| position >= end) {
            self.end = None;
            if let Some(bounds) = self.bounds.as_mut() {
                bounds.end_ms = None;
            }
        }
        self.seek += 1;
        self.upgrade = None;
    }
    fn active_bounds(&self) -> Option<PlaybackBounds> {
        let mut bounds = self.bounds.or_else(|| {
            self.queue
                .row(&self.track)
                .and_then(queue::bounds_from_value)
        });
        if let Some(end) = self.end {
            let end_ms = seconds_to_ms(end);
            if end_ms > 0 {
                bounds = Some(PlaybackBounds::new(
                    bounds.map_or(0, |b| b.start_ms),
                    Some(end_ms),
                ));
            }
        }
        bounds
    }
    // Replaying a completed occurrence is an explicit seek in its existing
    // session. A wake or an implicit resume must never manufacture this edge.
    fn resume_request(&mut self, explicit: bool) -> Option<Value> {
        let ended = self.finished || self.state["ended"] == true;
        if !explicit && (self.timer.expired || ended) {
            return None;
        }
        self.paused = false;
        self.timer.expired = false;
        if self.pending.as_ref().is_some_and(|p| !p.warm) {
            return None;
        }
        if ended {
            let duration_ms = seconds_to_ms(self.state["duration"].as_f64().unwrap_or(0.));
            let start_ms = effective_start_ms(duration_ms, self.active_bounds());
            let start = start_ms as f64 / 1000.0;
            self.seek_to(start);
            return Some(json!({"action":"seek","value":start}));
        }
        Some(json!({"action":if explicit{"resume-user"}else{"resume"}}))
    }
    fn can_park(&self, request: &Value, document: &str) -> bool {
        self.confirmed
            && !self.account.is_empty()
            && !self.session.is_empty()
            && self.state["status"] == "playing"
            && self.may_output("sample")
            && self.swap.is_none()
            && self.pending.is_none()
            && self.upgrade.is_none()
            && self.authority.as_ref().is_none_or(|a| !a.revoked())
            && self.queue.complete_for(&self.account, document)
            && self.queue.row(&self.track).is_some()
            && self.track["source"]["provider"] == "local"
            && request["engine"] == self.engine
            && request["session"] == self.session
            && request["track"] == self.track["id"]
            && request["revision"] == self.revision
    }

    fn may_output(&self, action: &str) -> bool {
        !self.paused
            && action != "pause"
            && self.pending.as_ref().is_none_or(|p| p.warm)
            && !self.finished
            && !self.timer.expired
    }
    async fn update(&mut self, app: &AppHandle, request: &Value) -> Result<Value, String> {
        let proxy = app.state::<MediaProxy>();

        let mut plan;
        let mut request = request;
        if request["action"] == "play" {
            plan = request.clone();
            plan["position"] = json!(resolve_start_position(&plan));
            request = &plan;
        }
        let eligible = if let Some(e) = &self.swap {
            e.session == self.session
                && e.operation == self.seek
                && e.revision == self.revision
                && e.id == self.exchange_id
                && proxy.owns_audio_route(&e.url).await
        } else {
            true
        };
        if self.authority.as_ref().is_some_and(|a| a.revoked())
            || !proxy.owns_audio_route(&self.url).await
            || !live(app, &self.account)
        {
            self.revoke_output();
            self.finish_swap(app, false);
            let _ = app.emit_to("main", "desktop-audio-state", &self.state);
            return Err("播放授权已过期".into());
        }
        self.pause_if_due(owner::now(), false);
        #[cfg(bm_portable)]
        if endpoints::lost() {
            self.paused = true;
            self.queued_steps = 0;
        }
        let playing = self.may_output(request["action"].as_str().unwrap_or_default());
        let mut value = self
            .output
            .run(request, playing, self.exchange_id, eligible)?;
        #[cfg(bm_portable)]
        if endpoints::lost() {
            value["error"] = json!("指定输出设备已断开，请在播放设置中切换设备");
        }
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
            self.output.stop();
            self.paused = true;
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
        self.stop_with_clear(app, true).await
    }
    async fn stop_with_clear(&mut self, app: &AppHandle, clear_media: bool) -> Result<(), String> {
        self.flush(app);
        controls::set_active(false);
        self.release_lyrics();
        self.pending = None;
        self.confirmed = false;
        self.authority = None;
        self.queued_steps = 0;
        self.timer = owner::Timer::default();
        self.queue = queue::Queue::default();
        self.expansions.clear();
        self.structure += 1;
        self.output.stop();
        self.finish_swap(app, false);
        self.upgrade = None;
        self.request_id = Value::Null;
        self.last_end = None;
        self.bounds = None;
        self.end = None;
        self.track = Value::Null;
        self.state = json!({"stopped":true});
        self.playlist = Value::Null;
        self.account.clear();
        self.url.clear();
        self.session.clear();
        if clear_media {
            crate::desktop_media::clear_driver(app);
        }
        Ok(())
    }
}

async fn watch(app: AppHandle, mut session: String) {
    let mut interval = 12;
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
        #[cfg(bm_portable)]
        if service.output.failed_stream() && endpoints::pinned() {
            endpoints::interrupt();
        }
        #[cfg(bm_portable)]
        if endpoints::lost() && (!service.paused || service.output.has_stream()) {
            service.paused = true;
            service.queued_steps = 0;
            let _ = service.update(&app, &json!({"action":"pause"})).await;
        }
        if service.pause_if_due(owner::now(), false) {
            let _ = service.update(&app, &json!({"action":"pause"})).await;
            continue;
        }
        if service.authority.as_ref().is_some_and(|a| a.revoked()) {
            let _ = service.update(&app, &json!({"action":"pause"})).await;
            return;
        }
        if service.confirmed
            && service.queued_steps != 0
            && service.pending.is_none()
            && !service.paused
        {
            let direction = service.queued_steps.signum();
            service.queued_steps -= direction;
            let _ = service.advance(&app, direction, false, false).await;
        }
        if service.state["renew"] == true && !service.retried {
            service.retried = true;
            service.pending = None;
            let paused = service.paused;
            let _ = service.advance(&app, 0, false, false).await;
            service.paused = paused;
        }
        if service.complete(&app).await.is_err() {
            service.queued_steps = 0;
            service.paused = true;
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
        if service.pause_if_due(owner::now(), ended) {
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
            && should_prefetch_next(pos, duration, service.active_bounds())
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
        if (service.output.disconnected() && !service.paused)
            || service.swap.is_some()
            || (service.state["status"] != "paused" && service.state["status"] != "error")
        {
            let _ = service.update(&app, &json!({"action":"sample"})).await;
        }
    }
}

fn accept_command(session: &str, r: &Value) -> bool {
    // A prepared play consumes its own one-shot diagnostic ticket below.
    (r["action"] == "play" && r["seamless"] != true)
        || r["expectedSession"].as_str().is_none_or(|id| id == session)
}

// Only follow-system can authorize a web handoff. Probe once per command,
// then check again at the actual native play/resume boundary.
fn check_route(pinned: bool, probe: impl FnOnce() -> bool) -> Result<bool, String> {
    let available = probe();
    if pinned && !available {
        return Err("指定输出设备已断开，请在播放设置中切换设备".into());
    }
    Ok(available)
}

fn allow_web(pinned: bool) -> Result<Value, String> {
    if pinned {
        return Err("当前格式需网页音频，请先切换为跟随系统".into());
    }
    Ok(Value::Bool(false))
}

#[cfg(any(test, bm_portable))]
fn allow_pin(web_owner: Option<&str>, request: &Value) -> Result<(), String> {
    if request["pin"].as_str().is_some_and(|p| !p.is_empty())
        && (request["webOutput"] == true || web_owner.is_some_and(|doc| request["sender"] == doc))
    {
        return Err("网页音频正在使用系统输出，请先播放原生支持的曲目".into());
    }
    Ok(())
}

#[test]
fn fixed_route_never_grants_a_web_handoff() {
    let mut probes = [true, false].into_iter();
    let mut probe = || probes.next().unwrap();
    assert_eq!(check_route(true, &mut probe), Ok(true));
    assert!(check_route(true, probe).is_err());
    assert!(allow_web(true).is_err());
    assert_eq!(check_route(false, || false), Ok(false));
    assert_eq!(allow_web(false), Ok(Value::Bool(false)));
}

#[test]
fn web_owner_and_in_flight_handoff_reject_pin_before_persisting() {
    let mut r = json!({"pin":"usb","sender":"current","webOutput":true});
    assert!(allow_pin(None, &r).is_err());
    r["webOutput"] = json!(false);
    assert!(allow_pin(Some("current"), &r).is_err());
    assert!(allow_pin(Some("retired"), &r).is_ok());
    r["pin"] = json!("");
    assert!(allow_pin(Some("current"), &r).is_ok());
}

pub(crate) async fn dispatch(app: AppHandle, request: Value) -> Result<Value, String> {
    let service = app.try_state::<Mutex<Service>>().ok_or("桌面输出不可用")?;
    let mut s = service.lock().await;
    if let Some(sender) = request["sender"].as_str()
        && !crate::interface::drawing_budget::document_matches("main", sender)
    {
        return Err("窗口已更新".into());
    }
    let action = request["action"].as_str().ok_or("无效播放操作")?;
    if !s.account.is_empty() && !live(&app, &s.account) {
        s.stop(&app).await?;
    }
    if action == "subtitle-preference" {
        s.set_subtitle_preference(&request);
        return Ok(Value::Null);
    }
    if s.consume_early_setting(&request) {
        return Ok(Value::Null);
    }
    if !accept_command(&s.session, &request) {
        return Err("播放已切换".into());
    }
    #[cfg(bm_portable)]
    let pinned = endpoints::pinned();
    #[cfg(not(bm_portable))]
    let pinned = false;
    #[cfg(bm_portable)]
    if action == "endpoints" {
        allow_pin(s.web_owner.as_deref(), &request)?;
        return endpoints::command(&app, &request, &s.output);
    }
    if matches!(action, "resume" | "resume-user" | "play" | "supports")
        && (pinned || action == "supports")
    {
        let result = check_route(pinned, || {
            #[cfg(bm_portable)]
            {
                endpoints::sample(&app, Some(&s.output))
            }
            #[cfg(not(bm_portable))]
            {
                device::available()
            }
        });
        if !matches!(result, Ok(true)) {
            if pinned && !s.track.is_null() {
                s.paused = true;
                s.queued_steps = 0;
                let _ = s.update(&app, &json!({"action":"pause"})).await;
            }
            return result.map(Value::Bool);
        }
    }
    match action {
        "supports" => {
            let Some(ids) = request["locals"].as_array() else {
                return allow_web(pinned);
            };
            if ids.is_empty() {
                return Ok(json!(true));
            }
            let db = app.state::<crate::infrastructure::database::Database>();
            let unsupported: bool = db
                .read(|c| {
                    c.query_row(
                        "SELECT EXISTS(SELECT 1 FROM local_audio WHERE track_id IN (SELECT value FROM json_each(?1)) AND (lower(path) LIKE '%.ogg' OR lower(path) LIKE '%.opus'))",
                        [request["locals"].to_string()],
                        |r| r.get(0),
                    )
                })
                .map_err(|_| "数据库正忙".to_owned())?
                .map_err(|e| e.to_string())?;
            return if unsupported {
                allow_web(pinned)
            } else {
                Ok(Value::Bool(true))
            };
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
            if s.queue.page_for(page.clone(), |id| {
                crate::interface::drawing_budget::document_matches("main", id)
            })? {
                if let Some((direction, natural)) = s.refresh_intent() {
                    let paused = s.paused;
                    s.advance(&app, direction, natural, false).await?;
                    s.paused |= paused;
                    if let Some(next) = s.pending.as_mut() {
                        next.retry = true;
                    } else if !s.paused && !s.finished {
                        s.update(&app, &json!({"action":"resume"})).await?;
                    }
                }
                s.warmed = false;
                s.structure += 1;
                s.expansions.clear();
                let current = s.track.clone();
                if let Some(row) = s.queue.row(&current).cloned() {
                    s.bounds = queue::bounds_from_value(&row);
                    s.end = s.bounds.and_then(|b| b.end_ms).map(|ms| ms as f64 / 1000.0);
                    if queue::sync_track_presentation(&mut s.track, &row) && s.confirmed {
                        s.state["track"] = s.track.clone();
                        s.publish_metadata(&app);
                    }
                } else {
                    s.bounds = None;
                    s.end = None;
                }
            }
            return Ok(Value::Null);
        }
        "metadata" => {
            if !s.track.is_null() && request["id"] == s.track["id"] {
                let mut changed = queue::sync_track_presentation(&mut s.track, &request);
                for row in &mut s.queue.rows {
                    if row["id"] == request["id"] {
                        changed |= queue::sync_track_presentation(row, &request);
                    }
                }
                if changed && s.confirmed {
                    s.state["track"] = s.track.clone();
                    s.publish_metadata(&app);
                }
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
        "pause" => {
            s.paused = true;
            s.queued_steps = 0;
        }
        "resume" | "resume-user" => {
            if s.track.is_null() {
                return Ok(Value::Null);
            }
            let Some(next) = s.resume_request(action == "resume-user") else {
                return Ok(Value::Null);
            };
            if next["action"] == "seek" {
                s.finish_swap(&app, false)
            }
            return s.update(&app, &next).await;
        }
        "volume" => s.volume = request["value"].clone(),
        "collection" => s.collection = request["collectionRef"].clone(),
        a if a.starts_with("sleep") => s.timer.set_request(a, &request),
        "expansions" => {
            return Ok(
                s.expansion_page(request["expansionOffset"].as_u64().unwrap_or_default() as usize)
            );
        }
        "bindingChanges" => {
            let db = app.state::<crate::infrastructure::database::Database>();
            return db
                .read_with_session(|c, session| {
                    crate::infrastructure::playback_queue::binding_changes_with_session(
                        c, session, &request,
                    )
                })
                .map_err(|_| "数据库正忙".to_owned())?
                .map_err(|e| e.to_string());
        }
        "queuePage" => {
            let db = app.state::<crate::infrastructure::database::Database>();
            let offset = request["offset"].as_u64().unwrap_or(0) as usize;
            let mut page = db
                .read_with_session(|c, session| {
                    crate::infrastructure::playback_queue::read_range_with_session(
                        c,
                        session,
                        false,
                        Some((offset, if offset == 0 { 64 } else { 512 })),
                    )
                })
                .map_err(|_| "数据库正忙".to_owned())?
                .map_err(|e| e.to_string())?;
            if page["session"] == s.account && !s.track.is_null() {
                page["playback"] = s.state.clone();
            }
            return Ok(page);
        }
        "parkView" => {
            let document = request["document"].as_str().ok_or("缺少窗口身份")?;
            return Ok(json!(
                s.can_park(&request, document)
                    && app.state::<MediaProxy>().owns_audio_route(&s.url).await
                    && live(&app, &s.account)
                    && crate::interface::drawing_budget::document_matches("main", document)
            ));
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
            s.stop_with_clear(&app, false).await?;
            #[cfg(bm_portable)]
            {
                s.web_owner = None;
            }
            s.timer = timer;
            s.request_id = request["diagnosticId"].clone();
            s.renew = confirmed && request["renew"] == true && old == request["id"];
            return Ok(Value::Null);
        }
        "stop" => {
            // Serialize the actual owner change with settings, not just the earlier probe.
            let handoff = request["handoffToWeb"] == true;
            #[cfg(bm_portable)]
            if handoff {
                allow_web(pinned)?;
                s.web_owner = Some(request["sender"].as_str().ok_or("缺少播放窗口")?.into());
            }
            s.stop_with_clear(&app, !handoff).await?;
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
            s.timer.expired = false;
            s.request_id = Value::Null;
            s.start(&app, &request).await?;
            tauri::async_runtime::spawn(watch(app.clone(), s.session.clone()));
        }
        "rate" => s.finish_swap(&app, false),
        "seek" => {
            s.seek_to(request["value"].as_f64().unwrap_or_default());
            s.finish_swap(&app, false);
        }
        "upgrade" | "target" => return Err("无效音频操作".into()),
        _ => {}
    }
    if s.track.is_null() {
        return Ok(Value::Null);
    }
    s.update(&app, &request).await
}

#[test]
fn replay_after_tail_rebuilds_clock_without_another_handoff() {
    for (timer, eof) in [(true, true), (false, true), (true, false), (false, false)] {
        let mut s = Service {
            confirmed: true,
            session: "play".into(),
            track: json!({"id":"a"}),
            state: json!({"ended":eof,"position":57,"duration":60}),
            end: Some(57.),
            ..Default::default()
        };
        s.queue
            .rows
            .push(json!({"id":"a","bounds":{"introSeconds":3}}));
        if timer {
            s.timer.set("sleepAfterTrack", 0.);
            assert!(s.pause_if_due(100, true));
        } else {
            s.finished = true;
            s.paused = true;
        }
        assert!(s.resume_request(false).is_none());
        assert!(!s.may_output("sample"));
        let request = s.resume_request(true).unwrap();
        assert_eq!(request, json!({"action":"seek","value":3.0}));
        assert_eq!(s.seek, 1);
        assert!(s.may_output("seek") && s.confirmed && s.session == "play");
        assert_eq!(s.meter.seconds, 0.);
        s.state = json!({"ended":false,"position":3.});
        assert_eq!(s.resume_request(true).unwrap()["action"], "resume-user");
        assert_eq!(s.seek, 1);
    }
}

#[tokio::test]
async fn park_requires_current_owner_complete_mirror_and_consumable_audio() {
    let mut s = Service {
        confirmed: true,
        account: "a".into(),
        engine: "e".into(),
        session: "s".into(),
        state: json!({"status":"playing"}),
        track: json!({"id":"t","source":{"provider":"local"}}),
        ..Default::default()
    };
    let r = json!({"session":"s","track":"t","engine":"e","revision":0});
    assert!(!s.can_park(&r, "w"));
    s.queue.header = json!({"owner":"w","accountSession":"a"});
    s.queue.rows.push(s.track.clone());
    assert!(s.can_park(&r, "w"));
    assert!(!s.can_park(&r, "old"));
    s.paused = true;
    assert!(!s.can_park(&r, "w"));
    s.paused = false;
    s.timer.expired = true;
    assert!(!s.can_park(&r, "w"));
    s.timer.expired = false;
    s.revision += 1;
    assert!(!s.can_park(&r, "w"));
}

#[test]
fn trimmed_outro_prefetch_and_resume_position_delegate_to_playback_core() {
    // Track duration 180s with outro trimmed to 150s (30s >= 4s):
    // prefetch must trigger at 146s (4s before effective end), not 176s (`L-10`).
    let bounds = Some(PlaybackBounds::new(10_000, Some(150_000)));
    assert!(!should_prefetch_next(145.9, 180.0, bounds));
    assert!(should_prefetch_next(146.0, 180.0, bounds));
    assert!(should_prefetch_next(149.5, 180.0, bounds));

    // Seeking past the trimmed end clears the end boundary so prefetch shifts back to raw duration.
    let mut s = Service {
        bounds,
        end: Some(150.0),
        ..Default::default()
    };
    s.seek_to(155.0);
    assert!(s.end.is_none());
    assert_eq!(s.active_bounds(), Some(PlaybackBounds::new(10_000, None)));
    assert!(!should_prefetch_next(155.0, 180.0, s.active_bounds()));
    assert!(should_prefetch_next(176.0, 180.0, s.active_bounds()));

    // Start position calculation via playback_core::calculate_resume_position:
    // - Explicit seek (no automaticResume) preserves exact position.
    assert_eq!(resolve_start_position(&json!({"position": 42.5})), 42.5);
    // - Unknown duration with positive threshold falls back to intro floor (never fails).
    assert_eq!(
        resolve_start_position(&json!({
            "position": 85.0,
            "automaticResume": {
                "enabled": true,
                "thresholdSeconds": 600.0,
                "collection": false,
                "durationSeconds": 0.0,
                "introSeconds": 5.0
            }
        })),
        5.0
    );
    // - Qualifying checkpoint above intro resumes at checkpoint.
    assert_eq!(
        resolve_start_position(&json!({
            "position": 85.0,
            "automaticResume": {
                "enabled": true,
                "thresholdSeconds": 60.0,
                "collection": false,
                "durationSeconds": 180.0,
                "introSeconds": 10.0
            }
        })),
        85.0
    );

    // Sleep timer preserves explicit migrated wall-clock deadline and original duration (`L-09`).
    let mut timer = owner::Timer::default();
    timer.set_request(
        "sleepStart",
        &json!({"value": 1800, "deadline": 1_900_000_000_000_i64}),
    );
    assert_eq!(timer.duration, 1800);
    assert_eq!(timer.deadline, 1_900_000_000_000_i64);
    assert!(!timer.after);
}

#[cfg(target_os = "macos")]
pub(crate) fn installed(app: &AppHandle) -> bool {
    app.try_state::<Mutex<Service>>().is_some()
}
