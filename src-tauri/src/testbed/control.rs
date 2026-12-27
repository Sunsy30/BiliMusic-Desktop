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
    profile::{self, EXIT_INIT, TestbedError},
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

const TOKEN_FILE: &str = "control.token";

pub(crate) struct ControlHandle {
    token_file: PathBuf,
    cancel: CancellationToken,
}

impl ControlHandle {
    pub(crate) fn cancellation(&self) -> CancellationToken {
        self.cancel.clone()
    }

    pub(crate) fn stop(&self) {
        self.cancel.cancel();
        let _ = fs::remove_file(&self.token_file);
    }
}

pub(crate) fn start(paths: &ProfilePaths) -> Result<ControlHandle, TestbedError> {
    let token = profile::random_hex(16)?;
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
    let cancel = CancellationToken::new();
    let router = Router::new()
        .route("/health", get(health))
        .layer(middleware::from_fn(guard));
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
    Ok(ControlHandle { token_file, cancel })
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
    fn clears_only_stale_regular_tokens_and_writes_private_token() {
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

        let value = "0123456789abcdef0123456789abcdef";
        write_private_token(&token, value).expect("write token");
        assert_eq!(fs::read_to_string(&token).expect("read token"), value);
        clear_stale_token(&token).expect("clear written token");
        fs::remove_dir_all(&dir).expect("cleanup");
    }
}
