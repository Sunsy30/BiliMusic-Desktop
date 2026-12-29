//! Device-approved debugging. USB accepts one loopback tunnel only during pairing. The CLI is never given a Tauri command name or
//! a filesystem path. A pairing code is a one-use secret, not a plugin grant.
use super::{
    plugin_platform::PluginHost,
    plugin_storage::{current_storage_account, lock_storage_account},
};
use crate::infrastructure::{
    database::Database,
    plugins::{PluginError, PluginRegistry, valid_plugin_id},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use ring::{
    aead, hkdf,
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    net::SocketAddrV4,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{Manager, State, WebviewWindow};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};
type Reply = Result<Value, String>;
const CLOSED: &str = "电脑调试已断开，请重新配对";
const FRAME: usize = 24 * 1024 * 1024;
const BUDGET: usize = 4 * 1024 * 1024;
struct Wire {
    stream: TcpStream,
    key: aead::LessSafeKey,
    sequence: u64,
}

impl Wire {
    async fn connect(code: &str) -> Result<Self, String> {
        let (addr, secret) = code.trim().split_once('/').ok_or("请输入完整的配对码")?;
        let secret = URL_SAFE_NO_PAD.decode(secret).map_err(|_| "配对码无效")?;
        if secret.len() != 16 {
            return Err("配对码无效".into());
        }
        // USB forwarding is host-to-device, including on iOS. The device
        // still initiates the authenticated protocol on the accepted socket.
        let mut stream = if let Some(port) = addr.strip_prefix("usb:") {
            let port = port
                .parse::<u16>()
                .ok()
                .filter(|p| *p >= 49152)
                .ok_or("USB 配对码无效")?;
            let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
                .await
                .map_err(|_| "USB 端口不可用，请在电脑上重新生成配对码")?;
            listener
                .accept()
                .await
                .map_err(|_| "无法连接 USB 调试通道")?
                .0
        } else {
            let addr = addr.parse::<SocketAddrV4>().map_err(|_| "电脑地址无效")?;
            if !(addr.ip().is_private() || addr.ip().is_loopback()) || addr.port() < 1024 {
                return Err("请使用电脑显示的局域网配对码".into());
            }
            TcpStream::connect(addr)
                .await
                .map_err(|_| "无法连接电脑，请检查网络和配对码")?
        };
        let mut salt = [0; 32];
        SystemRandom::new().fill(&mut salt).map_err(|_| CLOSED)?;
        stream.write_all(&salt).await.map_err(|_| CLOSED)?;
        let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &salt).extract(&secret);
        let okm = prk
            .expand(&[b"bilimusic-device-v1"], &aead::AES_256_GCM)
            .map_err(|_| CLOSED)?;
        Ok(Self {
            stream,
            key: aead::LessSafeKey::new(okm.into()),
            sequence: 0,
        })
    }
    // Strict alternating request/response frames. A failed exchange destroys
    // this connection. A fresh client salt derives a new key for every socket.
    fn nonce(&mut self) -> Result<aead::Nonce, String> {
        self.sequence = self.sequence.checked_add(1).ok_or(CLOSED)?;
        let mut iv = [0; 12];
        iv[4..].copy_from_slice(&self.sequence.to_be_bytes());
        Ok(aead::Nonce::assume_unique_for_key(iv))
    }
    async fn exchange(&mut self, message: Value) -> Reply {
        let mut payload = serde_json::to_vec(&message).map_err(|_| CLOSED)?;
        if payload.len() > FRAME - 16 {
            return Err("调试结果超出上限".into());
        }
        let nonce = self.nonce()?;
        self.key
            .seal_in_place_append_tag(nonce, aead::Aad::empty(), &mut payload)
            .map_err(|_| CLOSED)?;
        self.stream
            .write_u32(payload.len() as u32)
            .await
            .map_err(|_| CLOSED)?;
        self.stream.write_all(&payload).await.map_err(|_| CLOSED)?;
        let n = self.stream.read_u32().await.map_err(|_| CLOSED)? as usize;
        if !(16..=FRAME).contains(&n) {
            return Err(CLOSED.into());
        }
        let mut frame = vec![0; n];
        self.stream
            .read_exact(&mut frame)
            .await
            .map_err(|_| CLOSED)?;
        let nonce = self.nonce()?;
        let plain = self
            .key
            .open_in_place(nonce, aead::Aad::empty(), &mut frame)
            .map_err(|_| "配对码无效或消息损坏")?;
        serde_json::from_slice(plain).map_err(|_| CLOSED.into())
    }
}

