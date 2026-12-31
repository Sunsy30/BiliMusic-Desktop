//! Server-initiated `resolvePackage` exchange for the testbed control plane.
//!
//! The host asks the session client for local `.bmplugin` bytes during
//! `install`. A request is answered by a result header followed immediately
//! by one binary frame on the same connection; only one exchange is in flight
//! at a time because the session handles requests sequentially.
// The `install` slice consumes the resolved package bytes.

use super::contract::{CONTROL_VERSION, CommandError};
use crate::infrastructure::plugins::testbed_sha256;
use crate::plugin_runtime::protocol::FRAME_LIMIT;
use axum::extract::ws::{Message, WebSocket};
use semver::{Version, VersionReq};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

pub(crate) const RESOLVE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ResolveSource {
    #[cfg_attr(not(test), expect(dead_code, reason = "wired by the install slice"))]
    Override,
    Fallback,
}

impl ResolveSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Override => "override",
            Self::Fallback => "fallback",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ResolvedPackage {
    NotFound,
    Found {
        id: String,
        version: Version,
        sha256: String,
        size: usize,
        bytes: Vec<u8>,
    },
}

enum ResolveTransport<'a> {
    Socket(&'a mut WebSocket),
    #[cfg(test)]
    Mock {
        incoming: std::collections::VecDeque<Message>,
        sent: Vec<String>,
    },
}

pub(crate) struct PackageResolver<'a> {
    transport: ResolveTransport<'a>,
    next: &'a mut u64,
    timeout: Duration,
    platform: &'static str,
}

struct Header {
    version: Version,
    sha256: String,
    size: usize,
}

struct Exchange {
    request_id: String,
    plugin_id: String,
    range: VersionReq,
    source: ResolveSource,
    header: Option<Header>,
}

enum Reply {
    AwaitBytes,
    Done(ResolvedPackage),
}

fn invalid_request(message: &str) -> CommandError {
    CommandError::new("invalid_request", message)
}

fn local_package_invalid(message: &str) -> CommandError {
    CommandError::new("local_package_invalid", message)
}

fn code_error(code: &'static str, message: &str) -> CommandError {
    CommandError::new(code, message)
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn truncate_message(message: &str) -> String {
    const LIMIT: usize = 1024;
    if message.len() <= LIMIT {
        return message.to_owned();
    }
    let mut end = LIMIT;
    while !message.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &message[..end])
}

