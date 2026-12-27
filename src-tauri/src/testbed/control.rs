//! Loopback control plane for the hidden minimal testbed.
//!
//! Authentication uses a one-time token file in the private per-run
//! directory. The token is sent in the `Authorization: Bearer` header (never
//! in a URL), consumed by the first successful handshake and deleted before
//! the session starts. A fresh token is issued after the session closes so the
//! driver can reconnect while the host stays alive. Origin/Host checks and
//! frame limits are defence in depth, not a replacement for authentication.

use super::{
    CONTRACT, TOKEN_FILE,
    paths::ProfilePaths,
    profile::{self, EXIT_INIT, EXIT_INTERNAL, TestbedError},
};
use axum::{
    Json, Router,
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio_util::sync::CancellationToken;

const MAX_FRAME: usize = 64 * 1024;
const MAX_FAILED_AUTH: u32 = 5;
const CACHE_MAX_BYTES: u64 = 512 * 1024 * 1024;
const HOST_API_VERSION: u64 = 2;

pub(crate) struct ControlHandle {
    ready_json: String,
    ready_file: Option<PathBuf>,
    token_file: PathBuf,
    cancel: CancellationToken,
    ready_written: AtomicBool,
}

impl ControlHandle {
    pub(crate) fn mark_ready(&self) -> Result<(), TestbedError> {
        if self.ready_written.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        if let Some(path) = &self.ready_file {
            write_ready_file(path, &self.ready_json)?;
        }
        let mut stdout = std::io::stdout().lock();
        writeln!(stdout, "{}", self.ready_json)
            .and_then(|()| stdout.flush())
            .map_err(|_| {
                TestbedError::new(EXIT_INTERNAL, "unable to write testbed ready record")
            })?;
        Ok(())
    }

    pub(crate) fn cancellation(&self) -> CancellationToken {
        self.cancel.clone()
    }

    pub(crate) fn stop(&self) {
        self.cancel.cancel();
        let _ = fs::remove_file(&self.token_file);
    }
}

struct Auth {
    token: Option<String>,
    active: bool,
    failed: u32,
    shutting_down: bool,
}

struct Inner {
    auth: Mutex<Auth>,
    token_file: PathBuf,
    hello: Value,
    shutdown_tx: tokio::sync::mpsc::UnboundedSender<i32>,
    cancel: CancellationToken,
}

pub(crate) fn start(
    app: &tauri::AppHandle,
    paths: &ProfilePaths,
    ready_file: Option<PathBuf>,
) -> Result<ControlHandle, TestbedError> {
    let token = profile::random_hex(16)?;
    let instance_id = profile::random_hex(16)?;
    let token_file = paths.run.join(TOKEN_FILE);
    clear_stale_token(&token_file)?;
    write_private_token(&token_file, &token)?;

    let std_listener = match std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)) {
        Ok(listener) if listener.set_nonblocking(true).is_ok() => listener,
        _ => {
            let _ = fs::remove_file(&token_file);
            return Err(TestbedError::new(
                EXIT_INIT,
                "unable to bind testbed control plane",
            ));
        }
    };
    let Ok(address) = std_listener.local_addr() else {
        let _ = fs::remove_file(&token_file);
        return Err(TestbedError::new(
            EXIT_INIT,
            "unable to read testbed control address",
        ));
    };
    let port = address.port();
    let host_version = app.package_info().version.to_string();
    let capabilities = json!({
        "executablePlugins": false,
        "blob": false,
        "mcp": false,
        "eval": false,
        "audit": false,
        "frontendCdp": false
    });
    let frontend = json!({"kind": "none", "capabilities": []});
    let environment = json!({
        "offline": true,
        "capabilities": [],
        "cacheDir": paths.cache,
        "cacheMaxBytes": CACHE_MAX_BYTES
    });
    let hello = json!({
        "type": "hello",
        "contract": CONTRACT,
        "hostVersion": host_version,
        "capabilities": capabilities,
        "frontend": frontend,
        "environment": environment
    });
    let ready = json!({
        "contract": CONTRACT,
        "instanceId": instance_id,
        "pid": std::process::id(),
        "port": port,
        "url": format!("http://127.0.0.1:{port}"),
        "ws": format!("ws://127.0.0.1:{port}/session"),
        "tokenFile": token_file,
        "identifier": app.config().identifier,
        "dataDir": paths.root,
        "hostVersion": host_version,
        "hostApiVersion": HOST_API_VERSION,
        "platform": std::env::consts::OS,
        "frontend": frontend,
        "capabilities": capabilities,
        "environment": environment
    })
    .to_string();

    let cancel = CancellationToken::new();
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::mpsc::unbounded_channel::<i32>();
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(code) = shutdown_rx.recv().await {
            crate::testbed::request_exit(code);
            app_handle.exit(code);
        }
    });

    let state = Arc::new(Inner {
        auth: Mutex::new(Auth {
            token: Some(token),
            active: false,
            failed: 0,
            shutting_down: false,
        }),
        token_file: token_file.clone(),
        hello,
        shutdown_tx,
        cancel: cancel.clone(),
    });
    let router = Router::new()
        .route("/health", get(health))
        .route("/session", get(session))
        .layer(middleware::from_fn(guard))
        .with_state(state);
    let server_cancel = cancel.clone();
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(std_listener) {
            Ok(listener) => listener,
            Err(_) => {
                eprintln!("BiliMusic testbed: control plane listener failed");
                return;
            }
        };
        if axum::serve(listener, router)
            .with_graceful_shutdown(async move { server_cancel.cancelled().await })
            .await
            .is_err()
        {
            eprintln!("BiliMusic testbed: control plane stopped with an error");
        }
    });

    Ok(ControlHandle {
        ready_json: ready,
        ready_file,
        token_file,
        cancel,
        ready_written: AtomicBool::new(false),
    })
}

