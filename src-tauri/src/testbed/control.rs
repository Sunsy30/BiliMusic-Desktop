//! Loopback control plane for the hidden minimal testbed.
//!
//! Authentication uses a one-time token file in the private per-run
//! directory. The token is sent in the `Authorization: Bearer` header (never
//! in a URL), consumed by the first successful handshake and deleted before
//! the session starts. A fresh token is issued after the session closes so the
//! driver can reconnect while the host stays alive. Origin/Host checks and
//! frame limits are defence in depth, not a replacement for authentication.
//!
//! This slice adds the v1 request envelope (`shutdown`) and the startup ready
//! record on top of the authenticated `/session` WebSocket handshake,
//! single-session admission and token rotation.

#[cfg(target_os = "windows")]
use super::resolve::{PackageResolver, RESOLVE_TIMEOUT};
use super::{
    CONTRACT,
    contract::{
        CONTROL_TOKEN_FILE, CONTROL_VERSION, EXIT_INIT, EXIT_INTERNAL, EnvironmentDescriptor,
        HOST_API_VERSION, HelloRecord, ReadyRecord, error_envelope, result_envelope,
    },
    host::TestbedHost,
    paths::ProfilePaths,
    platform::{Platform, ProfileStore},
    records::{AtomicWriteError, TestbedError, consume_file, random_hex, write_atomic},
};
use crate::plugin_runtime::protocol::FRAME_LIMIT;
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
use semver::Version;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio_util::sync::CancellationToken;

const MAX_FAILED_AUTH: u32 = 5;
const CACHE_MAX_BYTES: u64 = 512 * 1024 * 1024;

pub(crate) struct ControlHandle {
    state: Arc<Inner>,
    ready_json: String,
    ready_file: Option<PathBuf>,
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
        self.state.cancel.clone()
    }

    pub(crate) fn stop(self) {
        stop_plane(&self.state);
    }
}

struct Auth {
    token: Option<String>,
    active: bool,
    failed: u32,
    stopped: bool,
    shutting_down: bool,
}

struct Inner {
    auth: Mutex<Auth>,
    token_file: PathBuf,
    store: Arc<dyn ProfileStore>,
    hello: Value,
    host: Option<TestbedHost>,
    cancel: CancellationToken,
    on_fatal: Box<dyn Fn() + Send + Sync>,
    on_shutdown: Box<dyn Fn(i32) + Send + Sync>,
}

pub(crate) struct ControlHost {
    pub(crate) ready_file: Option<PathBuf>,
    pub(crate) host: Option<TestbedHost>,
    pub(crate) store: Arc<dyn ProfileStore>,
    pub(crate) platform: Arc<dyn Platform>,
}

pub(crate) fn start(
    paths: &ProfilePaths,
    host_version: &str,
    identifier: &str,
    control_host: ControlHost,
    on_fatal: impl Fn() + Send + Sync + 'static,
    on_shutdown: impl Fn(i32) + Send + Sync + 'static,
) -> Result<ControlHandle, TestbedError> {
    start_with_registration(
        paths,
        tokio::net::TcpListener::from_std,
        host_version,
        identifier,
        control_host,
        on_fatal,
        on_shutdown,
    )
}

fn start_with_registration(
    paths: &ProfilePaths,
    register: impl FnOnce(std::net::TcpListener) -> std::io::Result<tokio::net::TcpListener>,
    host_version: &str,
    identifier: &str,
    control_host: ControlHost,
    on_fatal: impl Fn() + Send + Sync + 'static,
    on_shutdown: impl Fn(i32) + Send + Sync + 'static,
) -> Result<ControlHandle, TestbedError> {
    let ControlHost {
        ready_file,
        host,
        store,
        platform,
    } = control_host;
    // Do not publish a credential or spawn a task until registration has succeeded.
    let listener = {
        let runtime = tauri::async_runtime::handle();
        let _guard = runtime.inner().enter();
        std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .and_then(|socket| {
                socket.set_nonblocking(true)?;
                register(socket)
            })
            .map_err(|_| {
                TestbedError::new(EXIT_INIT, "unable to initialize testbed control listener")
            })?
    };
    let address = listener
        .local_addr()
        .map_err(|_| TestbedError::new(EXIT_INIT, "unable to read testbed control address"))?;
    let port = address.port();
    // Profile preparation removed stale credentials under lock. Never replace
    // another entry that appeared after that preflight.
    let token_file = paths.run.join(CONTROL_TOKEN_FILE);
    let instance_id = random_hex(16)?;
    let token = random_hex(16)?;
    write_private_token(store.as_ref(), &token_file, &token)?;
    let frontend = platform.descriptor();
    let capabilities = platform.capabilities();
    let environment = EnvironmentDescriptor {
        offline: true,
        capabilities: Vec::new(),
        cache_dir: paths.cache.to_string_lossy().into_owned(),
        cache_max_bytes: CACHE_MAX_BYTES,
    };
    let ready_record = ReadyRecord {
        contract: CONTRACT.to_owned(),
        instance_id,
        pid: std::process::id(),
        port,
        url: format!("http://127.0.0.1:{port}"),
        ws: format!("ws://127.0.0.1:{port}/session"),
        token_file: token_file.to_string_lossy().into_owned(),
        identifier: identifier.to_owned(),
        data_dir: paths.root.to_string_lossy().into_owned(),
        host_version: host_version.to_owned(),
        host_api_version: HOST_API_VERSION,
        platform: std::env::consts::OS.to_owned(),
        frontend: frontend.clone(),
        capabilities: capabilities.clone(),
        environment: environment.clone(),
        launch_id: None,
    };
    ready_record
        .validate()
        .map_err(|message| TestbedError::new(EXIT_INTERNAL, message))?;
    let hello_record = HelloRecord {
        kind: "hello".to_owned(),
        contract: CONTRACT.to_owned(),
        host_version: host_version.to_owned(),
        platform: None,
        session_id: None,
        capabilities: capabilities.clone(),
        frontend,
        environment,
    };
    hello_record
        .validate()
        .map_err(|message| TestbedError::new(EXIT_INTERNAL, message))?;
    let hello = serde_json::to_value(&hello_record)
        .map_err(|_| TestbedError::new(EXIT_INTERNAL, "unable to encode testbed hello"))?;
    let ready = serde_json::to_string(&ready_record)
        .map_err(|_| TestbedError::new(EXIT_INTERNAL, "unable to encode testbed ready"))?;
    let cancel = CancellationToken::new();
    let state = Arc::new(Inner {
        auth: Mutex::new(Auth {
            token: Some(token),
            active: false,
            failed: 0,
            stopped: false,
            shutting_down: false,
        }),
        token_file,
        store,
        hello,
        host,
        cancel: cancel.clone(),
        on_fatal: Box::new(on_fatal),
        on_shutdown: Box::new(on_shutdown),
    });
    let router = Router::new()
        .route("/health", get(health))
        .route("/session", get(session))
        .layer(middleware::from_fn(guard))
        .with_state(state.clone());
    let server_cancel = cancel.clone();
    tauri::async_runtime::spawn(async move {
        if axum::serve(listener, router)
            .with_graceful_shutdown(async move { server_cancel.cancelled().await })
            .await
            .is_err()
        {
            eprintln!("BiliMusic testbed: control plane stopped with an error");
        }
    });
    Ok(ControlHandle {
        state,
        ready_json: ready,
        ready_file,
        ready_written: AtomicBool::new(false),
    })
}

fn write_ready_file(path: &Path, ready: &str) -> Result<(), TestbedError> {
    let invalid = || TestbedError::new(EXIT_INTERNAL, "invalid testbed ready file path");
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(invalid)?;
    // Windows also resolves case variants and trailing dots/spaces to the credential.
    if name
        .split(':')
        .next()
        .unwrap_or_default()
        .trim_end_matches(['.', ' '])
        .eq_ignore_ascii_case(CONTROL_TOKEN_FILE)
    {
        return Err(invalid());
    }
    if path.parent().is_none() {
        return Err(invalid());
    }
    let mut line = String::with_capacity(ready.len() + 1);
    line.push_str(ready);
    line.push('\n');
    write_atomic(path, line.as_bytes()).map_err(|error| match error {
        AtomicWriteError::Write => {
            TestbedError::new(EXIT_INTERNAL, "unable to write testbed ready file")
        }
        AtomicWriteError::Publish => {
            TestbedError::new(EXIT_INTERNAL, "unable to publish testbed ready file")
        }
    })
}