/// Propagates a documented error code from the client; unknown codes fail closed.
fn client_error(code: &str, message: &str) -> CommandError {
    const CODES: &str = "contract_mismatch invalid_request unsupported_capability \
        forbidden_origin forbidden_request auth_required invalid_token busy stopped \
        not_installed permission_required package_not_found local_package_invalid \
        local_package_id_mismatch local_package_ambiguous plugin_path_not_found \
        plugin_build_not_found dependency_range_unsatisfied resolve_timeout \
        dependency_offline stale_context catalog_expired catalog_unavailable \
        package_revoked already_installed invalid_package package_incompatible \
        dependency_in_use dependency_plan_required preparation_failed storage_error \
        response_too_large internal_error";
    let code = CODES
        .split_whitespace()
        .find(|known| *known == code)
        .unwrap_or("invalid_package");
    CommandError::new(code, truncate_message(message))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResponseEnvelope {
    v: u8,
    id: String,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ErrorPayload {
    code: String,
    message: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HeaderPayload {
    id: String,
    version: String,
    sha256: String,
    size: u64,
}

impl Exchange {
    fn on_text(&mut self, text: &str) -> Result<Reply, CommandError> {
        let envelope: ResponseEnvelope = serde_json::from_str(text)
            .map_err(|_| invalid_request("invalid resolvePackage reply envelope"))?;
        if envelope.v != CONTROL_VERSION || envelope.id != self.request_id {
            return Err(invalid_request("resolvePackage reply id mismatch"));
        }
        match (envelope.result, envelope.error) {
            (None, Some(error)) => {
                let payload: ErrorPayload = serde_json::from_value(error)
                    .map_err(|_| invalid_request("malformed resolvePackage error reply"))?;
                Err(client_error(&payload.code, &payload.message))
            }
            (Some(result), None) => self.on_result(result),
            _ => Err(invalid_request("reply needs result or error")),
        }
    }

    fn on_result(&mut self, result: Value) -> Result<Reply, CommandError> {
        let Some(object) = result.as_object() else {
            return Err(invalid_request("resolvePackage result must be an object"));
        };
        if object.contains_key("not_found") {
            let missing = object.get("not_found").and_then(Value::as_bool) == Some(true);
            if object.len() != 1 || !missing {
                return Err(invalid_request("malformed resolvePackage not_found"));
            }
            if self.source != ResolveSource::Fallback {
                return Err(invalid_request("override resolve cannot return not_found"));
            }
            return Ok(Reply::Done(ResolvedPackage::NotFound));
        }
        let payload: HeaderPayload = serde_json::from_value(result)
            .map_err(|_| invalid_request("malformed resolvePackage result header"))?;
        if !valid_sha256(&payload.sha256) {
            return Err(invalid_request("sha256 must be lowercase hex"));
        }
        let version = Version::parse(&payload.version)
            .map_err(|_| invalid_request("resolvePackage version must be semver"))?;
        if payload.size == 0 || payload.size > FRAME_LIMIT as u64 {
            return Err(local_package_invalid("size outside frame limit"));
        }
        if payload.id != self.plugin_id {
            return Err(code_error("local_package_id_mismatch", "id mismatch"));
        }
        if !self.range.matches(&version) {
            return Err(code_error("dependency_range_unsatisfied", "out of range"));
        }
        self.header = Some(Header {
            version,
            sha256: payload.sha256,
            size: payload.size as usize,
        });
        Ok(Reply::AwaitBytes)
    }

    fn on_binary(&mut self, bytes: &[u8]) -> Result<ResolvedPackage, CommandError> {
        let Some(header) = self.header.take() else {
            return Err(invalid_request("binary frame before result header"));
        };
        if bytes.len() != header.size || bytes.is_empty() || bytes.len() > FRAME_LIMIT {
            return Err(local_package_invalid("binary length mismatch"));
        }
        if testbed_sha256(bytes) != header.sha256 {
            return Err(local_package_invalid("binary sha256 mismatch"));
        }
        Ok(ResolvedPackage::Found {
            id: self.plugin_id.clone(),
            version: header.version,
            sha256: header.sha256,
            size: header.size,
            bytes: bytes.to_vec(),
        })
    }
}

impl<'a> PackageResolver<'a> {
    pub(crate) fn socket(
        socket: &'a mut WebSocket,
        next: &'a mut u64,
        timeout: Duration,
        platform: &'static str,
    ) -> Self {
        Self {
            transport: ResolveTransport::Socket(socket),
            next,
            timeout,
            platform,
        }
    }

    #[cfg(test)]
    pub(crate) fn mock(
        incoming: Vec<Message>,
        next: &'a mut u64,
        timeout: Duration,
        platform: &'static str,
    ) -> Self {
        Self {
            transport: ResolveTransport::Mock {
                incoming: incoming.into(),
                sent: Vec::new(),
            },
            next,
            timeout,
            platform,
        }
    }

    #[cfg(test)]
    pub(crate) fn sent_frames(&self) -> &[String] {
        match &self.transport {
            ResolveTransport::Mock { sent, .. } => sent,
            ResolveTransport::Socket(_) => &[],
        }
    }

    async fn send(&mut self, text: String) -> Result<(), CommandError> {
        match &mut self.transport {
            ResolveTransport::Socket(socket) => socket
                .send(Message::Text(text.into()))
                .await
                .map_err(|_| CommandError::new("internal_error", "resolvePackage send failed")),
            #[cfg(test)]
            ResolveTransport::Mock { sent, .. } => {
                sent.push(text);
                Ok(())
            }
        }
    }

    async fn recv(&mut self) -> Option<Message> {
        match &mut self.transport {
            ResolveTransport::Socket(socket) => socket.recv().await.and_then(Result::ok),
            #[cfg(test)]
            ResolveTransport::Mock { incoming, .. } => match incoming.pop_front() {
                Some(message) => Some(message),
                None => std::future::pending().await,
            },
        }
    }

    #[cfg_attr(not(test), expect(dead_code, reason = "wired by the install slice"))]
    pub(crate) async fn resolve(
        &mut self,
        plugin_id: &str,
        range: &str,
        source: ResolveSource,
    ) -> Result<ResolvedPackage, CommandError> {
        let parsed_range = VersionReq::parse(range)
            .map_err(|_| invalid_request("resolvePackage range must be semver"))?;
        *self.next = self.next.saturating_add(1);
        let request_id = format!("resolve-{}", *self.next);
        let request = json!({
            "v": CONTROL_VERSION,
            "id": request_id,
            "method": "resolvePackage",
            "params": {
                "id": plugin_id,
                "range": range,
                "platform": self.platform,
                "source": source.as_str(),
            },
        })
        .to_string();
        if request.len() > FRAME_LIMIT {
            return Err(code_error("response_too_large", "request too large"));
        }
        let mut exchange = Exchange {
            request_id,
            plugin_id: plugin_id.to_owned(),
            range: parsed_range,
            source,
            header: None,
        };
        self.send(request).await?;
        let deadline = tokio::time::Instant::now() + self.timeout;
        loop {
            let message = match tokio::time::timeout_at(deadline, self.recv()).await {
                Err(_) => {
                    return Err(code_error("resolve_timeout", "resolvePackage timed out"));
                }
                Ok(None) => {
                    return Err(code_error("internal_error", "control session closed"));
                }
                Ok(Some(message)) => message,
            };
            match message {
                Message::Text(text) => {
                    if exchange.header.is_some() {
                        return Err(local_package_invalid("binary frame expected"));
                    }
                    match exchange.on_text(text.as_str())? {
                        Reply::AwaitBytes => continue,
                        Reply::Done(result) => return Ok(result),
                    }
                }
                Message::Binary(bytes) => return exchange.on_binary(&bytes),
                Message::Ping(_) | Message::Pong(_) => continue,
                Message::Close(_) => {
                    return Err(code_error("internal_error", "control session closed"));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ResolveSource::{Fallback, Override};

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("runtime")
            .block_on(future)
    }

    fn text(value: Value) -> Message {
        Message::Text(value.to_string().into())
    }

    fn header(id: &str, plugin: &str, version: &str, sha: &str, size: u64) -> Message {
        text(json!({"v": 1, "id": id, "result": {
            "id": plugin, "version": version, "sha256": sha, "size": size
        }}))
    }

    fn run(
        incoming: Vec<Message>,
        source: ResolveSource,
        range: &str,
    ) -> (Result<ResolvedPackage, CommandError>, Vec<Value>) {
        let mut next = 0u64;
        let mut resolver =
            PackageResolver::mock(incoming, &mut next, Duration::from_secs(30), "windows");
        let result = block_on(resolver.resolve("demo.plugin", range, source));
        let sent = resolver
            .sent_frames()
            .iter()
            .map(|frame| serde_json::from_str(frame).expect("json"))
            .collect();
        (result, sent)
    }

    fn error_code(incoming: Vec<Message>, source: ResolveSource, range: &str) -> String {
        match run(incoming, source, range).0 {
            Err(error) => error.code.to_owned(),
            Ok(value) => panic!("expected error, got {value:?}"),
        }
    }

    #[test]
    #[rustfmt::skip]
    fn resolve_sends_contract_request_accepts_binary_and_numbers_requests() {
        let bytes = b"demo package bytes".to_vec();
        let sha = testbed_sha256(&bytes);
        let mut next = 0u64;
        let mut resolver = PackageResolver::mock(
            vec![
                header("resolve-1", "demo.plugin", "1.2.3", &sha, bytes.len() as u64),
                Message::Binary(bytes.clone().into()),
                text(json!({"v": 1, "id": "resolve-2", "result": {"not_found": true}})),
            ],
            &mut next,
            Duration::from_secs(30),
            "windows",
        );
        let result = block_on(resolver.resolve("demo.plugin", "^1.0.0", Override));
        let miss = block_on(resolver.resolve("demo.other", "^2", Fallback));
        assert_eq!(miss.expect("fallback miss"), ResolvedPackage::NotFound);
        let sent: Vec<Value> = resolver
            .sent_frames()
            .iter()
            .map(|frame| serde_json::from_str(frame).expect("json"))
            .collect();
        assert_eq!(
            sent,
            vec![
                json!({
                    "v": 1, "id": "resolve-1", "method": "resolvePackage",
                    "params": {
                        "id": "demo.plugin", "range": "^1.0.0",
                        "platform": "windows", "source": "override"
                    }
                }),
                json!({
                    "v": 1, "id": "resolve-2", "method": "resolvePackage",
                    "params": {
                        "id": "demo.other", "range": "^2",
                        "platform": "windows", "source": "fallback"
                    }
                }),
            ]
        );
        let ResolvedPackage::Found { id, version, sha256, size, bytes: data } =
            result.expect("package")
        else {
            panic!("expected package");
        };
        assert_eq!(id, "demo.plugin");
        assert_eq!(version, Version::new(1, 2, 3));
        assert_eq!(sha256, sha);
        assert_eq!((size, data), (bytes.len(), bytes));
    }

    #[test]
    #[rustfmt::skip]
    fn resolve_validates_headers_in_contract_order() {
        let bytes = b"package".to_vec();
        let sha_value = testbed_sha256(&bytes);
        let sha = sha_value.as_str();
        let size = bytes.len() as u64;
        let cases: Vec<(Message, ResolveSource, &str, &str)> = vec![
            (Message::Text("not json".into()), Override, "*", "invalid_request"),
            (text(json!("x")), Override, "*", "invalid_request"),
            (text(json!({"v": 2, "id": "resolve-1", "result": {"not_found": true}})), Fallback, "*", "invalid_request"),
            (text(json!({"v": 1, "id": "resolve-9", "result": {"not_found": true}})), Fallback, "*", "invalid_request"),
            (text(json!({"v": 1, "id": "resolve-1", "result": {"not_found": true}, "extra": 1})), Fallback, "*", "invalid_request"),
            (text(json!({"v": 1, "id": "resolve-1", "error": {"code": "local_package_invalid"}})), Override, "*", "invalid_request"),
            (text(json!({"v": 1, "id": "resolve-1", "result": {"not_found": true}})), Override, "*", "invalid_request"),
            (text(json!({"v": 1, "id": "resolve-1", "result": {"id": "demo.plugin", "version": "1.0.0", "sha256": "ABC", "size": size}})), Override, "*", "invalid_request"),
            (text(json!({"v": 1, "id": "resolve-1", "result": {"id": "demo.plugin", "version": "latest", "sha256": sha, "size": size}})), Override, "*", "invalid_request"),
            (header("resolve-1", "demo.plugin", "1.0.0", sha, 0), Override, "*", "local_package_invalid"),
            (header("resolve-1", "demo.plugin", "1.0.0", sha, FRAME_LIMIT as u64 + 1), Override, "*", "local_package_invalid"),
            (header("resolve-1", "other.plugin", "9.0.0", sha, size), Override, "^1", "local_package_id_mismatch"),
            (header("resolve-1", "demo.plugin", "2.0.0", sha, size), Override, "^1", "dependency_range_unsatisfied"),
        ];
        for (message, source, range, expected) in cases {
            assert_eq!(error_code(vec![message], source, range), expected, "{expected}");
        }
    }

    #[test]
    #[rustfmt::skip]
    fn resolve_propagates_client_errors_and_requires_matching_binary() {
        let error_reply = |code: &str, message: &str| -> Vec<Message> {
            vec![text(json!({"v": 1, "id": "resolve-1", "error": {"code": code, "message": message}}))]
        };
        let failed = run(error_reply("local_package_invalid", "missing"), Override, "*").0.expect_err("client");
        assert_eq!((failed.code, failed.message.as_str()), ("local_package_invalid", "missing"));
        for code in ["plugin_path_not_found", "plugin_build_not_found", "local_package_ambiguous"] {
            let failed = run(error_reply(code, "missing"), Override, "*").0.expect_err("client");
            assert_eq!((failed.code, failed.message.as_str()), (code, "missing")); }
        let unknown = run(error_reply("not_a_code", "x"), Override, "*").0.expect_err("unknown");
        assert_eq!(unknown.code, "invalid_package");
        let long = run(error_reply("local_package_invalid", &"x".repeat(2048)), Override, "*").0.expect_err("long");
        assert!(long.message.len() < 1100);

        let bytes = b"package".to_vec();
        let sha_value = testbed_sha256(&bytes);
        let sha = sha_value.as_str();
        let size = bytes.len() as u64;
        for incoming in [
            vec![header("resolve-1", "demo.plugin", "1.0.0", sha, size), Message::Text("{}".into())],
            vec![header("resolve-1", "demo.plugin", "1.0.0", sha, size), Message::Binary(b"short".to_vec().into())],
            vec![header("resolve-1", "demo.plugin", "1.0.0", sha, size), Message::Binary(b"different".to_vec().into())],
        ] {
            assert_eq!(error_code(incoming, Override, "*"), "local_package_invalid");
        }
        assert_eq!(error_code(vec![Message::Binary(bytes.into())], Override, "*"), "invalid_request");
    }

    #[test]
    fn resolve_times_out_while_waiting_for_header_or_bytes() {
        let mut next = 0u64;
        let mut resolver =
            PackageResolver::mock(Vec::new(), &mut next, Duration::from_millis(5), "windows");
        let error = block_on(resolver.resolve("demo.plugin", "*", Fallback)).expect_err("timeout");
        assert_eq!(error.code, "resolve_timeout");

        let bytes = b"p".to_vec();
        let sha = testbed_sha256(&bytes);
        let mut next = 0u64;
        let mut resolver = PackageResolver::mock(
            vec![header("resolve-1", "demo.plugin", "1.0.0", &sha, 1)],
            &mut next,
            Duration::from_millis(5),
            "windows",
        );
        let error = block_on(resolver.resolve("demo.plugin", "*", Override)).expect_err("timeout");
        assert_eq!(error.code, "resolve_timeout");
    }
}