#[derive(Default)]
struct Events {
    bytes: usize,
    queue: VecDeque<(usize, Value)>,
    dropped: usize,
}
impl Events {
    fn push(&mut self, mut value: Value) {
        let size = value.to_string().len();
        let bytes = if size > BUDGET / 2 {
            let mut summary = json!({"kind":"truncated","truncated":true,"bytes":size});
            for field in [
                "kind",
                "stage",
                "operation",
                "method",
                "digest",
                "durationMs",
                "code",
                "status",
            ] {
                if let Some(v) = value
                    .get(field)
                    .filter(|v| v.is_number() || v.as_str().is_some_and(|s| s.len() < 512))
                {
                    summary[field] = v.clone();
                }
            }
            if let Some(status) = value.pointer("/result/Ok/status").filter(|v| v.is_number()) {
                summary["status"] = status.clone();
            }
            value = summary;
            value.to_string().len()
        } else {
            size
        };
        while self.bytes + bytes > BUDGET || self.queue.len() >= 512 {
            if let Some((n, _)) = self.queue.pop_front() {
                self.dropped += 1;
                self.bytes -= n
            }
        }
        self.queue.push_back((bytes, value));
        self.bytes += bytes;
    }
}
// Keep the developer's actual failure and response. Mask common reusable
// credentials before they leave the device, including JSON in console strings.
fn mask(value: &mut Value) {
    use std::sync::LazyLock;
    static KEY: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)^(?:(?:set-)?cookie|(?:proxy-)?authorization|(?:access|refresh|id)?[_-]?token|password|secret|sessionid|sessdata|bili_jct|music_u|csrf(?:token)?|api[_-]?key|credential)$").unwrap()
    });
    static INLINE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r#"(?i)\b(?:(?:bearer|basic)\s+[^\s",;]+|(?:(?:set-)?cookie|(?:proxy-)?authorization)["']?\s*[:=][^\n]*|(?:(?:access|refresh|id)?[_-]?token|password|secret|sessionid|sessdata|bili_jct|music_u|csrf(?:token)?|api[_-]?key|credential)["']?\s*[:=]\s*["']?[^&;"'\s,}]+)"#).unwrap()
    });
    match value {
        Value::Array(items) => items.iter_mut().for_each(mask),
        Value::Object(fields) => {
            let sensitive = fields
                .get("key")
                .and_then(Value::as_str)
                .is_some_and(|k| KEY.is_match(k));
            for (key, item) in fields {
                if KEY.is_match(key) || (sensitive && key == "value") {
                    *item = json!("[redacted]")
                } else {
                    mask(item)
                }
            }
        }
        Value::String(text) => {
            if let std::borrow::Cow::Owned(clean) = INLINE.replace_all(text, "[redacted]") {
                *text = clean
            }
        }
        _ => {}
    }
}

