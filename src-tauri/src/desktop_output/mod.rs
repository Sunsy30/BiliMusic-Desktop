//! In-process transport. The window never receives samples or owns the device.
mod device;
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
        if value["status"] == "error" {
            value["error"] = json!("原生音频加载失败");
        }
        if value["ended"] == true && self.state["ended"] != true {
            value["action"] = json!("ended");
        }
        self.state = value.clone();
        app.emit_to("main", "desktop-audio-state", &value)
            .map_err(|e| e.to_string())?;
        Ok(value)
    }
    async fn stop(&mut self, app: &AppHandle) -> Result<(), String> {
        device::call(app, &json!({"action":"stop"})).await?;
        self.finish_swap(app, false);
        self.upgrade = None;
        self.track = Value::Null;
        self.state = json!({"stopped":true});
        self.account.clear();
        self.url.clear();
        self.session.clear();
        Ok(())
    }
}

async fn watch(app: AppHandle, session: String) {
    loop {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let service = app.state::<Mutex<Service>>();
        let mut service = service.lock().await;
        if session != service.session {
            return;
        }
        if !live(&app, &service.account) {
            let _ = service.stop(&app).await;
            return;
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
    match action {
        "snapshot" => {
            return Ok(if s.track.is_null() {
                json!({"stopped":true})
            } else {
                s.state.clone()
            });
        }
        "prepare" | "stop" => {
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
            let account = request["accountSession"].as_str().ok_or("缺少账号会话")?;
            let url = request["url"].as_str().ok_or("缺少媒体路由")?;
            if !app.state::<MediaProxy>().owns_audio_route(url).await
                || !live(&app, account)
                || !request["track"]["id"].is_string()
            {
                return Err("媒体路由或会话已失效".into());
            }
            if s.engine.is_empty() {
                s.engine = uuid::Uuid::new_v4().to_string();
            }
            s.finish_swap(&app, false);
            s.upgrade = request["upgradeUrl"].as_str().map(str::to_owned);
            s.account = account.into();
            s.session = uuid::Uuid::new_v4().to_string();
            s.revision += 1;
            s.url = url.to_owned();
            s.diagnostic = request["diagnosticId"].clone();
            s.track = request["track"].clone();
            tauri::async_runtime::spawn(watch(app.clone(), s.session.clone()));
        }
        "seek" => {
            s.seek += 1;
            s.finish_swap(&app, false);
            s.upgrade = None;
        }
        "upgrade" => return Err("无效音频操作".into()),
        _ => {}
    }
    if s.track.is_null() {
        return Ok(Value::Null);
    }
    s.update(&app, &request).await
}
