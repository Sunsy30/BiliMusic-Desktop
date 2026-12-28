//! Loopback control plane for the hidden minimal testbed.
//!
//! Authentication uses a one-time token file in the private per-run
//! directory. The token is sent in the `Authorization: Bearer` header (never
//! in a URL), consumed by the first successful handshake and deleted before
//! the session starts. A fresh token is issued after the session closes so the
//! driver can reconnect while the host stays alive. Origin/Host checks and
//! frame limits are defence in depth, not a replacement for authentication.
//!
//! This slice provides the authenticated `/session` WebSocket handshake,
//! single-session admission and token rotation only; control requests and
//! readiness records are added in the following slice.

use super::{
    CONTRACT,
    paths::ProfilePaths,
    profile::{self, CONTROL_TOKEN_FILE, EXIT_INIT, TestbedError},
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
    sync::{Arc, Mutex},
};
use tokio_util::sync::CancellationToken;

const MAX_FRAME: usize = 64 * 1024;
const MAX_FAILED_AUTH: u32 = 5;
const CACHE_MAX_BYTES: u64 = 512 * 1024 * 1024;

pub(crate) struct ControlHandle {
    state: Arc<Inner>,
}

impl ControlHandle {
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
}

struct Inner {
    auth: Mutex<Auth>,
    token_file: PathBuf,
    hello: Value,
    cancel: CancellationToken,
    on_fatal: Box<dyn Fn() + Send + Sync>,
}

pub(crate) fn start(
    paths: &ProfilePaths,
    host_version: &str,
    on_fatal: impl Fn() + Send + Sync + 'static,
) -> Result<ControlHandle, TestbedError> {
    start_with_registration(
        paths,
        tokio::net::TcpListener::from_std,
        host_version,
        on_fatal,
    )
}

fn start_with_registration(
    paths: &ProfilePaths,
    register: impl FnOnce(std::net::TcpListener) -> std::io::Result<tokio::net::TcpListener>,
    host_version: &str,
    on_fatal: impl Fn() + Send + Sync + 'static,
) -> Result<ControlHandle, TestbedError> {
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
    // Profile preparation removed stale credentials under lock. Never replace
    // another entry that appeared after that preflight.
    let token_file = paths.run.join(CONTROL_TOKEN_FILE);
    let token = profile::random_hex(16)?;
    write_private_token(&token_file, &token)?;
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
    let cancel = CancellationToken::new();
    let state = Arc::new(Inner {
        auth: Mutex::new(Auth {
            token: Some(token),
            active: false,
            failed: 0,
            stopped: false,
        }),
        token_file,
        hello,
        cancel: cancel.clone(),
        on_fatal: Box::new(on_fatal),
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
    Ok(ControlHandle { state })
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

async fn health(State(state): State<Arc<Inner>>) -> Response {
    if lock_auth(&state).stopped {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"ok": false, "contract": CONTRACT})),
        )
            .into_response();
    }
    Json(json!({"ok": true, "contract": CONTRACT})).into_response()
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
        if auth.stopped {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "stopped",
                "control plane is stopped",
            );
        }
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

fn stop_plane(state: &Inner) {
    let mut auth = lock_auth(state);
    auth.stopped = true;
    auth.active = false;
    auth.token = None;
    state.cancel.cancel();
    let _ = fs::remove_file(&state.token_file);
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
    if auth.stopped || state.cancel.is_cancelled() {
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
    if let Err(error) = fs::remove_file(&state.token_file)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        return Admission::TokenError;
    }
    auth.token = None;
    auth.active = true;
    auth.failed = 0;
    Admission::Accepted
}

async fn run_session(mut socket: WebSocket, state: Arc<Inner>, presented: String) {
    let denied = match admit(&state, &presented) {
        Admission::Accepted => None,
        Admission::Stopped => {
            let _ = socket.send(Message::Close(None)).await;
            return;
        }
        Admission::Busy => Some(("busy", "a control session is already active")),
        Admission::TooMany => Some(("invalid_token", "too many invalid authentication attempts")),
        Admission::Invalid => Some(("invalid_token", "invalid control token")),
        Admission::TokenError => Some(("internal_error", "unable to consume control token")),
    };
    if let Some((code, message)) = denied {
        send_error(&mut socket, Value::Null, code, message).await;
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
    let sent = tokio::select! {
        biased;
        () = state.cancel.cancelled() => false,
        result = socket.send(Message::Text(hello.to_string().into())) => result.is_ok(),
    };
    if !sent {
        finish_session(&state);
        let _ = socket.send(Message::Close(None)).await;
        return;
    }

    loop {
        tokio::select! {
            () = state.cancel.cancelled() => {
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
    let _ = socket.send(Message::Close(None)).await;
    finish_session(&state);
}

fn finish_session(state: &Inner) {
    let fatal = {
        let mut auth = lock_auth(state);
        auth.active = false;
        auth.token = None;
        if auth.stopped || state.cancel.is_cancelled() {
            return;
        }
        match profile::random_hex(16) {
            Ok(token) if write_private_token(&state.token_file, &token).is_ok() => {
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
    use std::sync::atomic::{AtomicBool, Ordering};

    fn state_with_token(
        token_file: PathBuf,
        token: Option<&str>,
        fatal: Arc<AtomicBool>,
    ) -> Arc<Inner> {
        Arc::new(Inner {
            auth: Mutex::new(Auth {
                token: token.map(str::to_owned),
                active: false,
                failed: 0,
                stopped: false,
            }),
            token_file,
            hello: Value::Null,
            cancel: CancellationToken::new(),
            on_fatal: Box::new(move || fatal.store(true, Ordering::SeqCst)),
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
        let handle = start(&next.paths, "test-version", || {}).expect("start");
        profile::assert_private_file(&token).expect("private credential");
        assert_eq!(fs::metadata(&token).expect("token").len(), 32);
        handle.stop();
        assert!(!token.exists());
    }

    #[test]
    fn stopped_plane_rejects_delayed_handshake_without_touching_new_token() {
        let root = tempfile::tempdir().expect("temp dir");
        let token_file = root.path().join(CONTROL_TOKEN_FILE);
        write_private_token(&token_file, "old-token").expect("old token");
        let fatal = Arc::new(AtomicBool::new(false));
        let old = state_with_token(token_file.clone(), Some("old-token"), fatal.clone());

        stop_plane(&old);
        write_private_token(&token_file, "new-token").expect("new token");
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
        write_private_token(&token_file, "old-token").expect("old token");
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
        let root = tempfile::tempdir().expect("temp dir");
        let context = profile::SecurityContext::for_tests(root.path().to_owned(), vec![]);
        let path = root.path().join("profile");
        let session = profile::open_testbed_profile(&path, &context).expect("open");
        let token = session.paths.run.join(CONTROL_TOKEN_FILE);
        let failed = start_with_registration(
            &session.paths,
            |_| Err(std::io::Error::other("registration failed")),
            "test-version",
            || {},
        );
        assert!(matches!(failed, Err(error) if error.exit_code == EXIT_INIT));
        assert!(!token.exists());
        drop(session);
        let retry = profile::open_testbed_profile(&path, &context).expect("retry");
        start(&retry.paths, "test-version", || {})
            .expect("start after failure")
            .stop();
        assert!(!token.exists());
    }
}