fn write_private_token(
    store: &dyn ProfileStore,
    path: &Path,
    token: &str,
) -> Result<(), TestbedError> {
    let mut file = store
        .create_private_file(path)
        .map_err(|_| TestbedError::new(EXIT_INIT, "unable to write testbed control token"))?;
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
    drop(file);
    if store.assert_private_file(path).is_err() {
        let _ = fs::remove_file(path);
        return Err(TestbedError::new(
            EXIT_INIT,
            "unable to restrict testbed control token",
        ));
    }
    Ok(())
}

async fn guard(request: axum::extract::Request, next: Next) -> Response {
    if let Some(response) = guard_rejection(request.headers()) {
        return response;
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn guard_rejection(headers: &HeaderMap) -> Option<Response> {
    for name in [
        "origin",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-dest",
    ] {
        if headers.contains_key(name) {
            return Some(error_response(
                StatusCode::FORBIDDEN,
                "forbidden_origin",
                "browser-originated requests are not allowed",
            ));
        }
    }
    if !host_allowed(headers) {
        return Some(error_response(
            StatusCode::FORBIDDEN,
            "forbidden_request",
            "host is not allowed",
        ));
    }
    None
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
    let body = json!({"v": CONTROL_VERSION, "error": {"code": code, "message": message}});
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn health(State(state): State<Arc<Inner>>) -> Response {
    let auth = lock_auth(&state);
    if auth.stopped || auth.shutting_down {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"ok": false, "contract": CONTRACT})),
        )
            .into_response();
    }
    Json(json!({"ok": true, "contract": CONTRACT})).into_response()
}

fn authorize_session(state: &Inner, headers: &HeaderMap) -> Result<String, Box<Response>> {
    let Some(token) = bearer_token(headers) else {
        return Err(Box::new(error_response(
            StatusCode::UNAUTHORIZED,
            "auth_required",
            "bearer token is required",
        )));
    };
    let token = token.to_owned();
    let mut auth = lock_auth(state);
    if auth.stopped || auth.shutting_down {
        return Err(Box::new(error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "stopped",
            "control plane is stopped",
        )));
    }
    if auth.active {
        return Err(Box::new(error_response(
            StatusCode::CONFLICT,
            "busy",
            "a control session is already active",
        )));
    }
    if auth.failed >= MAX_FAILED_AUTH {
        return Err(Box::new(error_response(
            StatusCode::TOO_MANY_REQUESTS,
            "invalid_token",
            "too many invalid authentication attempts",
        )));
    }
    if !auth
        .token
        .as_deref()
        .is_some_and(|expected| constant_time_eq(expected, &token))
    {
        auth.failed = auth.failed.saturating_add(1);
        return Err(Box::new(error_response(
            StatusCode::FORBIDDEN,
            "invalid_token",
            "invalid control token",
        )));
    }
    Ok(token)
}