struct Link {
    token: String,
    account: String,
    plugin: String,
    wire: tokio::sync::Mutex<Wire>,
    generation: tokio::sync::watch::Receiver<u64>,
    alias: Mutex<Option<String>>,
    events: Mutex<Events>,
    approved: std::sync::atomic::AtomicBool,
}
impl Link {
    fn live(&self) -> bool {
        !self.generation.has_changed().unwrap_or(true)
    }
    fn matches(&self, id: &str) -> bool {
        self.live()
            && self.approved.load(std::sync::atomic::Ordering::Acquire)
            && self.alias.lock().is_ok_and(|v| v.as_deref() == Some(id))
    }
}
#[derive(Default)]
pub struct Device(Mutex<Option<Arc<Link>>>);
impl Device {
    fn current(&self) -> Option<Arc<Link>> {
        self.0.lock().ok()?.clone().filter(|l| l.live())
    }
    fn session(&self, data: &Value) -> Result<Arc<Link>, String> {
        self.current()
            .filter(|l| data["session"].as_str() == Some(&l.token))
            .ok_or_else(|| CLOSED.into())
    }
    pub(super) fn close(&self) {
        self.close_matching(None)
    }
    fn close_matching(&self, token: Option<&str>) {
        if let Ok(mut slot) = self.0.lock()
            && let Some(old) = slot.take_if(|old| token.is_none_or(|t| t == old.token))
        {
            old.approved
                .store(false, std::sync::atomic::Ordering::Release)
        }
    }
    pub(super) fn sink(&self, id: &str) -> Option<crate::plugin_runtime::DebugSink> {
        let link = self.current().filter(|l| l.matches(id))?;
        let weak = Arc::downgrade(&link);
        let alias = id.to_owned();
        Some(Arc::new(move |value| {
            if let Some(link) = weak.upgrade()
                && link.matches(&alias)
                && let Ok(mut events) = link.events.lock()
            {
                events.push(value)
            }
        }))
    }
}
pub(super) fn capture(
    app: &tauri::AppHandle,
    id: &str,
) -> Option<crate::plugin_runtime::DebugSink> {
    if !id.starts_with("dev-") {
        return None;
    }
    app.try_state::<Device>()?.sink(id)
}
fn decode(data: &Value) -> Result<Vec<u8>, String> {
    let input = data["bytes"]
        .as_str()
        .filter(|s| s.len() <= FRAME)
        .ok_or("无效的插件包或文件过大")?;
    STANDARD.decode(input).map_err(|_| "无法读取插件包".into())
}
fn alias(status: &Value, plugin: &str) -> Option<String> {
    (status["active"]["id"] == plugin)
        .then(|| status["active"]["alias"].as_str().map(str::to_owned))
        .flatten()
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_device(
    window: WebviewWindow,
    device: State<'_, Device>,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
    database: State<'_, Database>,
    action: String,
    data: Value,
) -> Reply {
    if crate::testbed_mode() || window.label() != "main" {
        return Err("仅限主窗口".into());
    }
    let app = window.app_handle();
    let err = |e: PluginError| e.to_string();
    let safe = host.safe_mode(app).unwrap_or(true);
    if action == "status" {
        return registry.device_status().await.map_err(err);
    }
    if action == "disconnect" || action == "disable" {
        if action == "disconnect" {
            device.close_matching(data["session"].as_str());
        } else {
            device.close();
            let status = registry.device_status().await.map_err(err)?;
            registry.device_mode(false).await.map_err(err)?;
            if let Some(id) = status["active"]["alias"].as_str() {
                host.reload_device(app, id).await;
            }
        }
        return Ok(Value::Null);
    }
    if safe {
        return Err("请先退出插件安全模式".into());
    }
    if action == "enable" {
        registry.device_mode(true).await.map_err(err)?;
        return Ok(Value::Null);
    }
    let (account, partition) = current_storage_account(&database).map_err(err)?;
    let status = registry.device_status().await.map_err(err)?;
    if status["enabled"] != true {
        return Err("插件开发者模式已关闭".into());
    }
    let generation = host.generation();
    if action == "pair" {
        device.close();
        let code = data["code"].as_str().ok_or(CLOSED)?;
        let (wire, info) = timeout(Duration::from_secs(6), async {
            let mut wire = Wire::connect(code).await?;
            let info = wire.exchange(json!({"hello":1})).await?;
            Ok::<_, String>((wire, info))
        })
        .await
        .map_err(|_| {
            if code.starts_with("usb:") {
                "USB 连接超时，请检查数据线、设备授权和电脑端命令"
            } else {
                "连接超时"
            }
        })??;
        let plugin = info["plugin"]
            .as_str()
            .or_else(|| status["active"]["id"].as_str())
            .filter(|s| valid_plugin_id(s))
            .ok_or("请先导入本地插件，或在电脑指定插件 ID")?
            .to_owned();
        let token = uuid::Uuid::new_v4().to_string();
        let result = json!({"session":token,"computer":info["computer"].as_str().unwrap_or("电脑").chars().take(60).collect::<String>(),"id":plugin});
        let link = Arc::new(Link {
            token,
            account,
            plugin,
            wire: tokio::sync::Mutex::new(wire),
            generation,
            alias: Mutex::default(),
            events: Mutex::default(),
            approved: Default::default(),
        });
        *device.0.lock().map_err(|_| CLOSED)? = Some(link);
        return Ok(result);
    }
    let link = if data["session"].is_string() {
        let link = device.session(&data)?;
        if link.account != account {
            return Err(CLOSED.into());
        }
        let target = alias(&status, &link.plugin);
        if action == "approve" {
            *link.alias.lock().map_err(|_| CLOSED)? = target.clone();
            link.approved
                .store(true, std::sync::atomic::Ordering::Release);
            if let Some(id) = target {
                host.reload_device(app, &id).await
            }
            return Ok(Value::Null);
        }
        if !link.approved.load(std::sync::atomic::Ordering::Acquire)
            || *link.alias.lock().map_err(|_| CLOSED)? != target
        {
            return Err(CLOSED.into());
        }
        Some(link)
    } else {
        None
    };
    if action == "exchange" {
        let link = link.as_ref().ok_or(CLOSED)?;
        let events = std::mem::take(&mut *link.events.lock().map_err(|_| CLOSED)?);
        let mut frame = json!({"plugin":link.plugin,"reply":data["reply"],"events":events.queue.into_iter().map(|(_,v)|v).collect::<Vec<_>>(),"dropped":events.dropped});
        mask(&mut frame);
        let mut wire = link.wire.lock().await;
        device.session(&data)?;
        let result = timeout(Duration::from_secs(15), wire.exchange(frame))
            .await
            .map_err(|_| CLOSED)??;
        device.session(&data)?;
        return Ok(result);
    }
    if !matches!(
        action.as_str(),
        "preview" | "install" | "reload" | "rollback" | "storage"
    ) {
        return Err("unsupported".into());
    }
    super::plugins::detect_plugin_web_view(app, &registry).await;
    let bytes = if matches!(action.as_str(), "reload" | "rollback" | "storage") {
        let id = link
            .as_ref()
            .and_then(|l| alias(&status, &l.plugin))
            .ok_or("请先导入本地包")?;
        if action == "storage" {
            return registry.device_storage(&id, &partition).await.map_err(err);
        }
        if action == "reload" {
            host.reload_device(app, &id).await;
            return Ok(status);
        }
        registry.device_package(&id, true).await.map_err(err)?
    } else {
        decode(&data)?
    };
    let preview = registry.device_preview(&bytes).map_err(err)?;
    if link
        .as_ref()
        .is_some_and(|l| l.plugin != preview["id"].as_str().unwrap_or_default())
    {
        return Err("仅允许调试已确认的目标插件".into());
    }
    if action == "preview" || action == "rollback" {
        return Ok(if action == "rollback" {
            json!({"preview":preview,"bytes":STANDARD.encode(bytes)})
        } else {
            preview
        });
    }
    if link.is_none() {
        device.close()
    }
    let grants = serde_json::from_value(data["grants"].clone()).map_err(|_| "权限格式不正确")?;
    let debug: Option<crate::plugin_runtime::DebugSink> = link.as_ref().map(|link| {
        let weak = Arc::downgrade(link);
        Arc::new(move |event: Value| {
            if let Some(link) = weak.upgrade()
                && link.live()
                && link.approved.load(std::sync::atomic::Ordering::Acquire)
                && let Ok(mut events) = link.events.lock()
            {
                events.push(event)
            }
        }) as crate::plugin_runtime::DebugSink
    });
    registry
        .device_install(
            bytes,
            data["sha256"].as_str().ok_or(CLOSED)?,
            grants,
            |candidate, previous, storage| {
                crate::plugin_runtime::prepare_debug_candidate(
                    candidate,
                    previous,
                    storage,
                    Some(partition),
                    debug,
                )
            },
            || {
                if generation.has_changed().unwrap_or(true)
                    || link
                        .as_ref()
                        .is_some_and(|l| !l.approved.load(std::sync::atomic::Ordering::Acquire))
                {
                    return Err(PluginError::StaleContext);
                }
                lock_storage_account(&database, &account)
            },
        )
        .await
        .map_err(err)?;
    host.monitor_publication(app);
    let previous = &status["active"]["alias"];
    let status = registry.device_status().await.map_err(err)?;
    if let Some(id) = previous.as_str()
        && previous != &status["active"]["alias"]
    {
        host.reload_device(app, id).await;
    }
    if let Some(link) = link {
        *link.alias.lock().map_err(|_| CLOSED)? = alias(&status, &link.plugin)
    }
    if let Some(id) = status["active"]["alias"].as_str() {
        host.reload_device(app, id).await
    }
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_debug_masks_credentials_not_diagnostics_and_bounds_memory() {
        let mut value = json!({"code":"network_error","cause":"http:403","headers":{"Authorization":"secret1","sEt-Cookie":"secret2"},"args":["https://example.com/?access_token=secret3&offset=42",{"key":"music_u","value":"secret4"}],"stack":"load at line 27"});
        mask(&mut value);
        assert!(!value.to_string().contains("secret"));
        assert_eq!(value["cause"], "http:403");
        assert_eq!(value["stack"], "load at line 27");
        assert!(value.to_string().contains("offset=42"));
        let mut events = Events::default();
        for n in 0..520 {
            events.push(json!({"n":n}))
        }
        assert_eq!(events.dropped, 8);
        events.push(json!({"text":"A".repeat(BUDGET)}));
        assert_eq!(events.queue.back().unwrap().1["kind"], "truncated");
        events.push(json!({"kind":"sdk","operation":"op","method":"http.request","result":{"Ok":{"status":403,"body":"A".repeat(BUDGET)}}}));
        let last = &events.queue.back().unwrap().1;
        assert_eq!(last["status"], 403);
        assert_eq!(last["operation"], "op");
        assert_eq!(last["truncated"], true);
        assert!(events.bytes <= BUDGET);
    }

    #[tokio::test]
    async fn usb_pair_uses_temporary_loopback_and_keeps_pairing_secret_required() {
        use std::net::Ipv4Addr;
        use tokio::net::TcpListener;
        let secret = URL_SAFE_NO_PAD.encode([1; 16]);
        assert!(Wire::connect(&format!("usb:2222/{secret}")).await.is_err());
        assert!(Wire::connect("usb:59001/bad").await.is_err());
        let port = (49152..=u16::MAX)
            .find(|port| std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, *port)).is_ok())
            .unwrap();
        let code = format!("usb:{port}/{secret}");
        let mut connection = Box::pin(Wire::connect(&code));
        // Poll once to start listening before the simulated USB forward arrives.
        assert!(futures_util::poll!(&mut connection).is_pending());
        let mut computer = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        let mut wire = connection.await.unwrap();
        assert!(
            TcpStream::connect((Ipv4Addr::LOCALHOST, port))
                .await
                .is_err()
        );
        computer.write_all(&16u32.to_be_bytes()).await.unwrap();
        computer.write_all(&[0; 16]).await.unwrap();
        assert!(wire.exchange(json!({"hello":1})).await.is_err());
        drop(computer);
        drop(wire);
        let waiting = Wire::connect(&code);
        let _ = timeout(Duration::from_millis(20), waiting).await;
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await.is_ok());
    }

    #[cfg(desktop)]
    #[tokio::test]
    #[ignore = "run after pnpm run build:plugin-tools with Node on PATH"]
    async fn device_pair_with_compiled_cli() {
        use std::{
            io::{BufRead, BufReader},
            process::{Command, Stdio},
        };
        let name = uuid::Uuid::new_v4().to_string();
        let cli = |op: &str| {
            let mut process = Command::new("node");
            process.args([
                "../packages/plugin-tools/dist/cli.mjs",
                "device",
                op,
                "--json",
                "--session",
                &name,
            ]);
            process
        };
        let mut server = cli("pair")
            .args(["--plugin", "test.device", "--host", "127.0.0.1"])
            .stderr(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(server.stderr.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let code = line.split_whitespace().last().unwrap();
        let mut wire = Wire::connect(code).await.unwrap();
        assert_eq!(
            wire.exchange(json!({"hello":1})).await.unwrap()["plugin"],
            "test.device"
        );
        let mut data = json!({"plugin":"test.device","events":[{"kind":"sdk","method":"accounts.request","operation":"abc","result":{"status":403,"token":"secret1"}}]});
        assert_eq!(wire.exchange(data.take()).await.unwrap(), json!({}));
        let network = cli("network").args(["inspect", "1"]).output().unwrap();
        let answer = String::from_utf8(network.stdout).unwrap();
        assert!(
            answer.contains("403") && !answer.contains("secret1"),
            "{answer}"
        );
        let child = cli("status").stdout(Stdio::piped()).spawn().unwrap();
        let cmd = timeout(Duration::from_secs(5), async {
            loop {
                let frame = wire
                    .exchange(json!({"plugin":"test.device"}))
                    .await
                    .unwrap();
                if frame["request"].is_string() {
                    break frame;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(cmd["op"], "status");
        wire.exchange(json!({"plugin":"test.device","reply":{"request":cmd["request"],"ok":true,"value":"connected"}})).await.unwrap();
        assert!(
            String::from_utf8(child.wait_with_output().unwrap().stdout)
                .unwrap()
                .contains("connected")
        );
        assert!(cli("disconnect").output().unwrap().status.success());
        assert!(server.wait().unwrap().success());
        assert!(Wire::connect(code).await.is_err());
    }
}