fn clear_stale_token(path: &Path) -> Result<(), TestbedError> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(TestbedError::new(
            EXIT_INIT,
            "unable to inspect testbed control token path",
        )),
        Ok(metadata) if metadata.file_type().is_file() => fs::remove_file(path).map_err(|_| {
            TestbedError::new(EXIT_INIT, "unable to clear stale testbed control token")
        }),
        Ok(_) => Err(TestbedError::new(
            EXIT_INIT,
            "testbed control token path is not a regular file",
        )),
    }
}

fn write_ready_file(path: &Path, ready: &str) -> Result<(), TestbedError> {
    let Some(name) = path.file_name() else {
        return Err(TestbedError::new(
            EXIT_INTERNAL,
            "invalid testbed ready file path",
        ));
    };
    let temp = path.with_file_name(format!(
        "{}.{}.tmp",
        name.to_string_lossy(),
        std::process::id()
    ));
    let _ = fs::remove_file(&temp);
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|_| TestbedError::new(EXIT_INTERNAL, "unable to write testbed ready file"))?;
        file.write_all(format!("{ready}\n").as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|_| TestbedError::new(EXIT_INTERNAL, "unable to write testbed ready file"))?;
        drop(file);
        fs::rename(&temp, path)
            .map_err(|_| TestbedError::new(EXIT_INTERNAL, "unable to publish testbed ready file"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn write_private_token(path: &Path, token: &str) -> Result<(), TestbedError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|_| TestbedError::new(EXIT_INIT, "unable to write testbed control token"))?;
    #[cfg(target_os = "windows")]
    if profile::set_windows_private_acl(path).is_err() {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(TestbedError::new(
            EXIT_INIT,
            "unable to restrict testbed control token",
        ));
    }
    if file
        .write_all(token.as_bytes())
        .and_then(|()| file.sync_all())
        .is_err()
    {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(TestbedError::new(
            EXIT_INIT,
            "unable to write testbed control token",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if fs::set_permissions(path, fs::Permissions::from_mode(0o600)).is_err() {
            let _ = fs::remove_file(path);
            return Err(TestbedError::new(
                EXIT_INIT,
                "unable to restrict testbed control token",
            ));
        }
    }
    Ok(())
}

async fn guard(request: axum::extract::Request, next: Next) -> Response {
    let headers = request.headers();
    for name in [
        "origin",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-dest",
    ] {
        if headers.contains_key(name) {
            return error_response(
                StatusCode::FORBIDDEN,
                "forbidden_origin",
                "browser-originated requests are not allowed",
            );
        }
    }
    if !host_allowed(headers) {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden_request",
            "host is not allowed",
        );
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn host_allowed(headers: &HeaderMap) -> bool {
    let Some(value) = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let host = if let Some(rest) = value.strip_prefix('[') {
        match rest.split_once(']') {
            Some((address, tail))
                if tail.is_empty() || tail.strip_prefix(':').is_some_and(is_port) =>
            {
                format!("[{address}]")
            }
            _ => return false,
        }
    } else if let Some((name, port)) = value.rsplit_once(':') {
        if !is_port(port) {
            return false;
        }
        name.to_owned()
    } else {
        value.to_owned()
    };
    matches!(
        host.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "[::1]" | "localhost"
    )
}

fn is_port(port: &str) -> bool {
    !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit())
}

fn error_response(status: StatusCode, code: &str, message: &str) -> Response {
    let body = json!({"v": 1, "error": {"code": code, "message": message}});
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn health() -> Json<Value> {
    Json(json!({"ok": true, "contract": CONTRACT}))
}

async fn session(
    State(state): State<Arc<Inner>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let Some(token) = bearer_token(&headers) else {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "auth_required",
            "bearer token is required",
        );
    };
    let token = token.to_owned();
    {
        let mut auth = lock_auth(&state);
        if auth.active {
            return error_response(
                StatusCode::CONFLICT,
                "busy",
                "a control session is already active",
            );
        }
        if auth.failed >= MAX_FAILED_AUTH {
            return error_response(
                StatusCode::TOO_MANY_REQUESTS,
                "invalid_token",
                "too many invalid authentication attempts",
            );
        }
        if !auth
            .token
            .as_deref()
            .is_some_and(|expected| constant_time_eq(expected, &token))
        {
            auth.failed = auth.failed.saturating_add(1);
            return error_response(
                StatusCode::FORBIDDEN,
                "invalid_token",
                "invalid control token",
            );
        }
    }
    ws.max_message_size(MAX_FRAME)
        .max_frame_size(MAX_FRAME)
        .on_upgrade(move |socket| async move { run_session(socket, state, token).await })
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let token = headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")?
        .trim();
    (!token.is_empty()).then_some(token)
}

fn lock_auth(state: &Inner) -> std::sync::MutexGuard<'_, Auth> {
    state
        .auth
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut difference = a.len() ^ b.len();
    for index in 0..a.len().max(b.len()) {
        difference |=
            usize::from(a.get(index).copied().unwrap_or(0) ^ b.get(index).copied().unwrap_or(0));
    }
    difference == 0
}

async fn send_error(socket: &mut WebSocket, id: Value, code: &str, message: &str) {
    let body = json!({"v": 1, "id": id, "error": {"code": code, "message": message}});
    let _ = socket.send(Message::Text(body.to_string().into())).await;
}

async fn run_session(mut socket: WebSocket, state: Arc<Inner>, presented: String) {
    enum Admission {
        Busy,
        Invalid,
        Accepted,
    }
    let admission = {
        let mut auth = lock_auth(&state);
        if auth.active {
            Admission::Busy
        } else if !auth
            .token
            .as_deref()
            .is_some_and(|expected| constant_time_eq(expected, &presented))
        {
            auth.failed = auth.failed.saturating_add(1);
            Admission::Invalid
        } else {
            auth.token = None;
            auth.active = true;
            auth.failed = 0;
            auth.shutting_down = false;
            Admission::Accepted
        }
    };
    match admission {
        Admission::Busy => {
            send_error(
                &mut socket,
                Value::Null,
                "busy",
                "a control session is already active",
            )
            .await;
            let _ = socket.send(Message::Close(None)).await;
            return;
        }
        Admission::Invalid => {
            send_error(
                &mut socket,
                Value::Null,
                "invalid_token",
                "invalid control token",
            )
            .await;
            let _ = socket.send(Message::Close(None)).await;
            return;
        }
        Admission::Accepted => {}
    }
    if let Err(error) = fs::remove_file(&state.token_file)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        finish_session(&state);
        send_error(
            &mut socket,
            Value::Null,
            "internal_error",
            "unable to consume control token",
        )
        .await;
        let _ = socket.send(Message::Close(None)).await;
        return;
    }
    let Ok(session_id) = profile::random_hex(16) else {
        finish_session(&state);
        send_error(
            &mut socket,
            Value::Null,
            "internal_error",
            "unable to allocate control session",
        )
        .await;
        let _ = socket.send(Message::Close(None)).await;
        return;
    };
    let mut hello = state.hello.clone();
    hello["sessionId"] = Value::String(session_id);
    if socket
        .send(Message::Text(hello.to_string().into()))
        .await
        .is_err()
    {
        finish_session(&state);
        return;
    }

    let mut shutdown_code = None;
    loop {
        tokio::select! {
            () = state.cancel.cancelled() => {
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => match handle_request(text.as_str()) {
                        Outcome { reply, shutdown: Some(code) } => {
                            let _ = socket.send(Message::Text(reply.into())).await;
                            shutdown_code = Some(code);
                            break;
                        }
                        Outcome { reply, shutdown: None } => {
                            if socket.send(Message::Text(reply.into())).await.is_err() {
                                break;
                            }
                        }
                    },
                    Some(Ok(Message::Binary(_))) => {
                        send_error(&mut socket, Value::Null, "invalid_request", "binary frames are not accepted").await;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
    let _ = socket.send(Message::Close(None)).await;
    if let Some(code) = shutdown_code {
        {
            let mut auth = lock_auth(&state);
            auth.active = false;
            auth.token = None;
            auth.shutting_down = true;
        }
        let _ = state.shutdown_tx.send(code);
    } else {
        finish_session(&state);
    }
}

fn finish_session(state: &Inner) {
    let mut auth = lock_auth(state);
    auth.active = false;
    auth.token = None;
    if auth.shutting_down || state.cancel.is_cancelled() {
        return;
    }
    let Ok(token) = profile::random_hex(16) else {
        eprintln!("BiliMusic testbed: unable to issue a new control token");
        return;
    };
    if write_private_token(&state.token_file, &token).is_ok() {
        if state.cancel.is_cancelled() {
            let _ = fs::remove_file(&state.token_file);
        } else {
            auth.token = Some(token);
        }
    } else {
        eprintln!("BiliMusic testbed: unable to issue a new control token");
    }
}

struct Outcome {
    reply: String,
    shutdown: Option<i32>,
}

fn reply_error(id: Value, code: &str, message: &str) -> Outcome {
    Outcome {
        reply: json!({"v": 1, "id": id, "error": {"code": code, "message": message}}).to_string(),
        shutdown: None,
    }
}

fn handle_request(text: &str) -> Outcome {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return reply_error(Value::Null, "invalid_request", "request must be valid JSON");
    };
    let id = value.get("id").cloned().unwrap_or(Value::Null);
    if value.get("v").and_then(Value::as_u64) != Some(1) {
        return reply_error(
            id,
            "contract_mismatch",
            "unsupported control protocol version",
        );
    }
    let Some(method) = value.get("method").and_then(Value::as_str) else {
        return reply_error(id, "invalid_request", "method is required");
    };
    match method {
        "shutdown" => {
            let code = value
                .pointer("/params/code")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            if !(0..=125).contains(&code) {
                return reply_error(
                    id,
                    "invalid_request",
                    "shutdown code must be between 0 and 125",
                );
            }
            Outcome {
                reply: json!({"v": 1, "id": id, "result": {"ok": true}}).to_string(),
                shutdown: Some(code as i32),
            }
        }
        _ => reply_error(
            id,
            "unsupported_capability",
            "control method is not available in this testbed build",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.insert(
                axum::http::HeaderName::from_bytes(name.as_bytes()).expect("name"),
                HeaderValue::from_str(value).expect("value"),
            );
        }
        headers
    }

    #[test]
    fn accepts_only_allowed_hosts_and_ports() {
        for value in [
            "127.0.0.1",
            "127.0.0.1:43123",
            "localhost:1",
            "LOCALHOST",
            "[::1]:9",
            "[::1]",
        ] {
            assert!(host_allowed(&headers(&[("host", value)])), "{value}");
        }
        for value in [
            "",
            "example.com",
            "localhost.evil",
            "[::1]x",
            "127.0.0.1:",
            "[::1]:x",
            "127.0.0.1:1:2",
        ] {
            assert!(!host_allowed(&headers(&[("host", value)])), "{value}");
        }
        assert!(!host_allowed(&HeaderMap::new()));
    }

    #[test]
    fn token_compare_requires_exact_bytes() {
        assert!(constant_time_eq("abc123", "abc123"));
        assert!(!constant_time_eq("abc123", "abc124"));
        assert!(!constant_time_eq("abc", "abcd"));
        assert!(!constant_time_eq("", "a"));
    }

    #[test]
    fn clears_only_stale_regular_tokens_and_publishes_ready_file() {
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-testbed-control-{}",
            profile::random_hex(8).expect("hex")
        ));
        fs::create_dir(&dir).expect("temp dir");
        let token = dir.join("control.token");
        clear_stale_token(&token).expect("missing token");
        fs::write(&token, "stale").expect("stale token");
        clear_stale_token(&token).expect("clear stale token");
        assert!(!token.exists());
        fs::create_dir(&token).expect("unexpected directory");
        assert!(clear_stale_token(&token).is_err());
        fs::remove_dir(&token).expect("remove directory");

        let ready = dir.join("ready.json");
        write_ready_file(&ready, r#"{"contract":"bilimusic.plugin-testbed/1"}"#).expect("ready");
        assert_eq!(
            fs::read_to_string(&ready).expect("read ready"),
            "{\"contract\":\"bilimusic.plugin-testbed/1\"}\n"
        );
        assert_eq!(fs::read_dir(&dir).expect("entries").count(), 1);
        fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn request_envelope_accepts_only_shutdown_in_dev02a1() {
        assert_eq!(
            handle_request(r#"{"v":1,"id":"s1","method":"shutdown","params":{"code":0}}"#).shutdown,
            Some(0)
        );
        let reply: Value = serde_json::from_str(
            &handle_request(r#"{"v":1,"id":"s1","method":"install","params":{}}"#).reply,
        )
        .expect("json");
        assert_eq!(reply["error"]["code"], "unsupported_capability");
        let reply: Value =
            serde_json::from_str(&handle_request(r#"{"v":2,"id":"s1","method":"shutdown"}"#).reply)
                .expect("json");
        assert_eq!(reply["error"]["code"], "contract_mismatch");
        let reply: Value = serde_json::from_str(
            &handle_request(r#"{"v":1,"id":"s1","method":"shutdown","params":{"code":126}}"#).reply,
        )
        .expect("json");
        assert_eq!(reply["error"]["code"], "invalid_request");
    }
}