async fn session(
    State(state): State<Arc<Inner>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let token = match authorize_session(&state, &headers) {
        Ok(token) => token,
        Err(response) => return *response,
    };
    // One eval result is delivered as a single WebSocket message bounded by
    // the shared runtime frame limit (`FRAME_LIMIT`, 8 MiB) so the control
    // plane never accepts more than the runtime channel can transfer. Larger
    // results require extending the transport protocol (chunking, streaming,
    // or batched handle reads), not raising this single-frame cap.
    ws.max_message_size(FRAME_LIMIT)
        .max_frame_size(FRAME_LIMIT)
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

fn bounded_hello(hello: Value) -> Option<String> {
    let text = hello.to_string();
    (text.len() <= FRAME_LIMIT).then_some(text)
}

async fn send_error(socket: &mut WebSocket, id: Value, code: &str, message: &str) {
    let _ = socket
        .send(Message::Text(error_envelope(id, code, message).into()))
        .await;
}

fn stop_plane(state: &Inner) {
    let mut auth = lock_auth(state);
    auth.stopped = true;
    auth.active = false;
    auth.token = None;
    state.cancel.cancel();
    let _ = consume_file(&state.token_file);
}

#[derive(Debug, PartialEq, Eq)]
enum Admission {
    Busy,
    Invalid,
    TooMany,
    Stopped,
    TokenError,
    Accepted,
}

fn admit(state: &Inner, presented: &str) -> Admission {
    let mut auth = lock_auth(state);
    if auth.stopped || auth.shutting_down || state.cancel.is_cancelled() {
        return Admission::Stopped;
    }
    if auth.active {
        return Admission::Busy;
    }
    if auth.failed >= MAX_FAILED_AUTH {
        return Admission::TooMany;
    }
    if !auth
        .token
        .as_deref()
        .is_some_and(|expected| constant_time_eq(expected, presented))
    {
        auth.failed = auth.failed.saturating_add(1);
        return Admission::Invalid;
    }
    // Remove and consume the credential under the same lock as stop and
    // rotation so a delayed handshake cannot touch a newer instance's token.
    if consume_file(&state.token_file).is_err() {
        return Admission::TokenError;
    }
    auth.token = None;
    auth.active = true;
    auth.failed = 0;
    Admission::Accepted
}

fn admission_error(admission: Admission) -> Option<(&'static str, &'static str)> {
    match admission {
        Admission::Accepted | Admission::Stopped => None,
        Admission::Busy => Some(("busy", "a control session is already active")),
        Admission::TooMany => Some(("invalid_token", "too many invalid authentication attempts")),
        Admission::Invalid => Some(("invalid_token", "invalid control token")),
        Admission::TokenError => Some(("internal_error", "unable to consume control token")),
    }
}

async fn run_session(mut socket: WebSocket, state: Arc<Inner>, presented: String) {
    let denied = match admit(&state, &presented) {
        Admission::Accepted => None,
        Admission::Stopped => {
            let _ = socket.send(Message::Close(None)).await;
            return;
        }
        admission => admission_error(admission),
    };
    if let Some((code, message)) = denied {
        send_error(&mut socket, Value::Null, code, message).await;
        let _ = socket.send(Message::Close(None)).await;
        return;
    }
    let Ok(session_id) = random_hex(16) else {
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
    let Some(hello) = bounded_hello(hello) else {
        finish_session(&state);
        let _ = socket.send(Message::Close(None)).await;
        return;
    };
    let sent = tokio::select! {
        biased;
        () = state.cancel.cancelled() => false,
        result = socket.send(Message::Text(hello.into())) => result.is_ok(),
    };
    if !sent {
        finish_session(&state);
        let _ = socket.send(Message::Close(None)).await;
        return;
    }

    let host = state.host.clone();
    let mut shutdown_code = None;
    #[cfg(target_os = "windows")]
    let mut resolve_next = 0u64;
    loop {
        tokio::select! {
            () = state.cancel.cancelled() => {
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let outcome = {
                            #[cfg(target_os = "windows")]
                            {
                                let mut resolver = PackageResolver::socket(
                                    &mut socket,
                                    &mut resolve_next,
                                    RESOLVE_TIMEOUT,
                                    std::env::consts::OS,
                                );
                                handle_request(text.as_str(), host.as_ref(), Some(&mut resolver))
                                    .await
                            }
                            #[cfg(not(target_os = "windows"))]
                            {
                                handle_request(text.as_str(), host.as_ref(), None).await
                            }
                        };
                        let (reply, shutdown) = bounded_outcome(outcome);
                        let sent = socket.send(Message::Text(reply.into())).await.is_ok();
                        if let Some(code) = shutdown {
                            shutdown_code = Some(code);
                            break;
                        }
                        if !sent {
                            break;
                        }
                    }
                    Some(Ok(Message::Binary(_))) => {
                        send_error(
                            &mut socket,
                            Value::Null,
                            "invalid_request",
                            "binary frames are not accepted",
                        )
                        .await;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
    let _ = socket.send(Message::Close(None)).await;
    if let Some(code) = shutdown_code {
        request_shutdown(&state, code);
    } else {
        finish_session(&state);
    }
}

fn request_shutdown(state: &Inner, code: i32) {
    let accepted = {
        let mut auth = lock_auth(state);
        if auth.stopped || auth.shutting_down {
            false
        } else {
            auth.active = false;
            auth.token = None;
            auth.shutting_down = true;
            true
        }
    };
    if accepted {
        state.cancel.cancel();
        (state.on_shutdown)(code);
    }
}

struct Outcome {
    id: Value,
    reply: String,
    shutdown: Option<i32>,
}

fn bounded_outcome(outcome: Outcome) -> (String, Option<i32>) {
    let Outcome {
        id,
        reply,
        shutdown,
    } = outcome;
    if reply.len() <= FRAME_LIMIT {
        (reply, shutdown)
    } else {
        (
            error_envelope(
                id,
                "response_too_large",
                "control response exceeds the frame limit",
            ),
            None,
        )
    }
}

fn reply_error(id: Value, code: &str, message: &str) -> Outcome {
    let reply = error_envelope(id.clone(), code, message);
    Outcome {
        id,
        reply,
        shutdown: None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdParams {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReloadParams {
    #[serde(default)]
    id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UninstallParams {
    id: String,
    retain_private: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeParams {
    id: String,
    version: String,
}

fn reply_result(id: Value, result: Value) -> Outcome {
    let reply = result_envelope(id.clone(), result);
    Outcome {
        id,
        reply,
        shutdown: None,
    }
}

fn parse_params<T: serde::de::DeserializeOwned>(
    value: &Value,
    message: &'static str,
) -> Result<T, Outcome> {
    let params = value.get("params").cloned().unwrap_or(Value::Null);
    serde_json::from_value(params).map_err(|_| {
        reply_error(
            value.get("id").cloned().unwrap_or(Value::Null),
            "invalid_request",
            message,
        )
    })
}

#[cfg(target_os = "windows")]
type RequestResolver<'a> = super::resolve::PackageResolver<'a>;
#[cfg(not(target_os = "windows"))]
type RequestResolver<'a> = std::convert::Infallible;

#[cfg_attr(not(target_os = "windows"), allow(unused_variables))]
async fn handle_request(
    text: &str,
    host: Option<&TestbedHost>,
    resolver: Option<&mut RequestResolver<'_>>,
) -> Outcome {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return reply_error(Value::Null, "invalid_request", "request must be valid JSON");
    };
    let id = value.get("id").cloned().unwrap_or(Value::Null);
    if value.get("v").and_then(Value::as_u64) != Some(u64::from(CONTROL_VERSION)) {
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
            let code = match value.pointer("/params/code") {
                None => 0,
                Some(code) => match code.as_i64() {
                    Some(code) if (0..=125).contains(&code) => code,
                    _ => {
                        return reply_error(
                            id,
                            "invalid_request",
                            "shutdown code must be between 0 and 125",
                        );
                    }
                },
            };
            let reply = json!({"v": 1, "id": id, "result": {"ok": true}}).to_string();
            Outcome {
                id,
                reply,
                shutdown: Some(code as i32),
            }
        }
        "state" => {
            let Some(host) = host else {
                return reply_error(id, "internal_error", "testbed registry is unavailable");
            };
            reply_result(id, host.state().await)
        }
        #[cfg(target_os = "windows")]
        "install" => {
            let Some(host) = host else {
                return reply_error(id, "internal_error", "testbed registry is unavailable");
            };
            match super::install::install(&value, host, resolver).await {
                Ok(result) => reply_result(id, result),
                Err(error) => reply_error(id, error.code, &error.message),
            }
        }
        #[cfg(target_os = "windows")]
        "patchInstall" => {
            let Some(host) = host else {
                return reply_error(id, "internal_error", "testbed registry is unavailable");
            };
            match super::install::patch_install(&value, host, resolver).await {
                Ok(result) => reply_result(id, result),
                Err(error) => reply_error(id, error.code, &error.message),
            }
        }
        "reload" => {
            let params = match value.get("params") {
                None => ReloadParams { id: None },
                Some(raw) if raw.is_object() && raw.get("id").is_none_or(Value::is_string) => {
                    match serde_json::from_value(raw.clone()) {
                        Ok(params) => params,
                        Err(_) => {
                            return reply_error(id, "invalid_request", "invalid reload params");
                        }
                    }
                }
                Some(_) => return reply_error(id, "invalid_request", "invalid reload params"),
            };
            let Some(host) = host else {
                return reply_error(id, "internal_error", "testbed registry is unavailable");
            };
            match host.reload(params.id.as_deref()).await {
                Ok(reloaded) => {
                    reply_result(id, json!({"ok": true, "id": reloaded, "active": true}))
                }
                Err(error) => reply_error(id, error.code, &error.message),
            }
        }
        "activate" | "deactivate" => {
            let params: IdParams = match parse_params(&value, "params.id is required") {
                Ok(params) => params,
                Err(reply) => return reply,
            };
            let active = method == "activate";
            let Some(host) = host else {
                return reply_error(id, "internal_error", "testbed registry is unavailable");
            };
            match host.set_active(&params.id, active).await {
                Ok(()) => reply_result(id, json!({"ok": true, "id": params.id, "active": active})),
                Err(error) => reply_error(id, error.code, &error.message),
            }
        }
        "uninstall" => {
            let params: UninstallParams = match parse_params(
                &value,
                "params.id is required and retainPrivate must be a boolean",
            ) {
                Ok(params) => params,
                Err(reply) => return reply,
            };
            let Some(host) = host else {
                return reply_error(id, "internal_error", "testbed registry is unavailable");
            };
            let retain = params.retain_private.unwrap_or(true);
            match host.uninstall(&params.id, retain).await {
                Ok(()) => reply_result(id, json!({"ok": true, "id": params.id})),
                Err(error) => reply_error(id, error.code, &error.message),
            }
        }
        "catalog.expire" => {
            let params = value.get("params").filter(|p| !p.is_null());
            if params.is_some_and(|p| {
                !p.is_object() || p.get("id").is_some() || p.get("version").is_some()
            }) {
                return reply_error(id, "invalid_request", "invalid params for catalog.expire");
            }
            let Some(host) = host else {
                return reply_error(id, "internal_error", "testbed registry is unavailable");
            };
            match host.expire_catalog().await {
                Ok(()) => reply_result(id, json!({"ok": true})),
                Err(error) => reply_error(id, error.code, &error.message),
            }
        }
        "catalog.revoke" => {
            let params: RevokeParams =
                match parse_params(&value, "params.id and params.version are required") {
                    Ok(params) => params,
                    Err(reply) => return reply,
                };
            let version = match Version::parse(&params.version) {
                Ok(version) => version,
                Err(_) => {
                    return reply_error(
                        id,
                        "invalid_request",
                        "params.version must be a semantic version",
                    );
                }
            };
            let Some(host) = host else {
                return reply_error(id, "internal_error", "testbed registry is unavailable");
            };
            match host.revoke_package(&params.id, &version).await {
                Ok(()) => reply_result(
                    id,
                    json!({"ok": true, "id": params.id, "version": version.to_string()}),
                ),
                Err(error) => reply_error(id, error.code, &error.message),
            }
        }
        _ => reply_error(
            id,
            "unsupported_capability",
            "control method is not available in this testbed build",
        ),
    }
}

fn finish_session(state: &Inner) {
    let fatal = {
        let mut auth = lock_auth(state);
        auth.active = false;
        auth.token = None;
        if auth.stopped || auth.shutting_down || state.cancel.is_cancelled() {
            return;
        }
        match random_hex(16) {
            Ok(token)
                if write_private_token(state.store.as_ref(), &state.token_file, &token).is_ok() =>
            {
                auth.token = Some(token);
                false
            }
            _ => {
                eprintln!("BiliMusic testbed: unable to issue a new control token");
                auth.stopped = true;
                true
            }
        }
    };
    if fatal {
        state.cancel.cancel();
        (state.on_fatal)();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::plugins::PluginRegistry;
    use crate::testbed::contract::FrontendDescriptor;
    #[cfg(target_os = "windows")]
    use crate::testbed::profile;
    use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};

    #[cfg(target_os = "windows")]
    fn test_store() -> Arc<dyn ProfileStore> {
        Arc::new(crate::testbed::platform::WindowsPlatform::new())
    }

    #[cfg(not(target_os = "windows"))]
    fn test_store() -> Arc<dyn ProfileStore> {
        Arc::new(crate::testbed::platform::testing::TestingPlatform::new(
            std::env::temp_dir(),
        ))
    }

    #[cfg(target_os = "windows")]
    fn test_platform() -> Arc<dyn Platform> {
        Arc::new(crate::testbed::platform::WindowsPlatform::new())
    }

    #[cfg(not(target_os = "windows"))]
    fn test_platform() -> Arc<dyn Platform> {
        Arc::new(crate::testbed::platform::testing::TestingPlatform::new(
            std::env::temp_dir(),
        ))
    }

    #[cfg(target_os = "windows")]
    fn test_profile(root: &std::path::Path) -> ProfilePaths {
        let context = profile::SecurityContext::for_tests(root.to_owned(), vec![]);
        profile::open_testbed_profile(&root.join("profile"), &context)
            .expect("open profile")
            .paths
    }

    #[cfg(not(target_os = "windows"))]
    fn test_profile(root: &std::path::Path) -> ProfilePaths {
        use crate::testbed::platform::ProfileStore as _;
        use crate::testbed::platform::testing::TestingPlatform;
        let store = TestingPlatform::new(root);
        let paths = ProfilePaths::new(root.join("profile"));
        store
            .ensure_private_dir(&paths.root, Some(root))
            .expect("profile dir");
        for directory in paths.private_directories() {
            store
                .ensure_private_dir(directory, None)
                .expect("profile layout");
        }
        paths
    }

    fn write_token(path: &Path, token: &str) -> Result<(), TestbedError> {
        write_private_token(test_store().as_ref(), path, token)
    }

    fn control_host(ready_file: Option<PathBuf>) -> ControlHost {
        ControlHost {
            ready_file,
            host: None,
            store: test_store(),
            platform: test_platform(),
        }
    }

    fn state_with_token(
        token_file: PathBuf,
        token: Option<&str>,
        fatal: Arc<AtomicBool>,
    ) -> Arc<Inner> {
        state_with_shutdown(token_file, token, fatal, Arc::new(AtomicI32::new(-1)))
    }

    fn state_with_shutdown(
        token_file: PathBuf,
        token: Option<&str>,
        fatal: Arc<AtomicBool>,
        shutdown: Arc<AtomicI32>,
    ) -> Arc<Inner> {
        Arc::new(Inner {
            auth: Mutex::new(Auth {
                token: token.map(str::to_owned),
                active: false,
                failed: 0,
                stopped: false,
                shutting_down: false,
            }),
            token_file,
            store: test_store(),
            hello: Value::Null,
            host: None,
            cancel: CancellationToken::new(),
            on_fatal: Box::new(move || fatal.store(true, Ordering::SeqCst)),
            on_shutdown: Box::new(move |code| shutdown.store(code, Ordering::SeqCst)),
        })
    }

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

    #[cfg(target_os = "windows")]
    #[test]
    fn reopening_rejects_token_directory_before_cleanup_and_rotates_stale_file() {
        let root = tempfile::tempdir().expect("temp dir");
        let context = profile::SecurityContext::for_tests(root.path().to_owned(), vec![]);
        let path = root.path().join("profile");
        let first = profile::open_testbed_profile(&path, &context).expect("open");
        let token = first.paths.run.join(CONTROL_TOKEN_FILE);
        let sibling = first.paths.run.join("old-run");
        fs::write(&sibling, "old").expect("sibling");
        fs::create_dir(&token).expect("unexpected directory");
        let keep = token.join("keep");
        fs::write(&keep, "keep").expect("nested file");
        drop(first);

        let failed = profile::open_testbed_profile(&path, &context);
        assert!(matches!(failed, Err(error) if error.exit_code == EXIT_INIT));
        assert_eq!(fs::read_to_string(&keep).expect("preserved"), "keep");
        assert!(sibling.is_file());

        fs::remove_file(keep).expect("remove nested file");
        fs::remove_dir(&token).expect("remove directory");
        fs::write(&token, "stale").expect("stale credential");
        let next = profile::open_testbed_profile(&path, &context).expect("retry");
        assert!(!sibling.exists() && !token.exists());
        let handle = start(
            &next.paths,
            "test-version",
            "test.identifier",
            control_host(None),
            || {},
            |_| {},
        )
        .expect("start");
        profile::assert_private_file(&token).expect("private credential");
        assert_eq!(fs::metadata(&token).expect("token").len(), 32);
        handle.stop();
        assert!(!token.exists());
    }

    #[test]
    fn stopped_plane_rejects_delayed_handshake_without_touching_new_token() {
        let root = tempfile::tempdir().expect("temp dir");
        let token_file = root.path().join(CONTROL_TOKEN_FILE);
        write_token(&token_file, "old-token").expect("old token");
        let fatal = Arc::new(AtomicBool::new(false));
        let old = state_with_token(token_file.clone(), Some("old-token"), fatal.clone());

        stop_plane(&old);
        write_token(&token_file, "new-token").expect("new token");
        let next = state_with_token(token_file.clone(), Some("new-token"), fatal.clone());
        assert_eq!(admit(&old, "old-token"), Admission::Stopped);
        finish_session(&old);
        assert_eq!(
            fs::read_to_string(&token_file).expect("new token preserved"),
            "new-token"
        );
        assert!(!fatal.load(Ordering::SeqCst));

        assert_eq!(admit(&next, "new-token"), Admission::Accepted);
        assert!(!token_file.exists());
    }

    #[test]
    fn disconnect_rotation_invalidates_old_token_and_accepts_new_token() {
        let root = tempfile::tempdir().expect("temp dir");
        let token_file = root.path().join(CONTROL_TOKEN_FILE);
        write_token(&token_file, "old-token").expect("old token");
        let fatal = Arc::new(AtomicBool::new(false));
        let state = state_with_token(token_file.clone(), Some("old-token"), fatal.clone());

        assert_eq!(admit(&state, "old-token"), Admission::Accepted);
        assert!(!token_file.exists());
        finish_session(&state);
        let rotated = fs::read_to_string(&token_file).expect("rotated token");
        assert_ne!(rotated, "old-token");
        assert_eq!(rotated.len(), 32);
        assert_eq!(admit(&state, "old-token"), Admission::Invalid);
        assert_eq!(admit(&state, &rotated), Admission::Accepted);
        assert!(!token_file.exists());
        assert!(!fatal.load(Ordering::SeqCst));
    }

    #[test]
    fn rotation_write_failure_marks_unhealthy_and_notifies_host() {
        let root = tempfile::tempdir().expect("temp dir");
        let token_file = root.path().join(CONTROL_TOKEN_FILE);
        fs::create_dir(&token_file).expect("blocking directory");
        let fatal = Arc::new(AtomicBool::new(false));
        let state = state_with_token(token_file.clone(), None, fatal.clone());
        lock_auth(&state).active = true;

        finish_session(&state);
        assert!(fatal.load(Ordering::SeqCst));
        let auth = lock_auth(&state);
        assert!(auth.stopped);
        assert!(!auth.active);
        assert!(auth.token.is_none());
        drop(auth);
        assert!(state.cancel.is_cancelled());
        assert!(token_file.is_dir());
    }

    #[test]
    fn registration_failure_returns_init_error_without_publishing_a_token() {
        let root = crate::testbed::private_tempdir();
        let paths = test_profile(root.path());
        let token = paths.run.join(CONTROL_TOKEN_FILE);
        let failed = start_with_registration(
            &paths,
            |_| Err(std::io::Error::other("registration failed")),
            "test-version",
            "test.identifier",
            control_host(None),
            || {},
            |_| {},
        );
        assert!(matches!(failed, Err(error) if error.exit_code == EXIT_INIT));
        assert!(!token.exists());
        let retry = test_profile(root.path());
        start(
            &retry,
            "test-version",
            "test.identifier",
            control_host(None),
            || {},
            |_| {},
        )
        .expect("start after failure")
        .stop();
        assert!(!token.exists());
    }

    #[test]
    fn ready_file_is_published_atomically_without_token_value() {
        let root = crate::testbed::private_tempdir();
        let paths = test_profile(root.path());
        let ready_dir = root.path().join("ready");
        fs::create_dir(&ready_dir).expect("ready dir");
        let ready_file = ready_dir.join("ready.json");
        let handle = start(
            &paths,
            "test-version",
            "test.identifier",
            control_host(Some(ready_file.clone())),
            || {},
            |_| {},
        )
        .expect("start");
        let token_file = paths.run.join(CONTROL_TOKEN_FILE);
        let token = fs::read_to_string(&token_file).expect("token");

        handle.mark_ready().expect("ready");
        handle.mark_ready().expect("idempotent ready");
        let text = fs::read_to_string(&ready_file).expect("ready file");
        assert_eq!(text, format!("{}\n", handle.ready_json));
        assert!(!text.contains(&token));
        let record: Value = serde_json::from_str(&text).expect("ready json");
        let port = record["port"].as_u64().expect("port");
        assert!(port > 0);
        assert_eq!(record["contract"], CONTRACT);
        assert_eq!(
            record["instanceId"].as_str().map(str::len),
            Some(32),
            "instance id"
        );
        assert_eq!(record["pid"].as_u64(), Some(u64::from(std::process::id())));
        assert_eq!(record["url"], format!("http://127.0.0.1:{port}"));
        assert_eq!(record["ws"], format!("ws://127.0.0.1:{port}/session"));
        assert_eq!(record["tokenFile"], token_file.to_string_lossy().as_ref());
        assert_eq!(record["identifier"], "test.identifier");
        assert_eq!(record["dataDir"], paths.root.to_string_lossy().as_ref());
        assert_eq!(record["hostVersion"], "test-version");
        assert_eq!(record["hostApiVersion"], HOST_API_VERSION);
        assert_eq!(record["platform"], std::env::consts::OS);
        let platform = test_platform();
        let expected_frontend = FrontendDescriptor {
            kind: "none".into(),
            url: None,
            transport: None,
            capabilities: Vec::new(),
        };
        assert_eq!(
            record["frontend"],
            serde_json::to_value(&expected_frontend).expect("frontend json")
        );
        assert_eq!(
            record["capabilities"],
            serde_json::to_value(platform.capabilities()).expect("capabilities json")
        );
        assert_eq!(record["frontend"]["kind"], "none");
        assert_eq!(record["capabilities"]["executablePlugins"], true);
        assert_eq!(record["capabilities"]["eval"], false);
        assert_eq!(
            record["capabilities"]["frontendCdp"],
            record["frontend"]["kind"] == "cdp"
        );
        let hello = &handle.state.hello;
        assert_eq!(hello["capabilities"], record["capabilities"]);
        assert_eq!(hello["frontend"], record["frontend"]);
        assert_eq!(record["environment"]["offline"], true);
        assert_eq!(
            record["environment"]["cacheDir"],
            paths.cache.to_string_lossy().as_ref()
        );
        assert_eq!(record["environment"]["cacheMaxBytes"], CACHE_MAX_BYTES);
        assert_eq!(fs::read_dir(&ready_dir).expect("entries").count(), 1);
        handle.stop();
        assert!(!token_file.exists());
    }

    #[test]
    fn ready_failure_preserves_unowned_files_and_credentials() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("ready");
        fs::create_dir(&target).unwrap();
        let other = root
            .path()
            .join(format!("ready.{}.tmp", std::process::id()));
        fs::write(&other, "owned by driver").unwrap();
        assert!(write_ready_file(&target, "{}").is_err());
        assert_eq!(fs::read_to_string(other).unwrap(), "owned by driver");
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 2);
        let token = root.path().join(CONTROL_TOKEN_FILE);
        fs::write(&token, "credential").unwrap();
        for name in [
            CONTROL_TOKEN_FILE,
            "Control.Token",
            "control.token. ",
            "control.token:stream",
        ] {
            assert!(write_ready_file(&root.path().join(name), "{}").is_err());
        }
        assert_eq!(fs::read_to_string(token).unwrap(), "credential");
    }

    #[test]
    fn ready_file_reports_internal_error_when_it_cannot_be_written() {
        let root = tempfile::tempdir().expect("temp dir");
        let ready = root.path().join("ready.json");
        write_ready_file(&ready, r#"{"contract":"x"}"#).expect("write");
        assert_eq!(
            fs::read_to_string(&ready).expect("read"),
            "{\"contract\":\"x\"}\n"
        );
        assert_eq!(fs::read_dir(root.path()).expect("entries").count(), 1);
        let missing = root.path().join("missing").join("ready.json");
        let error = write_ready_file(&missing, "{}").expect_err("missing directory");
        assert_eq!(error.exit_code, EXIT_INTERNAL);
        let error = write_ready_file(Path::new(""), "{}").expect_err("empty path");
        assert_eq!(error.exit_code, EXIT_INTERNAL);
    }

    fn request(text: &str) -> Outcome {
        request_with_host(text, None)
    }

    #[test]
    fn request_envelope_accepts_only_shutdown_in_dev02a1() {
        let reply = request("not json");
        let reply: Value = serde_json::from_str(&reply.reply).expect("json");
        assert_eq!(reply["id"], Value::Null);
        assert_eq!(reply["error"]["code"], "invalid_request");

        let reply: Value =
            serde_json::from_str(&request(r#"{"v":2,"id":"s1","method":"shutdown"}"#).reply)
                .expect("json");
        assert_eq!(reply["id"], "s1");
        assert_eq!(reply["error"]["code"], "contract_mismatch");

        let reply: Value =
            serde_json::from_str(&request(r#"{"v":1,"id":"s1"}"#).reply).expect("json");
        assert_eq!(reply["error"]["code"], "invalid_request");

        let reply: Value = serde_json::from_str(
            &request(r#"{"v":1,"id":"s1","method":"eval","params":{}}"#).reply,
        )
        .expect("json");
        assert_eq!(reply["error"]["code"], "unsupported_capability");

        let outcome = request(r#"{"v":1,"id":"s1","method":"shutdown"}"#);
        let reply: Value = serde_json::from_str(&outcome.reply).expect("json");
        assert_eq!(reply["v"], 1);
        assert_eq!(reply["id"], "s1");
        assert_eq!(reply["result"]["ok"], true);
        assert_eq!(outcome.shutdown, Some(0));

        assert_eq!(
            request(r#"{"v":1,"id":"s1","method":"shutdown","params":{"code":125}}"#).shutdown,
            Some(125)
        );
        for text in [
            r#"{"v":1,"id":"s1","method":"shutdown","params":{"code":126}}"#,
            r#"{"v":1,"id":"s1","method":"shutdown","params":{"code":-1}}"#,
            r#"{"v":1,"id":"s1","method":"shutdown","params":{"code":"0"}}"#,
        ] {
            let outcome = request(text);
            let reply: Value = serde_json::from_str(&outcome.reply).expect("json");
            assert_eq!(reply["error"]["code"], "invalid_request", "{text}");
            assert_eq!(outcome.shutdown, None, "{text}");
        }
    }

    #[test]
    fn shutdown_stops_rotation_and_notifies_host_once() {
        let root = tempfile::tempdir().expect("temp dir");
        let token_file = root.path().join(CONTROL_TOKEN_FILE);
        write_token(&token_file, "old-token").expect("token");
        let fatal = Arc::new(AtomicBool::new(false));
        let shutdown = Arc::new(AtomicI32::new(-1));
        let state = state_with_shutdown(
            token_file.clone(),
            Some("old-token"),
            fatal.clone(),
            shutdown.clone(),
        );
        assert_eq!(admit(&state, "old-token"), Admission::Accepted);
        assert!(!token_file.exists());

        request_shutdown(&state, 7);
        assert_eq!(shutdown.load(Ordering::SeqCst), 7);
        {
            let auth = lock_auth(&state);
            assert!(auth.shutting_down);
            assert!(!auth.stopped);
            assert!(!auth.active);
            assert!(auth.token.is_none());
        }
        assert!(state.cancel.is_cancelled());
        finish_session(&state);
        assert!(!token_file.exists(), "no rotation after shutdown");
        assert_eq!(admit(&state, "old-token"), Admission::Stopped);
        request_shutdown(&state, 9);
        assert_eq!(shutdown.load(Ordering::SeqCst), 7);
        assert!(!fatal.load(Ordering::SeqCst));

        let stopped_shutdown = Arc::new(AtomicI32::new(-1));
        let stopped_state = state_with_shutdown(
            root.path().join("stopped.token"),
            Some("token"),
            fatal,
            stopped_shutdown.clone(),
        );
        stop_plane(&stopped_state);
        request_shutdown(&stopped_state, 5);
        assert_eq!(stopped_shutdown.load(Ordering::SeqCst), -1);
        assert!(!lock_auth(&stopped_state).shutting_down);
    }

    #[test]
    fn websocket_limit_uses_shared_frame_limit() {
        assert_eq!(FRAME_LIMIT, 8 * 1024 * 1024);
    }

    fn local_package(id: &str) -> Vec<u8> {
        use std::io::{Cursor, Write};

        let manifest = json!({
            "format": "bmplugin/1", "id": id, "version": "1.0.0",
            "hostApiVersion": 1, "minAppVersion": "0.4.7",
            "platforms": ["windows"], "permissions": [], "entry": "code/main.js",
        });
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        zip.start_file("manifest.json", options).unwrap();
        zip.write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        zip.start_file("code/main.js", options).unwrap();
        zip.write_all(b"export function activate() {}").unwrap();
        zip.finish().unwrap().into_inner()
    }

    fn request_with_host(text: &str, host: Option<&TestbedHost>) -> Outcome {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime")
            .block_on(handle_request(text, host, None))
    }

    #[test]
    fn control_plane_state_and_lifecycle_map_registry_errors() {
        let root = tempfile::tempdir().expect("temp dir");
        let registry = Arc::new(
            PluginRegistry::new(
                root.path().to_path_buf(),
                Version::new(0, 6, 5),
                "app.bilimusic",
            )
            .with_testbed_overlay(),
        );
        let id = "demo.control";
        registry
            .testbed_add_local_package(&local_package(id), Some(id))
            .unwrap();
        let host = TestbedHost::registry(registry.clone());
        let call = |text: &str| request_with_host(text, Some(&host));
        let json = |text: &str| -> Value { serde_json::from_str(&call(text).reply).expect("json") };

        let state = json(r#"{"v":1,"id":"s","method":"state"}"#);
        assert_eq!(state["result"]["catalog"]["revision"], 1);
        assert_eq!(state["result"]["catalog"]["expired"], false);
        assert_eq!(state["result"]["installed"], json!([]));
        assert_eq!(state["result"]["active"], json!([]));

        for method in ["activate", "deactivate"] {
            let text =
                format!(r#"{{"v":1,"id":"a","method":"{method}","params":{{"id":"{id}"}}}}"#);
            assert_eq!(json(&text)["error"]["code"], "not_installed", "{method}");
        }
        let text = r#"{"v":1,"id":"a","method":"activate","params":{"id":"bad id"}}"#.to_string();
        assert_eq!(json(&text)["error"]["code"], "not_installed");
        let text = format!(r#"{{"v":1,"id":"u","method":"uninstall","params":{{"id":"{id}"}}}}"#);
        assert_eq!(json(&text)["result"]["ok"], true);
        let text = format!(
            r#"{{"v":1,"id":"u","method":"uninstall","params":{{"id":"{id}","retainPrivate":"yes"}}}}"#
        );
        assert_eq!(json(&text)["error"]["code"], "invalid_request");

        for params in [r#"{"id":"demo.control"}"#, r#"{"version":"1.0.0"}"#] {
            let text = format!(r#"{{"v":1,"id":"e","method":"catalog.expire","params":{params}}}"#);
            assert_eq!(json(&text)["error"]["code"], "invalid_request", "{params}");
        }
        let expired = json(r#"{"v":1,"id":"e","method":"catalog.expire","params":{}}"#);
        assert_eq!(expired["result"]["ok"], true);
        let state = json(r#"{"v":1,"id":"s","method":"state"}"#);
        assert_eq!(state["result"]["catalog"]["expired"], true);

        let revoked = json(
            r#"{"v":1,"id":"r","method":"catalog.revoke","params":{"id":"demo.control","version":"1.0.0"}}"#,
        );
        assert_eq!(revoked["result"]["ok"], true);
        assert_eq!(revoked["result"]["version"], "1.0.0");
        let revoked = json(
            r#"{"v":1,"id":"r","method":"catalog.revoke","params":{"id":"demo.control","version":"latest"}}"#,
        );
        assert_eq!(revoked["error"]["code"], "invalid_request");

        let unavailable = request_with_host(r#"{"v":1,"id":"s","method":"state"}"#, None);
        let unavailable: Value = serde_json::from_str(&unavailable.reply).expect("json");
        assert_eq!(unavailable["error"]["code"], "internal_error");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn control_plane_dispatches_patch_install() {
        let root = tempfile::tempdir().expect("temp dir");
        let registry = Arc::new(
            PluginRegistry::new(
                root.path().to_path_buf(),
                Version::new(0, 6, 5),
                "app.bilimusic",
            )
            .with_testbed_overlay(),
        );
        registry
            .testbed_add_local_package(&local_package("demo.patch"), Some("demo.patch"))
            .unwrap();
        let host = TestbedHost::registry(registry);
        let json = |text: &str| -> Value {
            serde_json::from_str(&request_with_host(text, Some(&host)).reply).expect("json")
        };
        let installed = json(
            r#"{"v":1,"id":"i","method":"install","params":{"dependencies":{"demo.patch":"^1.0"}}}"#,
        );
        assert_eq!(installed["result"]["changed"], true);
        let patched = json(
            r#"{"v":1,"id":"p","method":"patchInstall","params":{"override":{},"remove":[]}}"#,
        );
        assert_eq!(patched["result"]["changed"], false);
        assert!(patched["result"].get("plan").is_some());
        assert_eq!(
            patched["result"]["snapshot"]["active"],
            json!(["demo.patch"])
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn control_plane_reload_uses_record_and_reports_context_errors() {
        let root = tempfile::tempdir().expect("temp dir");
        let registry = Arc::new(
            PluginRegistry::new(
                root.path().to_path_buf(),
                Version::new(0, 6, 5),
                "app.bilimusic",
            )
            .with_testbed_overlay(),
        );
        for id in ["demo.reload", "demo.other"] {
            registry
                .testbed_add_local_package(&local_package(id), Some(id))
                .unwrap();
        }
        let host = TestbedHost::registry(registry.clone());
        let json = |text: &str| -> Value {
            serde_json::from_str(&request_with_host(text, Some(&host)).reply).expect("json")
        };
        let no_record = json(r#"{"v":1,"id":"r0","method":"reload"}"#);
        assert_eq!(no_record["error"]["code"], "stale_context");
        let other_installed = json(
            r#"{"v":1,"id":"i0","method":"install","params":{"dependencies":{"demo.other":"^1.0"}}}"#,
        );
        assert_eq!(
            other_installed["result"]["snapshot"]["active"],
            json!(["demo.other"])
        );
        let installed = json(
            r#"{"v":1,"id":"i","method":"install","params":{"dependencies":{"demo.reload":"^1.0"},"target":"demo.reload"}}"#,
        );
        assert_eq!(
            installed["result"]["snapshot"]["active"],
            json!(["demo.other", "demo.reload"])
        );
        let patched = json(
            r#"{"v":1,"id":"p","method":"patchInstall","params":{"override":{},"remove":[]}}"#,
        );
        assert_eq!(patched["result"]["changed"], false);
        let before = registry.testbed_install_record().unwrap();
        assert!(before.dependencies.is_some());
        let reloaded = json(r#"{"v":1,"id":"r","method":"reload","params":{}}"#);
        assert_eq!(
            reloaded["result"],
            json!({"ok": true, "id": "demo.reload", "active": true})
        );
        assert_eq!(registry.testbed_install_record().unwrap(), before);
        let other = json(r#"{"v":1,"id":"r2","method":"reload","params":{"id":"demo.other"}}"#);
        assert_eq!(
            other["result"],
            json!({"ok": true, "id": "demo.other", "active": true})
        );
        let deactivated =
            json(r#"{"v":1,"id":"d","method":"deactivate","params":{"id":"demo.other"}}"#);
        assert_eq!(deactivated["result"]["active"], false);
        let inactive = json(r#"{"v":1,"id":"r3","method":"reload","params":{"id":"demo.other"}}"#);
        assert_eq!(inactive["error"]["code"], "stale_context");
        let unknown = json(r#"{"v":1,"id":"r4","method":"reload","params":{"id":"demo.missing"}}"#);
        assert_eq!(unknown["error"]["code"], "not_installed");
        let target_deactivated =
            json(r#"{"v":1,"id":"d2","method":"deactivate","params":{"id":"demo.reload"}}"#);
        assert_eq!(target_deactivated["result"]["active"], false);
        let target_inactive = json(r#"{"v":1,"id":"r5","method":"reload"}"#);
        assert_eq!(target_inactive["error"]["code"], "stale_context");
        let uninstalled =
            json(r#"{"v":1,"id":"u","method":"uninstall","params":{"id":"demo.reload"}}"#);
        assert_eq!(uninstalled["result"]["ok"], true);
        let stale = json(r#"{"v":1,"id":"r6","method":"reload","params":{}}"#);
        assert_eq!(stale["error"]["code"], "stale_context");
        for text in [
            r#"{"v":1,"id":"b1","method":"reload","params":{"unknown":true}}"#,
            r#"{"v":1,"id":"b2","method":"reload","params":{"id":42}}"#,
            r#"{"v":1,"id":"b3","method":"reload","params":{"id":null}}"#,
            r#"{"v":1,"id":"b4","method":"reload","params":[]}"#,
            r#"{"v":1,"id":"b5","method":"reload","params":null}"#,
        ] {
            assert_eq!(json(text)["error"]["code"], "invalid_request", "{text}");
        }
    }

    #[test]
    fn control_plane_reload_requires_an_installed_active_target() {
        let root = tempfile::tempdir().expect("temp dir");
        let registry = Arc::new(
            PluginRegistry::new(
                root.path().to_path_buf(),
                Version::new(0, 6, 5),
                "app.bilimusic",
            )
            .with_testbed_overlay(),
        );
        let host = TestbedHost::registry(registry);
        let json = |text: &str| -> Value {
            serde_json::from_str(&request_with_host(text, Some(&host)).reply).expect("json")
        };
        let no_record = json(r#"{"v":1,"id":"r0","method":"reload"}"#);
        assert_eq!(no_record["error"]["code"], "stale_context");
        let unknown = json(r#"{"v":1,"id":"r1","method":"reload","params":{"id":"demo.missing"}}"#);
        assert_eq!(unknown["error"]["code"], "not_installed");
        for text in [
            r#"{"v":1,"id":"b1","method":"reload","params":{"unknown":true}}"#,
            r#"{"v":1,"id":"b2","method":"reload","params":{"id":42}}"#,
            r#"{"v":1,"id":"b3","method":"reload","params":{"id":null}}"#,
            r#"{"v":1,"id":"b4","method":"reload","params":[]}"#,
            r#"{"v":1,"id":"b5","method":"reload","params":null}"#,
        ] {
            assert_eq!(json(text)["error"]["code"], "invalid_request", "{text}");
        }
        let unavailable = request_with_host(r#"{"v":1,"id":"r6","method":"reload"}"#, None);
        let unavailable: Value = serde_json::from_str(&unavailable.reply).expect("json");
        assert_eq!(unavailable["error"]["code"], "internal_error");
    }

    #[test]
    fn oversized_control_replies_fail_closed_with_response_too_large() {
        let outcome = Outcome {
            id: json!("r1"),
            reply: "x".repeat(FRAME_LIMIT + 1),
            shutdown: None,
        };
        let (reply, shutdown) = bounded_outcome(outcome);
        assert!(reply.len() <= FRAME_LIMIT);
        let value: Value = serde_json::from_str(&reply).expect("json");
        assert_eq!(value["id"], "r1");
        assert_eq!(value["error"]["code"], "response_too_large");
        assert_eq!(shutdown, None);

        let short_id_huge_message =
            error_envelope(json!("r2"), "invalid_request", &"m".repeat(FRAME_LIMIT));
        assert!(short_id_huge_message.len() <= FRAME_LIMIT);
        let value: Value = serde_json::from_str(&short_id_huge_message).expect("json");
        assert_eq!(value["id"], "r2");
        assert_eq!(value["error"]["code"], "invalid_request");
        assert_eq!(
            value["error"]["message"],
            "control response exceeds the frame limit"
        );

        let huge_id = json!("i".repeat(FRAME_LIMIT));
        let text = error_envelope(huge_id, "invalid_request", "bad request");
        assert!(text.len() <= FRAME_LIMIT);
        let value: Value = serde_json::from_str(&text).expect("json");
        assert!(value.get("id").is_none());
        assert_eq!(value["error"]["code"], "invalid_request");
        assert_eq!(
            value["error"]["message"],
            "control response exceeds the frame limit"
        );

        let huge_code = "c".repeat(FRAME_LIMIT);
        let text = error_envelope(json!("r3"), &huge_code, "bad request");
        assert!(text.len() <= FRAME_LIMIT);
        let value: Value = serde_json::from_str(&text).expect("json");
        assert!(value.get("id").is_none());
        assert_eq!(value["error"]["code"], "response_too_large");
        assert_eq!(
            value["error"]["message"],
            "response exceeds the frame limit"
        );

        let oversized_shutdown = Outcome {
            id: json!("s".repeat(FRAME_LIMIT)),
            reply: "x".repeat(FRAME_LIMIT + 1),
            shutdown: Some(7),
        };
        let (reply, shutdown) = bounded_outcome(oversized_shutdown);
        assert!(reply.len() <= FRAME_LIMIT);
        let value: Value = serde_json::from_str(&reply).expect("json");
        assert!(value.get("id").is_none());
        assert_eq!(value["error"]["code"], "response_too_large");
        assert_eq!(shutdown, None);

        let small = Outcome {
            id: json!("s1"),
            reply: r#"{"v":1,"id":"s1","result":{"ok":true}}"#.into(),
            shutdown: Some(3),
        };
        let (reply, shutdown) = bounded_outcome(small);
        assert_eq!(shutdown, Some(3));
        assert!(reply.contains("\"ok\":true"));
    }

    #[test]
    fn bounded_hello_accepts_normal_and_rejects_oversized_payload() {
        let normal = json!({"type": "hello", "sessionId": "abc123"});
        let text = bounded_hello(normal.clone()).expect("normal hello");
        assert!(text.len() <= FRAME_LIMIT);
        let parsed: Value = serde_json::from_str(&text).expect("hello json");
        assert_eq!(parsed, normal);

        let oversized = json!({
            "type": "hello",
            "sessionId": "abc123",
            "padding": "h".repeat(FRAME_LIMIT),
        });
        assert!(bounded_hello(oversized).is_none());
    }

    #[test]
    fn late_resolve_replies_and_client_resolve_requests_are_rejected() {
        let late = request(
            r#"{"v":1,"id":"resolve-1","result":{"id":"demo","version":"1.0.0","sha256":"00","size":1}}"#,
        );
        let late: Value = serde_json::from_str(&late.reply).expect("json");
        assert_eq!(late["id"], "resolve-1");
        assert_eq!(late["error"]["code"], "invalid_request");

        let client = request(r#"{"v":1,"id":"c1","method":"resolvePackage","params":{}}"#);
        let client: Value = serde_json::from_str(&client.reply).expect("json");
        assert_eq!(client["error"]["code"], "unsupported_capability");
    }

    #[test]
    fn control_plane_catalog_controls_require_testbed_overlay() {
        let root = tempfile::tempdir().expect("temp dir");
        let registry = Arc::new(PluginRegistry::new(
            root.path().to_path_buf(),
            Version::new(0, 6, 5),
            "app.bilimusic",
        ));
        let host = TestbedHost::registry(registry);
        let reply = request_with_host(r#"{"v":1,"id":"e","method":"catalog.expire"}"#, Some(&host));
        let reply: Value = serde_json::from_str(&reply.reply).expect("json");
        assert_eq!(reply["error"]["code"], "unsupported_capability");
    }

    const CONTRACT_FIXTURE: &str =
        include_str!("../../tests/fixtures/plugin-testbed/v1/contract.json");
    const SCENARIO_FIXTURE: &str =
        include_str!("../../tests/fixtures/plugin-testbed/v1/scenarios.json");

    fn contract_fixture() -> Value {
        serde_json::from_str(CONTRACT_FIXTURE).expect("contract fixture json")
    }

    #[test]
    fn ready_and_hello_match_contract_fixtures() {
        let fixture = contract_fixture();
        let root = crate::testbed::private_tempdir();
        let paths = test_profile(root.path());
        let ready_file = root.path().join("ready.json");
        let handle = start(
            &paths,
            "0.0.0-fixture",
            "fixture.identifier",
            control_host(Some(ready_file)),
            || {},
            |_| {},
        )
        .expect("start");
        handle.mark_ready().expect("ready");
        let mut ready: Value = serde_json::from_str(&handle.ready_json).expect("ready json");
        ready["instanceId"] = json!("0123456789abcdef0123456789abcdef");
        ready["pid"] = json!(12345);
        ready["port"] = json!(43123);
        ready["url"] = json!("http://127.0.0.1:43123");
        ready["ws"] = json!("ws://127.0.0.1:43123/session");
        ready["tokenFile"] = json!("<tokenFile>");
        ready["dataDir"] = json!("<dataDir>");
        ready["environment"]["cacheDir"] = json!("<cacheDir>");
        assert_eq!(ready["platform"], std::env::consts::OS);
        let platform = test_platform();
        assert_eq!(
            ready["capabilities"],
            serde_json::to_value(platform.capabilities()).expect("capabilities json")
        );
        ready["platform"] = fixture["ready"]["platform"].clone();
        assert_eq!(ready, fixture["ready"]);

        let mut hello = handle.state.hello.clone();
        hello["sessionId"] = json!("fedcba9876543210fedcba9876543210");
        hello["environment"]["cacheDir"] = json!("<cacheDir>");
        assert_eq!(hello["capabilities"], ready["capabilities"]);
        assert_eq!(hello, fixture["hello"]);
        handle.stop();
    }

    fn fixture_state(token_file: PathBuf) -> Arc<Inner> {
        state_with_token(
            token_file,
            Some("fixture-token"),
            Arc::new(AtomicBool::new(false)),
        )
    }

    fn response_error(response: Response) -> (StatusCode, Value) {
        assert_eq!(response.headers()["cache-control"], "no-store");
        let status = response.status();
        let body = tauri::async_runtime::block_on(axum::body::to_bytes(response.into_body(), 1024))
            .expect("body");
        let body = serde_json::from_slice(&body).expect("body json");
        (status, body)
    }

    fn rejected(result: Result<String, Box<Response>>) -> Response {
        *result.expect_err("session rejected")
    }

    #[test]
    fn control_envelopes_and_error_catalog_match_contract_fixtures() {
        let fixture = contract_fixture();
        let outcome = request(&fixture["control"]["request"].to_string());
        let reply: Value = serde_json::from_str(&outcome.reply).expect("reply json");
        assert_eq!(reply, fixture["control"]["result"]);
        assert_eq!(outcome.shutdown, Some(0));

        let actual: Value =
            serde_json::from_str(&request(r#"{"v":1,"id":"s1"}"#).reply).expect("error json");
        let mut expected = fixture["control"]["error"].clone();
        expected["error"]["message"] = actual["error"]["message"].clone();
        assert_eq!(actual, expected);

        let root = tempfile::tempdir().expect("temp dir");
        let token_file = root.path().join(CONTROL_TOKEN_FILE);
        for entry in fixture["errors"].as_array().expect("errors") {
            let code = entry["code"].as_str().expect("code");
            match entry["scope"].as_str().expect("scope") {
                "http" => {
                    let state = fixture_state(token_file.clone());
                    let response = match (entry["status"].as_u64(), code) {
                        (Some(401), "auth_required") => {
                            rejected(authorize_session(&state, &HeaderMap::new()))
                        }
                        (Some(403), "invalid_token") => {
                            lock_auth(&state).failed = 0;
                            let response = rejected(authorize_session(
                                &state,
                                &headers(&[("authorization", "Bearer wrong-token")]),
                            ));
                            assert_eq!(lock_auth(&state).failed, 1);
                            response
                        }
                        (Some(403), "forbidden_origin") => guard_rejection(&headers(&[
                            ("host", "127.0.0.1:43123"),
                            ("origin", "https://example.invalid"),
                        ]))
                        .expect("browser origin"),
                        (Some(403), "forbidden_request") => {
                            guard_rejection(&headers(&[("host", "example.invalid")]))
                                .expect("disallowed host")
                        }
                        (Some(409), "busy") => {
                            lock_auth(&state).active = true;
                            let response = rejected(authorize_session(
                                &state,
                                &headers(&[("authorization", "Bearer fixture-token")]),
                            ));
                            lock_auth(&state).active = false;
                            response
                        }
                        (Some(429), "invalid_token") => {
                            lock_auth(&state).failed = MAX_FAILED_AUTH;
                            rejected(authorize_session(
                                &state,
                                &headers(&[("authorization", "Bearer fixture-token")]),
                            ))
                        }
                        (Some(503), "stopped") => {
                            lock_auth(&state).stopped = true;
                            rejected(authorize_session(
                                &state,
                                &headers(&[("authorization", "Bearer fixture-token")]),
                            ))
                        }
                        pair => panic!("fixture HTTP error is not exercised: {pair:?}"),
                    };
                    let (status, body) = response_error(response);
                    assert_eq!(
                        u64::from(status.as_u16()),
                        entry["status"].as_u64().expect("status")
                    );
                    assert_eq!(body["v"], 1);
                    assert_eq!(body["error"]["code"], code);
                    assert_eq!(body["error"].as_object().expect("error").len(), 2);
                    assert!(
                        body["error"]["message"]
                            .as_str()
                            .is_some_and(|message| !message.is_empty())
                    );
                    assert!(body.get("id").is_none());
                }
                "ws" => {
                    let (outcome, id) = match code {
                        "contract_mismatch" => (
                            request(r#"{"v":2,"id":"s1","method":"shutdown"}"#),
                            json!("s1"),
                        ),
                        "invalid_request" => (request(r#"{"v":1,"id":"s1"}"#), json!("s1")),
                        "unsupported_capability" => {
                            (request(r#"{"v":1,"id":"s1","method":"eval"}"#), json!("s1"))
                        }
                        "internal_error" => {
                            let (mapped, message) =
                                admission_error(Admission::TokenError).expect("token error");
                            (reply_error(Value::Null, mapped, message), Value::Null)
                        }
                        other => panic!("fixture WS error is not exercised: {other}"),
                    };
                    let reply: Value = serde_json::from_str(&outcome.reply).expect("ws error json");
                    assert_eq!(reply["v"], 1);
                    assert_eq!(reply["id"], id);
                    assert_eq!(reply["error"]["code"], code);
                    assert_eq!(reply["error"].as_object().expect("error").len(), 2);
                    assert!(
                        reply["error"]["message"]
                            .as_str()
                            .is_some_and(|message| !message.is_empty())
                    );
                    assert_eq!(outcome.shutdown, None);
                }
                scope => panic!("unexpected error scope {scope}"),
            }
        }
    }

    #[test]
    fn scenario_manifest_lists_shared_behavior_ids() {
        let manifest: Value = serde_json::from_str(SCENARIO_FIXTURE).expect("scenarios json");
        assert_eq!(manifest["version"], 1);
        assert_eq!(manifest["contract"], CONTRACT);
        let expected = [
            "auth-token-rotation",
            "busy-single-session",
            "resolve-package-adjacent-binary",
            "resolve-timeout-late-frame",
            "install-idempotent-changed-false",
            "state-after-revoke",
            "eval-hide-deep-oracle",
            "eval-result-too-large",
            "spawn-ready-timeout-cleanup",
            "shutdown-exit-code",
        ];
        let scenarios = manifest["scenarios"].as_array().expect("scenarios");
        let ids: Vec<_> = scenarios
            .iter()
            .map(|item| item["id"].as_str().expect("scenario id"))
            .collect();
        assert_eq!(ids, expected);
        assert!(
            scenarios
                .iter()
                .all(|item| matches!(item["status"].as_str(), Some("covered") | Some("gap")))
        );
    }
}
