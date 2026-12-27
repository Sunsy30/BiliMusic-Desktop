//! Loopback control plane foundation for the hidden minimal testbed.
//!
//! The listener binds to a private loopback port and exposes only liveness
//! information here. The one-time token file is created with private
//! permissions so the later authenticated session endpoint does not have to
//! expose credentials in a URL or logs; host/origin guards are defence in
//! depth, not a replacement for authentication.

use super::{
    CONTRACT,
    paths::ProfilePaths,
    profile::{self, CONTROL_TOKEN_FILE, EXIT_INIT, TestbedError},
};
use axum::{
    Json, Router,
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
};
use tokio_util::sync::CancellationToken;

pub(crate) struct ControlHandle {
    token_file: PathBuf,
    cancel: CancellationToken,
}

impl ControlHandle {
    pub(crate) fn cancellation(&self) -> CancellationToken {
        self.cancel.clone()
    }

    pub(crate) fn stop(self) {
        self.cancel.cancel();
        let _ = fs::remove_file(&self.token_file);
    }
}

pub(crate) fn start(paths: &ProfilePaths) -> Result<ControlHandle, TestbedError> {
    start_with_registration(paths, tokio::net::TcpListener::from_std)
}

fn start_with_registration(
    paths: &ProfilePaths,
    register: impl FnOnce(std::net::TcpListener) -> std::io::Result<tokio::net::TcpListener>,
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
    write_private_token(&token_file, &profile::random_hex(16)?)?;
    let cancel = CancellationToken::new();
    let router = Router::new()
        .route("/health", get(health))
        .layer(middleware::from_fn(guard));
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
    Ok(ControlHandle { token_file, cancel })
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
        let handle = start(&next.paths).expect("start");
        profile::assert_private_file(&token).expect("private credential");
        assert_eq!(fs::metadata(&token).expect("token").len(), 32);
        handle.stop();
        assert!(!token.exists());
    }

    #[test]
    fn registration_failure_returns_init_error_without_publishing_a_token() {
        let root = tempfile::tempdir().expect("temp dir");
        let context = profile::SecurityContext::for_tests(root.path().to_owned(), vec![]);
        let path = root.path().join("profile");
        let session = profile::open_testbed_profile(&path, &context).expect("open");
        let token = session.paths.run.join(CONTROL_TOKEN_FILE);
        let failed = start_with_registration(&session.paths, |_| {
            Err(std::io::Error::other("registration failed"))
        });
        assert!(matches!(failed, Err(error) if error.exit_code == EXIT_INIT));
        assert!(!token.exists());
        drop(session);
        let retry = profile::open_testbed_profile(&path, &context).expect("retry");
        start(&retry.paths).expect("start after failure").stop();
        assert!(!token.exists());
    }
}
